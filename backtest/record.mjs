#!/usr/bin/env node
/**
 * Records the history the scorecard replays, on a machine with open internet (the Backtest
 * workflow). Writes one compact fixture per event: node backtest/record.mjs <dir> [event ...]
 *
 * Rain:    ECMWF IFS 00 UTC single runs at each district's reference point (the model and
 *          point the poller uses), for leads of 0 to 2 days; observed rain is ERA5 at the
 *          wettest of five points around it.
 * Rivers:  GloFAS daily flow (no archived forecasts exist).
 * Cyclone: every GDACS advisory for storms in the window, cut to what the parser reads.
 *
 * An event that cannot be recorded completely is not written, so an older complete fixture survives.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NIO } from '../poller/sources/cyclones.mjs';
import { EVENTS, loadContext, addDays, daysBetween } from './score.mjs';

const GDACS = 'https://www.gdacs.org/gdacsapi/api';
/* ~28 km steps. */
const OFFSETS = [[0, 0], [0.25, 0], [-0.25, 0], [0, 0.25], [0, -0.25]];
const DAY = 86400000;
const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r3 = (v) => Math.round(v * 1000) / 1000;
const asArray = (j) => (Array.isArray(j) ? j : [j]);
const coords = (pts) => `latitude=${pts.map((p) => p.lat).join(',')}&longitude=${pts.map((p) => p.lng).join(',')}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url) {
  for (let attempt = 1; ; attempt++) {
    let why;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'OSI-Monitor/1.0 (backtest)' }, signal: AbortSignal.timeout(90000) });
      if (res.ok) return await res.json();
      why = `HTTP ${res.status}`;
      if (res.status !== 429 && res.status < 500) attempt = Infinity;
    } catch (err) { why = err.message; }
    if (attempt >= 5) throw new Error(`${why} for ${url.slice(0, 140)}`);
    console.log(`retry after ${why}: ${url.slice(0, 90)}`);
    await sleep((why === 'HTTP 429' ? 60000 : 10000) * attempt);
  }
}

function perPoint(json, n, what) {
  const list = asArray(json);
  if (list.length !== n) throw new Error(`${what} returned ${list.length} results for ${n} points`);
  return list;
}

async function rain(ev, districts, get) {
  /* Two days past the window, so the last issue day still sees its whole three-day forecast. */
  const dates = daysBetween(ev.from, addDays(ev.to, 2));
  const samples = districts.flatMap((d) => OFFSETS.map(([y, x]) => ({ lat: Math.round((d.lat + y) * 100) / 100, lng: Math.round((d.lng + x) * 100) / 100 })));
  const era = perPoint(await get(`https://archive-api.open-meteo.com/v1/archive?${coords(samples)}&daily=precipitation_sum&start_date=${dates[0]}&end_date=${dates.at(-1)}&timezone=Asia%2FKolkata`), samples.length, 'ERA5');
  const out = {};
  districts.forEach((d, i) => {
    const five = era.slice(i * OFFSETS.length, (i + 1) * OFFSETS.length);
    out[d.name] = {
      fc: dates.map(() => [null, null, null]),
      obs: dates.map((day) => {
        const values = five.map((p) => p.daily.precipitation_sum[p.daily.time.indexOf(day)]).filter(Number.isFinite);
        return values.length ? r1(Math.max(...values)) : null;
      })
    };
  });
  for (const issue of daysBetween(addDays(ev.from, -2), ev.to)) {
    const run = perPoint(await get(`https://single-runs-api.open-meteo.com/v1/forecast?${coords(districts)}&hourly=precipitation&models=ecmwf_ifs&run=${issue}T00:00&forecast_days=4`), districts.length, `ECMWF run ${issue}`);
    districts.forEach((d, i) => {
      const sums = {};
      run[i].hourly.time.forEach((t, k) => {
        const mm = run[i].hourly.precipitation[k];
        const day = new Date(Date.parse(`${t}Z`) + 5.5 * 3600000).toISOString().slice(0, 10);
        if (Number.isFinite(mm)) sums[day] = (sums[day] || 0) + mm;
      });
      for (let lead = 0; lead <= 2; lead++) {
        const at = dates.indexOf(addDays(issue, lead));
        if (at < 0) continue;
        const mm = r1(sums[dates[at]]);
        if (mm === null) throw new Error(`ECMWF run ${issue} has no rain for ${dates[at]}`);
        out[d.name].fc[at][lead] = mm;
      }
    });
  }
  return { dates, districts: out };
}

async function rivers(ev, points, get) {
  const dates = daysBetween(addDays(ev.from, -9), addDays(ev.to, 6));
  const json = perPoint(await get(`https://flood-api.open-meteo.com/v1/flood?${coords(points)}&daily=river_discharge&start_date=${dates[0]}&end_date=${dates.at(-1)}`), points.length, 'GloFAS');
  return { dates, points: Object.fromEntries(points.map((p, i) => [p.id, dates.map((day) => r1(json[i].daily.river_discharge[json[i].daily.time.indexOf(day)]))])) };
}

/** Only what parseCycloneGeometry reads: track point centres and the ends of each line segment. */
function trimGeometry(geo) {
  return { features: (geo?.features || []).flatMap((f) => {
    const p = f.properties || {};
    const g = f.geometry || {};
    const cls = String(p.Class || '');
    if (cls.startsWith('Point_Polygon_Point') && g.type === 'Polygon') {
      const ring = g.coordinates?.[0]?.slice(0, -1) || [];
      if (!ring.length) return [];
      const c = [0, 1].map((i) => r3(ring.reduce((s, x) => s + x[i], 0) / ring.length));
      return [{ properties: { Class: cls, key: p.key }, geometry: { type: 'Polygon', coordinates: [[c, c]] } }];
    }
    if (cls.startsWith('Line_Line') && g.type === 'LineString' && g.coordinates?.length >= 2) {
      return [{ properties: { Class: cls, polygonlabel: p.polygonlabel, forecast: p.forecast }, geometry: { type: 'LineString', coordinates: [g.coordinates[0], g.coordinates.at(-1)].map((c) => c.map(r3)) } }];
    }
    return [];
  }) };
}

async function cyclones(ev, get, pause) {
  const list = await get(`${GDACS}/events/geteventlist/SEARCH?eventlist=TC&fromdate=${addDays(ev.from, -7)}&todate=${addDays(ev.to, 2)}&alertlevel=Green;Orange;Red&pageSize=50`);
  const storms = (list?.features || []).filter((f) => {
    const [lng, lat] = f.geometry?.coordinates || [];
    return f.properties?.eventtype === 'TC' && lat >= NIO.minLat && lat <= NIO.maxLat && lng >= NIO.minLng && lng <= NIO.maxLng;
  });
  const out = [];
  for (const f of storms) {
    const { eventid, eventname, episodeid, fromdate } = f.properties;
    const advisories = [];
    let gaps = 0;
    for (let ep = 1; ep <= Number(episodeid); ep++) {
      await pause();
      const query = `eventtype=TC&eventid=${eventid}&episodeid=${ep}`;
      try {
        const p = (await get(`${GDACS}/events/getepisodedata?${query}`))?.properties || {};
        const geo = await get(`${GDACS}/polygons/getgeometry?${query}`);
        /* The advisory time is the storm's current position in this episode. */
        const centroid = (geo?.features || []).find((x) => x.properties?.Class === 'Point_Centroid')?.properties || {};
        const at = new Date(centroid.polygondate ? `${centroid.polygondate}Z` : Date.parse(`${fromdate}Z`) + (ep - 1) * 6 * 3600000).toISOString();
        const where = (geo?.features || []).find((x) => x.properties?.Class === 'Point_Centroid')?.geometry?.coordinates || f.geometry.coordinates;
        advisories.push({
          at,
          feature: {
            geometry: { coordinates: where },
            properties: { eventtype: 'TC', eventid, episodeid: ep, eventname, alertlevel: p.alertlevel, severitydata: p.severitydata, source: p.source }
          },
          geo: trimGeometry(geo)
        });
      } catch (err) {
        gaps++;
        console.log(`${eventname} episode ${ep}: ${err.message}`);
      }
    }
    if (gaps > advisories.length / 4) throw new Error(`${eventname}: ${gaps} of ${gaps + advisories.length} advisories missing`);
    out.push({ eventId: eventid, name: eventname, gaps, advisories });
  }
  return out;
}

export async function record(ev, { config, districts }, { get = fetchJson, gapMs = 15000 } = {}) {
  /* Open-Meteo counts every location as a call, so requests are spaced out. */
  const paced = async (url) => { await sleep(url.includes('open-meteo') ? gapMs : 0); return get(url); };
  return {
    id: ev.id, from: ev.from, to: ev.to, recordedAt: new Date().toISOString(),
    rain: await rain(ev, districts, paced),
    rivers: config.flood?.points?.length ? await rivers(ev, config.flood.points, paced) : undefined,
    cyclones: await cyclones(ev, get, () => sleep(Math.min(gapMs, 500)))
  };
}

async function main([dir, ...only]) {
  if (!dir) throw new Error('usage: node backtest/record.mjs <dir> [event ...]');
  await mkdir(dir, { recursive: true });
  const context = await loadContext();
  for (const ev of EVENTS.filter((e) => !only.length || only.includes(e.id))) {
    try {
      const text = JSON.stringify(await record(ev, context));
      await writeFile(path.join(dir, `${ev.id}.json`), `${text}\n`);
      console.log(`${ev.id}: recorded, ${text.length} bytes`);
    } catch (err) {
      process.exitCode = 1;
      console.error(`${ev.id}: NOT recorded: ${err.message}`);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
