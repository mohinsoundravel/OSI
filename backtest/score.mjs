#!/usr/bin/env node
/**
 * Offline alert scorecard: replays recorded fixtures through the poller's CURRENT fetch
 * parsers and rules (fetchDistrictRain, fetchRiverDischarge, fetchCyclones, evaluate),
 * with no network.
 *
 *   node backtest/score.mjs [--fixtures <dir>] [--out <file>] [--write]
 *
 * Exit code 1 when any metric is worse than the committed backtest/scorecard.json;
 * --write accepts the new numbers as that baseline.
 *
 * scorecard.json:
 * {
 *   "events": { "<id>": {
 *       "kind": "event" | "noise",
 *       "caught": bool | null,     // null: nothing observed to score against (and always for noise)
 *       "leadHours": number|null,  // first correct warning to landfall, else to 00:00 IST of the
 *                                  // first very-heavy day; negative = sent after it began
 *       "districtDays": n,         // district-days with an observation
 *       "veryHeavy": { "observed": n, "warned": n, "missed": n, "medianLeadDays": n|null },
 *       "alerts": n,               // rain district-day alerts for days inside the window
 *       "falseAlerts": n,          // of those, nothing heavy within a day of the alerted date
 *       "cycloneAlerts": n,
 *       "riverAlerts": n,          // GloFAS replayed as a perfect forecast: tests thresholds only
 *       "coverage": 0..1,          // share of district-days with forecasts at all three leads
 *       "gaps": n                  // cyclone advisories the recorder could not fetch
 *   } },
 *   "overall": { "eventsCaught": n, "eventsScored": n, "misses": [id], "medianLeadHours": n|null,
 *                "veryHeavyObserved": n, "veryHeavyWarned": n,
 *                "falseAlertsPer100DistrictDays": n|null },  // noise windows only
 *   "unrecorded": [id]             // events with no fixture, so not measured at all
 * }
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchDistrictRain, fetchRiverDischarge, IMD_RAIN } from '../poller/sources/openmeteo.mjs';
import { fetchCyclones } from '../poller/sources/cyclones.mjs';
import { evaluate, SEVERITY_RANK } from '../poller/rules.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASELINE = path.join(HERE, 'scorecard.json');

export const EVENTS = [
  { id: 'fengal', kind: 'event', from: '2024-11-26', to: '2024-12-03', landfall: '2024-11-30T12:00:00Z' },
  { id: 'south-tn', kind: 'event', from: '2024-12-10', to: '2024-12-15' },
  { id: 'chennai-oct', kind: 'event', from: '2024-10-13', to: '2024-10-18' },
  { id: 'routine', kind: 'noise', from: '2024-11-01', to: '2024-11-20' }
];

/* The repo's config, never the private one: fixtures and scorecards are public. */
export async function loadContext() {
  const config = JSON.parse(await readFile(path.join(HERE, '../config/monitor.json'), 'utf8'));
  const districts = JSON.parse(await readFile(path.join(HERE, '../poller/data/districts.json'), 'utf8')).districts
    .filter((d) => ['Tamil Nadu', 'Puducherry'].includes(d.state) && Number.isFinite(d.lat));
  return { config, districts };
}

const DAY = 86400000;
export const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
export const daysBetween = (a, b) => { const out = []; for (let d = a; d <= b; d = addDays(d, 1)) out.push(d); return out; };
const dayGap = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / DAY);
/* A 00 UTC ECMWF run is usable from about 08 UTC (13:30 IST). */
const issueTime = (date) => Date.parse(`${date}T08:00:00Z`);
const istMidnight = (date) => Date.parse(`${date}T00:00:00+05:30`);
const median = (values) => {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
};
const round = (v, d = 1) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);
const http = (answer) => ({ getJson: async (url) => ({ json: answer(url) }) });

/** Runs the rules as the poller would on each issue day, returning each alert the first time it fires. */
async function replay(ev, fx, { config, districts }) {
  const floor = SEVERITY_RANK[config.notify?.minSeverity ?? 'medium'];
  const seen = new Map();
  const send = (data, now) => {
    for (const a of evaluate({ config, data, now })) {
      if (SEVERITY_RANK[a.severity] >= floor && !seen.has(a.key)) seen.set(a.key, { ...a, at: now });
    }
  };

  const dates = fx.rain?.dates || [];
  const points = districts.filter((d) => fx.rain?.districts[d.name]);
  for (const issue of daysBetween(addDays(ev.from, -2), ev.to)) {
    const data = {};
    const window = [-1, 0, 1, 2].map((k) => addDays(issue, k));
    if (points.length) {
      data.rain = await fetchDistrictRain({
        http: http(() => points.map((d) => ({ daily: {
          time: window,
          precipitation_sum: window.map((day, k) => (k ? fx.rain.districts[d.name].fc[dates.indexOf(day)]?.[k - 1] ?? null : null))
        } }))),
        districts: points, now: issueTime(issue)
      });
    }
    const rivers = (config.flood?.points || []).filter((p) => fx.rivers?.points[p.id]);
    if (rivers.length) {
      const days = daysBetween(addDays(issue, -7), addDays(issue, 6));
      data.rivers = await fetchRiverDischarge({
        http: http(() => rivers.map((p) => ({ daily: {
          time: days,
          river_discharge: days.map((day) => fx.rivers.points[p.id][fx.rivers.dates.indexOf(day)] ?? null)
        } }))),
        points: rivers, today: issue
      });
    }
    send(data, issueTime(issue));
  }

  /* Advisories of all storms in time order, each as the live GDACS list and geometry would read then. */
  const advisories = (fx.cyclones || []).flatMap((s) => s.advisories).sort((a, b) => a.at.localeCompare(b.at));
  for (const adv of advisories) {
    const stamp = adv.at.replace(/Z$/, '');
    const feature = { ...adv.feature, properties: { ...adv.feature.properties, iscurrent: 'true', todate: stamp, datemodified: stamp } };
    const now = Date.parse(adv.at);
    const { storms } = await fetchCyclones({ http: http((url) => (url.includes('geteventlist') ? { features: [feature] } : adv.geo)), now });
    const gdacs = storms.map((c) => ({ id: `TC-${c.eventId}`, type: 'Tropical cyclone', alertLevel: c.alertLevel, name: c.name, lat: c.lat, lng: c.lng }));
    send({ cyclones: storms, gdacs }, now);
  }
  return [...seen.values()];
}

export async function scoreEvent(ev, fx, context) {
  const alerts = await replay(ev, fx, context);
  const dates = fx.rain?.dates || [];
  const window = daysBetween(ev.from, ev.to);
  const obs = (name, date) => fx.rain.districts[name]?.obs[dates.indexOf(date)];

  const rain = alerts.filter((a) => a.rule === 'rain_imd_category').map((a) => {
    const [, id, , date] = a.key.split(':');
    return { id, date, at: a.at, issued: new Date(a.at).toISOString().slice(0, 10) };
  });
  const slug = (name) => name.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '');

  let districtDays = 0;
  let covered = 0;
  const veryHeavy = [];
  const falseKeys = new Set();
  const alertKeys = new Set();
  const correct = [];
  for (const d of context.districts) {
    const rec = fx.rain?.districts[d.name];
    if (!rec) continue;
    const mine = rain.filter((a) => a.id === slug(d.name));
    for (const day of window) {
      const seen = obs(d.name, day);
      if (!Number.isFinite(seen)) continue;
      districtDays++;
      if (rec.fc[dates.indexOf(day)]?.slice(0, 3).every(Number.isFinite)) covered++;
      if (seen < IMD_RAIN.veryHeavy) continue;
      /* One day of slack: the alert names only the wettest of the three days it looked at. */
      const hits = mine.filter((a) => Math.abs(dayGap(a.date, day)) <= 1 && a.issued <= day);
      veryHeavy.push({ date: day, leadDays: hits.length ? Math.max(...hits.map((a) => dayGap(day, a.issued))) : null });
      correct.push(...hits.map((a) => a.at));
    }
    for (const a of mine) {
      if (a.date < ev.from || a.date > ev.to) continue;
      const near = [-1, 0, 1].map((k) => obs(d.name, addDays(a.date, k))).filter(Number.isFinite);
      if (!near.length) continue;
      alertKeys.add(`${a.id}:${a.date}`);
      if (near.every((v) => v < IMD_RAIN.heavy)) falseKeys.add(`${a.id}:${a.date}`);
    }
  }

  const cyclone = alerts.filter((a) => a.kind === 'cyclone');
  const landfall = ev.landfall ? Date.parse(ev.landfall) : null;
  const onset = landfall ?? (veryHeavy.length ? istMidnight(veryHeavy.map((v) => v.date).sort()[0]) : null);
  const warnings = [...correct, ...(ev.kind === 'event' && fx.cyclones ? cyclone.map((a) => a.at) : [])]
    .filter((at) => landfall === null || at < landfall);
  const first = warnings.length ? Math.min(...warnings) : null;
  const scorable = ev.kind === 'event' && onset !== null;
  const warned = veryHeavy.filter((v) => v.leadDays !== null);
  return {
    kind: ev.kind,
    caught: scorable ? first !== null : null,
    leadHours: scorable && first !== null ? round((onset - first) / 3600000) : null,
    districtDays,
    veryHeavy: { observed: veryHeavy.length, warned: warned.length, missed: veryHeavy.length - warned.length, medianLeadDays: median(warned.map((v) => v.leadDays)) },
    alerts: alertKeys.size,
    falseAlerts: falseKeys.size,
    cycloneAlerts: cyclone.length,
    riverAlerts: alerts.filter((a) => a.rule === 'river_discharge').length,
    coverage: districtDays ? round(covered / districtDays, 2) : 0,
    gaps: (fx.cyclones || []).reduce((n, s) => n + (s.gaps || 0), 0)
  };
}

export async function score(fixtures, context) {
  const events = {};
  for (const ev of EVENTS) {
    if (fixtures[ev.id]) events[ev.id] = await scoreEvent(ev, fixtures[ev.id], context);
  }
  const all = Object.entries(events);
  const scored = all.filter(([, e]) => e.caught !== null);
  const noise = all.filter(([, e]) => e.kind === 'noise').map(([, e]) => e);
  const sum = (list, pick) => list.reduce((n, e) => n + pick(e), 0);
  const noiseDays = sum(noise, (e) => e.districtDays);
  return {
    events,
    overall: {
      eventsCaught: scored.filter(([, e]) => e.caught).length,
      eventsScored: scored.length,
      misses: scored.filter(([, e]) => !e.caught).map(([id]) => id),
      medianLeadHours: median(scored.map(([, e]) => e.leadHours).filter((h) => h !== null)),
      veryHeavyObserved: sum(all.map(([, e]) => e), (e) => e.veryHeavy.observed),
      veryHeavyWarned: sum(all.map(([, e]) => e), (e) => e.veryHeavy.warned),
      falseAlertsPer100DistrictDays: noiseDays ? round((100 * sum(noise, (e) => e.falseAlerts)) / noiseDays, 2) : null
    },
    unrecorded: EVENTS.filter((e) => !fixtures[e.id]).map((e) => e.id)
  };
}

/** What got worse than the baseline, one line each. Events the baseline never measured are ignored. */
export function regressions(baseline, current) {
  const out = [];
  for (const [id, was] of Object.entries(baseline.events || {})) {
    const now = current.events[id];
    if (!now) { out.push(`${id}: no longer measured`); continue; }
    if (was.caught && !now.caught) out.push(`${id}: no longer caught`);
    else if (was.leadHours !== null && now.leadHours < was.leadHours) out.push(`${id}: first warning lead ${was.leadHours} h -> ${now.leadHours} h`);
    if (now.veryHeavy.warned < was.veryHeavy.warned) out.push(`${id}: very heavy district-days warned ${was.veryHeavy.warned} -> ${now.veryHeavy.warned}`);
    if (now.falseAlerts > was.falseAlerts) out.push(`${id}: false alerts ${was.falseAlerts} -> ${now.falseAlerts}`);
    if (now.cycloneAlerts < was.cycloneAlerts && was.kind === 'event') out.push(`${id}: cyclone alerts ${was.cycloneAlerts} -> ${now.cycloneAlerts}`);
  }
  return out;
}

export async function loadFixtures(dir) {
  const fixtures = {};
  for (const ev of EVENTS) {
    try {
      fixtures[ev.id] = JSON.parse(await readFile(path.join(dir, `${ev.id}.json`), 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return fixtures;
}

async function main(argv) {
  const flag = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);
  const card = await score(await loadFixtures(flag('fixtures') || path.join(HERE, 'fixtures')), await loadContext());
  const text = `${JSON.stringify(card, null, 2)}\n`;
  if (flag('out')) await writeFile(flag('out'), text);
  console.log(text);
  const worse = regressions(JSON.parse(await readFile(BASELINE, 'utf8').catch(() => '{}')), card);
  if (argv.includes('--write')) await writeFile(BASELINE, text);
  else if (worse.length) {
    console.error(`SCORECARD DROP\n${worse.join('\n')}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
