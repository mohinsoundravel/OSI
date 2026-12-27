import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { evaluate, SEVERITY_RANK } from '../rules.mjs';
import { buildAlertMessages, flushOutbox } from '../notify.mjs';

const config = JSON.parse(readFileSync(new URL('../../config/monitor.json', import.meta.url), 'utf8'));
const chennai = { name: 'Chennai', lat: 13.08, lng: 80.27 };
const now = Date.parse('2026-11-25T00:00:00Z');

/* Extremely heavy (high) and very heavy (medium) rain districts, and a storm forecast to cross Chennai. */
const districts = (n, peakMm, tag) => Array.from({ length: n }, (_, i) =>
  ({ id: `${tag}${i}`, name: `${tag}-${i}`, lat: chennai.lat, lng: chennai.lng, peakMm, peakDate: '2026-11-26', next72: 400 }));
const storm = (maxWindKmh) => ({
  eventId: '7', name: 'TEST', alertLevel: 'Orange', maxWindKmh, lat: chennai.lat, lng: 84, source: 'JTWC',
  track: [{ t: '2026-11-25T00:00:00Z', lat: chennai.lat, lng: 84 }, { t: '2026-11-26T00:00:00Z', lat: chennai.lat, lng: chennai.lng }]
});
const event = (data) => evaluate({ config: { ...config, cyclones: { ...config.cyclones, places: [chennai] } }, data, now });
/* Queued the way index.mjs does it. */
const entries = (alerts, queuedAt) => buildAlertMessages(alerts).map((m) =>
  ({ text: m.text, keys: m.alerts.map((a) => a.key), rank: SEVERITY_RANK[m.alerts[0].severity], queuedAt, attempts: 0 }));

test('in a big event the cyclone is sent in full ahead of rain of the same severity', () => {
  const alerts = event({
    rain: [...districts(12, 250, 'wet'), ...districts(3, 150, 'damp')],
    cyclones: [storm(70)],
    gdacs: [{ id: 'red', type: 'Flood', name: 'x', alertLevel: 'Red', lat: chennai.lat, lng: chennai.lng }]
  });
  const cyclone = alerts.find((a) => a.kind === 'cyclone');
  assert.equal(cyclone.severity, 'high');
  const messages = buildAlertMessages(alerts);

  assert.deepEqual(messages[0].alerts.map((a) => a.severity), ['critical']);
  assert.deepEqual(messages[1].alerts, [cyclone]);
  assert.ok(messages[1].text.includes(cyclone.summary), 'sent as its own message, not a digest line');
  assert.deepEqual(messages.flatMap((m) => m.alerts.map((a) => a.key)).sort(), alerts.map((a) => a.key).sort());
  const ranks = messages.flatMap((m) => m.alerts.map((a) => SEVERITY_RANK[a.severity]));
  assert.deepEqual(ranks, [...ranks].sort((a, b) => b - a));
});

test('a medium cyclone is listed ahead of medium rain and behind all high rain', () => {
  const alerts = event({ rain: [...districts(3, 150, 'damp'), ...districts(9, 250, 'wet')], cyclones: [{ ...storm(70), track: [
    { t: '2026-11-25T00:00:00Z', lat: 15.5, lng: 84 }, { t: '2026-11-26T00:00:00Z', lat: 15.5, lng: chennai.lng }
  ] }] });
  const order = buildAlertMessages(alerts).flatMap((m) => m.alerts.map((a) => `${a.severity} ${a.kind}`));
  assert.deepEqual(order, [...Array(9).fill('high rain'), 'medium cyclone', ...Array(3).fill('medium rain')]);
});

test('an official rain warning keeps its place ahead of other alerts of the same severity', () => {
  const official = { identifier: 'imd1', severity: 'Extreme', kinds: ['rain'], event: 'Extremely heavy rain', headline: 'Red alert: extremely heavy rain',
    description: '', instruction: 'Move to higher ground.', areaDesc: 'Chennai', senderName: 'IMD', places: [chennai], polygons: [], circles: [] };
  const alerts = event({
    sachet: { imd1: official },
    squawks: Array.from({ length: 8 }, (_, i) => ({ icao24: `a${i}`, squawk: '7700', lat: chennai.lat, lng: chennai.lng }))
  });
  assert.deepEqual(alerts.map((a) => a.severity), Array(9).fill('high'));
  const [first] = buildAlertMessages(alerts);
  assert.deepEqual(first.alerts.map((a) => a.key), ['sachet:imd1']);
  assert.match(first.text, /Advice: Move to higher ground\./);
});

test('an older rain backlog is neither given up nor lost when a cyclone joins the queue in a long outage', async () => {
  const older = entries(event({ rain: districts(20, 250, 'old') }), now - 3600000);
  const added = entries(event({ rain: districts(10, 250, 'new'), cyclones: [storm(70)] }), now);
  const state = { outbox: [...older, ...added] };
  const keys = state.outbox.flatMap((e) => e.keys).sort();
  for (let run = 0; run < 13; run++) {
    const { gaveUp, dropped } = await flushOutbox(state, { live: true, deliver: async () => ({ ok: false, status: 502 }) }, { now: now + run });
    assert.deepEqual([...gaveUp, ...dropped], []);
  }
  const sent = [];
  while (state.outbox.length) {
    const { delivered, gaveUp } = await flushOutbox(state, { live: true, deliver: async () => ({ ok: true }) }, { now: now + 20 });
    assert.deepEqual(gaveUp, []);
    sent.push(...delivered);
  }
  assert.deepEqual(sent.flatMap((e) => e.keys).sort(), keys);
});
