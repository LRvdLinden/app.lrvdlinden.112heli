// 112Heli API – Cloudflare Worker.
//  cron (every minute): ADS-B ingest a few times per run, pushes, Live Activity updates, cleanup
//  GET  /health
//  GET  /v1/live                        all followed aircraft with their latest state + active grote inzetten
//  GET  /v1/mapkit-token                MapKit JS token for the website (origin-bound)
//  GET  /v1/aircraft/:hex/track?minutes=60   (trail from A-Alerts, 48 hours)
//  GET  /v1/aircraft/:hex/spoor?scope=vlucht|kort|lang   trail (A-Alerts format): punten, plaatsen, vlucht
//  GET  /v1/aircraft/:hex/vluchten      last flights (A-Alerts format)
//  GET  /v1/flights?days=2[&hex=]       flights of the last 48 hours (newest first)
//  GET  /v1/flights/:id/track
//  POST /v1/kijkers                   { site, id } → how many people have that site open now (anonymous id per tab)
//  GET  /v1/kijkers?site=mv3           the same count without checking in
//  GET  /v1/f1                          last Grand Prix (top 3 and Max), the next one and this season's calendar with circuit positions, from Jolpica-F1 (cached 1 hour)
//  GET  /v1/incidents?days=30
//  POST /v1/devices                     register a device for pushmeldingen (+ choices)
//  DELETE /v1/devices/:token
//  POST /v1/devices/test                { token } → testmelding to a registered device, with Apple's answer
//  POST /v1/starts/bereik               { lat, lon, soorten? } → starts of the last 7 days per straal (10–200 km)
//  POST /v1/activities                  Live Activity push token for one aircraft
//  DELETE /v1/activities/:token
//  POST /v1/reports                     "dit toestel ontbreekt of klopt niet"
//  beheer (LRbeheer + 112heli.lrvdlinden.app/beheer), login with BEHEER_USER / BEHEER_PASSWORD:
//  POST /v1/beheer/login                { user, password } → { token, expires } (30 days; Bearer token)
//  GET  /v1/beheer/ping                 { configured }
//  GET  /v1/beheer/overview             status, counters, platforms, versions, per soort, per day (14 days)
//  GET  /v1/beheer/aircraft             all known aircraft with last seen and flights
//  GET  /v1/beheer/reports              reports from the app; POST /:id { status }; DELETE /:id
//  GET  /v1/beheer/pushlog              every pushmelding of the last 7 days with Apple's answer
//  GET  /v1/beheer/push                 sent messages; GET /v1/beheer/push/bereik?soorten=; POST { titel, tekst, soorten, doel, token }
import { fetchADSB, ingest, cleanup } from "./engine.js";
import { refreshWeer, currentWeer } from "./weer.js";
import { apnsConfigured, mapkitToken, mapkitConfigured, sendPush, isDeadToken } from "./apple.js";
import { SOORTEN, STANDAARD_SOORTEN, plekVan, bovenPlaats } from "./fleet.js";
import * as beheer from "./beheer.js";
import { syncDownloads } from "./asc.js";
import { distanceKm } from "./fleet.js";
import { loadStaat, saveStaat, loadAircraft, joinState } from "./staat.js";
const now = () => Math.floor(Date.now() / 1000);

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, authorization",
};
const json = (data, status = 200, maxAge = 0) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": maxAge ? `public, max-age=${maxAge}` : "no-store", ...CORS },
  });
const bad = (msg, status = 400) => json({ error: msg }, status);
const clampInt = (v, min, max, dflt) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt; };
const isToken = (s) => typeof s === "string" && /^[0-9a-fA-F]{32,200}$/.test(s);

function aircraftJSON(r, t) {
  const seen = r.seen_at ?? null;
  const airborne = Boolean(r.airborne) && seen != null && t - seen <= 120;
  return {
    hex: r.hex, key: r.akey, reg: r.reg, callsign: r.callsign, soort: r.soort, icoon: r.icoon, type: r.type, naam: r.naam, basis: r.basis,
    lat: r.lat, lon: r.lon, alt: r.alt, gs: r.gs, track: r.track, airborne,
    seen, since: r.airborne ? r.airborne_since : r.landed_at, stale: seen == null || t - seen > 120,
    // A-Alerts "status per toestel": lucht, basis, grond or uit_beeld (not seen for 3 minutes).
    status: seen == null || t - seen > 180 ? "uit_beeld" : airborne ? "lucht" : plekVan(r.lat, r.lon)?.soort === "basis" ? "basis" : "grond",
    // "Boven Teuge, Voorst" in the air; the hospital or base on the ground (A-Alerts data).
    boven: airborne ? bovenPlaats(r.lat, r.lon) : null,
    plek: !airborne ? plekVan(r.lat, r.lon)?.naam || null : null,
  };
}

async function live(env) {
  const t = now();
  const [staat, aircraft] = await Promise.all([loadStaat(env), loadAircraft(env)]);
  const rows = joinState(aircraft, staat).filter((r) => r.seen_at > t - 14 * 86400)
    .sort((a, b) => String(a.soort).localeCompare(String(b.soort)) || String(a.naam).localeCompare(String(b.naam)));
  const incidents = await env.DB.prepare("SELECT * FROM incidents WHERE end_ts IS NULL ORDER BY start_ts DESC").all();
  return {
    updated: t,
    aircraft: rows.map((r) => aircraftJSON(r, t)),
    incidents: (incidents.results || []).map(incidentJSON),
    weer: await currentWeer(env),
  };
}

const incidentJSON = (i) => ({ id: i.id, start: i.start_ts, last: i.last_ts, end: i.end_ts, lat: i.lat, lon: i.lon, place: i.place, hexes: JSON.parse(i.hexes || "[]") });
const pointJSON = (p) => ({ ts: p.ts, lat: p.lat, lon: p.lon, alt: p.alt, gs: p.gs, track: p.track });

async function saveDevice(env, body) {
  if (!isToken(body.token)) return bad("token ontbreekt of is ongeldig");
  const t = now();
  const soorten = Array.isArray(body.soorten) ? body.soorten.filter((d) => SOORTEN.includes(d)) : STANDAARD_SOORTEN;
  const favorites = Array.isArray(body.favorites) ? body.favorites.filter((h) => /^[0-9a-f]{6}$/i.test(h)).map((h) => h.toLowerCase()).slice(0, 50) : [];
  const zones = (Array.isArray(body.zones) ? body.zones : []).slice(0, 5).map((z) => ({
    naam: String(z?.naam || "").slice(0, 40), lat: Math.round(Number(z?.lat) * 1000) / 1000, lon: Math.round(Number(z?.lon) * 1000) / 1000,
    km: Math.min(Math.max(Number(z?.km) || 3, 1), 25),
  })).filter((z) => Number.isFinite(z.lat) && Number.isFinite(z.lon) && Math.abs(z.lat) <= 90 && Math.abs(z.lon) <= 180);
  const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : null);
  const lat = num(body.lat), lon = num(body.lon);
  await env.DB.prepare(
    `INSERT INTO devices (token, platform, environment, app_version, enabled, takeoff, incidents, fav_alerts, soorten, favorites, zones, callsign, lat, lon, radius_km, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(token) DO UPDATE SET platform = excluded.platform, environment = excluded.environment, app_version = excluded.app_version,
       enabled = excluded.enabled, takeoff = excluded.takeoff, incidents = excluded.incidents, fav_alerts = excluded.fav_alerts,
       soorten = excluded.soorten, favorites = excluded.favorites, zones = excluded.zones, callsign = excluded.callsign, lat = excluded.lat, lon = excluded.lon,
       radius_km = excluded.radius_km, updated_at = excluded.updated_at`
  ).bind(
    body.token, String(body.platform || "ios").slice(0, 16), body.environment === "sandbox" ? "sandbox" : "production",
    String(body.appVersion || "").slice(0, 32), body.enabled === false ? 0 : 1, body.takeoff === false ? 0 : 1,
    body.incidents === false ? 0 : 1, body.favAlerts === false ? 0 : 1, JSON.stringify(soorten), JSON.stringify(favorites), JSON.stringify(zones), body.callsign === false ? 0 : 1,
    lat != null && Math.abs(lat) <= 90 ? Math.round(lat * 100) / 100 : null, // ~1 km precision is enough
    lon != null && Math.abs(lon) <= 180 ? Math.round(lon * 100) / 100 : null,
    clampInt(body.radiusKm, 0, 500, 50), t, t
  ).run();
  return json({ ok: true });
}

/** Testmelding from the app settings: shows straight away whether pushes reach this device. At most once per 30 seconds. */
async function testPush(env, body) {
  if (!isToken(body.token)) return bad("token ontbreekt of is ongeldig");
  if (!apnsConfigured(env)) return json({ ok: false, status: 0, reden: "Pushmeldingen zijn niet ingesteld op de server" });
  const d = await env.DB.prepare("SELECT token, environment FROM devices WHERE token = ?").bind(body.token).first();
  if (!d) return json({ ok: false, status: 0, reden: "Dit toestel is nog niet aangemeld. Zet meldingen uit en weer aan." });
  const t = now();
  const recent = await env.DB.prepare("SELECT at FROM push_log WHERE kind = 'test' AND token_end = ? AND at > ?").bind(d.token.slice(-6), t - 30).first();
  if (recent) return json({ ok: false, status: 429, reden: "Wacht even, je kreeg net al een testmelding." });
  const res = await sendPush(env, d, {
    aps: { alert: { title: "Testmelding van 112Heli", body: "Meldingen werken. Zo krijg je ook een melding als een heli opstijgt." }, sound: "heli.wav" },
    kind: "test",
  }, { collapseId: "test" });
  if (isDeadToken(res)) await env.DB.prepare("DELETE FROM devices WHERE token = ?").bind(d.token).run();
  return json({ ok: res.ok, status: res.status, reden: res.ok ? null : res.reason || `Apple gaf status ${res.status}` });
}

const BEREIK_STRALEN = [10, 25, 50, 75, 100, 150, 200];

/** How many starts there were in the last 7 days within each straal of a place (helps choosing the straal). */
async function startsBereik(env, body) {
  const lat = Number(body?.lat), lon = Number(body?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return { dagen: 7, perStraal: {} };
  const soorten = Array.isArray(body?.soorten) ? body.soorten.filter((s) => SOORTEN.includes(s)) : null;
  const rows = (await env.DB.prepare(
    "SELECT f.start_lat AS lat, f.start_lon AS lon, a.soort FROM flights f JOIN aircraft a ON a.hex = f.hex WHERE f.start_ts > ? AND f.start_lat IS NOT NULL"
  ).bind(now() - 7 * 86400).all()).results || [];
  const perStraal = Object.fromEntries(BEREIK_STRALEN.map((k) => [k, 0]));
  for (const r of rows) {
    if (soorten && !soorten.includes(r.soort)) continue;
    const km = distanceKm(lat, lon, r.lat, r.lon);
    for (const k of BEREIK_STRALEN) if (km <= k) perStraal[k]++;
  }
  return { dagen: 7, perStraal };
}

async function route(request, env) {
  const url = new URL(request.url);
  const p = url.pathname.replace(/\/+$/, "") || "/";
  const m = request.method;
  if (m === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  if (p === "/" || p === "/health") {
    const staat = await loadStaat(env);
    const result = staat.last;
    const feedOk = Boolean(staat.at && now() - staat.at < 300 && result && !result.error);
    return json({ ok: feedOk, apiOk: true, feedOk, source: result?.source || null,
      app: "112Heli", lastIngest: staat.at ?? null, lastResult: result ? JSON.stringify(result) : null,
      apns: apnsConfigured(env), mapkit: mapkitConfigured(env),
      verkeer: Boolean(env.VERKEER_URL && env.VERKEER_TOKEN) });
  }
  if (p === "/v1/live" && m === "GET") return json(await live(env), 200, 5);
  if (p === "/v1/mapkit-token" && m === "GET") {
    const token = await mapkitToken(env, request.headers.get("origin"));
    return token ? json({ token }) : bad("geen kaarttoken", 503);
  }

  let r;
  if ((r = p.match(/^\/v1\/aircraft\/([0-9a-f]{6})\/track$/i)) && m === "GET") {
    const minutes = clampInt(url.searchParams.get("minutes"), 5, 2880, 60);
    const hex = r[1].toLowerCase();
    const pts = await aalertsPunten(env, hex, now() - minutes * 60, Infinity);
    return json({ hex, points: pts.map(pointJSON) }, 200, 10);
  }
  if ((r = p.match(/^\/v1\/aircraft\/([0-9a-f]{6})\/spoor$/i)) && m === "GET") {
    return json(await spoor(env, r[1].toLowerCase(), url.searchParams.get("scope") || "vlucht"), 200, 10);
  }
  if ((r = p.match(/^\/v1\/aircraft\/([0-9a-f]{6})\/vluchten$/i)) && m === "GET") {
    return json(await vluchten(env, r[1].toLowerCase()), 200, 20);
  }
  if (p === "/v1/flights" && m === "GET") {
    // 48 hours of history: the trail of a flight comes from A-Alerts, which keeps 48 hours. The flight list itself is kept
    // 30 days (beheer); only MV3 (Max's jet) still shows that whole logbook, the app shows 48 hours.
    const hex = (url.searchParams.get("hex") || "").toLowerCase();
    const days = clampInt(url.searchParams.get("days"), 1, hex === "4867e6" ? 30 : 2, 2);
    const sql = `SELECT f.*, a.naam, a.reg, a.soort, a.icoon, a.type, a.callsign FROM flights f JOIN aircraft a ON a.hex = f.hex
                 WHERE f.start_ts > ? ${/^[0-9a-f]{6}$/.test(hex) ? "AND f.hex = ?" : ""} ORDER BY f.start_ts DESC LIMIT 500`;
    const stmt = env.DB.prepare(sql);
    const rows = /^[0-9a-f]{6}$/.test(hex) ? await stmt.bind(now() - days * 86400, hex).all() : await stmt.bind(now() - days * 86400).all();
    return json({
      flights: (rows.results || []).map((f) => ({
        id: f.id, hex: f.hex, naam: f.naam, reg: f.reg, soort: f.soort, icoon: f.icoon, type: f.type, callsign: f.callsign,
        start: f.start_ts, end: f.end_ts, startLat: f.start_lat, startLon: f.start_lon, startPlace: f.start_place,
        endLat: f.end_lat, endLon: f.end_lon, endPlace: f.end_place, maxAlt: f.max_alt,
      })),
    }, 200, 30);
  }
  if ((r = p.match(/^\/v1\/flights\/(\d+)\/track$/)) && m === "GET") {
    const f = await env.DB.prepare("SELECT hex, start_ts, end_ts FROM flights WHERE id = ?").bind(Number(r[1])).first();
    const pts = f ? await aalertsPunten(env, f.hex, f.start_ts - 30, f.end_ts ? f.end_ts + 30 : Infinity) : [];
    return json({ id: Number(r[1]), points: pts.map(pointJSON) }, 200, 30);
  }
  if (p === "/v1/kijkers" && m === "POST") {
    let body; try { body = await request.json(); } catch { return bad("ongeldige JSON"); }
    return json(await kijkers(env, body.site, body.id));
  }
  if (p === "/v1/kijkers" && m === "GET") return json(await kijkers(env, url.searchParams.get("site"), null));
  if (p === "/v1/f1" && m === "GET") return json(await f1(env), 200, 600);
  if (p === "/v1/incidents" && m === "GET") {
    const days = clampInt(url.searchParams.get("days"), 1, 30, 30);
    const rows = await env.DB.prepare("SELECT * FROM incidents WHERE start_ts > ? ORDER BY start_ts DESC LIMIT 200").bind(now() - days * 86400).all();
    return json({ incidents: (rows.results || []).map(incidentJSON) }, 200, 30);
  }
  if (p === "/v1/devices" && m === "POST") {
    let body; try { body = await request.json(); } catch { return bad("ongeldige JSON"); }
    return saveDevice(env, body);
  }
  if (p === "/v1/devices/test" && m === "POST") {
    let body; try { body = await request.json(); } catch { return bad("ongeldige JSON"); }
    return testPush(env, body);
  }
  if (p === "/v1/starts/bereik" && m === "POST") {
    let body; try { body = await request.json(); } catch { return bad("ongeldige JSON"); }
    return json(await startsBereik(env, body));
  }
  if ((r = p.match(/^\/v1\/devices\/([0-9a-fA-F]+)$/)) && m === "DELETE") {
    await env.DB.prepare("DELETE FROM devices WHERE token = ?").bind(r[1]).run();
    return json({ ok: true });
  }
  if (p === "/v1/activities" && m === "POST") {
    let body; try { body = await request.json(); } catch { return bad("ongeldige JSON"); }
    if (!isToken(body.token) || !/^[0-9a-f]{6}$/i.test(body.hex || "")) return bad("token of hex ongeldig");
    await env.DB.prepare("INSERT OR REPLACE INTO activities (token, hex, environment, created_at, last_sent) VALUES (?, ?, ?, ?, 0)")
      .bind(body.token, body.hex.toLowerCase(), body.environment === "sandbox" ? "sandbox" : "production", now()).run();
    return json({ ok: true });
  }
  if ((r = p.match(/^\/v1\/activities\/([0-9a-fA-F]+)$/)) && m === "DELETE") {
    await env.DB.prepare("DELETE FROM activities WHERE token = ?").bind(r[1]).run();
    return json({ ok: true });
  }
  if (p === "/v1/reports" && m === "POST") {
    let body; try { body = await request.json(); } catch { return bad("ongeldige JSON"); }
    const tekst = String(body.tekst || "").trim().slice(0, 1000);
    if (tekst.length < 3) return bad("tekst ontbreekt");
    const s = (v, n) => (v == null ? null : String(v).slice(0, n));
    await env.DB.prepare("INSERT INTO reports (created_at, hex, naam, reg, soort, tekst, platform, app_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(now(), s(body.hex, 8), s(body.naam, 60), s(body.reg, 16), s(body.soort, 16), tekst, s(body.platform, 16), s(body.appVersion, 32)).run();
    return json({ ok: true });
  }
  if (p.startsWith("/v1/beheer/")) {
    try { return await routeBeheer(request, env, url, p, m); } catch (e) {
      if (e instanceof beheer.BeheerError) return bad(e.message, e.status);
      throw e;
    }
  }
  return bad("niet gevonden", 404);
}

// ------------------------------------------------------------------ trail and flights in the A-Alerts format

const KIJKER_SITES = new Set(["mv3", "112heli"]);
/** Live viewer count: a tab checks in every 30 s with a random id; it counts for 75 s. */
async function kijkers(env, site, id) {
  if (!KIJKER_SITES.has(site)) return { nu: 0 };
  const t = now();
  if (typeof id === "string" && /^[a-z0-9-]{8,40}$/i.test(id)) {
    await env.DB.prepare("INSERT OR REPLACE INTO kijkers (site, id, at) VALUES (?, ?, ?)").bind(site, id.toLowerCase(), t).run();
  }
  if (Math.random() < 0.1) await env.DB.prepare("DELETE FROM kijkers WHERE at < ?").bind(t - 300).run();
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM kijkers WHERE site = ? AND at > ?").bind(site, t - 75).first();
  return { site, nu: r?.n || 0 };
}

/** Last and next Grand Prix from Jolpica-F1 (the Ergast successor), for the page of Max. Kept for 1 hour in kv. */
async function f1(env) {
  const t = now();
  const row = await env.DB.prepare("SELECT value, at FROM kv WHERE key = 'f1'").first();
  if (row && t - row.at < 3600) { try { return JSON.parse(row.value); } catch {} }
  const get = async (path) => {
    const res = await fetch(`https://api.jolpi.ca/ergast/f1/${path}`, { headers: { "user-agent": "112Heli (112heli.lrvdlinden.app)" }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`Jolpica ${res.status}`);
    return (await res.json()).MRData?.RaceTable?.Races?.[0] || null;
  };
  try {
    const [last, next, season] = await Promise.all([get("current/last/results.json"), get("current/next.json").catch(() => null),
      fetch("https://api.jolpi.ca/ergast/f1/current.json", { headers: { "user-agent": "112Heli (112heli.lrvdlinden.app)" }, signal: AbortSignal.timeout(8000) })
        .then((r) => (r.ok ? r.json() : null)).then((j) => j?.MRData?.RaceTable?.Races || []).catch(() => [])]);
    const race = (r) => r && { naam: r.raceName, circuit: r.Circuit?.circuitName, plaats: [r.Circuit?.Location?.locality, r.Circuit?.Location?.country].filter(Boolean).join(", "),
      datum: r.date, tijd: r.time || null, ronde: Number(r.round) || null };
    const driver = (x) => ({ positie: Number(x.position) || null, status: x.status, naam: `${x.Driver?.givenName || ""} ${x.Driver?.familyName || ""}`.trim(),
      code: x.Driver?.code || null, team: x.Constructor?.name || null, punten: Number(x.points) || 0 });
    const results = last?.Results || [];
    const max = results.find((x) => x.Driver?.driverId === "max_verstappen");
    const kalender = season.map((r) => ({ ...race(r), lat: Number(r.Circuit?.Location?.lat), lon: Number(r.Circuit?.Location?.long) }))
      .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon));
    const out = { laatste: last ? { ...race(last), top3: results.slice(0, 3).map(driver), max: max ? driver(max) : null } : null, volgende: race(next), kalender };
    await env.DB.prepare("INSERT OR REPLACE INTO kv (key, value, at) VALUES ('f1', ?, ?)").bind(JSON.stringify(out), t).run();
    return out;
  } catch (e) {
    if (row) { try { return JSON.parse(row.value); } catch {} }
    return { laatste: null, volgende: null, fout: String(e.message || e) };
  }
}

// ------------------------------------------------------------------ trail from A-Alerts (48 hours)

const AALERTS = "https://api.a-alerts.nl";
/** The A-Alerts id of an aircraft: its helicopter id (lifeliner3, zulu26 …) or lucht-<hex> for the other aircraft. */
async function aalertsId(env, hex) {
  const a = await env.DB.prepare("SELECT akey FROM aircraft WHERE hex = ?").bind(hex).first();
  // RN-01 had its own key ("sar-rn01") before A-Alerts followed it; in A-Alerts it is an aircraft like the others.
  return a?.akey && a.akey !== hex && a.akey !== "sar-rn01" ? a.akey : `lucht-${hex}`;
}
async function aalertsGet(env, path) {
  const root = String(env.AALERTS_SPOOR_URL || AALERTS).replace(/\/+$/, "");
  const res = await fetch(root + path, {
    headers: { accept: "application/json", "user-agent": "112Heli/1.0 (+https://112heli.lrvdlinden.app)" },
    signal: AbortSignal.timeout(10_000), cf: { cacheTtl: 10, cacheEverything: true },
  }).catch(() => null);
  if (!res?.ok) return null;
  return res.json().catch(() => null);
}
/** All positions of the last 48 hours of one aircraft between two times (seconds), as { ts, lat, lon, alt, gs, track }. */
async function aalertsPunten(env, hex, from, to) {
  const id = await aalertsId(env, hex);
  const body = await aalertsGet(env, `/v1/helikopters/${encodeURIComponent(id)}/spoor?scope=vandaag`);
  return (body?.punten || []).map((q) => ({ ts: Math.floor(Date.parse(q.t) / 1000), lat: q.lat, lon: q.lon, alt: q.hoogte_ft ?? null,
    gs: q.snelheid_kt ?? null, track: q.koers ?? null, grond: Boolean(q.grond) })).filter((q) => q.ts >= from && q.ts <= to);
}

/** Trail of one aircraft (A-Alerts format): the current (or last) flight, the last 30 minutes or the last 2 hours. */
async function spoor(env, hex, scope) {
  const id = await aalertsId(env, hex);
  const s = scope === "kort" ? "kort" : scope === "lang" ? "vandaag" : "vlucht";
  const body = await aalertsGet(env, `/v1/helikopters/${encodeURIComponent(id)}/spoor?scope=${s}`);
  let punten = body?.punten || [];
  if (scope === "lang") { const van = Date.now() - 7200_000; punten = punten.filter((q) => Date.parse(q.t) >= van); }
  return { punten, plaatsen: body?.plaatsen || [], vlucht: body?.vlucht || null };
}

/** Last 10 flights of one aircraft (A-Alerts, 48 hours). */
async function vluchten(env, hex) {
  const id = await aalertsId(env, hex);
  const body = await aalertsGet(env, `/v1/helikopters/${encodeURIComponent(id)}/vluchten`);
  return { vluchten: (body?.vluchten || []).slice(0, 10) };
}

async function routeBeheer(request, env, url, p, m) {
  const body = async () => { try { return await request.json(); } catch { return {}; } };
  if (p === "/v1/beheer/login" && m === "POST") return json(await beheer.login(env, request, await body()));
  if (p === "/v1/beheer/ping" && m === "GET") return json({ configured: beheer.beheerConfigured(env) });
  const admin = await beheer.requireAdmin(env, request);
  let r;
  if (p === "/v1/beheer/me" && m === "GET") return json({ user: admin.u, expires: admin.exp ? new Date(admin.exp).toISOString() : null });
  if (p === "/v1/beheer/overview" && m === "GET") return json(await beheer.overview(env));
  if (p === "/v1/beheer/aircraft" && m === "GET") return json(await beheer.aircraftList(env));
  if (p === "/v1/beheer/reports" && m === "GET") return json(await beheer.reports(env));
  if ((r = p.match(/^\/v1\/beheer\/reports\/(\d+)$/))) {
    if (m === "POST") return json(await beheer.setReportStatus(env, Number(r[1]), await body()));
    if (m === "DELETE") return json(await beheer.deleteReport(env, Number(r[1])));
  }
  if (p === "/v1/beheer/pushlog" && m === "GET") return json(await beheer.pushLog(env));
  if (p === "/v1/beheer/push" && m === "GET") return json(await beheer.broadcastHistory(env));
  if (p === "/v1/beheer/push/bereik" && m === "GET") return json(await beheer.pushPreview(env, url));
  if (p === "/v1/beheer/push" && m === "POST") return json(await beheer.broadcast(env, await body()));
  return bad("niet gevonden", 404);
}

async function runIngest(env) {
  const polls = clampInt(env.POLLS_PER_RUN, 1, 6, 4);
  const results = [];
  // The state of all aircraft is read once and kept in memory; after every poll it is written as one row (staat.js),
  // with the result of the poll, so /health and /v1/live stay fresh even if the run is cut short.
  const ctx = { staat: await loadStaat(env), aircraft: await loadAircraft(env) };
  for (let i = 0; i < polls; i++) {
    const started = Date.now();
    try {
      const records = await fetchADSB(env);
      results.push({ ...await ingest(env, records, ctx), source: records._source || "adsb.lol" });
    } catch (e) {
      console.error("[ingest]", e.message);
      results.push({ error: e.message });
    }
    await saveStaat(env, ctx.staat, results.at(-1), now());
    if (i < polls - 1) await new Promise((res) => setTimeout(res, Math.max(0, 15_000 - (Date.now() - started))));
  }
  await refreshWeer(env);
  await cleanup(env);
  // Hourly: downloads from App Store Connect (beheer).
  try { await syncDownloads(env); } catch (e) { console.error("[asc]", e.message); }
}

export default {
  async fetch(request, env) {
    try { return await route(request, env); } catch (e) { console.error("[api]", e); return bad("serverfout", 500); }
  },
  // Awaited (not waitUntil): waitUntil stops 30 s after the event, and a run with 4 polls takes about 50 s.
  async scheduled(_event, env) {
    await runIngest(env);
  },
};
