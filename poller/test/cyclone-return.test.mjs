/* A storm whose closest point is behind it still warns if it is forecast to stay or come back,
   and a storm that is leaving raises nothing. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { evaluate } from '../rules.mjs';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const config = { zones: [], cyclones: { places: [{ name: 'Chennai', lat: 13.08, lng: 80.3 }, { name: 'Cuddalore', lat: 11.75, lng: 80.3 }] } };
/* [hours from now, km east of Chennai] */
const track = (...points) => points.map(([h, km]) => ({ t: new Date(NOW + h * 3600000).toISOString(), lat: 13.08, lng: 80.3 + km / 108.31 }));
const alerts = (points, extra = {}) => evaluate({
  config, now: NOW,
  data: { cyclones: [{ eventId: '1', name: 'TEST', maxWindKmh: 120, alertLevel: 'Orange', source: 'JTWC', lat: 13, lng: 82, track: points, ...extra }] }
}).filter((a) => a.rule === 'cyclone_track');
const keys = (points) => alerts(points).map((a) => a.key);

test('cyclone return: a storm moving away raises nothing, at any distance it passes', () => {
  assert.deepEqual(keys(track([-24, 55], [0, 140], [24, 350])), []);
  assert.deepEqual(keys(track([-24, 55], [-12, 160], [0, 250], [12, 320], [36, 600])), []);
  assert.deepEqual(keys(track([-24, 55], [0, 80], [24, 130])), []);
  /* Its track has ended. */
  assert.deepEqual(keys(track([-36, 200], [-24, 55], [-12, 90])), []);
});

test('cyclone return: a small dip in the distance is not a return', () => {
  assert.deepEqual(keys(track([-24, 55], [0, 120], [6, 180], [12, 165], [36, 400])), []);
});

test('cyclone return: a storm closing on the next place along the coast is still warned', () => {
  const south = [[-24, 13.08], [0, 12.42], [12, 11.75], [24, 10.6]]
    .map(([h, lat]) => ({ t: new Date(NOW + h * 3600000).toISOString(), lat, lng: h < 0 ? 80.8 : 81 }));
  assert.match(alerts(south)[0].title, /of Cuddalore$/);
});

test('cyclone return: a storm that loops back gets the warning for the return', () => {
  const [a] = alerts(track([-24, 55], [0, 250], [24, 70]), { landfall: { near: 'Chennai', at: new Date(NOW - 24 * 3600000).toISOString() } });
  assert.equal(a.key, 'cyclone:1:150:severe');
  assert.match(a.title, /within 70 km of Chennai$/);
  assert.match(a.summary, /Closest approach about 29\/12 17:30 IST/);
  assert.doesNotMatch(a.summary, /landfall/);
  /* Still close now, going out and returning to a little farther than it is now. */
  assert.deepEqual(keys(track([-12, 40], [0, 60], [12, 250], [36, 75])), ['cyclone:1:150:severe']);
  /* The return is weighed by its own distance, not by the pass already made. */
  assert.deepEqual(keys(track([-24, 55], [0, 500], [24, 280])), ['cyclone:1:300:severe']);
  assert.deepEqual(keys(track([-24, 55], [0, 700], [24, 450])), []);
});

test('cyclone return: a stalled storm keeps its warning', () => {
  assert.deepEqual(keys(track([-24, 55], [-12, 100], [0, 100], [24, 100], [48, 100])), ['cyclone:1:150:severe']);
  /* Drifting a few kilometres either way. */
  assert.deepEqual(keys(track([-24, 55], [-12, 90], [0, 100], [12, 108], [24, 112], [48, 105])), ['cyclone:1:150:severe']);
});

/* The same track, evaluated hour by hour after the pass. */
const hourly = (cfg, points, from, to) => {
  const seen = new Set();
  for (let h = from; h <= to; h++) {
    const data = { cyclones: [{ eventId: '1', name: 'TEST', maxWindKmh: 120, lat: 13, lng: 82, track: points }] };
    for (const a of evaluate({ config: cfg, data, now: NOW + h * 3600000 })) if (a.rule === 'cyclone_track') seen.add(a.key);
  }
  return [...seen];
};

test('cyclone return: a storm leaving slowly raises nothing on any later run', () => {
  for (const closest of [100, 130, 280]) {
    for (const speed of [0.2, 0.5, 1, 1.25]) {
      const leaving = track(...[0, 24, 48, 72].map((h) => [h, closest + speed * h]));
      assert.deepEqual(hourly(config, leaving, 7, 60), [], `closest ${closest} km, ${speed} km/h`);
    }
  }
});

test('cyclone return: a storm that left and then stopped farther out raises nothing', () => {
  assert.deepEqual(keys(track([-24, 55], [-12, 200], [0, 200], [24, 200], [48, 200])), []);
});

test('cyclone return: a storm going down the coast raises no wider ring than its pass', () => {
  const real = JSON.parse(readFileSync(new URL('../../config/monitor.json', import.meta.url), 'utf8'));
  const south = Array.from({ length: 13 }, (_, i) => ({ t: new Date(NOW + i * 6 * 3600000).toISOString(), lat: 13 - i * 0.36, lng: 82.6 }));
  const later = hourly(real, south, 7, 66).filter((k) => !/:300(:severe)?$/.test(k));
  assert.deepEqual(later, []);
});
