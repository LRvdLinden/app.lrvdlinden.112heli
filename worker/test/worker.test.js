import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { classify, isAirborne, findClusters, wantsTakeoff, distanceKm, plekVan, bovenPlaats } from "../src/fleet.js";
import { ingest, activityState } from "../src/engine.js";
import worker from "../src/index.js";
import { loadStaat, saveStaat, loadAircraft } from "../src/staat.js";

// One poll as runIngest does it: state from the kv row, ingest in memory, state written back as one row.
async function poll(env, records) {
  const ctx = { staat: await loadStaat(env), aircraft: await loadAircraft(env) };
  const r = await ingest(env, records, ctx);
  await saveStaat(env, ctx.staat, r, Math.floor(Date.now() / 1000));
  return r;
}

// ---- Minimal D1 stand-in on node:sqlite (prepare/bind/first/all/run/batch).
function d1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } }; },
  });
  return { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.run())), raw: db };
}

test("classify: A-Alerts recognition", () => {
  assert.equal(classify({ hex: "484A1B", r: "PH-LLN", flight: "LIFELN4 ", lat: 53, lon: 6.5 }).naam, "Lifeliner 4");
  assert.equal(classify({ hex: "484A1B", flight: "LIFELN4" }).basis, "Groningen");
  const z = classify({ hex: "484AC0", r: "PH-PXZ", flight: "ZXP26" });
  assert.equal(z.naam, "Zulu 26");
  assert.equal(z.soort, "politie");
  assert.equal(z.icoon, null);
  const k = classify({ hex: "484000", r: "PH-SAR", lat: 52.9, lon: 4.7 });
  assert.equal(k.soort, "kustwacht");
  assert.equal(k.icoon, "kustwacht_aw189");
  // PH-SAR is already recognised as Coastguard, including the NCG06 callsign.
  const ncg = classify({ hex: "484001", flight: "NCG06", t: "A189", lat: 53.2, lon: 4.4 });
  assert.equal(ncg.soort, "kustwacht");
  assert.equal(ncg.icoon, "kustwacht_aw189");

  // Belgian SAR RN-01 is a foreign NH90, intentionally exempted from the Dutch-military filter.
  const sar = classify({ hex: "44F6A0", r: "RN-01", flight: "BAF701", t: "NH90", lat: 51.1, lon: 2.7 });
  assert.equal(sar.naam, "SAR RN-01");
  assert.equal(sar.soort, "defensie");
  assert.equal(sar.icoon, "nh90");
  assert.equal(sar.reg, "RN-01");
  assert.equal(classify({ hex: "44f6a0", flight: "BAF702", t: "NH90", lat: 51.2, lon: 2.8 })?.naam, "SAR RN-01");
  assert.equal(classify({ hex: "44f6a2", r: "RN-03", flight: "BAF701", t: "NH90", lat: 52.0, lon: 4.0 }), null);
  const c = classify({ hex: "480a01", r: "D-890", t: "H47", dbFlags: 1, lat: 51.5, lon: 4.9 });
  assert.equal(c.soort, "defensie");
  assert.equal(c.icoon, "chinook");
  assert.equal(classify({ hex: "3c0001", t: "H47", dbFlags: 1, lat: 51.5, lon: 4.9 }), null); // foreign military
  assert.equal(classify({ hex: "484369", r: "PH-BQB", flight: "KLM701", lat: 52, lon: 4 }), null);
  assert.equal(classify({ hex: "484c00", r: "PH-GOV", lat: 52.3, lon: 4.8 }).icoon, "phgov");
  const max = classify({ hex: "4867E6", r: "PH-UTL", t: "FA8X", lat: 43.7, lon: 7.4 });
  assert.equal(max.naam, "Max Verstappen");
  assert.equal(max.soort, "bijzonder");
  assert.equal(max.icoon, "verstappen");
});

test("classify: learned airframe under another callsign", () => {
  const heli = new Map([["484a1b", { id: "lifeliner3", naam: "Lifeliner 3", soort: "trauma", basis: "Volkel", callsigns: [] }]]);
  const r = classify({ hex: "484A1B", flight: "ANWB12" }, heli);
  assert.equal(r.naam, "Lifeliner 3");
  assert.equal(r.herkenning, "toestel");
});

test("isAirborne", () => {
  assert.equal(isAirborne({ alt_baro: "ground", gs: 0 }), false);
  assert.equal(isAirborne({ alt_baro: 1200, gs: 110 }), true);
  assert.equal(isAirborne({ alt_baro: 150, gs: 5 }), false);
  assert.equal(isAirborne({ alt_baro: 150, gs: 60 }), true);
  assert.equal(isAirborne({ gs: 80 }), true);
});

test("places: hospital/base and place above", () => {
  assert.ok(Math.abs(distanceKm(52.37, 4.89, 51.92, 4.48) - 57) < 3);
  assert.equal(plekVan(52.3343, 4.8597)?.soort !== undefined, true);
  assert.equal(plekVan(52.6, 5.2), null);
  assert.ok(bovenPlaats(52.2112, 5.9699)?.includes("Apeldoorn"));
});

test("findClusters: helicopters at one spot, not at a hospital or base", () => {
  const h = (hex, lat, lon) => ({ hex, lat, lon, soort: "trauma", icoon: null, alt: 0, gs: 0, airborne: false });
  const c = findClusters([h("a", 52.6, 5.2), h("b", 52.605, 5.205), h("c", 53.0, 6.0)]);
  assert.equal(c.length, 1);
  assert.deepEqual(c[0].hexes, ["a", "b"]);
  assert.equal(findClusters([h("a", 52.3343, 4.8597), h("b", 52.335, 4.86)]).length, 0);
  const jet = { hex: "j", lat: 52.6, lon: 5.2, soort: "defensie", icoon: "f35", alt: 0, gs: 0, airborne: false };
  assert.equal(findClusters([h("a", 52.6, 5.2), jet]).length, 0);
});

test("wantsTakeoff: soort, radius, favorites", () => {
  const ac = { hex: "484a1b", soort: "trauma" };
  const base = { enabled: 1, takeoff: 1, fav_alerts: 1, soorten: '["trauma"]', favorites: "[]", lat: 52.21, lon: 5.97, radius_km: 30 };
  assert.equal(wantsTakeoff(base, ac, 52.25, 6.0), true);
  assert.equal(wantsTakeoff(base, ac, 53.2, 6.6), false);
  assert.equal(wantsTakeoff({ ...base, radius_km: 0 }, ac, 53.2, 6.6), true);
  assert.equal(wantsTakeoff({ ...base, soorten: '["politie"]' }, ac, 52.25, 6.0), false);
  assert.equal(wantsTakeoff({ ...base, takeoff: 0, favorites: '["484a1b"]' }, ac, 53.2, 6.6), true);
});

test("ingest: takeoff, positions, landing and API", async () => {
  const DB = d1();
  const env = { DB };
  const rec = (alt, gs, lat = 52.3, lon = 5.5) => [{ hex: "484A1B", r: "PH-LLN", flight: "LIFELN4", t: "EC35", lat, lon, alt_baro: alt, gs, track: 90, seen_pos: 1 },
    { hex: "484369", r: "PH-BQB", flight: "KLM701", lat: 52, lon: 4, alt_baro: 30000, gs: 450 }];

  let r = await poll(env, rec("ground", 0));
  assert.equal(r.matched, 1);
  assert.equal(DB.raw.prepare("SELECT COUNT(*) n FROM aircraft").get().n, 1);

  r = await poll(env, rec(800, 100, 52.31, 5.52));
  assert.deepEqual(r.events, ["takeoff:Lifeliner 4"]);
  const f = DB.raw.prepare("SELECT * FROM flights").get();
  assert.ok(f && f.end_ts == null);
  // No positions in D1 any more (the trail comes from A-Alerts); the state is one kv row.
  assert.equal(DB.raw.prepare("SELECT COUNT(*) n FROM positions").get().n, 0);
  assert.equal(DB.raw.prepare("SELECT COUNT(*) n FROM state").get().n, 0);
  assert.ok(DB.raw.prepare("SELECT value FROM kv WHERE key = 'staat'").get().value.includes("484a1b"));

  r = await poll(env, rec("ground", 0, 52.4, 5.6));
  assert.deepEqual(r.events, ["landing:Lifeliner 4"]);
  assert.ok(DB.raw.prepare("SELECT end_ts FROM flights").get().end_ts != null);

  const res = await worker.fetch(new Request("https://x/v1/live"), env);
  const body = await res.json();
  assert.equal(body.aircraft.length, 1);
  assert.equal(body.aircraft[0].naam, "Lifeliner 4");
  assert.equal(body.aircraft[0].soort, "trauma");
  assert.equal(body.aircraft[0].airborne, false);

  const fl = await (await worker.fetch(new Request("https://x/v1/flights?days=1"), env)).json();
  assert.equal(fl.flights.length, 1);
  assert.equal(fl.flights[0].reg, "PH-LLN");
});

test("ingest: aircraft first seen high in the air gives no takeoff push event", async () => {
  const env = { DB: d1() };
  const r = await poll(env, [{ hex: "484AC0", r: "PH-PXZ", flight: "ZXP26", lat: 52.1, lon: 5.1, alt_baro: 2500, gs: 120, seen_pos: 0 }]);
  assert.deepEqual(r.events, []);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) n FROM flights").get().n, 1);
});

test("grote inzet is detected once", async () => {
  const env = { DB: d1() };
  const two = (alt) => [
    { hex: "000001", flight: "LIFELN4", lat: 52.6, lon: 5.2, alt_baro: alt, gs: 0, seen_pos: 0 },
    { hex: "000002", flight: "LIFELN3", lat: 52.604, lon: 5.204, alt_baro: alt, gs: 0, seen_pos: 0 },
  ];
  await poll(env, two("ground"));
  const r = await poll(env, two("ground"));
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) n FROM incidents").get().n, 1);
  assert.ok(!r.events.some((e) => e.startsWith("incident")));
  const inc = await (await worker.fetch(new Request("https://x/v1/incidents"), env)).json();
  assert.deepEqual(inc.incidents[0].hexes, ["000001", "000002"]);
});

test("devices: validation and save", async () => {
  const env = { DB: d1() };
  const bad = await worker.fetch(new Request("https://x/v1/devices", { method: "POST", body: JSON.stringify({ token: "nope" }) }), env);
  assert.equal(bad.status, 400);
  const token = "a".repeat(64);
  const ok = await worker.fetch(new Request("https://x/v1/devices", { method: "POST",
    body: JSON.stringify({ token, environment: "sandbox", soorten: ["politie", "x"], favorites: ["484A1B"], lat: 52.2112, lon: 5.9699, radiusKm: 999 }) }), env);
  assert.equal(ok.status, 200);
  const d = env.DB.raw.prepare("SELECT * FROM devices").get();
  assert.equal(d.soorten, '["politie"]');
  assert.equal(d.favorites, '["484a1b"]');
  assert.equal(d.radius_km, 500);
  assert.equal(d.lat, 52.21);
});

test("activityState for Live Activities", () => {
  const t = 1_000_000;
  const s = activityState({ naam: "Lifeliner 2", soort: "trauma", reg: "PH-DOC" }, { airborne: 1, seen_at: t - 10, alt: 1000, gs: 120.4, track: 45, lat: 52, lon: 5 }, t);
  assert.equal(s.status, "In de lucht");
  assert.equal(s.speedKt, 120);
  assert.equal(activityState({ naam: "X" }, null, t).status, "Geen signaal");
});

import { landingSpot, zonesHit } from "../src/engine.js";
import { weerBeperking } from "../src/weer.js";

test("landingSpot: base, hospital or place", () => {
  assert.match(landingSpot(51.9569, 4.4372).text, /terug op de basis/);
  assert.equal(landingSpot(52.6, 5.2).text.startsWith("is geland"), true);
});

test("zonesHit: own zone, any aircraft of a chosen kind", () => {
  const d = { zones: JSON.stringify([{ naam: "Apeldoorn", lat: 52.21, lon: 5.97, km: 5 }]), soorten: '["trauma","politie"]' };
  assert.equal(zonesHit(d, { soort: "trauma", airborne: true, lat: 52.22, lon: 5.98 }).length, 1);
  assert.equal(zonesHit(d, { soort: "trauma", airborne: true, lat: 52.5, lon: 5.98 }).length, 0);
  assert.equal(zonesHit(d, { soort: "defensie", airborne: true, lat: 52.22, lon: 5.98 }).length, 0);
  assert.equal(zonesHit(d, { soort: "politie", airborne: false, lat: 52.22, lon: 5.98 }).length, 0);
});

test("weerBeperking: KNMI fog in force", () => {
  const now = Date.parse("2026-11-14T10:00:00Z");
  const w = [{ bron: "knmi", niveau: "yellow", soort: "Dichte mist", titel: "Code geel", start: "2026-11-14T06:00:00Z", einde: "2026-11-14T12:00:00Z", status: "actief" }];
  assert.deepEqual(weerBeperking(w, now), { reden: "dichte mist", niveau: "yellow" });
  assert.equal(weerBeperking([{ ...w[0], einde: "2026-11-14T09:00:00Z" }], now), null);
});

test("reports and beheer", async () => {
  const env = { DB: d1(), BEHEER_USER: "leon", BEHEER_PASSWORD: "geheim" };
  const ok = await worker.fetch(new Request("https://x/v1/reports", { method: "POST", body: JSON.stringify({ hex: "484a1b", naam: "Lifeliner 4", tekst: "Staat op de verkeerde plek" }) }), env);
  assert.equal(ok.status, 200);
  const no = await worker.fetch(new Request("https://x/v1/beheer/reports"), env);
  assert.equal(no.status, 401);
  const yes = await worker.fetch(new Request("https://x/v1/beheer/reports", { headers: { authorization: "Basic " + btoa("leon:geheim") } }), env);
  const body = await yes.json();
  assert.equal(body.reports[0].naam, "Lifeliner 4");
});

test("mapkit token: 503 without keys", async () => {
  const res = await worker.fetch(new Request("https://x/v1/mapkit-token", { headers: { origin: "https://112heli.lrvdlinden.app" } }), { DB: d1() });
  assert.equal(res.status, 503);
});

test("beheer: login, token, overview, aircraft, reports and push", async () => {
  const env = { DB: d1(), BEHEER_USER: "leon", BEHEER_PASSWORD: "geheim1" };
  const call = (path, init = {}, token) => worker.fetch(new Request("https://x" + path, { ...init, headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(init.headers || {}) } }), env);
  assert.equal((await call("/v1/beheer/overview")).status, 401);
  assert.equal((await call("/v1/beheer/login", { method: "POST", body: JSON.stringify({ user: "leon", password: "fout" }) })).status, 401);
  const login = await (await call("/v1/beheer/login", { method: "POST", body: JSON.stringify({ user: "Leon", password: "geheim1" }) })).json();
  assert.ok(login.token.includes("."));
  assert.equal((await call("/v1/beheer/overview", {}, login.token + "x")).status, 401);
  const o = await (await call("/v1/beheer/overview", {}, login.token)).json();
  assert.equal(o.dagen.length, 14);
  assert.equal(o.tellers.apparaten, 0);
  assert.equal(o.status.apns, false);
  const a = await (await call("/v1/beheer/aircraft", {}, login.token)).json();
  assert.ok(Array.isArray(a.toestellen));
  await call("/v1/reports", { method: "POST", body: JSON.stringify({ hex: "484a1b", tekst: "Klopt niet" }) });
  const rep = await (await call("/v1/beheer/reports", {}, login.token)).json();
  const id = rep.reports[0].id;
  assert.equal((await (await call(`/v1/beheer/reports/${id}`, { method: "POST", body: JSON.stringify({ status: "opgelost" }) }, login.token)).json()).status, "opgelost");
  assert.equal((await call(`/v1/beheer/reports/${id}`, { method: "DELETE" }, login.token)).status, 200);
  assert.equal((await (await call("/v1/beheer/overview", {}, login.token)).json()).tellers.openMeldingen, 0);
  // Push without APNs keys: 503, and the reach is counted per soort.
  assert.equal((await call("/v1/beheer/push", { method: "POST", body: JSON.stringify({ tekst: "Test" }) }, login.token)).status, 503);
  assert.equal((await (await call("/v1/beheer/push/bereik?soorten=trauma", {}, login.token)).json()).bereik, 0);
  assert.deepEqual((await (await call("/v1/beheer/push", {}, login.token)).json()).berichten, []);
});

test("spoor and vluchten come from A-Alerts (48 hours), by the A-Alerts id", async () => {
  const env = { DB: d1() };
  const t = Math.floor(Date.now() / 1000);
  await env.DB.prepare("INSERT INTO aircraft (hex, akey, soort, naam, updated_at) VALUES ('484a1b', 'lifeliner4', 'trauma', 'Lifeliner 4', 1)").run();
  await env.DB.prepare("INSERT INTO aircraft (hex, akey, soort, icoon, naam, updated_at) VALUES ('480abc', '480abc', 'defensie', 'reaper', 'MQ-9', 1)").run();
  await env.DB.prepare("INSERT INTO flights (id, hex, start_ts, end_ts, max_alt) VALUES (1, '484a1b', ?, ?, 900)").bind(t - 900, t - 300).run();
  const punten = Array.from({ length: 10 }, (_, i) => ({ t: new Date((t - 1000 + i * 90) * 1000).toISOString(), lat: 52.2 + i * 0.01, lon: 6, hoogte_ft: 800, snelheid_kt: 100, koers: 0, grond: false }));
  const asked = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const u = new URL(String(url));
    const body = u.pathname.endsWith("/vluchten") ? { vluchten: Array.from({ length: 12 }, () => ({ duur_min: 15 })) }
      : { punten, plaatsen: [{ plaats: "Teuge" }], vlucht: { onderweg: true, afstand_km: 10 } };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  try {
    const s = await (await worker.fetch(new Request("https://x/v1/aircraft/484a1b/spoor?scope=vlucht"), env)).json();
    assert.equal(s.punten.length, 10);
    assert.equal(s.vlucht.onderweg, true);
    assert.equal(s.plaatsen.length, 1);
    assert.ok(asked.at(-1).includes("/v1/helikopters/lifeliner4/spoor?scope=vlucht"));
    await worker.fetch(new Request("https://x/v1/aircraft/480abc/spoor?scope=kort"), env);
    assert.ok(asked.at(-1).includes("/v1/helikopters/lucht-480abc/spoor?scope=kort"));
    const v = await (await worker.fetch(new Request("https://x/v1/aircraft/484a1b/vluchten"), env)).json();
    assert.equal(v.vluchten.length, 10);
    // A flight's track: the A-Alerts points between its start and end.
    const tr = await (await worker.fetch(new Request("https://x/v1/flights/1/track"), env)).json();
    assert.ok(tr.points.length >= 6 && tr.points.length <= 8);
    assert.equal(tr.points[0].alt, 800);
    // A-Alerts down: empty, no error.
    globalThis.fetch = async () => new Response("x", { status: 502 });
    const leeg = await (await worker.fetch(new Request("https://x/v1/aircraft/484a1b/track?minutes=60"), env)).json();
    assert.deepEqual(leeg.points, []);
  } finally { globalThis.fetch = orig; }
});

test("abroad: nearest big city for Max Verstappen's jet", async () => {
  const { wereldPlaats, bovenPlaats } = await import("../src/fleet.js");
  assert.equal(wereldPlaats(43.66, 7.21), "Nice, Frankrijk");
  assert.equal(bovenPlaats(43.73, 7.42), "Monaco");
  assert.equal(wereldPlaats(52.3, 4.9), null);
  assert.equal(wereldPlaats(10, -40), null);
});

test("App Store Connect: sales report of 112Heli and summary in beheer", async () => {
  const { parseSalesReport, daysToFetch } = await import("../src/asc.js");
  const tsv = ["Provider\tSKU\tTitle\tProduct Type Identifier\tUnits\tDevice\tParent Identifier\tApple Identifier",
    "APPLE\tapp.lrvdlinden.112HELI\t112Heli\t1F\t3\tiPhone\t\t1",
    "APPLE\tapp.lrvdlinden.112HELI\t112Heli\t1F\t1\tiPad\t\t1",
    "APPLE\tapp.lrvdlinden.112HELI\t112Heli\tF1\t2\tDesktop\t\t1",
    "APPLE\tapp.lrvdlinden.112HELI\t112Heli\t7F\t5\tiPhone\t\t1",
    "APPLE\tapp.lrvdlinden.pairr\tPairr: codes\t1F\t9\tiPhone\t\t2"].join("\\n").replace(/\\\\n/g, "\\n");
  const rows = parseSalesReport(tsv.split("\\n").join("\n"));
  const dl = rows.filter((r) => r.kind === "download").reduce((s, r) => s + r.units, 0);
  assert.equal(dl, 6);
  assert.ok(rows.some((r) => r.device === "Mac" && r.units === 2));
  assert.equal(daysToFetch("2026-11-14", ["2026-11-13"]).at(0), "2026-11-12");
  const env = { DB: d1(), BEHEER_USER: "leon", BEHEER_PASSWORD: "geheim1" };
  await env.DB.prepare("INSERT INTO downloads (day, device, kind, units) VALUES (?, 'iPhone', 'download', 4)").bind(new Date(Date.now() - 86400_000).toISOString().slice(0, 10)).run();
  const login = await (await worker.fetch(new Request("https://x/v1/beheer/login", { method: "POST", body: JSON.stringify({ user: "leon", password: "geheim1" }) }), env)).json();
  const o = await (await worker.fetch(new Request("https://x/v1/beheer/overview", { headers: { authorization: "Bearer " + login.token } }), env)).json();
  assert.equal(o.downloads.downloads, 4);
  assert.equal(o.downloads.configured, false);
  assert.equal(o.downloads.dagen.length, 30);
});

test("Medic 01: Lifeliner drawing, but its own name", () => {
  const info = classify({ hex: "485aaa", flight: "MEDIC01 ", r: "PH-XYZ", t: "EC35", lat: 52, lon: 5, alt_baro: 900 }, new Map(), new Map());
  assert.equal(info.naam, "Medic 01");
  assert.equal(info.soort, "trauma");
  assert.equal(info.icoon ?? null, null);
});

test("Coastguard Dash 8 with a Canadian transponder address and callsign NCG01", () => {
  const ac = { hex: "c005e9", flight: "NCG01   ", r: "C-FCGE", t: "DH8A", category: "A2", lat: 53.517, lon: 4.976, alt_baro: 1500, gs: 150 };
  const info = classify(ac, new Map(), new Map());
  assert.equal(info.soort, "kustwacht");
  assert.equal(info.icoon, "kustwacht_dash8");
  assert.equal(info.reg, "PH-CGE");
  assert.equal(info.naam, "Kustwacht PH-CGE");
  const far = classify({ ...ac, hex: "abcdef", r: "", lat: 54.6, lon: 2.5 }, new Map(), new Map());
  assert.equal(far.naam, "Kustwacht NCG01");
});

test("speed and track worked out when the record lacks them; North Sea", async () => {
  const { speedAndTrack } = await import("../src/engine.js");
  const { bovenPlaats } = await import("../src/fleet.js");
  const r = speedAndTrack({ lat: 53.466, lon: 4.730 }, { lat: 53.517, lon: 4.976, seen_at: 1000, gs: null, track: null }, 1060);
  assert.ok(r.gs > 500 && r.gs < 600, String(r.gs));
  assert.ok(r.track > 240 && r.track < 260, String(r.track));
  assert.deepEqual(speedAndTrack({ lat: 1, lon: 1, gs: 150, track: 90 }, null, 0), { gs: 150, track: 90 });
  assert.equal(bovenPlaats(53.466, 4.30), "de Noordzee");
  assert.equal(bovenPlaats(53.70, 5.5), "de Noordzee");
  assert.notEqual(bovenPlaats(52.37, 4.9), "de Noordzee");
});

test("testmelding, push log in beheer and starts per straal", async () => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  const env = { DB: d1(), APN_KEY_ID: "KEY", APN_TEAM_ID: "TEAM", APN_P8_CERT: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----`,
    BEHEER_USER: "leon", BEHEER_PASSWORD: "geheim1" };
  const call = (path, init = {}, token) => worker.fetch(new Request("https://x" + path, { ...init, headers: { ...(token ? { authorization: "Bearer " + token } : {}) } }), env);
  const token = "b".repeat(64);
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { sent.push({ url: String(url), body: JSON.parse(init.body) }); return new Response(null, { status: 200 }); };
  try {
    // Not registered yet: no push.
    assert.equal((await (await call("/v1/devices/test", { method: "POST", body: JSON.stringify({ token }) })).json()).ok, false);
    await call("/v1/devices", { method: "POST", body: JSON.stringify({ token, lat: 52.23, lon: 5.99 }) });
    const r = await (await call("/v1/devices/test", { method: "POST", body: JSON.stringify({ token }) })).json();
    assert.equal(r.ok, true);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].url.endsWith(`/3/device/${token}`));
    assert.equal(sent[0].body.kind, "test");
    // Second one straight after is held back.
    assert.equal((await (await call("/v1/devices/test", { method: "POST", body: JSON.stringify({ token }) })).json()).status, 429);
    assert.equal(sent.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
  const login = await (await call("/v1/beheer/login", { method: "POST", body: JSON.stringify({ user: "leon", password: "geheim1" }) })).json();
  const log = await (await call("/v1/beheer/pushlog", {}, login.token)).json();
  assert.equal(log.ok24u, 1);
  assert.equal(log.meldingen[0].kind, "test");
  assert.equal(log.meldingen[0].token_end, "bbbbbb");
  assert.equal(log.meldingen[0].ok, true);

  const t = Math.floor(Date.now() / 1000);
  env.DB.raw.exec(`INSERT INTO aircraft (hex, naam, soort, updated_at) VALUES ('484a1b', 'Lifeliner 3', 'trauma', ${t})`);
  env.DB.raw.exec(`INSERT INTO flights (hex, start_ts, start_lat, start_lon) VALUES ('484a1b', ${t - 3600}, 52.504, 5.376), ('484a1b', ${t - 9 * 86400}, 52.23, 5.99)`);
  const b = await (await call("/v1/starts/bereik", { method: "POST", body: JSON.stringify({ lat: 52.23, lon: 5.99 }) })).json();
  assert.deepEqual(b.perStraal, { 10: 0, 25: 0, 50: 0, 75: 1, 100: 1, 150: 1, 200: 1 });
  const p = await (await call("/v1/starts/bereik", { method: "POST", body: JSON.stringify({ lat: 52.23, lon: 5.99, soorten: ["politie"] }) })).json();
  assert.equal(p.perStraal[200], 0);
});

test("F1: last and next Grand Prix via Jolpica, cached", async () => {
  const env = { DB: d1() };
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    if (String(url).endsWith("/current.json")) return new Response(JSON.stringify({ MRData: { RaceTable: { Races: [
      { raceName: "Dutch Grand Prix", round: "15", date: "2026-08-23", Circuit: { circuitName: "Circuit Park Zandvoort", Location: { lat: "52.3888", long: "4.54092", locality: "Zandvoort", country: "Netherlands" } } }] } } }));
    const race = String(url).includes("next")
      ? { raceName: "Abu Dhabi Grand Prix", round: "24", date: "2026-12-06", Circuit: { circuitName: "Yas Marina Circuit", Location: { locality: "Abu Dhabi", country: "UAE" } } }
      : { raceName: "Las Vegas Grand Prix", round: "23", date: "2026-11-21", Circuit: { circuitName: "Las Vegas Strip Street Circuit", Location: { locality: "Las Vegas", country: "USA" } },
          Results: [
            { position: "1", status: "Finished", points: "25", Driver: { driverId: "max_verstappen", givenName: "Max", familyName: "Verstappen", code: "VER" }, Constructor: { name: "Red Bull" } },
            { position: "2", status: "Finished", points: "18", Driver: { driverId: "norris", givenName: "Lando", familyName: "Norris", code: "NOR" }, Constructor: { name: "McLaren" } },
            { position: "3", status: "Finished", points: "15", Driver: { driverId: "piastri", givenName: "Oscar", familyName: "Piastri", code: "PIA" }, Constructor: { name: "McLaren" } },
          ] };
    return new Response(JSON.stringify({ MRData: { RaceTable: { Races: [race] } } }), { status: 200 });
  };
  try {
    const r = await (await worker.fetch(new Request("https://x/v1/f1"), env)).json();
    assert.equal(r.laatste.naam, "Las Vegas Grand Prix");
    assert.equal(r.laatste.max.positie, 1);
    assert.equal(r.laatste.top3.length, 3);
    assert.equal(r.volgende.circuit, "Yas Marina Circuit");
    await worker.fetch(new Request("https://x/v1/f1"), env);
    assert.equal(r.kalender[0].lat, 52.3888);
    assert.equal(calls, 3); // second answer from cache
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("live viewers per site", async () => {
  const env = { DB: d1() };
  const post = (id, site = "mv3") => worker.fetch(new Request("https://x/v1/kijkers", { method: "POST", body: JSON.stringify({ site, id }) }), env).then((r) => r.json());
  assert.equal((await post("aaaaaaaa-1111")).nu, 1);
  assert.equal((await post("bbbbbbbb-2222")).nu, 2);
  assert.equal((await post("aaaaaaaa-1111")).nu, 2);          // same tab counts once
  assert.equal((await post("x")).nu, 2);                      // invalid id is not stored
  assert.equal((await post("cccccccc-3333", "elders")).nu, 0); // unknown site
  const t = Math.floor(Date.now() / 1000);
  env.DB.raw.exec(`UPDATE kijkers SET at = ${t - 200} WHERE id = 'bbbbbbbb-2222'`);
  assert.equal((await (await worker.fetch(new Request("https://x/v1/kijkers?site=mv3"), env)).json()).nu, 1);
});

test("MV3-jet: airplanes.live alleen als adsb.lol geen verse positie heeft, de versere wint", async () => {
  const { freshestOf } = await import("../src/engine.js");
  const realFetch = globalThis.fetch, asked = [];
  const answer = { lol: { ac: [{ hex: "4867e6", lat: 50, lon: -15, seen_pos: 400 }] }, live: { ac: [{ hex: "4867e6", lat: 51, lon: -20, seen_pos: 12 }] } };
  globalThis.fetch = async (url) => { asked.push(String(url)); return new Response(JSON.stringify(String(url).includes("airplanes.live") ? answer.live : answer.lol)); };
  try {
    const a = await freshestOf(["https://api.adsb.lol/v2/hex/4867e6", "https://api.airplanes.live/v2/hex/4867e6"]);
    assert.equal(a.lon, -20);
    assert.equal(asked.length, 2);
    answer.lol.ac[0].seen_pos = 5; asked.length = 0;
    const b = await freshestOf(["https://api.adsb.lol/v2/hex/4867e6", "https://api.airplanes.live/v2/hex/4867e6"]);
    assert.equal(b.lon, -15);
    assert.equal(asked.length, 1);
  } finally { globalThis.fetch = realFetch; }
});


// A-Alerts public flight data is the failover when direct ADS-B is rate-limited.
import { fromAAlerts } from "../src/aalerts-fallback.js";
import { fetchADSB } from "../src/engine.js";

test("A-Alerts fallback retains real ADS-B fix age and aircraft classification", () => {
  const at = Date.parse("2026-11-18T12:00:00Z");
  const input = { id: "lifeliner1", hex: "484001", soort: "trauma", naam: "Lifeliner 1",
    callsign: "LIFELN1", registratie: "PH-XYZ", type: "EC35", lat: 52.1, lon: 5.2,
    hoogte_ft: 1000, snelheid_kt: 90, koers: 180, op_grond: false,
    gezien: new Date(at - 2000).toISOString() };
  const ac = fromAAlerts(input, at);
  assert.equal(ac.hex, "484001");
  assert.equal(ac.seen_pos, 2);
  assert.equal(classify(ac).naam, "Lifeliner 1");
  assert.equal(classify(ac).soort, "trauma");
  assert.equal(isAirborne(ac), true);
  assert.equal(fromAAlerts({ ...input, gezien: new Date(at - 65_000).toISOString() }, at), null);
  assert.equal(fromAAlerts({ ...input, lat: null }, at), null);
});

const aaFeed = (seen) => ({
  helikopters: { helikopters: [{ id: "lifeliner1", hex: "484001", soort: "trauma", naam: "Lifeliner 1", callsign: "LIFELN1",
    lat: 52.1, lon: 5.2, hoogte_ft: 1000, snelheid_kt: 110, op_grond: false, gezien: seen }] },
  lucht: { toestellen: [{ id: "lucht-c005e9", hex: "c005e9", soort: "kustwacht", icoon: "kustwacht_dash8",
    naam: "Kustwacht PH-CGE", registratie: "PH-CGE", lat: 53.1, lon: 4.9, hoogte_ft: 2000, snelheid_kt: 180,
    op_grond: false, gezien: seen }] },
});

test("A-Alerts (api.a-alerts.nl) is the main source: no adsb.lol circle request, RN-01 and Max by airframe", async () => {
  const original = globalThis.fetch, calls = [], feed = aaFeed(new Date().toISOString());
  globalThis.fetch = async (url) => {
    const path = String(url); calls.push(path);
    if (path === "https://api.a-alerts.nl/v1/helikopters") return Response.json(feed.helikopters);
    if (path === "https://api.a-alerts.nl/v1/lucht") return Response.json(feed.lucht);
    if (path === "https://api.a-alerts.nl/v1/lucht?bijzonder=1") return Response.json({ toestellen: [] });
    if (path.includes("/v2/hex/44f6a0")) return Response.json({ ac: [{ hex: "44f6a0", r: "RN-01", lat: 51.3, lon: 3.2, seen_pos: 3 }] });
    if (path.includes("/v2/hex/")) return Response.json({ ac: [] });
    throw new Error("Unexpected URL: " + path);
  };
  try {
    const records = await fetchADSB({});
    assert.equal(records._source, "a-alerts");
    assert.deepEqual(records.map((r) => classify(r)?.naam), ["Lifeliner 1", "Kustwacht PH-CGE", "SAR RN-01"]);
    assert.ok(!calls.some((x) => x.includes("/v2/point/")));
    assert.ok(!calls.some((x) => x.includes("workers.dev")));
    assert.ok(calls.some((x) => x.includes("/v2/hex/4867e6")));
  } finally { globalThis.fetch = original; }
});

test("api.a-alerts.nl down or stale: adsb.lol itself, never the old A-Alerts Worker", async () => {
  const original = globalThis.fetch, feed = aaFeed(new Date().toISOString());
  let apiUp = true;
  const calls = [];
  globalThis.fetch = async (url) => {
    const path = String(url); calls.push(path);
    if (path.includes("workers.dev")) throw new Error("workers.dev must not be asked: " + path);
    if (path === "https://api.a-alerts.nl/v1/helikopters") return apiUp ? Response.json(feed.helikopters) : Response.json({ helikopters: [], fout: true, verouderd: true });
    if (path.startsWith("https://api.a-alerts.nl/v1/lucht")) return Response.json(feed.lucht);
    if (path.includes("api.adsb.lol/v2/point/")) return Response.json({ ac: [{ hex: "484002", flight: "LIFELN2", lat: 52, lon: 5, seen_pos: 1 }] });
    if (path.includes("/v2/hex/")) return Response.json({ ac: [] });
    throw new Error("Unexpected URL: " + path);
  };
  try {
    const viaApi = await fetchADSB({});
    assert.equal(viaApi._source, "a-alerts");
    assert.equal(viaApi._root, "https://api.a-alerts.nl");
    apiUp = false; calls.length = 0;
    const viaAdsb = await fetchADSB({});
    assert.equal(viaAdsb._source, "adsb.lol");
    assert.ok(calls.some((x) => x.includes("api.adsb.lol/v2/point/")));
    assert.ok(!calls.some((x) => x.includes("workers.dev")));
  } finally { globalThis.fetch = original; }
});

test("health reports a failed feed rather than declaring the helicopters working", async () => {
  const env = { DB: d1() };
  const res = await worker.fetch(new Request("https://x/health"), env);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.apiOk, true);
  assert.equal(body.ok, false);
  assert.equal(body.feedOk, false);
});

test("A-Alerts down and adsb.lol 401: airplanes.live, then adsb.fi", async () => {
  const original = globalThis.fetch;
  let liveUp = true;
  globalThis.fetch = async (url) => {
    const path = String(url);
    if (path.includes("a-alerts.nl") || path.includes("workers.dev")) return new Response("", { status: 503 });
    if (path.includes("api.adsb.lol/")) return new Response("", { status: 401 });
    if (path.includes("api.airplanes.live/v2/point/")) return liveUp ? Response.json({ ac: [{ hex: "4857b3", flight: "LIFELN3", lat: 50.9, lon: 5.7, seen_pos: 1 }] }) : new Response("", { status: 429 });
    if (path.includes("opendata.adsb.fi/api/v2/lat/")) return Response.json({ aircraft: [{ hex: "4857b3", flight: "LIFELN3", lat: 50.9, lon: 5.7, seen_pos: 2 }] });
    if (path.includes("/hex/")) return Response.json({ ac: [] });
    throw new Error("Unexpected URL: " + path);
  };
  try {
    const a = await fetchADSB({});
    assert.equal(a._source, "airplanes.live");
    assert.equal(classify(a[0]).naam, "Lifeliner 3");
    liveUp = false;
    const b = await fetchADSB({});
    assert.equal(b._source, "adsb.fi");
    assert.equal(classify(b[0]).naam, "Lifeliner 3");
  } finally { globalThis.fetch = original; }
});

test("PH-GOV wordt wereldwijd gevolgd: opgezocht op registratie en buiten Nederland herkend", async () => {
  const original = globalThis.fetch, calls = [];
  globalThis.fetch = async (url) => {
    const path = String(url); calls.push(path);
    if (path === "https://api.a-alerts.nl/v1/helikopters") return Response.json({ helikopters: [] });
    if (path.startsWith("https://api.a-alerts.nl/v1/lucht")) return Response.json({ toestellen: [] });
    if (path.includes("/reg/PH-GOV")) return Response.json({ ac: [{ hex: "484000", r: "PH-GOV", t: "B737", lat: 40.6, lon: -73.8, seen_pos: 4 }] });
    if (path.includes("/hex/") || path.includes("/registration/")) return Response.json({ ac: [] });
    throw new Error("Unexpected URL: " + path);
  };
  try {
    const list = await fetchADSB({});
    const gov = list.find((a) => a.r === "PH-GOV");
    assert.ok(gov);
    const c = classify(gov);
    assert.equal(c.soort, "regering");
    assert.equal(c.naam, "Regeringsvliegtuig PH-GOV");
  } finally { globalThis.fetch = original; }
});

test("Max en PH-GOV komen uit /v1/lucht?bijzonder=1 van A-Alerts; dan geen losse opzoekingen", async () => {
  const original = globalThis.fetch, calls = [], seen = new Date().toISOString();
  globalThis.fetch = async (url) => {
    const path = String(url); calls.push(path);
    if (path === "https://api.a-alerts.nl/v1/helikopters") return Response.json({ helikopters: [] });
    if (path === "https://api.a-alerts.nl/v1/lucht") return Response.json({ toestellen: [] });
    if (path === "https://api.a-alerts.nl/v1/lucht?bijzonder=1") return Response.json({ toestellen: [
      { id: "lucht-4867e6", hex: "4867e6", soort: "bijzonder", icoon: "verstappen", naam: "Max Verstappen", registratie: "PH-UTL",
        lat: 36.08, lon: -115.15, hoogte_ft: 0, snelheid_kt: 0, op_grond: true, gezien: seen },
      { id: "lucht-484000", hex: "484000", soort: "regering", icoon: "phgov", naam: "Regeringsvliegtuig PH-GOV", registratie: "PH-GOV",
        lat: 40.6, lon: -73.8, hoogte_ft: 35000, snelheid_kt: 450, op_grond: false, gezien: seen }] });
    if (path.includes("/hex/44f6a0")) return Response.json({ ac: [] });
    throw new Error("Unexpected URL: " + path);
  };
  try {
    const list = await fetchADSB({});
    const names = list.map((a) => classify(a)).filter(Boolean).map((c) => `${c.soort}:${c.icoon}`);
    assert.deepEqual(names.sort(), ["bijzonder:verstappen", "regering:phgov"]);
    assert.ok(!calls.some((x) => x.includes("/hex/4867e6") || x.includes("/reg/PH-GOV")));
    assert.ok(!calls.some((x) => x.includes("workers.dev/v1/lucht?bijzonder")));
  } finally { globalThis.fetch = original; }
});

test("NAVO AWACS: uit A-Alerts (soort navo, wereldwijd) en via de reserve herkend", async () => {
  const seen = new Date().toISOString();
  const viaAA = fromAAlerts({ id: "lucht-4d03c2", hex: "4d03c2", soort: "navo", icoon: "awacs", naam: "NAVO AWACS LX-N90443",
    registratie: "LX-N90443", lat: 59.9, lon: 21.4, hoogte_ft: 30000, snelheid_kt: 380, op_grond: false, gezien: seen });
  const a = classify(viaAA);
  assert.equal(a.soort, "navo"); assert.equal(a.icoon, "awacs"); assert.equal(a.naam, "NAVO AWACS LX-N90443");
  const b = classify({ hex: "4d03c5", t: "E3TF", r: "LX-N90446", lat: 51.0, lon: 6.0, seen_pos: 2 });
  assert.equal(b.soort, "navo"); assert.equal(b.icoon, "awacs");
});

test("MQ-9 Reaper: uit A-Alerts en via de reserve als Defensie herkend, ook zonder militaire vlag", async () => {
  const viaAA = fromAAlerts({ id: "lucht-480c01", hex: "480c01", soort: "defensie", icoon: "reaper", naam: "MQ-9 Reaper", lat: 53.2, lon: 5.8,
    hoogte_ft: 20000, snelheid_kt: 170, op_grond: false, gezien: new Date().toISOString() });
  assert.equal(classify(viaAA).icoon, "reaper");
  const b = classify({ hex: "480c01", t: "Q9", flight: "NAF61", lat: 53.2, lon: 5.8, seen_pos: 2 });
  assert.equal(b.soort, "defensie"); assert.equal(b.icoon, "reaper"); assert.equal(b.naam, "MQ-9 Reaper");
});

test("Nieuwe toestellen via de reserve: C-17 (SAC), RQ-4D, MMF-tanker, C-390, F-35 uit de 4805-reeks", () => {
  const c = (ac) => { const r = classify({ lat: 52.3, lon: 5.5, seen_pos: 2, ...ac }); return r && `${r.soort}:${r.icoon}:${r.naam}`; };
  assert.equal(c({ hex: "471ef1", t: "C17", r: "08" }), "navo:c17:NAVO C-17 (SAC) 08");
  assert.equal(c({ hex: "4d2401", t: "Q4" }), "navo:rq4:NAVO RQ-4D Phoenix (AGS)");
  assert.equal(c({ hex: "ae1234", t: "Q4" }), null);
  assert.equal(c({ hex: "480b01", t: "A332", r: "T-056", dbFlags: 1 }), "navo:tanker:NAVO MMF-tanker T-056");
  assert.equal(c({ hex: "480c11", t: "C390", r: "G-01" }), "defensie:c390:C-390 G-01");
  assert.equal(c({ hex: "48050b" }), "defensie:f35:F-35 F-012");
  assert.equal(c({ hex: "480c22", t: "GLF6", r: "PH-ABC" }), null); // a civil Gulfstream needs the military flag
  assert.equal(c({ hex: "480c22", t: "GLF6", r: "V-11" }), "defensie:gulfstream:Gulfstream G650 V-11"); // a military registration is enough
  assert.equal(c({ hex: "480c23", r: "Q-17" }), "defensie:vliegtuig:Q-17"); // no type: only checked ranges get a drawing
  assert.equal(c({ hex: "480c22", t: "GLF6", r: "V-11", dbFlags: 1 }), "defensie:gulfstream:Gulfstream G650 V-11");
});

test("ingest writes D1 only when something changes (one state row per poll)", async () => {
  const env = { DB: d1() };
  let writes = 0;
  const prep = env.DB.prepare;
  env.DB.prepare = (sql) => {
    const st = prep(sql);
    const wrap = (x) => ({ ...x, bind: (...a) => wrap(x.bind(...a)), run: async () => { const r = await x.run(); writes += r.meta.changes || 0; return r; } });
    return wrap(st);
  };
  const rec = [{ hex: "484A1B", r: "PH-LLN", flight: "LIFELN4", lat: 52.3, lon: 5.5, alt_baro: 900, gs: 100, track: 90, seen_pos: 0 }];
  await poll(env, rec);
  writes = 0;
  for (let i = 0; i < 4; i++) await poll(env, rec);
  // Same aircraft, still flying: only the state row is written, once per poll (rows changed, as D1 counts them).
  assert.equal(writes, 4);
});

test("first run takes over the old state table (no false takeoff)", async () => {
  const env = { DB: d1() };
  const t = Math.floor(Date.now() / 1000);
  await env.DB.prepare("INSERT INTO state (hex, lat, lon, alt, airborne, seen_at, airborne_since, flight_id) VALUES ('484a1b', 52.3, 5.5, 900, 1, ?, ?, 7)").bind(t - 20, t - 600).run();
  const r = await poll(env, [{ hex: "484A1B", r: "PH-LLN", flight: "LIFELN4", lat: 52.31, lon: 5.51, alt_baro: 900, gs: 100, track: 90, seen_pos: 0 }]);
  assert.deepEqual(r.events, []);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) n FROM flights").get().n, 0);
});

test("Buitenlandse traumaheli: uit A-Alerts (ook buiten de NL-box) en via de reserve alleen in of vlak bij Nederland", async () => {
  const viaAA = fromAAlerts({ id: "lucht-3dd2a1", hex: "3dd2a1", soort: "buitenland", icoon: "trauma_rood", naam: "Christoph 8",
    registratie: "D-HDRC", callsign: "CHX8", lat: 51.62, lon: 7.55, hoogte_ft: 1500, snelheid_kt: 120, op_grond: false,
    gezien: new Date().toISOString() });
  const a = classify(viaAA);
  assert.equal(a.soort, "buitenland"); assert.equal(a.icoon, "trauma_rood"); assert.equal(a.naam, "Christoph 8");
  const c = (ac) => { const r = classify({ seen_pos: 2, ...ac }); return r && `${r.soort}:${r.icoon}:${r.naam}`; };
  assert.equal(c({ hex: "3dd111", flight: "CHX18", r: "D-HXBA", t: "EC35", ownOp: "ADAC Luftrettung", lat: 52.2, lon: 6.9 }),
    "buitenland:trauma_geel:Christoph 18");
  assert.equal(c({ hex: "3dd112", flight: "CHX08", r: "D-HDRC", t: "EC45", ownOp: "DRF Stiftung Luftrettung", lat: 51.9, lon: 6.1 }),
    "buitenland:trauma_rood:Christoph 8");
  assert.equal(c({ hex: "3dd113", r: "D-HDRA", t: "H145", ownOp: "DRF Luftrettung", lat: 51.5, lon: 6.0 }),
    "buitenland:trauma_rood:D-HDRA");
  assert.equal(c({ hex: "39a001", r: "F-GSMU", t: "EC35", lat: 51.3, lon: 3.5 }), "buitenland:trauma_geel:MUG Brugge");
  assert.equal(c({ hex: "3dd115", r: "D-HYAM", t: "H145", lat: 50.9, lon: 6.0 }), "buitenland:trauma_geel:D-HYAM");
  // Further into Germany: not via the reserve (only A-Alerts decides that).
  assert.equal(c({ hex: "3dd111", flight: "CHX18", t: "EC35", lat: 51.4, lon: 7.9 }), null);
  // A German helicopter of another operator is not a trauma helicopter.
  assert.equal(c({ hex: "3dd114", r: "D-HABC", t: "EC35", ownOp: "Bundespolizei", lat: 52.2, lon: 6.9 }), null);
});

test("Buitenland: standaard aan, telt als helikopter en zit in de soorten", async () => {
  const { SOORTEN, STANDAARD_SOORTEN, isHeli } = await import("../src/fleet.js");
  assert.ok(SOORTEN.includes("buitenland"));
  assert.ok(STANDAARD_SOORTEN.includes("buitenland"));
  assert.equal(isHeli({ soort: "buitenland", icoon: "trauma_geel" }), true);
  assert.equal(isHeli({ soort: "defensie", icoon: "trauma_rood" }), true);
});

test("Aangevulde vloot via de reserve: Lifeliner-registraties, Medic 01 PH-HOW, Kustwacht C-GCFK/PH-CGA", () => {
  const c = (ac) => { const r = classify({ seen_pos: 2, lat: 52.3, lon: 5.5, ...ac }); return r && `${r.soort}:${r.naam}`; };
  assert.equal(c({ hex: "484c01", r: "PH-HLP", t: "EC35" }), "trauma:Lifeliner PH-HLP");
  assert.equal(c({ hex: "484c02", r: "PH-HOW", t: "EC35" }), "trauma:Medic 01");
  assert.equal(c({ hex: "c0aaaa", r: "C-GCFK", t: "DH8C" }), "kustwacht:Kustwacht C-GCFK");
  assert.equal(c({ hex: "484c03", r: "PH-CGA", t: "DH8C" }), "kustwacht:Kustwacht PH-CGA");
});
