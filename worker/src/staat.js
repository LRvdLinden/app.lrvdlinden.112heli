// The live state of every followed aircraft, kept in ONE kv row ("staat") instead of a row per aircraft.
// The ingest reads it once per run, keeps it in memory across its polls and writes it once per poll: one D1 write
// instead of a write per aircraft per poll (the free plan allows 100,000 rows written a day).
// A row has the same fields as the old state table: lat, lon, alt, gs, track, airborne, seen_at, airborne_since,
// landed_at, flight_id, plus max_alt of the current flight. Times in seconds.
const KEY = "staat";
const KEEP_S = 14 * 86400;

export async function loadStaat(env) {
  const row = await env.DB.prepare("SELECT value, at FROM kv WHERE key = ?").bind(KEY).first();
  let data = null;
  try { data = row?.value ? JSON.parse(row.value) : null; } catch { data = null; }
  const map = new Map(Object.entries(data?.toestellen || {}));
  // First run after the switch: take over the old state table once, so aircraft already in the air do not count as
  // "just took off" (no false pushes, no double flights).
  if (!row) {
    const old = (await env.DB.prepare("SELECT * FROM state").all().catch(() => ({ results: [] }))).results || [];
    for (const r of old) {
      const { hex, pos_at, ...rest } = r;
      map.set(hex, { ...rest, max_alt: null });
    }
  }
  return { map, last: data?.last ?? null, at: row?.at ?? null };
}

/** Writes the state (1 row written). Aircraft not seen for 14 days drop out. */
export async function saveStaat(env, staat, last, t) {
  const toestellen = {};
  for (const [hex, s] of staat.map) if (s && t - (s.seen_at || 0) <= KEEP_S) toestellen[hex] = s;
  staat.last = last;
  await env.DB.prepare("INSERT INTO kv (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at")
    .bind(KEY, JSON.stringify({ toestellen, last }), t).run();
}

/** All known aircraft (metadata) by hex, read once per run. */
export async function loadAircraft(env) {
  const rows = (await env.DB.prepare("SELECT * FROM aircraft").all()).results || [];
  return new Map(rows.map((r) => [r.hex, r]));
}

/** Aircraft rows joined with their state, like the old "aircraft LEFT JOIN state" (only those with a state). */
export function joinState(aircraft, staat) {
  const out = [];
  for (const [hex, s] of staat.map) {
    const a = aircraft.get(hex);
    if (a) out.push({ ...a, ...s, hex });
  }
  return out;
}
