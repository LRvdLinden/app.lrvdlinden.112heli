// Defence and government aircraft above the Netherlands (map layer "Defensie en overheid"), from the same adsb.lol answer
// as the helicopters. An aircraft is recognised by its airframe (ICAO hex, never changes) and its type; the callsign is
// only a label, so a new callsign on the next flight changes the text and nothing else.

const NL = { zuid: 50.7, noord: 53.7, west: 3.1, oost: 7.3 };
/** Dutch airframes only: the ICAO addresses given out by the Netherlands are 480000–487FFF. */
export const isNederlands = (hex) => { const n = parseInt(String(hex || ""), 16); return n >= 0x480000 && n <= 0x487fff; };

/** ICAO type code → [icon, name]. */
const TYPES = {
  H47: ["chinook", "Chinook"], H64: ["apache", "Apache"], AS32: ["cougar", "Cougar"], AS3B: ["cougar", "Cougar"],
  GLF6: ["gulfstream", "Gulfstream G650"], E390: ["c390", "C-390"], C390: ["c390", "C-390"], EC25: ["caracal", "Caracal"], H225: ["caracal", "Caracal"],
  A332: ["tanker", "A330 MRTT"], A333: ["tanker", "A330 MRTT"],
  Q9: ["reaper", "MQ-9 Reaper"], MQ9: ["reaper", "MQ-9 Reaper"],
  NH90: ["nh90", "NH90"], F35: ["f35", "F-35"], F16: ["f35", "F-16"], C130: ["hercules", "Hercules"], C30J: ["hercules", "Hercules"],
  A400: ["hercules", "A400M"], PC7: ["les", "Pilatus PC-7"], PC21: ["les", "Pilatus PC-21"],
};
/**
 * Netherlands Coastguard by registration (public registers: Scramble order of battle, helis.com). The source does not give
 * the owner of an aircraft, and the coastguard flies under changing callsigns, so the registration is what counts; after the
 * first sighting the airframe (hex) is remembered as well.
 */
const KUSTWACHT = {
  "PH-CGD": "kustwacht_dash8", "PH-CGE": "kustwacht_dash8", "C-FCGE": "kustwacht_dash8", "C-GCFK": "kustwacht_dash8",
  "PH-CGA": "kustwacht_dash8", "PH-CGB": "kustwacht_dash8",
  "PH-NCG": "kustwacht_aw189", "PH-SAR": "kustwacht_aw189", "PH-RSQ": "kustwacht_aw189", "PH-BSR": "kustwacht_aw189",
};
/**
 * 112Heli: airframes whose transponder carries another registration in the database (the Coastguard Dash 8 PH-CGE
 * sends Canadian address c005e9, listed there as C-FCGE).
 */
const KUSTWACHT_HEX = { c005e9: "PH-CGE", "486449": "PH-SAR", "48644b": "PH-NCG" };

/**
 * 112Heli: the Coastguard by registration, airframe address or callsign (NCG01 …), also above the North Sea outside the
 * Dutch box. Returns { soort, icoon, naam, reg } or null.
 */
export function kustwacht(ac) {
  const hex = String(ac.hex || "").trim().toLowerCase();
  const reg = KUSTWACHT_HEX[hex] || String(ac.r || "").trim().toUpperCase();
  const cs = String(ac.flight || "").trim().toUpperCase();
  const type = String(ac.t || "").trim().toUpperCase();
  const isHeli = HELI.has(type) || ac.category === "A7";
  if (KUSTWACHT[reg]) return { soort: "kustwacht", icoon: KUSTWACHT[reg], naam: `Kustwacht ${reg}`, reg };
  if (/^NCG\d{1,3}$/.test(cs)) {
    const icoon = isHeli ? "kustwacht_aw189" : "kustwacht_dash8";
    return { soort: "kustwacht", icoon, naam: reg.startsWith("PH-") ? `Kustwacht ${reg}` : `Kustwacht ${cs}`, reg: reg.startsWith("PH-") ? reg : null };
  }
  return null;
}

/** Koninklijke Marechaussee: two Diamond DA62 MPP patrol aircraft (German registrations, flown via QinetiQ). */
const KMAR = new Set(["D-IAMT", "D-IBMT"]);

/** Readable names for types without a drawing of their own (they get the general helicopter or aircraft drawing). */
const NAMEN = {
  GL5T: "Global 5000", GLF6: "Gulfstream G650", GLF5: "Gulfstream G550", A332: "A330 tanker", A333: "A330", A310: "A310", A343: "A340",
  K35R: "KC-135 tanker", K35E: "KC-135 tanker", C17: "C-17", E3TF: "AWACS", E3CF: "AWACS", P8: "P-8 Poseidon", C295: "C-295", CN35: "CN-235",
  EUFI: "Eurofighter", TOR: "Tornado", F18: "F-18", F15: "F-15", RFAL: "Rafale", HAWK: "Hawk", B350: "King Air", BE20: "King Air", D228: "Dornier 228",
  H60: "Black Hawk", H53: "CH-53", TIGR: "Tiger", EC45: "H145M", H145: "H145M", LYNX: "Lynx", EH10: "Merlin", A149: "AW149", EC25: "Caracal", H225: "Caracal", UH1: "Huey",
};
const JAGERS = new Set(["F35", "F16", "EUFI", "TOR", "F18", "F15", "RFAL"]);
const HELI = new Set(["H47", "H64", "AS32", "AS3B", "NH90", "H60", "EC25", "H225", "EC45", "EC35", "A139", "A189", "LYNX", "MRF1", "TIGR", "H53", "S61", "S92", "A149", "AW10", "EH10", "UH1", "B412", "B06"]);

/**
 * Dutch military registration (letter, dash, number) → [icon, name] when the feed has no type, as in A-Alerts (the type
 * from the feed always wins). Only ranges checked against public fleet lists; anything else (for instance Q-17) gets the
 * general helicopter or aircraft drawing.
 */
export function nlMilTekening(reg) {
  const m = /^([A-Z])-(\d{2,3})$/.exec(String(reg || "")); if (!m) return null;
  const l = m[1], n = Number(m[2]);
  if (l === "D" && ((n >= 472 && n <= 485) || (n >= 601 && n <= 606))) return ["chinook", "Chinook"];
  if (l === "Q" && n >= 31 && n <= 50) return ["apache", "Apache"];
  if (l === "S" && n >= 400 && n <= 459) return ["cougar", "Cougar"];
  if (l === "N") return ["nh90", "NH90"];
  if (l === "L" && n >= 1 && n <= 13) return ["les", "Pilatus PC-7"];
  if (l === "G" && [273, 275, 781, 988].includes(n)) return ["hercules", "Hercules"];
  if (l === "F" && n < 100) return ["f35", "F-35"];
  if (l === "J") return ["f35", "F-16"];
  if (l === "V") return ["gulfstream", "Gulfstream"];
  if (l === "T" && n >= 54 && n <= 63) return ["tanker", "A330 MRTT"];
  return null;
}

/**
 * One adsb.lol aircraft → { soort, icoon, naam } or null. `learned` maps hex → an earlier answer, so an aircraft that
 * was recognised by its operator stays recognised when the database misses a field on a later flight.
 */
export function luchtSoort(ac, learned = new Map()) {
  const reg = String(ac.r || "").trim().toUpperCase();
  const type = String(ac.t || "").trim().toUpperCase();
  const hex = String(ac.hex || "").trim().toLowerCase();
  const owner = `${ac.ownOp || ""} ${ac.desc || ""}`;
  const isHeli = HELI.has(type) || ac.category === "A7";

  if (reg === "PH-GOV") return { soort: "regering", icoon: "phgov", naam: "Regeringsvliegtuig PH-GOV" };
  // NATO AWACS (E-3A, Geilenkirchen, registered in Luxembourg LX-N…, Mode-S 4D03C0–4D03CF), as in A-Alerts.
  if (["E3TF", "E3CF", "E3A", "E3"].includes(type) || /^4d03c[0-9a-f]$/.test(hex) || reg.startsWith("LX-N")) {
    return { soort: "navo", icoon: "awacs", naam: `NAVO AWACS ${reg}`.trim() };
  }
  const n = /^[0-9a-f]{6}$/.test(hex) ? parseInt(hex, 16) : -1;
  // NATO Strategic Airlift Capability: the C-17s of Pápa (Hungarian Mode-S block 470000–477FFF).
  if (type === "C17" && n >= 0x470000 && n <= 0x477fff) return { soort: "navo", icoon: "c17", naam: `NAVO C-17 (SAC) ${reg}`.trim() };
  // NATO Alliance Ground Surveillance: RQ-4D Phoenix from Sigonella (not the American Global Hawks, A00000–AFFFFF).
  if (["Q4", "RQ4", "GLHK"].includes(type) && !(n >= 0xa00000 && n <= 0xafffff)) {
    return { soort: "navo", icoon: "rq4", naam: `NAVO RQ-4D Phoenix (AGS) ${reg}`.trim() };
  }
  if (KUSTWACHT[reg]) return { soort: "kustwacht", icoon: KUSTWACHT[reg], naam: `Kustwacht ${reg}` };
  if (reg.startsWith("PH-") && /KUSTWACHT|COAST\s?GUARD/i.test(owner)) {
    return { soort: "kustwacht", icoon: isHeli ? "kustwacht_aw189" : "kustwacht_dash8", naam: `Kustwacht ${reg}` };
  }
  if (KMAR.has(reg) || /MARECHAUSSEE/i.test(owner)) return { soort: "kmar", icoon: "kmar", naam: `Marechaussee ${reg}`.trim() };
  // Defence: only Dutch military aircraft; foreign ones flying over are left out.
  // The MQ-9 Reaper (drone, Leeuwarden) counts as defence even without the military flag in the database, as in A-Alerts.
  const fl = String(ac.flight || "").trim().toUpperCase();
  // Dutch F-35s: Mode-S block 480501 and on, registration number = hex − 0x480500 + 1 (F-002 = 480501), as in A-Alerts.
  if (/^4805[0-9a-f]{2}$/.test(hex)) {
    const nr = parseInt(hex, 16) - 0x480500;
    if (nr >= 1 && nr <= 0x5f) return { soort: "defensie", icoon: "f35", naam: `F-35 F-${String(nr + 1).padStart(3, "0")}` };
  }
  // The C-390 also counts as defence without the military flag (no civil ones in NL); Gulfstreams, A330s and H225s need it.
  const milReg = /^[A-Z]-\d{2,3}$/.test(reg);
  if ((Number(ac.dbFlags) & 1 || /^NAF\d/.test(fl) || milReg || ["reaper", "c390"].includes(TYPES[type]?.[0])) && isNederlands(hex)) {
    // A drawing per known type; without a type the checked registration ranges; a fighter gets the fighter drawing;
    // anything else the general helicopter or aircraft.
    const [icoon, typeNaam] = TYPES[type] || (type === "" ? nlMilTekening(reg) : null) || [JAGERS.has(type) ? "f35" : isHeli ? "heli" : "vliegtuig", NAMEN[type] || type];
    // Without a type or registration the callsign is all there is: show that instead of guessing what it is.
    const naam = `${typeNaam} ${reg}`.trim() || String(ac.flight || "").trim() || "Militair toestel";
    // The A330 MRTT tankers of the NATO Multinational MRTT Fleet are registered in the Netherlands (T-0xx).
    if (icoon === "tanker") return { soort: "navo", icoon: "tanker", naam: `NAVO MMF-tanker ${reg}`.trim() };
    return { soort: "defensie", icoon, naam };
  }
  return hex && learned.has(hex) ? learned.get(hex) : null;
}

/** The layer: every defence or government aircraft above the Netherlands, id fixed per airframe. */
export function luchtLijst(list, now = Date.now(), overslaan = new Set(), learned = new Map()) {
  const out = new Map();
  for (const ac of Array.isArray(list) ? list : []) {
    const hex = String(ac.hex || "").trim().toLowerCase();
    if (!hex || overslaan.has(hex) || typeof ac.lat !== "number" || typeof ac.lon !== "number") continue;
    if (ac.lat < NL.zuid || ac.lat > NL.noord || ac.lon < NL.west || ac.lon > NL.oost) continue;
    const s = luchtSoort(ac, learned);
    if (!s) continue;
    const seen = Number(ac.seen_pos ?? ac.seen ?? 0);
    out.set(hex, {
      id: `lucht-${hex}`, ...s, callsign: String(ac.flight || "").trim() || null, registratie: ac.r || null, type: ac.t || null, hex,
      lat: ac.lat, lon: ac.lon,
      koers: typeof ac.track === "number" ? Math.round(ac.track) : (typeof ac.true_heading === "number" ? Math.round(ac.true_heading) : null),
      hoogte_ft: typeof ac.alt_baro === "number" ? Math.round(ac.alt_baro) : null,
      op_grond: ac.alt_baro === "ground",
      snelheid_kt: typeof ac.gs === "number" ? Math.round(ac.gs) : null,
      gezien: new Date(now - seen * 1000).toISOString(),
    });
  }
  return [...out.values()].sort((a, b) => a.naam.localeCompare(b.naam));
}

/** Airframes recognised by operator or registration, remembered for flights where the database says less. */
export async function luchtGeleerd(env) {
  const map = new Map();
  if (!env?.DB) return map;
  try {
    const { results } = await env.DB.prepare("SELECT key, value FROM kv WHERE key >= 'lucht_hex:' AND key < 'lucht_hex;'").all();
    for (const r of results) { try { map.set(r.key.slice(10), JSON.parse(r.value)); } catch {} }
  } catch (e) { console.warn("[lucht] geleerd", e.message || e); }
  return map;
}
export async function luchtLeer(env, lijst, learned) {
  if (!env?.DB) return;
  for (const t of lijst) {
    if (t.soort === "defensie" || learned.has(t.hex)) continue; // defence is flagged in the database on every flight
    try {
      await env.DB.prepare("INSERT OR REPLACE INTO kv (key, value, at) VALUES (?, ?, ?)")
        .bind(`lucht_hex:${t.hex}`, JSON.stringify({ soort: t.soort, icoon: t.icoon, naam: t.naam }), Date.now()).run();
    } catch (e) { console.warn("[lucht] leer", e.message || e); }
  }
}
