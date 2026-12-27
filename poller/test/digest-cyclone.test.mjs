import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildMorningDigest } from '../digest.mjs';

const now = Date.parse('2026-10-25T01:31:00Z');
const storm = { eventId: '1', name: 'MONTHA', alertLevel: 'Orange', maxWindKmh: 120, lat: 14.5, lng: 86, landfall: { near: 'Pulicat', at: '2026-10-24T20:00:00Z' } };
const digest = (cyclones, health) => buildMorningDigest({ latest: { health, layers: { cyclones } }, now });
const failing = { cyclones: { ok: false, lastOk: '2026-10-23T00:30:00Z' } };

test('a failing cyclone source with an empty snapshot is unknown, not an all-clear', () => {
  const text = digest([], failing);
  assert.match(text, /Cyclones: unknown, the cyclone source is failing \(last good check 23\/10 06:00 IST\)/);
  assert.doesNotMatch(text, /none active/);
});

test('a failing cyclone source shows old storms only as last known', () => {
  const text = digest([storm], failing);
  assert.match(text, /Cyclones: unknown, the cyclone source is failing \(last good check 23\/10 06:00 IST\)/);
  assert.match(text, /Last known, may be out of date:\n- MONTHA /);
  assert.match(text, /landfall was forecast near Pulicat about 25\/10 01:30 IST/);
  assert.doesNotMatch(text, /track crossed|Cyclones \(North Indian Ocean\):/);
});

test('a failing cyclone source that never answered has no last check time', () => {
  assert.match(digest([], { cyclones: { ok: false, lastOk: null } }), /Cyclones: unknown, the cyclone source is failing\./);
});

test('a healthy or disabled cyclone source keeps the usual lines', () => {
  for (const health of [{ cyclones: { ok: true } }, {}, undefined]) {
    assert.match(digest([], health), /\nCyclones: none active in the North Indian Ocean\.\n/);
    assert.match(digest([storm], health), /\nCyclones \(North Indian Ocean\):\n- MONTHA .*track crossed the coast near Pulicat/);
  }
});
