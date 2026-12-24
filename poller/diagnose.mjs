#!/usr/bin/env node
/**
 * Fetches every upstream source once from the GitHub runner and prints the HTTP status,
 * the headers that matter (content type, caching, CORS) and the start of the body, so a
 * format or endpoint change can be diagnosed without Actions logs (the workflow pushes
 * this output to the "diagnostics" branch). Read-only: writes nothing, sends nothing.
 * The maintenance agent probes a failing source through the same list (probeTargets).
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { newsQueryUrls } from './lib/news-core.mjs';
import { FIRE_FILES } from './sources/fires.mjs';
import { RESERVOIR_URL } from './sources/reservoirs.mjs';

/** Upstream endpoints per poller source name (the keys of latest.json health). */
export function probeTargets(config, now = Date.now()) {
  const point = config.flood?.points?.[0] || { lat: 10.8, lng: 78.3 };
  const day = (offset) => new Date(now + offset * 864e5).toISOString().slice(0, 10);
  return [
    ...(config.sachet?.feeds || []).map((url) => ({ source: 'sachet', label: 'SACHET RSS', url })),
    { source: 'rain', label: 'Open-Meteo forecast (rain, heat)', url: `https://api.open-meteo.com/v1/forecast?latitude=${point.lat}&longitude=${point.lng}&daily=precipitation_sum,temperature_2m_max&forecast_days=3&timezone=Asia%2FKolkata&models=ecmwf_ifs` },
    { source: 'heat', label: 'Open-Meteo forecast (heat)', url: `https://api.open-meteo.com/v1/forecast?latitude=${point.lat}&longitude=${point.lng}&daily=temperature_2m_max&forecast_days=5&timezone=Asia%2FKolkata` },
    { source: 'rivers', label: 'Open-Meteo flood', url: `https://flood-api.open-meteo.com/v1/flood?latitude=${point.lat}&longitude=${point.lng}&daily=river_discharge&past_days=7&forecast_days=7` },
    { source: 'sea', label: 'Open-Meteo marine', url: 'https://marine-api.open-meteo.com/v1/marine?latitude=13.08&longitude=80.35&daily=wave_height_max&forecast_days=3' },
    { source: 'gdacs', label: 'GDACS events', url: 'https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH?eventlist=EQ;TC;FL;VO;DR;WF&alertlevel=Orange;Red&pageSize=100' },
    { source: 'cyclones', label: 'GDACS cyclones', url: `https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH?eventlist=TC&fromdate=${day(-10)}&todate=${day(0)}&alertlevel=Green;Orange;Red&pageSize=50` },
    { source: 'quakes', label: 'USGS earthquakes', url: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson' },
    { source: 'reservoirs', label: 'TN reservoirs', url: RESERVOIR_URL },
    { source: 'flights', label: 'OpenSky states', url: 'https://opensky-network.org/api/states/all?lamin=5&lomin=65&lamax=37&lomax=98' },
    { source: 'aircraft', label: 'adsb.lol regional', url: 'https://api.adsb.lol/v2/point/10.8/78.3/250' },
    { source: 'satellites', label: 'CelesTrak visual', url: 'https://celestrak.org/NORAD/elements/gp.php?GROUP=visual&FORMAT=tle' },
    ...FIRE_FILES.map(([sat, url]) => ({ source: 'fires', label: `FIRMS ${sat}`, url })),
    { source: 'news', label: 'GDELT headlines', url: newsQueryUrls(6)[0] },
    { source: 'dashboard', label: 'RainViewer frames', url: 'https://api.rainviewer.com/public/weather-maps.json' },
    { source: 'dashboard', label: 'NASA GIBS capabilities', url: 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/1.0.0/WMTSCapabilities.xml' }
  ];
}

/** One request: status, the headers that matter, and the start of the body. */
export async function probe(url, { userAgent = 'OSI-Monitor/1.0', bytes = 1500, fetchImpl = globalThis.fetch } = {}) {
  try {
    const res = await fetchImpl(url, { headers: { 'User-Agent': userAgent, Origin: 'https://example.org' }, signal: AbortSignal.timeout(30000) });
    const h = (k) => res.headers.get(k) || '-';
    const text = await res.text();
    return {
      status: res.status, contentType: h('content-type'), length: text.length,
      lastModified: h('last-modified'), etag: h('etag'), cors: h('access-control-allow-origin'), body: text.slice(0, bytes)
    };
  } catch (err) {
    return { error: `${err.name}: ${err.message}${err.cause ? ` (${err.cause.code || err.cause.message || err.cause})` : ''}` };
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const { values } = parseArgs({ options: { config: { type: 'string', default: 'config/monitor.json' }, bytes: { type: 'string', default: '1500' } } });
  const config = process.env.MONITOR_CONFIG_JSON ? JSON.parse(process.env.MONITOR_CONFIG_JSON) : JSON.parse(await readFile(values.config, 'utf8'));
  for (const t of probeTargets(config)) {
    console.log(`\n===== ${t.label}\nGET ${t.url}`);
    const r = await probe(t.url, { userAgent: config.userAgent, bytes: Number(values.bytes) });
    if (r.error) console.log(`ERROR ${r.error}`);
    else console.log(`HTTP ${r.status} | ${r.contentType} | ${r.length} chars | last-modified ${r.lastModified} | etag ${r.etag} | cors ${r.cors}\n${r.body}`);
  }
}
