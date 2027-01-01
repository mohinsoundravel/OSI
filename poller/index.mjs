#!/usr/bin/env node
/**
 * OSI monitor poller. Runs once per invocation (GitHub Actions schedule):
 *   fetch sources -> normalize -> evaluate rules -> de-duplicate -> notify -> write outputs.
 *
 * Usage: node poller/index.mjs [--data-dir data] [--config config/monitor.json]
 *                              [--fixtures dir] [--dry-run] [--now ISO]
 * Env:   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, HEALTHCHECK_URL, MONITOR_CONFIG_JSON (optional),
 *        ANTHROPIC_API_KEY and/or GEMINI_API_KEY (optional: enable the brief and verifier
 *        agents; see providersFromEnv in agents/llm.mjs)
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

import { createHttpClient } from './lib/http.mjs';
import { clampText } from './lib/xml.mjs';
import { fetchSachet } from './sources/sachet.mjs';
import { fetchRiverDischarge, fetchTemperatures, assessHeat, fetchDistrictRain } from './sources/openmeteo.mjs';
import { loadGazetteer } from './lib/places.mjs';
import { fetchGdacs, fetchUsgs, gdacsLive } from './sources/hazards.mjs';
import { fetchFlights, expandFlights, FLIGHT_FIELDS } from './sources/flights.mjs';
import { fetchRegionalAircraft, mergeAircraft } from './sources/adsb.mjs';
import { fetchTle } from './sources/tle.mjs';
import { fetchReservoirs, reservoirLayer, addToHistory, backfillHistory } from './sources/reservoirs.mjs';
import { listenShips, mergeShips, SHIP_FIELDS } from './sources/ships.mjs';
import { fetchCyclones } from './sources/cyclones.mjs';
import { fetchMarine } from './sources/marine.mjs';
import { fetchFires, assessFires, FIRE_FIELDS } from './sources/fires.mjs';
import { fetchNews } from './sources/news.mjs';
import { evaluate, higherKeys, SEVERITY_RANK } from './rules.mjs';
import { buildAlertMessages, createNotifier, feedbackId, feedbackKeyboard, flushOutbox, heartbeat, withdrawEnded } from './notify.mjs';
import { handleCommands, registerCommands } from './commands.mjs';
import { filterForNotify, rememberRefs, recordFeedback, pruneFeedback, muteCommand, buildWeeklyReview } from './feedback.mjs';
import { buildMorningDigest, buildWeeklyBrief, digestDue, weeklyDue, updateDailyLog, isoWeek } from './digest.mjs';
import { recordForecast, seedFromEvents, verifyForecasts, forecastSkill, forecastReviewLines } from './verify.mjs';
import { createLlm, providersFromEnv } from './agents/llm.mjs';
import { runBriefAgent } from './agents/brief.mjs';
import { verifyAlerts } from './agents/verifier.mjs';

const DAY_MS = 24 * 3600 * 1000;
const BASE_HOSTS = [
  'sachet.ndma.gov.in', 'flood-api.open-meteo.com', 'api.open-meteo.com',
  'www.gdacs.org', 'earthquake.usgs.gov', 'opensky-network.org', 'celestrak.org', 'www.amsat.org',
  'tnagriculture.in', 'db.satnogs.org', 'marine-api.open-meteo.com', 'firms.modaps.eosdis.nasa.gov', 'api.gdeltproject.org', 'api.adsb.lol'
];
/* How often a given-up critical or high alert is queued again, so a message Telegram always rejects ends. */
const MAX_REQUEUES = 3;
const DEGRADED_AFTER_FAILURES = 3;
/* Auxiliary sources feed the dashboard but are not safety-critical: their failures
   never trigger degraded notices or count toward "every source failed". */
export const AUXILIARY = new Set(['flights', 'aircraft', 'satellites', 'ships', 'news', 'fires']);
const MAX_EVENTS = 500;
const MAX_RING_VERTICES = 160;
/* Bump when the shape of persisted alerts changes. A mismatch re-parses SACHET and
   re-baselines, so a migration never replays old alerts as new notifications. */
const STATE_SCHEMA = 5; /* 5: SACHET's feed became HTML; re-read it from scratch */
/* Agents are optional extras on a free tier: small daily caps and a per-run time budget. */
const AGENT_DEFAULTS = {
  enabled: true, verifyMinSeverity: 'high', maxVerifyPerRun: 3,
  runBudgetSeconds: 150, minGapMs: 4500, dailyRequests: { brief: 12, verify: 40 }
};

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`${file}: ${err.message}`);
  }
}

async function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 1)}\n`);
  await rename(tmp, file);
}

function validateConfig(cfg) {
  const errors = [];
  if (!Array.isArray(cfg.zones) || !cfg.zones.length) errors.push('zones must be a non-empty array');
  for (const z of cfg.zones || []) {
    if (!z.id || !Number.isFinite(z.lat) || !Number.isFinite(z.lng) || !(z.radiusKm > 0)) errors.push(`zone ${z.id || '?'} is invalid`);
  }
  for (const p of [...(cfg.flood?.points || []), ...(cfg.heat?.points || [])]) {
    if (!p.id || !Number.isFinite(p.lat) || !Number.isFinite(p.lng)) errors.push(`point ${p.id || '?'} is invalid`);
  }
  if (errors.length) throw new Error(`invalid config: ${errors.join('; ')}`);
  return cfg;
}

/** Thin out large CAP polygons for the dashboard file; the full ring stays in state. */
function simplifyRing(ring) {
  if (ring.length <= MAX_RING_VERTICES) return ring;
  const step = Math.ceil(ring.length / MAX_RING_VERTICES);
  const out = ring.filter((_, i) => i % step === 0);
  out.push(ring[ring.length - 1]);
  return out;
}

function istDate(ms) {
  return new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

export async function run(options = {}) {
  const log = options.log || ((m) => console.log(m));
  const now = options.now ? Date.parse(options.now) : Date.now();
  const dataDir = path.resolve(options.dataDir || 'data');
  await mkdir(dataDir, { recursive: true });

  let rawConfig;
  if (options.configJson) {
    rawConfig = JSON.parse(options.configJson);
  } else {
    const configPath = path.resolve(options.configPath || 'config/monitor.json');
    rawConfig = await readJson(configPath, null);
    if (!rawConfig) throw new Error(`config not found: ${configPath}`);
  }
  const config = validateConfig(rawConfig);

  const state = await readJson(path.join(dataDir, 'state.json'), {});
  const prevLatest = await readJson(path.join(dataDir, 'latest.json'), {});
  const events = await readJson(path.join(dataDir, 'events.json'), []);
  const normals = await readJson(path.join(dataDir, 'heat-normals.json'), null) || config.heat?.normals || null;

  const reconfigured = state.schema !== undefined && state.schema !== STATE_SCHEMA;
  if (state.schema !== STATE_SCHEMA) {
    if (state.schema !== undefined || state.initialized) log(`state schema ${state.schema ?? 1} -> ${STATE_SCHEMA}: re-parsing SACHET and re-baselining`);
    delete state.sachetActive;
    delete state.sachetSeen;
    delete state.sachetFailed;
    delete state.sachetFreshness;
    state.httpCache = {};
    state.initialized = false;
    state.schema = STATE_SCHEMA;
  }
  state.httpCache ||= {};
  state.health ||= {};
  state.notified ||= {};
  /* Messages Telegram has not accepted yet, and alert keys whose retries ran out. */
  state.outbox ||= [];
  state.undelivered ||= {};
  state.requeued ||= {};
  /* Alert keys a mute is holding back: recorded already, still to be sent once the mute ends. */
  state.held ||= {};

  const http = createHttpClient({
    allowedHosts: [...BASE_HOSTS, ...(config.extraAllowedHosts || [])],
    userAgent: config.userAgent || 'OSI-Monitor/1.0 (+https://github.com/)',
    cache: state.httpCache,
    fixturesDir: options.fixturesDir || null
  });

  const today = istDate(now);
  const tasks = {
    sachet: () => fetchSachet({ http, feeds: config.sachet?.feeds || [], prev: state.sachetActive || {}, seenLinks: state.sachetSeen || {}, failedLinks: state.sachetFailed || {}, freshness: state.sachetFreshness || {}, now, log }),
    rivers: () => fetchRiverDischarge({ http, points: config.flood?.points || [], today }),
    heat: () => fetchTemperatures({ http, points: config.heat?.points || [] }),
    ...(config.rain?.enabled === false ? {} : {
      rain: () => fetchDistrictRain({ http, districts: loadGazetteer(), lastFetchedAt: state.rainFetchedAt ? Date.parse(state.rainFetchedAt) : 0, now })
    }),
    gdacs: () => fetchGdacs({ http }),
    quakes: () => fetchUsgs({ http }),
    ...(config.reservoirs?.enabled === false ? {} : {
      reservoirs: () => fetchReservoirs({
        http,
        lastFetchedAt: state.reservoirsFetchedAt ? Date.parse(state.reservoirsFetchedAt) : 0,
        known: [state.reservoirs?.current, state.reservoirs?.previous],
        now
      })
    }),
    ...(config.flights?.enabled === false ? {} : {
      flights: () => fetchFlights({ http, lastFetchedAt: state.flightsFetchedAt ? Date.parse(state.flightsFetchedAt) : 0, now })
    }),
    /* Aircraft over Tamil Nadu and neighbours every poll (adsb.lol), fresher than the global snapshot. */
    ...(config.flights?.enabled === false || config.flights?.regional === false ? {} : {
      aircraft: () => fetchRegionalAircraft({
        http, center: config.flights?.regional?.center || { lat: 10.8, lng: 78.3 },
        radiusNm: config.flights?.regional?.radiusNm ?? 250, now
      })
    }),
    /* Ships need an AISStream key (GitHub secret); without one the source is simply absent. */
    ...(config.ships?.enabled === false || !options.aisKey ? {} : {
      ships: () => listenShips({ apiKey: options.aisKey, listenMs: options.shipsListenMs ?? config.ships?.listenMs ?? 45000, connect: options.shipsConnect, userAgent: config.userAgent })
    }),
    ...(config.satellites?.enabled === false ? {} : {
      /* tleCatalog 3 = all active satellites plus the naked-eye ids; an older snapshot is replaced immediately. */
      satellites: () => fetchTle({ http, lastFetchedAt: state.tleFetchedAt && state.tleCatalog === 3 ? Date.parse(state.tleFetchedAt) : 0, now, log })
    }),
    ...(config.cyclones?.enabled === false ? {} : {
      cyclones: () => fetchCyclones({ http, cache: state.cycloneCache || {}, now, log })
    }),
    ...(config.sea?.enabled === false || !(config.sea?.points || []).length ? {} : {
      sea: () => fetchMarine({ http, points: config.sea.points, lastFetchedAt: state.seaFetchedAt ? Date.parse(state.seaFetchedAt) : 0, now })
    }),
    ...(config.fires?.enabled === false ? {} : {
      fires: () => fetchFires({ http, lastFetchedAt: state.firesFetchedAt ? Date.parse(state.firesFetchedAt) : 0, now })
    }),
    ...(config.news?.enabled === false ? {} : {
      news: async () => fetchNews({
        http, previous: (await readJson(path.join(dataDir, 'news.json'), {}).catch(() => ({}))).items || [],
        lastFetchedAt: state.newsFetchedAt ? Date.parse(state.newsFetchedAt) : 0, now, gapMs: options.fixturesDir ? 0 : undefined, retryWaitMs: options.fixturesDir ? 0 : undefined
      })
    })
  };

  const names = Object.keys(tasks);
  const started = Date.now();
  const settled = await Promise.allSettled(names.map((n) => tasks[n]()));

  const data = {};
  const failures = [];
  settled.forEach((r, i) => {
    const name = names[i];
    const h = (state.health[name] ||= { failures: 0 });
    /* SACHET resolves even when every feed failed (so active alerts carry over); count that as a failure. */
    const sachetDown = name === 'sachet' && r.status === 'fulfilled' && r.value.feedsOk === 0 && (config.sachet?.feeds || []).length > 0;
    /* Feeds answering but alert documents unreadable: warnings are being missed, so not ok. */
    const unreadable = name === 'sachet' && r.status === 'fulfilled' && !sachetDown ? r.value.failing : 0;
    /* Feeds answering but listing nothing new for hours: possibly a stuck feed or a stale cache. */
    const stale = name === 'sachet' && r.status === 'fulfilled' && !sachetDown && !unreadable ? r.value.stale : null;
    h.partial = unreadable || undefined;
    h.stale = stale ? true : undefined;
    h.downRuns = sachetDown ? (h.downRuns || 0) + 1 : undefined;
    if (sachetDown) {
      h.failures += 1;
      h.error = String(r.value.errors[0] || 'all feeds failed').slice(0, 300);
      h.lastError = new Date(now).toISOString();
      failures.push(name);
      data[name] = r.value;
      log(`source ${name} failed: ${h.error}`);
    } else if (unreadable) {
      h.failures += 1;
      h.error = `${unreadable} alert document(s) cannot be read: ${Object.values(r.value.failedLinks)[0].error}`.slice(0, 300);
      h.lastError = new Date(now).toISOString();
      failures.push(name);
      data[name] = r.value;
      log(`source ${name} partly failed: ${h.error}`);
    } else if (stale) {
      h.failures += 1;
      h.error = stale;
      h.lastError = new Date(now).toISOString();
      failures.push(name);
      data[name] = r.value;
      log(`source ${name} stale: ${h.error}`);
    } else if (r.status === 'fulfilled') {
      h.failures = 0;
      h.lastOk = new Date(now).toISOString();
      h.error = null;
      data[name] = r.value;
    } else {
      h.failures += 1;
      h.error = String(r.reason?.message || r.reason).slice(0, 300);
      h.lastError = new Date(now).toISOString();
      failures.push(name);
      log(`source ${name} failed: ${h.error}`);
    }
  });

  /* SACHET can partially fail (one feed or one CAP document) without failing outright. */
  if (data.sachet) {
    state.sachetActive = data.sachet.active;
    state.sachetSeen = data.sachet.seenLinks;
    state.sachetFailed = data.sachet.failedLinks;
    state.sachetFreshness = data.sachet.freshness;
    if (data.sachet.errors.length) state.health.sachet.warnings = data.sachet.errors.slice(0, 10);
    else delete state.health.sachet.warnings;
  }

  /* A storm without current geometry can raise no track warning, or a wrong one, although the
     source answered. Counted apart from failures; a failed list fetch says nothing either way. */
  let untracked = [];
  if (data.cyclones) {
    const h = state.health.cyclones;
    untracked = data.cyclones.storms.filter((s) => data.cyclones.outdated.includes(s.eventId)).map((s) => s.name);
    if (untracked.length) {
      h.untrackedRuns = (h.untrackedRuns || 0) + 1;
      h.warnings = untracked.map((name) => `cyclone track missing or out of date: ${name}`);
    } else {
      delete h.untrackedRuns;
      delete h.untrackedNotified;
      delete h.warnings;
    }
  }

  /* Conditional requests return null when a feed is unchanged: reuse the previous snapshot. */
  const layerData = {
    sachet: state.sachetActive || {},
    rivers: data.rivers ?? prevLatest.layers?.rivers ?? [],
    heat: data.heat ?? prevLatest.layers?.heatRaw ?? [],
    gdacs: (data.gdacs ?? state.gdacsSnapshot ?? []).filter((e) => gdacsLive(e, now)),
    quakes: data.quakes ?? state.quakesSnapshot ?? []
  };
  /* Reservoirs: daily figures, fetched at most hourly; the last snapshot is reused in between. */
  if (data.reservoirs) {
    state.reservoirs = data.reservoirs;
    state.reservoirsFetchedAt = new Date(now).toISOString();
    /* Daily history for trend charts: today's and yesterday's pages, plus a few missing past days per run. */
    const histFile = path.join(dataDir, 'reservoir-history.json');
    let history = await readJson(histFile, null).catch(() => null);
    history = addToHistory(history, data.reservoirs.previous);
    history = addToHistory(history, data.reservoirs.current);
    try {
      const filled = await backfillHistory({ http, history, latest: data.reservoirs.current.date, unavailable: state.reservoirHistoryGaps || [] });
      history = filled.history;
      state.reservoirHistoryGaps = filled.unavailable;
    } catch (err) {
      log(`reservoir history backfill skipped: ${err.message}`);
    }
    history.updatedAt = new Date(now).toISOString();
    history.source = 'TN Agriculture Dept (WRD daily reservoir data)';
    await writeJsonAtomic(histFile, history);
  }
  layerData.reservoirs = reservoirLayer(state.reservoirs);
  /* District rain: fetched hourly (56 locations count against Open-Meteo's daily quota); reused in between. */
  if (data.rain) {
    state.rainSnapshot = data.rain;
    state.rainFetchedAt = new Date(now).toISOString();
  }
  layerData.rain = state.rainSnapshot || [];
  if (data.gdacs) state.gdacsSnapshot = data.gdacs.filter((e) => e.alertLevel !== 'Green');
  if (data.quakes) state.quakesSnapshot = data.quakes.filter((q) => q.mag >= 4);

  /* Flights: the global OpenSky snapshot is kept as is (flights-opensky.json); the published
     flights.json is that snapshot with this poll's regional aircraft merged in. */
  const openskyFile = path.join(dataDir, 'flights-opensky.json');
  if (data.flights) {
    state.flightsFetchedAt = new Date(now).toISOString();
    await writeJsonAtomic(openskyFile, { schema: 1, fetchedAt: state.flightsFetchedAt, time: data.flights.time, states: data.flights.states });
  }
  if (data.flights || data.aircraft) {
    const global = data.flights || await readJson(openskyFile, null).catch(() => null)
      || { time: null, states: (await readJson(path.join(dataDir, 'flights.json'), { states: [] }).catch(() => ({ states: [] }))).states.filter((row) => !row[12]) };
    const regional = data.aircraft ? data.aircraft.rows.map((row) => [...row, 1]) : [];
    const merged = mergeAircraft(global.states || [], regional);
    await writeJsonAtomic(path.join(dataDir, 'flights.json'), {
      schema: 1, fetchedAt: new Date(now).toISOString(), time: data.aircraft?.time ?? global.time,
      globalFetchedAt: state.flightsFetchedAt || null,
      regional: data.aircraft ? { source: 'adsb.lol', center: data.aircraft.center, radiusNm: data.aircraft.radiusNm, aircraft: regional.length } : null,
      fields: [...FLIGHT_FIELDS, 'regional'], states: merged
    });
    state.squawkSnapshot = expandFlights({ states: merged }).filter((f) => f.squawk && ['7500', '7600', '7700'].includes(f.squawk));
  }
  layerData.squawks = state.squawkSnapshot || [];

  /* Ships: merge this run's AIS window with earlier ones and publish a compact snapshot. */
  if (data.ships) {
    const rows = mergeShips(state, data.ships, now);
    await writeJsonAtomic(path.join(dataDir, 'ships.json'), {
      schema: 1, fetchedAt: new Date(now).toISOString(), source: 'AISStream.io', heardThisRun: data.ships.positions.size,
      messages: data.ships.messages, fields: SHIP_FIELDS, ships: rows
    });
    log(`ships: heard ${data.ships.positions.size} positions in ${data.ships.messages} messages; publishing ${rows.length}`);
  }

  /* Satellites: republish CelesTrak TLEs for the dashboard (propagated in the browser). */
  if (data.satellites) {
    state.tleFetchedAt = new Date(now).toISOString();
    state.tleCatalog = 3;
    await writeJsonAtomic(path.join(dataDir, 'tle.json'), {
      schema: 1, fetchedAt: state.tleFetchedAt, source: data.satellites.groups[0]?.source || 'CelesTrak',
      groups: data.satellites.groups, visualIds: data.satellites.visualIds
    });
  }

  /* Cyclones: GDACS list every run; geometry only when an advisory (episode) changes. */
  if (data.cyclones) {
    state.cycloneCache = data.cyclones.cache;
    state.cycloneSnapshot = data.cyclones.storms;
  }
  layerData.cyclones = state.cycloneSnapshot || [];
  /* Sea state: hourly; reused in between. */
  if (data.sea) {
    state.seaSnapshot = data.sea;
    state.seaFetchedAt = new Date(now).toISOString();
  }
  layerData.sea = state.seaSnapshot || [];
  /* Fires: hourly; the published file is the snapshot between fetches. */
  const firesFile = path.join(dataDir, 'fires.json');
  if (data.fires) {
    state.firesFetchedAt = new Date(now).toISOString();
    await writeJsonAtomic(firesFile, {
      schema: 1, fetchedAt: state.firesFetchedAt, source: 'NASA FIRMS (VIIRS, South Asia, last 24 h)',
      satellites: data.fires.satellites, fields: FIRE_FIELDS, rows: data.fires.rows
    });
  }
  const firesSnap = data.fires ? { rows: data.fires.rows, fetchedAt: state.firesFetchedAt } : await readJson(firesFile, { rows: [] }).catch(() => ({ rows: [] }));
  layerData.fires = firesSnap.rows || [];
  /* News: hourly; items older than 48 h drop out. */
  const newsFile = path.join(dataDir, 'news.json');
  if (data.news) {
    state.newsFetchedAt = new Date(now).toISOString();
    await writeJsonAtomic(newsFile, { schema: 1, fetchedAt: state.newsFetchedAt, source: 'GDELT DOC 2.0 (headlines, unverified)', items: data.news.items });
    log(`news: ${data.news.fetched} articles, ${data.news.items.length} placed${data.news.errors.length ? `; ${data.news.errors.join('; ')}` : ''}`);
  }
  const newsItems = data.news ? data.news.items : (await readJson(newsFile, { items: [] }).catch(() => ({ items: [] }))).items || [];

  /* River forecast check: settle past forecasts from this run's past values (no extra requests). */
  if (state.forecastSeeded !== 1) {
    const seeded = seedFromEvents(state, events, layerData.rivers);
    if (seeded) log(`forecast check: seeded ${seeded} earlier river alert(s)`);
    state.forecastSeeded = 1;
  }
  const checksSettled = verifyForecasts(state, layerData.rivers, { now, ratioMedium: config.flood?.ratioMedium ?? 2 });
  if (checksSettled) log(`forecast check: settled ${checksSettled} river forecast(s)`);
  const skill = forecastSkill(state, { now });
  layerData.forecastSkill = skill;

  const candidates = evaluate({ config, data: layerData, normals, now });

  /* Agents read this run's data through read-only tools (agents/view.mjs). */
  const agentCfg = { ...AGENT_DEFAULTS, ...config.agents, dailyRequests: { ...AGENT_DEFAULTS.dailyRequests, ...config.agents?.dailyRequests } };
  state.agentUsage ||= {};
  const llm = createLlm({
    providers: agentCfg.enabled === false ? [] : options.llmProviders || [],
    usage: state.agentUsage, dailyCaps: agentCfg.dailyRequests, minGapMs: options.llmMinGapMs ?? agentCfg.minGapMs,
    deadlineMs: Date.now() + agentCfg.runBudgetSeconds * 1000, fetchImpl: options.llmFetch, log
  });
  const agentView = {
    active: candidates, sachet: Object.values(layerData.sachet), rain: layerData.rain, rivers: layerData.rivers,
    cyclones: layerData.cyclones, sea: layerData.sea, reservoirs: layerData.reservoirs, quakes: layerData.quakes,
    gdacs: layerData.gdacs, news: newsItems
  };
  const agentReport = { configured: llm.enabled, providers: llm.providers, verified: 0, brief: null, errors: [] };
  const sitrep = async () => {
    try {
      const r = await runBriefAgent({ llm, view: agentView, now, log });
      agentReport.brief = `ok in ${r.steps} step(s)`;
      return r.text;
    } catch (err) {
      agentReport.brief = 'failed';
      agentReport.errors.push(`brief: ${err.message}`.slice(0, 200));
      log(`brief agent: ${err.message}`);
      return null;
    }
  };

  /* De-duplicate: each key notifies once per window; escalations carry a new key. A key is
     "notified" once Telegram accepts it; until then the outbox (or undelivered) holds it. */
  const dedupeMs = (config.notify?.dedupeDays ?? 3) * DAY_MS;
  /* An alert that is still active keeps its key alive, so it is sent once per episode rather
     than again every few days; the window only starts counting once it stops being active. */
  /* Quake keys saved before they carried a tier count as sent at the current one, or every live quake would repeat. */
  for (const c of candidates.filter((x) => x.rule === 'usgs_quake')) {
    const old = c.key.slice(0, c.key.lastIndexOf(':'));
    for (const bag of [state.notified, state.undelivered, state.held, state.requeued]) {
      if (!Object.hasOwn(bag, old)) continue;
      bag[c.key] = bag[old];
      delete bag[old];
    }
    for (const e of state.outbox) e.keys = e.keys.map((k) => (k === old ? c.key : k));
  }
  /* A queued message whose warning has ended is not sent late. Its alerts are held (their events
     exist): the active ones go back through the filter and are sent with this run's text; an ended
     one never reached the owner, so it is sent, without a new event, if it returns within the
     dedupe window, after which it is forgotten. */
  const withdrawn = withdrawEnded(state, new Set(candidates.map((c) => c.key)));
  for (const k of [...withdrawn.resend, ...withdrawn.ended]) state.held[k] = now;
  if (withdrawn.ended.length) log(`outbox: withdrew ${withdrawn.ended.length} queued alert(s) no longer active`);
  for (const seen of [state.notified, state.undelivered, state.held]) {
    for (const c of candidates) for (const k of [c.key, ...higherKeys(c)]) if (Object.hasOwn(seen, k)) seen[k] = now;
    for (const [k, ts] of Object.entries(seen)) if (now - ts > dedupeMs) delete seen[k];
  }
  const queued = new Set(state.outbox.flatMap((e) => e.keys));
  const unsent = candidates.filter((c) => !Object.hasOwn(state.notified, c.key) && !Object.hasOwn(state.undelivered, c.key) && !queued.has(c.key)
    && !higherKeys(c).some((k) => Object.hasOwn(state.notified, k) || queued.has(k)));
  /* Held alerts go through the filter again every run, but have their event and forecast record already. */
  const fresh = unsent.filter((c) => !Object.hasOwn(state.held, c.key));
  const firstRun = !state.initialized;

  const detectedAt = new Date(now).toISOString();
  /* A re-queued alert is fresh again but already has its event. */
  for (const c of fresh.filter((x) => !(state.requeued[x.key] && events.some((e) => e.id === x.key)))) {
    events.unshift({
      id: c.key, detectedAt, baseline: firstRun,
      ...Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'polygons' && k !== 'circles' && k !== 'key'))
    });
  }
  const keptEvents = events.filter((e) => now - Date.parse(e.detectedAt) < 7 * DAY_MS).slice(0, MAX_EVENTS);
  if (!firstRun) {
    for (const c of fresh.filter((x) => x.rule === 'river_discharge')) {
      const pointId = /^river:([^:]+):/.exec(c.key)?.[1];
      const r = layerData.rivers.find((x) => x.id === pointId);
      if (r) {
        recordForecast(state, {
          pointId, name: r.name, severity: c.severity, issuedAt: new Date(now).toISOString(),
          peakDate: r.peakDate, peak: r.peak, baseline: r.baseline, warningLevel: r.warningLevel
        });
      }
    }
  }

  /* Notifications. Config overrides and /mute hold some back; they are still recorded. */
  const notifier = createNotifier({ token: options.telegramToken, chatId: options.telegramChatId, dryRun: options.dryRun, log, fetchImpl: options.telegramFetch });
  pruneFeedback(state, now);
  const messages = [];
  const muted = new Set();
  if (firstRun) {
    const top = [...candidates].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]).slice(0, 10);
    messages.push([
      reconfigured ? 'OSI monitor reconfigured (coverage or rules changed).' : 'OSI monitor started.',
      `${candidates.length} alert(s) currently active in your zones were recorded as baseline; from now on only new or escalated alerts are sent.`,
      /* Ten full area lists pass Telegram's 4096 limit, and these keys are marked notified even if it is rejected. */
      ...top.map((c) => `- [${c.severity}] ${clampText(c.title, 200)} (${c.origin})`)
    ].join('\n'));
    state.initialized = true;
  } else {
    const { notify, held } = filterForNotify(unsent, { overrides: config.ruleOverrides || {}, mutes: state.mutes || {}, now });
    for (const h of held) if (h.muted) muted.add(h.key);
    if (held.length) log(`held back ${held.length} alert(s): ${[...new Set(held.map((h) => h.heldBy))].join('; ')}`);
    /* No official or critical alert may wait for the model, so the check is skipped when one is
       about to go out, a queued one included. */
    const leaving = [...buildAlertMessages(notify, config.notify).flatMap((m) => m.alerts), ...candidates.filter((c) => queued.has(c.key))];
    if (llm.enabled && notify.length && !leaving.some((a) => a.origin === 'official' || a.severity === 'critical')) {
      agentReport.verified = await verifyAlerts({
        llm, view: agentView, alerts: notify, now, log,
        minSeverity: agentCfg.verifyMinSeverity, max: agentCfg.maxVerifyPerRun
      });
      for (const a of notify) {
        const ev = a.check && events.find((e) => e.id === a.key);
        if (ev) ev.check = a.check;
      }
    }
    for (const m of buildAlertMessages(notify, config.notify)) {
      const id = feedbackId(m.alerts.map((a) => a.key));
      rememberRefs(state, id, m.alerts, now);
      messages.push({ text: m.text, keyboard: feedbackKeyboard(id), keys: m.alerts.map((a) => a.key), rank: SEVERITY_RANK[m.alerts[0].severity], cyclone: m.alerts[0].kind === 'cyclone' });
    }
  }

  for (const name of names) {
    const h = state.health[name];
    if (!h || AUXILIARY.has(name)) continue;
    /* One notice per episode, re-armed only by full recovery. The one escalation: a lasting total
       outage after a notice that said other alerts still arrive. */
    const escalate = h.partialNotified && h.downRuns >= DEGRADED_AFTER_FAILURES;
    if (h.failures >= DEGRADED_AFTER_FAILURES && (!h.degradedNotified || escalate)) {
      const effect = h.partial ? 'Those warnings are missing; other alerts from this source still arrive.'
        : h.stale ? 'The feed answers but lists nothing new: official warnings may be missing. Check the SACHET app.'
        : 'Alerts from this source are paused until it recovers.';
      /* A failed document's error can quote the feed (links included), so it stays out of Telegram. */
      const reason = h.partial ? `${h.partial} alert document(s) could not be read` : h.error;
      messages.push(`Monitor degraded: ${name} has failed ${h.failures} runs in a row.\nLast error: ${reason}\n${effect}`);
      h.degradedNotified = true;
      h.partialNotified = h.partial !== undefined || h.stale === true;
    } else if (h.failures === 0 && h.degradedNotified) {
      messages.push(`Monitor recovered: ${name} is responding again.`);
      h.degradedNotified = false;
    }
  }

  const cycloneHealth = state.health.cyclones;
  if (untracked.length && cycloneHealth.untrackedRuns >= DEGRADED_AFTER_FAILURES && !cycloneHealth.untrackedNotified) {
    messages.push(`Monitor degraded: cyclone track missing or out of date for ${untracked.join(', ')}, ${cycloneHealth.untrackedRuns} runs in a row.\nTrack warnings for these storms may be missing or wrong; follow IMD/RSMC New Delhi bulletins.`);
    cycloneHealth.untrackedNotified = true;
  }

  const lost = data.sachet?.gaveUp.length;
  if (lost) messages.push(`SACHET: gave up on ${lost} alert document(s) that could not be read for 24 hours. Those warnings were never processed; check the SACHET app.`);

  /* Alerts that no message carries (baseline, held by config, below the floor) are settled now; muted ones wait. */
  const carried = new Set(messages.flatMap((m) => m.keys || []));
  for (const c of unsent) {
    delete state.held[c.key];
    if (muted.has(c.key)) state.held[c.key] = now;
    else if (!carried.has(c.key)) state.notified[c.key] = now;
  }
  for (const m of messages) {
    const entry = typeof m === 'string' ? { text: m, keys: [], rank: SEVERITY_RANK.medium } : m;
    state.outbox.push({ ...entry, queuedAt: now, attempts: 0 });
  }
  const outcome = await flushOutbox(state, notifier, { now, log });
  for (const e of [...outcome.delivered, ...outcome.dropped]) for (const k of e.keys) state.notified[k] = now;
  for (const e of outcome.gaveUp) for (const k of e.keys) state.undelivered[k] = now;
  let sent = outcome.delivered.length;
  let reachable = notifier.live && sent > 0;
  const undelivered = {
    waiting: state.outbox.filter((e) => e.failed || e.attempts > 0).reduce((n, e) => n + Math.max(1, e.keys.length), 0),
    gaveUp: Object.keys(state.undelivered).length
  };

  /* Telegram is reachable again: forget that still-active critical and high alerts were given up,
     so the next run queues them afresh. */
  const requeueGivenUp = () => {
    if (!reachable) return;
    for (const c of candidates) {
      if (SEVERITY_RANK[c.severity] < SEVERITY_RANK.high || !Object.hasOwn(state.undelivered, c.key) || (state.requeued[c.key] || 0) >= MAX_REQUEUES) continue;
      state.requeued[c.key] = (state.requeued[c.key] || 0) + 1;
      delete state.undelivered[c.key];
    }
  };
  requeueGivenUp();

  /* Save what was sent before the reporting steps below, so a crash in one of them cannot repeat
     it on every run. The events go first: an alert saved as sent is never recorded again. */
  if (notifier.live) {
    await writeJsonAtomic(path.join(dataDir, 'events.json'), keptEvents);
    await writeJsonAtomic(path.join(dataDir, 'state.json'), state);
  }

  /* Outputs for the dashboard. */
  const failedSet = new Set(failures);
  const heatLayer = (data.heat ?? layerData.heat).map((p) => {
    const { days, alert } = assessHeat(p, normals?.[p.id]);
    return { id: p.id, name: p.name, lat: p.lat, lng: p.lng, region: p.region, days, alert };
  });
  const latest = {
    schema: 1,
    generatedAt: detectedAt,
    durationMs: Date.now() - started,
    forecastCheck: skill,
    health: Object.fromEntries(names.map((n) => [n, {
      ok: !failedSet.has(n),
      lastOk: state.health[n]?.lastOk || null,
      failures: state.health[n]?.failures || 0,
      error: state.health[n]?.error || null,
      warnings: state.health[n]?.warnings || undefined
    }])),
    layers: {
      sachet: Object.values(layerData.sachet).map((a) => ({
        id: a.identifier, event: a.event, headline: a.headline, kinds: a.kinds, severity: a.severity,
        urgency: a.urgency, certainty: a.certainty, senderName: a.senderName, areaDesc: a.areaDesc,
        effective: a.effective, expires: a.expires, link: a.link, lat: a.lat, lng: a.lng,
        locatedBy: a.locatedBy || 'none', places: (a.places || []).slice(0, 40),
        polygons: a.polygons.slice(0, 10).map(simplifyRing)
      })),
      rivers: layerData.rivers,
      heat: heatLayer,
      heatRaw: layerData.heat,
      reservoirs: layerData.reservoirs,
      rain: layerData.rain,
      cyclones: layerData.cyclones,
      sea: layerData.sea,
      fires: {
        fetchedAt: firesSnap.fetchedAt || null, count: layerData.fires.length,
        areas: assessFires(layerData.fires, config.fires?.areas || [], { minDetections: 1 }).map((a) => ({ id: a.area.id, name: a.area.name, count: a.count }))
      },
      news: {
        fetchedAt: state.newsFetchedAt || null, count: newsItems.length,
        tnCount: newsItems.filter((n) => n.state === 'Tamil Nadu' || n.state === 'Puducherry').length,
        byCategory: newsItems.reduce((acc, n) => ({ ...acc, [n.category]: (acc[n.category] || 0) + 1 }), {}),
        top: [...newsItems].sort((a, b) => (b.sources || 1) - (a.sources || 1) || b.at.localeCompare(a.at)).slice(0, 5)
          .map(({ title, place, domain, url }) => ({ title, place, domain, url }))
      }
    },
    active: candidates.map((c) => ({ ...c, polygons: undefined, circles: undefined }))
  };

  /* Ping before writing outputs so the heartbeat result is published with them. */
  const critical = names.filter((n) => !AUXILIARY.has(n));
  const allFailed = critical.every((n) => failedSet.has(n));
  const summary = `sources ok ${names.length - failedSet.size}/${names.length}; ${candidates.length} active, ${fresh.length} new; ${sent} message(s) sent${undelivered.waiting + undelivered.gaveUp ? `; ${undelivered.waiting + undelivered.gaveUp} undelivered` : ''}`;
  log(summary);
  /* A failing ping reaches the owner through the heartbeat service when Telegram cannot. */
  const beat = await heartbeat(options.healthcheckUrl, { failed: allFailed || undelivered.waiting > 0 || undelivered.gaveUp > 0 || (!options.dryRun && !notifier.enabled), body: summary, log, fetchImpl: options.heartbeatFetch });
  latest.heartbeat = beat;
  latest.notifications = { telegramConfigured: notifier.enabled, attempted: messages.length, sent, undelivered };

  /* Daily log (input to the weekly brief), updated every run. */
  const logFile = path.join(dataDir, 'weekly-log.json');
  const dailyLog = updateDailyLog(await readJson(logFile, null).catch(() => null), { latest: { ...latest, layers: { ...latest.layers, quakes: layerData.quakes, gdacs: layerData.gdacs, news: { items: newsItems } } }, events: keptEvents, now });
  await writeJsonAtomic(logFile, dailyLog);

  const repo = options.repository || null;
  const dashboardUrl = repo ? `https://${repo.split('/')[0].toLowerCase()}.github.io/${repo.split('/')[1]}/` : null;
  const briefUrl = (week) => (repo ? `https://github.com/${repo}/blob/data/briefs/${week}.md` : `briefs/${week}.md`);
  const digestText = () => buildMorningDigest({ latest, events: keptEvents, state, config, now, dashboardUrl });
  const reviewText = () => buildWeeklyReview({ events: keptEvents, state, now, extraLines: forecastReviewLines(forecastSkill(state, { now })) });
  const scheduled = { digest: false, weekly: false };

  /* Weekly brief and alert review (default Sunday morning), then the morning digest. */
  if (weeklyDue(state, now, config.notify)) {
    const brief = buildWeeklyBrief({ log: dailyLog, now, dashboardUrl });
    await mkdir(path.join(dataDir, 'briefs'), { recursive: true });
    await writeFile(path.join(dataDir, 'briefs', `${brief.week}.md`), brief.markdown);
    const index = await readJson(path.join(dataDir, 'briefs', 'index.json'), { briefs: [] }).catch(() => ({ briefs: [] }));
    index.briefs = [{ week: brief.week, file: `${brief.week}.md`, at: new Date(now).toISOString() }, ...index.briefs.filter((b) => b.week !== brief.week)].slice(0, 104);
    await writeJsonAtomic(path.join(dataDir, 'briefs', 'index.json'), index);
    state.lastBrief = brief.week;
    if (await notifier.send(`${reviewText()}\n\nWeekly disaster brief: ${briefUrl(brief.week)}`)) {
      sent++;
      reachable ||= notifier.live;
    }
    state.weeklyWeek = isoWeek(now);
    scheduled.weekly = true;
  }
  if (digestDue(state, now, config.notify) && !firstRun) {
    const brief = llm.enabled ? await sitrep() : null;
    if (await notifier.send(brief ? `${digestText()}\n\n${brief}`.slice(0, 3900) : digestText())) {
      sent++;
      reachable ||= notifier.live;
    }
    state.digestDate = latest.generatedAt ? new Date(now + 5.5 * 3600 * 1000).toISOString().slice(0, 10) : state.digestDate;
    state.digestAt = new Date(now).toISOString();
    scheduled.digest = true;
  }
  /* Again: the brief or digest may have been the first send to get through. */
  requeueGivenUp();
  const pending = new Set([...candidates.map((c) => c.key), ...Object.keys(state.undelivered), ...state.outbox.flatMap((e) => e.keys)]);
  for (const k of Object.keys(state.requeued)) if (!pending.has(k) || Object.hasOwn(state.notified, k)) delete state.requeued[k];
  latest.notifications.scheduled = scheduled;
  latest.notifications.sent = sent;

  /* Telegram commands and feedback buttons from the owner's chat, answered with this run's data. */
  if (notifier.enabled && !options.dryRun) {
    if (state.telegramCommandsVersion !== 3 && await registerCommands({ token: options.telegramToken, fetchImpl: options.telegramFetch })) state.telegramCommandsVersion = 3;
    const cmd = await handleCommands({
      token: options.telegramToken, chatId: options.telegramChatId, offset: state.telegramOffset || 0,
      latest, send: notifier.send, fetchImpl: options.telegramFetch, log,
      ctx: {
        digest: digestText, review: reviewText, briefUrl: state.lastBrief ? briefUrl(state.lastBrief) : null,
        mute: (text) => muteCommand(state, text, now),
        sitrep: llm.enabled ? sitrep : null
      }
    });
    state.telegramOffset = cmd.offset;
    latest.notifications.commandsAnswered = cmd.handled;
    latest.notifications.feedbackRecorded = recordFeedback(state, cmd.feedback, now);
  }
  agentReport.usage = state.agentUsage;
  latest.agents = agentReport;
  latest.mutes = Object.fromEntries(Object.entries(state.mutes || {}).filter(([, u]) => Date.parse(u) > now));

  await writeJsonAtomic(path.join(dataDir, 'latest.json'), latest);
  await writeJsonAtomic(path.join(dataDir, 'events.json'), keptEvents);
  await writeJsonAtomic(path.join(dataDir, 'state.json'), state);
  return { allFailed, failures: [...failedSet], candidates, fresh, messages: messages.map((m) => (typeof m === 'string' ? m : m.text)), latest };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const { values } = parseArgs({
    options: {
      'data-dir': { type: 'string', default: 'data' },
      config: { type: 'string', default: 'config/monitor.json' },
      fixtures: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      now: { type: 'string' }
    }
  });
  run({
    dataDir: values['data-dir'],
    configPath: values.config,
    configJson: process.env.MONITOR_CONFIG_JSON || null,
    fixturesDir: values.fixtures || null,
    dryRun: values['dry-run'],
    now: values.now,
    telegramToken: process.env.TELEGRAM_BOT_TOKEN,
    telegramChatId: process.env.TELEGRAM_CHAT_ID,
    healthcheckUrl: process.env.HEALTHCHECK_URL,
    aisKey: process.env.AISSTREAM_API_KEY || null,
    repository: process.env.GITHUB_REPOSITORY || null,
    llmProviders: providersFromEnv(process.env, 'fast')
  }).then((r) => {
    process.exitCode = r.allFailed ? 1 : 0;
  }).catch(async (err) => {
    console.error(`poller crashed: ${err.stack || err.message}`);
    await heartbeat(process.env.HEALTHCHECK_URL, { failed: true, body: String(err.message) });
    process.exitCode = 1;
  });
}
