/* Behaviour that `npm run mutate` showed no other test would miss if it broke. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { evaluate, sachetSeverity } from '../rules.mjs';
import { parseCapPolygon, zonesForArea } from '../lib/geo.mjs';
import { classifyKinds, fetchSachet } from '../sources/sachet.mjs';
import { buildAlertMessages, flushOutbox, formatAlert } from '../notify.mjs';
import { muteCommand } from '../feedback.mjs';
import { run } from '../index.mjs';

const NOW = Date.parse('2026-11-25T00:00:00Z');
const zones = [{ id: 'z-tn', name: 'Tamil Nadu', lat: 11.0, lng: 78.6, radiusKm: 450 }];
const config = { zones, cyclones: { places: [{ name: 'Chennai', lat: 13.08, lng: 80.4 }] } };
const rules = (data) => evaluate({ config, data, now: NOW });
const alert = (severity, extra = {}) => ({ severity, origin: 'official', source: 'IMD', title: `${severity} alert`, ...extra });

const cap = (extra) => ({
  identifier: 'X', urgency: 'Expected', severity: 'Severe', kinds: ['flood'], event: 'Flood', headline: 'Flood warning',
  description: '', areaDesc: 'Coastal Tamil Nadu', polygons: [], circles: [], places: [], ...extra
});

test('an official alert with Unknown CAP severity is still medium, not low', () => {
  assert.equal(sachetSeverity(cap({ severity: 'Unknown' }), 'flood'), 'medium');
});

test('a state-wide alert naming only Puducherry is placed in the covered zone', () => {
  for (const areaDesc of ['Puducherry coast', 'Pondicherry']) {
    assert.deepEqual(rules({ sachet: { X: cap({ areaDesc }) } })[0]?.zones, ['Tamil Nadu'], areaDesc);
  }
});

test('an official alert marked as past is not raised', () => {
  assert.deepEqual(rules({ sachet: { X: cap({ urgency: 'Past' }) } }), []);
});

test('earthquake severity steps at M5.5 and M6.5, and a tsunami flag overrides the magnitude floor', () => {
  const severity = (mag, tsunami = false) => rules({ quakes: [{ id: 'q', mag, tsunami, place: 'x', lat: 11, lng: 79 }] })[0]?.severity;
  assert.deepEqual([4.4, 4.5, 5.5, 6.5].map((m) => severity(m)), [undefined, 'medium', 'high', 'critical']);
  assert.equal(severity(4.0, true), 'critical');
});

/* A weak storm standing `north` degrees from Chennai, its closest approach `hoursAgo` hours before now. */
const cyclones = (north, hoursAgo = 0) => rules({ cyclones: [{
  eventId: '7', name: 'TEST', maxWindKmh: 60, lat: 13.08 + north, lng: 80.4, source: 'JTWC',
  track: [{ t: new Date(NOW - hoursAgo * 3600 * 1000).toISOString(), lat: 13.08 + north, lng: 80.4 }]
}] });

test('a storm passing 100 km away is high: the nearest distance band reaches 150 km', () => {
  assert.equal(cyclones(0.9)[0].severity, 'high');
  assert.equal(cyclones(1.8)[0].severity, 'medium', 'about 200 km');
});

test('a cyclone stays alerted for 6 hours after its closest approach, then stops', () => {
  assert.equal(cyclones(0.9, 3).length, 1);
  assert.equal(cyclones(0.9, 9).length, 0);
});

test('alert areas match by polygon around the zone and by circle overlap, never for a disabled zone', () => {
  const zone = { id: 'z', lat: 11, lng: 78, radiusKm: 50 };
  /* Every vertex and the centroid are more than 50 km from the zone centre. */
  const polygons = [[[77.5, 10.5], [85, 10.5], [85, 20], [77.5, 20], [77.5, 10.5]]];
  const around = { polygons, circles: [] };
  /* Centre about 110 km away, radius 80 km: only the two radii together reach. */
  const overlapping = { polygons: [], circles: [{ lat: 12, lng: 78, radiusKm: 80 }] };
  for (const area of [around, overlapping]) {
    assert.deepEqual(zonesForArea(area, [zone]).map((z) => z.id), ['z']);
    assert.deepEqual(zonesForArea(area, [{ ...zone, enabled: false }]), []);
  }
});

test('outflow and tsunami wording is classified, not left as a routine "other" alert', () => {
  assert.ok(classifyKinds('Outflow raised to 50,000 cusecs').includes('dam'));
  assert.ok(classifyKinds('Tsunami warning for the east coast').includes('tsunami'));
});

const FEED = 'https://sachet.ndma.gov.in/feed';
const read = (response, prev) => fetchSachet({ http: { getText: async () => response }, feeds: [FEED], prev, now: NOW });

test('a carried alert with no expiry time stays active', async () => {
  const r = await read({ notModified: true }, { A: { identifier: 'A', link: 'https://x/A', expires: null } });
  assert.deepEqual(Object.keys(r.active), ['A']);
});

test('a feed that answers with no items counts as failed, not as all quiet', async () => {
  const r = await read({ text: '<html><body>Site under maintenance</body></html>' });
  assert.equal(r.feedsOk, 0);
  assert.equal(r.errors.length, 1);
});

test('critical alerts go first, so the per-run message cap cannot push one into a digest', () => {
  const highs = Array.from({ length: 8 }, () => alert('high'));
  const [first] = buildAlertMessages([...highs, alert('critical')]);
  assert.match(first.text, /^\[CRITICAL\]/);
});

test('a message carries the issuer advice and stays within the Telegram limit', () => {
  assert.match(formatAlert(alert('high', { instruction: 'Move to higher ground.' })), /Advice: Move to higher ground\./);
  const [long] = buildAlertMessages([alert('critical', { summary: 'x'.repeat(5000) })]);
  assert.ok(long.text.length <= 3900, `${long.text.length} characters`);
});

test('a queue that cannot be sent is capped at 100, dropping the least severe', async () => {
  const entry = (rank, i) => ({ text: `m${i}`, keys: [`k${i}`], rank, queuedAt: i, attempts: 0 });
  const state = { outbox: [entry(1, 0), ...Array.from({ length: 100 }, (_, i) => entry(3, i + 1))] };
  const { dropped } = await flushOutbox(state, { live: false }, { now: 200 });
  assert.equal(state.outbox.length, 100);
  assert.deepEqual(dropped.map((e) => e.text), ['m0']);
});

/* These configs leave the setting out, so the built-in default is what applies. */
test('by default only Orange and Red GDACS events alert, and rain forecasts only inside zones', () => {
  const event = { id: '1', type: 'Flood', name: 'x', lat: 11, lng: 79 };
  assert.deepEqual(rules({ gdacs: [{ ...event, alertLevel: 'Green' }] }), []);
  assert.equal(rules({ gdacs: [{ ...event, alertLevel: 'Orange' }] }).length, 1);
  const rain = { id: 'r', name: 'x', peakMm: 250, peakDate: '2026-11-26', next72: 300 };
  assert.deepEqual(rules({ rain: [{ ...rain, lat: 28.6, lng: 77.2 }] }), [], 'Delhi is outside the zone');
  assert.equal(rules({ rain: [{ ...rain, lat: 11, lng: 79 }] }).length, 1);
});

test('by default a cyclone is severe from 89 km/h and watched out to 400 km', () => {
  const storm = (north, maxWindKmh) => rules({ cyclones: [{
    eventId: '7', name: 'TEST', maxWindKmh, lat: 13.08 + north, lng: 80.4, source: 'JTWC',
    track: [{ t: new Date(NOW).toISOString(), lat: 13.08 + north, lng: 80.4 }]
  }] })[0]?.severity;
  assert.equal(storm(0.9, 90), 'critical');
  assert.equal(storm(3.2, 60), 'medium', 'about 355 km');
});

test('a polygon needs four points to be an area', () => {
  assert.equal(parseCapPolygon('11,78 12,78 11,78'), null);
});

test('/mute without a number of days lasts 7 days', () => {
  const state = {};
  muteCommand(state, '/mute rain', NOW);
  assert.equal(Date.parse(state.mutes.rain) - NOW, 7 * 24 * 3600 * 1000);
});

test('a rate-limit reply ends the sending for this run', async () => {
  const state = { outbox: [1, 2].map((i) => ({ text: `m${i}`, keys: [], rank: 3, queuedAt: i, attempts: 0 })) };
  let calls = 0;
  await flushOutbox(state, { live: true, deliver: async () => { calls++; return { ok: false, status: 429 }; } }, { now: 10 });
  assert.equal(calls, 1);
});

test('without a dedupeDays setting a sent alert key is remembered for 3 days', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'osi-dedupe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const here = path.dirname(fileURLToPath(import.meta.url));
  await cp(path.join(here, 'fixtures'), path.join(dir, 'fixtures'), { recursive: true });
  const { notify, ...withoutNotify } = JSON.parse(await readFile(path.join(here, 'monitor.test-config.json'), 'utf8'));
  const start = Date.parse('2026-10-23T06:00:00Z');
  const poll = (days) => run({
    dataDir: path.join(dir, 'data'), fixturesDir: path.join(dir, 'fixtures'), configJson: JSON.stringify(withoutNotify),
    now: new Date(start + days * 24 * 3600 * 1000).toISOString(), log: () => {}
  });
  const stateFile = path.join(dir, 'data', 'state.json');
  const remembered = async () => Object.hasOwn(JSON.parse(await readFile(stateFile, 'utf8')).notified, 'test:gone');
  await poll(0);
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  state.notified['test:gone'] = start;
  await writeFile(stateFile, JSON.stringify(state));
  await poll(2);
  assert.ok(await remembered(), 'still remembered after 2 days');
  await poll(4);
  assert.ok(!(await remembered()), 'forgotten after 4 days');
});
