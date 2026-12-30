import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from '../index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures');
const CONFIG = path.join(HERE, 'monitor.test-config.json');
const NOW = '2026-10-23T06:00:00Z';
const silent = () => {};

/* badCap keeps the feed's crafted and off-allowlist documents, which leave SACHET reported as failing. */
async function setup({ badCap = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'osi-poller-'));
  const fixtures = path.join(dir, 'fixtures');
  await cp(FIXTURES, fixtures, { recursive: true });
  if (!badCap) {
    const feed = path.join(fixtures, 'sachet.ndma.gov.in_cap_public_website_rss_rss_india.xml');
    const xml = await readFile(feed, 'utf8');
    await writeFile(feed, xml.replace(/\s*<item>(?:(?!<\/item>)[\s\S])*?<guid>100[45]<\/guid>[\s\S]*?<\/item>/g, ''));
  }
  return { dir, dataDir: path.join(dir, 'data'), fixtures };
}

const base = (env, extra = {}) => ({ dataDir: env.dataDir, fixturesDir: env.fixtures, configPath: CONFIG, now: NOW, log: silent, ...extra });

test('end to end: baseline first, then only new or escalated alerts', async () => {
  const env = await setup({ badCap: true });
  try {
    /* Run 1: everything currently active is recorded as baseline; one startup message. */
    const r1 = await run(base(env));
    assert.equal(r1.allFailed, false);
    assert.deepEqual(r1.failures, ['sachet'], 'two CAP documents cannot be read');
    const keys = r1.candidates.map((c) => c.key).sort();
    assert.ok(keys.includes('sachet:IN-1001_6'), 'official heat wave in Madurai, located by district name');
    assert.ok(keys.includes('sachet:IN-1002_43'), 'official dam release in Salem (Mettur Dam)');
    assert.ok(keys.includes('sachet:IN-1006_6'), 'Kerala alert located via Idukki in the headline');
    assert.ok(!keys.includes('sachet:IN-1007_8'), 'Rajasthan alert is outside every zone');
    assert.ok(!keys.includes('sachet:IN-1008_43'), 'nowcast superseded by its CAP update');
    assert.ok(keys.includes('sachet:IN-1009_43'), 'CAP update is active');
    assert.ok(keys.includes('river:vaigai-dam:high'), 'derived river rise (5x)');
    assert.ok(keys.includes('heat:madurai:high:2026-10-23'), 'derived heat wave by absolute criterion');
    assert.ok(keys.includes('gdacs:TC-1000123:Orange'), 'GDACS cyclone in India zone');
    assert.ok(keys.includes('reservoir:mettur:release:high'), 'large Mettur release from the reservoir page');
    assert.ok(keys.includes('reservoir:krs:release:medium'), 'release jump at KRS, which feeds Mettur');
    assert.ok(keys.includes('reservoir:vaigai:full:medium'), 'Vaigai near full');
    assert.ok(!keys.some((k) => k.startsWith('reservoir:kabini')), 'steady reservoir does not alert');
    assert.ok(keys.includes('rain:nilgiris:medium:2026-10-24'), 'very heavy rain forecast (IMD category) for Nilgiris');
    assert.ok(!keys.some((k) => k.startsWith('rain:chennai')), 'ordinary rain does not alert');
    const hist = JSON.parse(await readFile(path.join(env.dataDir, 'reservoir-history.json'), 'utf8'));
    assert.deepEqual(hist.dams.mettur.map((r) => r[0]), ['2026-10-23', '2026-10-24'], 'history holds yesterday and today');
    assert.ok(!keys.includes('usgs:us7000abcd'), 'ordinary quake outside usgs.zones is not alerted');
    assert.ok(!keys.some((k) => k.includes('TEST-1003')), 'test-status CAP ignored');
    assert.ok(!keys.some((k) => k.includes('555') || k.includes('chile')), 'out-of-zone events ignored');
    assert.ok(!keys.some((k) => k.startsWith('river:mullaperiyar')), 'flat river does not alert');
    assert.ok(!keys.some((k) => k.startsWith('river:adyar')), 'small stream below floor does not alert');
    assert.ok(keys.includes('cyclone:1000123:150'), 'cyclone forecast track passes within 150 km of the Chennai sea point');
    const cyc = r1.candidates.find((c) => c.key === 'cyclone:1000123:150');
    assert.match(cyc.summary, /landfall near (Pulicat|Chennai)/, 'landfall estimated where the track crosses the coastline');
    assert.ok(keys.includes('sea:coast:medium:2026-10-24'), 'rough sea (3.1 m) off Chennai, one alert for the coast');
    assert.ok(keys.some((k) => k.startsWith('fire:megamalai:medium:')), 'three hotspots in Megamalai after dropping low confidence and merging satellites');
    assert.ok(!keys.some((k) => k.startsWith('fire:nilgiris')), 'a single hotspot does not alert');
    const latest1 = JSON.parse(await readFile(path.join(env.dataDir, 'latest.json'), 'utf8'));
    const storm = latest1.layers.cyclones[0];
    assert.equal(storm.name, 'MONTHA');
    assert.equal(storm.track.length, 6);
    assert.equal(storm.track.filter((p) => p.forecast).length, 5, 'points after the advisory time are forecasts');
    assert.ok(storm.cone.length > 3);
    assert.equal(latest1.layers.sea.find((p) => p.id === 'chennai').state, 'Rough');
    const fires = JSON.parse(await readFile(path.join(env.dataDir, 'fires.json'), 'utf8'));
    assert.equal(fires.rows.length, 6, 'low-confidence, malformed, out-of-area and same-cell rows dropped');
    const news = JSON.parse(await readFile(path.join(env.dataDir, 'news.json'), 'utf8'));
    const titles = news.items.map((n) => `${n.place}|${n.category}`).sort();
    assert.deepEqual(titles, ['Chennai|hazard', 'Erode|accident', 'Jiribam|unrest', 'Kakinada|hazard'],
      'placed by the most specific place; unplaced, Bay of Bengal, verb "erode", non-https-or-http and non-English dropped');
    assert.equal(news.items.find((n) => n.place === 'Chennai').sources, 2, 'near-duplicate headline merged');
    const log = JSON.parse(await readFile(path.join(env.dataDir, 'weekly-log.json'), 'utf8'));
    assert.equal(log.days.length, 1);
    assert.equal(r1.messages.length, 1);
    assert.match(r1.messages[0], /monitor started/i);

    const byKey = (k) => r1.candidates.find((c) => c.key === k);
    const dam = byKey('sachet:IN-1002_43');
    assert.equal(dam.kind, 'dam');
    assert.equal(dam.origin, 'official');
    assert.equal(dam.severity, 'high');
    assert.deepEqual(dam.places.map((p) => p.name), ['Salem']);
    assert.ok(Math.abs(dam.lat - 11.66) < 0.01, 'anchored at the district headquarters');
    assert.equal(byKey('sachet:IN-1001_6').severity, 'high', 'heat keeps the issuer severity');
    assert.equal(byKey('sachet:IN-1006_6').severity, 'medium', 'very heavy rain is scaled to medium');
    assert.equal(byKey('sachet:IN-1009_43').severity, 'low', 'routine nowcast tagged Severe is scaled to low');
    assert.ok(!keys.includes('gdacs:FL-999:Orange'), 'GDACS events that are no longer current are ignored');
    assert.equal(byKey('squawk:800abc:7700').severity, 'high', 'emergency squawk over Chennai alerts');
    assert.ok(!keys.some((k) => k.startsWith('squawk:a1b2c3')), 'squawk outside zones ignored');
    const flights = JSON.parse(await readFile(path.join(env.dataDir, 'flights.json'), 'utf8'));
    assert.equal(flights.states.length, 7, 'four global aircraft (those without a position dropped) plus regional ones, merged by ICAO address');
    assert.deepEqual(flights.fields.slice(0, 5), ['icao24', 'callsign', 'country', 'lat', 'lng']);
    assert.equal(flights.states[0][1], 'AIC302', 'callsign trimmed');
    assert.equal(flights.regional.aircraft, 4, 'regional aircraft from adsb.lol: bad hex and position dropped, ~ prefix removed');
    const col = Object.fromEntries(flights.fields.map((f, i) => [f, i]));
    const aic = flights.states.find((row) => row[col.icao24] === '800aaa');
    assert.equal(aic[col.baroAltM], 10668, '35,000 ft in metres');
    assert.equal(aic[col.regional], 1);
    assert.equal(flights.states.find((row) => row[col.icao24] === '800def')[col.onGround], 1, 'alt_baro "ground"; the newer regional row replaces the global one');
    const opensky = JSON.parse(await readFile(path.join(env.dataDir, 'flights-opensky.json'), 'utf8'));
    assert.equal(opensky.states.length, 4, 'global snapshot kept separately, without regional rows');
    const tle = JSON.parse(await readFile(path.join(env.dataDir, 'tle.json'), 'utf8'));
    assert.deepEqual(tle.groups.map((g) => g.tag), ['Active satellites'], 'one group: every active satellite');
    assert.equal(tle.groups[0].tle.split('\n').length, 6, 'two valid satellites kept, malformed lines dropped');
    assert.ok(tle.groups[0].tle.startsWith('ISS (ZARYA)\n1 25544U'));
    assert.ok(tle.visualIds.includes('25544'), 'naked-eye ids from the visual group published with the TLEs');
    const riverAlert = r1.candidates.find((c) => c.key === 'river:vaigai-dam:high');
    assert.equal(riverAlert.origin, 'derived');

    const state = JSON.parse(await readFile(path.join(env.dataDir, 'state.json'), 'utf8'));
    assert.ok(state.sachetFailed['https://sachet.ndma.gov.in/cap_public_website/FetchXMLFile?identifier=1004'], 'hostile CAP is kept for retry, not marked seen');
    assert.equal(state.sachetActive['IN-1002_43'].locatedBy, 'district-names');
    assert.ok(state.sachetActive['IN-1002_43'].geocodes.some((g) => g.value === '582'), 'LGD codes retained');
    const latest = JSON.parse(await readFile(path.join(env.dataDir, 'latest.json'), 'utf8'));
    assert.equal(latest.health.sachet.ok, false);
    assert.ok(latest.health.sachet.warnings.some((w) => /DOCTYPE/.test(w)), 'hostile CAP reported as warning');
    assert.ok(latest.health.sachet.warnings.some((w) => /allowlist/.test(w)), 'off-allowlist CAP link blocked');
    const events = JSON.parse(await readFile(path.join(env.dataDir, 'events.json'), 'utf8'));
    assert.ok(events.every((e) => e.baseline === true));

    /* Run 2: nothing changed, nothing sent. */
    const r2 = await run(base(env, { now: '2026-10-23T06:30:00Z' }));
    assert.equal(r2.fresh.length, 0);
    assert.equal(r2.messages.length, 0);

    /* Run 3: the cyclone escalates to Red -> exactly one new critical alert. */
    const gdacsFile = path.join(env.fixtures, 'www.gdacs.org_gdacsapi_api_events_geteventlist_SEARCH');
    const gdacs = JSON.parse(await readFile(gdacsFile, 'utf8'));
    gdacs.features[0].properties.alertlevel = 'Red';
    await writeFile(gdacsFile, JSON.stringify(gdacs));
    const r3 = await run(base(env, { now: '2026-10-23T07:00:00Z' }));
    assert.deepEqual(r3.fresh.map((c) => c.key), ['gdacs:TC-1000123:Red']);
    assert.equal(r3.messages.length, 2);
    assert.match(r3.messages[0], /^\[CRITICAL\] GDACS Red/);
    assert.match(r3.messages[1], /degraded: sachet/i, 'third run with unreadable documents');
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('an alert that stays active is sent once, not again when the dedupe window passes', async () => {
  const env = await setup();
  try {
    const r1 = await run(base(env));
    const day = 24 * 3600 * 1000;
    let last = null;
    for (let d = 1; d <= 4; d++) last = await run(base(env, { now: new Date(Date.parse(NOW) + d * day).toISOString() }));
    const firstKeys = new Set(r1.candidates.map((c) => c.key));
    const repeated = last.fresh.filter((c) => firstKeys.has(c.key)).map((c) => c.key);
    assert.deepEqual(repeated, [], 'still-active alerts are not re-sent after 3 days');
    assert.ok(!last.candidates.some((c) => c.rule === 'cyclone_track'), 'no cyclone approach alert once the closest approach is past');
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('a source failing three runs in a row sends one degraded notice, then one recovery notice', async () => {
  const env = await setup();
  try {
    await run(base(env));
    const usgsFile = path.join(env.fixtures, 'earthquake.usgs.gov_earthquakes_feed_v1.0_summary_2.5_day.geojson');
    const saved = await readFile(usgsFile, 'utf8');
    await rm(usgsFile);

    const notices = [];
    for (let i = 1; i <= 4; i++) {
      const r = await run(base(env, { now: `2026-10-23T${String(6 + i).padStart(2, '0')}:00:00Z` }));
      assert.deepEqual(r.failures, ['quakes']);
      notices.push(...r.messages.filter((m) => /degraded/i.test(m)));
    }
    assert.equal(notices.length, 1, 'degraded notice sent once');

    await writeFile(usgsFile, saved);
    const recovered = await run(base(env, { now: '2026-10-23T11:30:00Z' }));
    assert.ok(recovered.messages.some((m) => /recovered: quakes/i.test(m)));
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('all sources failing marks the run failed (so GitHub emails the owner)', async () => {
  const env = await setup();
  try {
    const empty = path.join(env.dir, 'empty');
    await cp(FIXTURES, empty, { recursive: true, filter: (src) => src === FIXTURES });
    const r = await run(base(env, { fixturesDir: empty }));
    assert.equal(r.allFailed, true);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('invalid config is rejected before any network access', async () => {
  const env = await setup();
  try {
    await assert.rejects(run(base(env, { configJson: JSON.stringify({ zones: [] }) })), /zones must be a non-empty array/);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('a state schema change re-parses SACHET and re-baselines without notifying', async () => {
  const env = await setup();
  try {
    await run(base(env));
    const statePath = path.join(env.dataDir, 'state.json');
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    state.schema = 1;
    for (const a of Object.values(state.sachetActive)) a.places = [];
    await writeFile(statePath, JSON.stringify(state));

    const r = await run(base(env, { now: '2026-10-23T06:30:00Z' }));
    assert.equal(r.messages.length, 1);
    assert.match(r.messages[0], /monitor reconfigured/i, 'treated as a fresh baseline, not a burst of alerts');
    const after = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(after.schema, 5);
    assert.deepEqual(after.sachetActive['IN-1002_43'].places.map((p) => p.name), ['Salem'], 'alerts re-parsed with locations');
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('heartbeat outcome is published without exposing the URL', async () => {
  const env = await setup();
  try {
    const calls = [];
    const fakeFetch = async (url) => { calls.push(String(url)); return { status: 200 }; };
    const secretUrl = 'https://hc-ping.com/00000000-0000-0000-0000-000000000000';
    const telegram = { telegramToken: 'test-token', telegramChatId: '1', telegramFetch: async () => new Response('{"ok":true,"result":[]}') };
    const r = await run(base(env, { ...telegram, healthcheckUrl: secretUrl, heartbeatFetch: fakeFetch }));
    assert.deepEqual(calls, [secretUrl]);
    assert.equal(r.latest.heartbeat.ok, true);
    assert.equal(r.latest.heartbeat.signal, 'success');
    const published = await readFile(path.join(env.dataDir, 'latest.json'), 'utf8');
    assert.ok(!published.includes('00000000-0000'), 'ping URL never written to published data');

    const none = await run(base(env, { now: '2026-10-23T06:30:00Z' }));
    assert.deepEqual([none.latest.heartbeat.configured, none.latest.heartbeat.ok], [false, false]);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('flights refresh at most every 25 minutes and never trigger degraded notices', async () => {
  const env = await setup();
  try {
    await run(base(env));
    const statePath = path.join(env.dataDir, 'state.json');
    const first = JSON.parse(await readFile(statePath, 'utf8')).flightsFetchedAt;

    await run(base(env, { now: '2026-10-23T06:15:00Z' }));
    assert.equal(JSON.parse(await readFile(statePath, 'utf8')).flightsFetchedAt, first, 'skipped within 25 minutes');

    await rm(path.join(env.fixtures, 'opensky-network.org_api_states_all'));
    const notices = [];
    for (let i = 1; i <= 4; i++) {
      const r = await run(base(env, { now: `2026-10-23T${String(6 + i).padStart(2, '0')}:00:00Z` }));
      assert.deepEqual(r.failures, ['flights']);
      assert.equal(r.allFailed, false, 'an auxiliary failure is not a total failure');
      notices.push(...r.messages.filter((m) => /degraded/i.test(m)));
    }
    assert.equal(notices.length, 0, 'no degraded notice for an auxiliary source');
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('satellite TLEs fall back to AMSAT when CelesTrak fails', async () => {
  const env = await setup();
  try {
    await rm(path.join(env.fixtures, 'celestrak.org_NORAD_elements_gp.php'));
    const r = await run(base(env));
    assert.ok(!r.failures.includes('satellites'));
    const tle = JSON.parse(await readFile(path.join(env.dataDir, 'tle.json'), 'utf8'));
    assert.deepEqual(tle.groups.map((g) => g.source), ['AMSAT']);
    assert.ok(tle.groups[0].tle.includes('1 25544U'));
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('ships: published from the AIS window; a broken stream never degrades the monitor', async () => {
  const env = await setup();
  const position = (mmsi, lat, lng) => JSON.stringify({
    MessageType: 'PositionReport', MetaData: { MMSI: mmsi, ShipName: 'COASTAL TRADER', time_utc: '2026-10-23 05:59:30.000000 +0000 UTC' },
    Message: { PositionReport: { Latitude: lat, Longitude: lng, Sog: 10, Cog: 45, TrueHeading: 45, NavigationalStatus: 0, Valid: true } }
  });
  const connect = (messages, fail) => async (url, { onMessage, onClose }) => {
    if (fail) throw new Error('connect ECONNREFUSED');
    return { send: () => setTimeout(() => messages.forEach(onMessage), 1), close: () => onClose('closed by client') };
  };
  try {
    const r1 = await run(base(env, { aisKey: 'test-key', shipsListenMs: 20, shipsConnect: connect([position(419000777, 13.1, 80.4)]) }));
    assert.equal(r1.latest.health.ships.ok, true);
    const snap = JSON.parse(await readFile(path.join(env.dataDir, 'ships.json'), 'utf8'));
    assert.equal(snap.ships.length, 1);
    const row = Object.fromEntries(snap.fields.map((f, i) => [f, snap.ships[0][i]]));
    assert.deepEqual([row.mmsi, row.name, row.lat, row.sog], [419000777, 'COASTAL TRADER', 13.1, 10]);

    for (let i = 0; i < 3; i++) {
      const r = await run(base(env, { aisKey: 'test-key', shipsListenMs: 20, shipsConnect: connect([], true) }));
      assert.equal(r.latest.health.ships.ok, false);
      assert.ok(!r.messages.some((m) => /degraded/i.test(m)), 'ships is auxiliary: no degraded notice');
    }
    const kept = JSON.parse(await readFile(path.join(env.dataDir, 'ships.json'), 'utf8'));
    assert.equal(kept.ships.length, 1, 'last good snapshot stays published');

    const noKey = await run(base(env));
    assert.equal(noKey.latest.health.ships, undefined, 'no key: source absent, not failing');
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('a storm left without a current track is reported once, without marking the source failed', async () => {
  const env = await setup();
  try {
    const listFile = path.join(env.fixtures, 'www.gdacs.org_gdacsapi_api_events_geteventlist_SEARCH');
    const geomFile = path.join(env.fixtures, 'www.gdacs.org_gdacsapi_api_polygons_getgeometry');
    const list = JSON.parse(await readFile(listFile, 'utf8'));
    const track = await readFile(geomFile, 'utf8');
    let tick = 0;
    /* 'new' is a fresh advisory whose geometry cannot be had; 'down' is a failed storm list. */
    const poll = async (episode, step) => {
      list.features[0].properties.episodeid = episode;
      if (step === 'down') await rm(listFile, { force: true });
      else await writeFile(listFile, JSON.stringify(list));
      await writeFile(geomFile, step === 'ok' ? track : '{"features":[]}');
      const r = await run(base(env, { now: new Date(Date.parse(NOW) + tick++ * 15 * 60000).toISOString() }));
      return { ...r, notices: r.messages.filter((m) => /cyclone track missing or out of date/i.test(m)) };
    };

    for (const step of ['new', 'new']) assert.equal((await poll(1, step)).notices.length, 0);
    assert.equal((await poll(1, 'down')).notices.length, 0, 'a failed list does not count');
    const third = await poll(1, 'new');
    assert.equal(third.notices.length, 1);
    assert.match(third.notices[0], /MONTHA/);
    const health = third.latest.health.cyclones;
    assert.deepEqual([health.ok, health.failures, health.error], [true, 0, null]);
    assert.match(health.warnings[0], /MONTHA/);
    assert.equal(third.allFailed, false);
    assert.equal((await poll(1, 'new')).notices.length, 0, 'once per episode');

    const good = await poll(1, 'ok');
    assert.equal(good.latest.health.cyclones.warnings, undefined);
    /* A later advisory failing leaves the older track standing in, which counts too. */
    for (const step of ['new', 'new']) assert.equal((await poll(2, step)).notices.length, 0);
    assert.equal((await poll(2, 'new')).notices.length, 1, 're-armed by current geometry');
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('a storm list reply without a features array is a failed fetch: the known storm and its warning stay', async () => {
  const env = await setup();
  try {
    const listFile = path.join(env.fixtures, 'www.gdacs.org_gdacsapi_api_events_geteventlist_SEARCH');
    const good = await readFile(listFile, 'utf8');
    let tick = 0;
    const poll = async (body) => {
      await writeFile(listFile, body);
      return run(base(env, { now: new Date(Date.parse(NOW) + tick++ * 15 * 60000).toISOString() }));
    };
    const tracks = (r) => r.candidates.filter((c) => c.rule === 'cyclone_track').map((c) => c.key);
    const storms = (r) => r.latest.layers.cyclones.map((s) => s.name);

    const first = await poll(good);
    assert.deepEqual(tracks(first), ['cyclone:1000123:150']);

    for (const body of ['{}', '{"type":"FeatureCollection","features":null}', '{"features":{}}', 'null']) {
      const bad = await poll(body);
      assert.deepEqual([bad.latest.health.cyclones.ok, storms(bad), tracks(bad)], [false, ['MONTHA'], tracks(first)], body);
      assert.deepEqual(bad.fresh.filter((c) => c.kind === 'cyclone'), [], body);
      assert.ok(!bad.messages.some((m) => /MONTHA|recovered/i.test(m)), body);
    }
    const back = await poll(good);
    assert.equal(back.latest.health.cyclones.ok, true);
    assert.deepEqual(back.fresh.filter((c) => c.kind === 'cyclone'), [], 'the storm is not announced again');

    const none = await poll('{"type":"FeatureCollection","features":[]}');
    assert.deepEqual([none.latest.health.cyclones.ok, none.latest.health.cyclones.error, storms(none), tracks(none)], [true, null, [], []]);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});
