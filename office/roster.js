/* Who is in the office: office/roster.json (generated from team/teams.json by `pipeline.mjs roster sync`),
   or the copy built into the page when that cannot be read or would not draw. */
const HEX = /^#[0-9a-f]{6}$/i;
const MODEL = /^mini_(male|female)_[a-f]$/;
const KEY = /^[a-z][a-z0-9-]{0,30}$/;
const pair = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const need = (ok, what) => { if (!ok) throw new Error(`roster: ${what}`); };

export function checkRoster(r) {
  need(r && typeof r.teams === 'object' && typeof r.buildings === 'object' && Array.isArray(r.cast) && r.cast.length, 'wrong shape');
  for (const [id, b] of Object.entries(r.buildings)) {
    need(KEY.test(id) && typeof b.label === 'string' && pair(b.at) && pair(b.size) && b.size.every((n) => n >= 6 && n <= 60), `building ${id}`);
    need((b.kind === undefined || KEY.test(b.kind)) && (b.open === undefined || typeof b.open === 'boolean'), `building ${id} kind`);
    /* One door a side: a wall has one gap. */
    const doors = b.doors ?? [];
    need(Array.isArray(doors) && doors.every((d) => /^[nsew]$/.test(d?.side) && Number.isFinite(d.at)) && new Set(doors.map((d) => d.side)).size === doors.length, `building ${id} doors`);
    need(Object.entries(b.spots ?? {}).every(([k, n]) => KEY.test(k) && Number.isInteger(n) && n >= 0 && n <= 30), `building ${id} spots`);
  }
  /* The office interior is laid out in world coordinates, so that building cannot move or change size. */
  need(r.buildings.office && String(r.buildings.office.at) === '0,0' && String(r.buildings.office.size) === '28,20', 'office building');
  for (const [id, t] of Object.entries(r.teams)) {
    need(KEY.test(id) && typeof t.label === 'string' && HEX.test(t.color) && pair(t.at) && Object.hasOwn(r.buildings, t.building), `team ${id}`);
  }
  const ids = new Set();
  for (const a of r.cast) {
    need(typeof a.id === 'string' && KEY.test(a.id) && !ids.has(a.id), `agent id ${a.id}`);
    ids.add(a.id);
    need(typeof a.name === 'string' && a.name && typeof a.role === 'string' && Object.hasOwn(r.teams, a.team) && MODEL.test(a.body) && MODEL.test(a.head), `agent ${a.id}`);
  }
  /* The orchestrator has the desk by the wall screen and the head of the meeting table. */
  need(r.cast.some((a) => a.roams), 'nobody roams');
  return r;
}

export async function loadRoster(builtIn, fetcher = (...a) => fetch(...a)) {
  try {
    const res = await fetcher('roster.json', { cache: 'no-cache', signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { roster: checkRoster(await res.json()), source: 'roster.json' };
  } catch (err) {
    console.warn(`Using the built-in roster: ${err.message}`);
    return { roster: builtIn, source: 'built-in' };
  }
}
