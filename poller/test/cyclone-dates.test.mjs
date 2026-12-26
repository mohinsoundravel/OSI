/* GDACS track point keys are MMDDhhmm with no year; it comes from the advisory time. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCycloneGeometry } from '../sources/cyclones.mjs';

const point = (key) => ({
  type: 'Feature',
  properties: { Class: 'Point_Polygon_Point_0', key },
  geometry: { type: 'Polygon', coordinates: [[[84, 11], [84.1, 11], [84.1, 11.1], [84, 11]]] }
});
const times = (keys, issuedAt) => parseCycloneGeometry({ features: keys.map(point) }, { issuedAt }).track.map((p) => p.t);

test('cyclone dates: a December advisory dates January forecast points in the next year', () => {
  assert.deepEqual(times(['12311800', '01010600'], '2026-12-31T18:00:00Z'), ['2026-12-31T18:00:00.000Z', '2027-01-01T06:00:00.000Z']);
});

test('cyclone dates: a January advisory dates December past points in the previous year', () => {
  assert.deepEqual(times(['12310000', '01010000'], '2027-01-01T06:00:00Z'), ['2026-12-31T00:00:00.000Z', '2027-01-01T00:00:00.000Z']);
});

test('cyclone dates: a leap day is dated in the leap year, from either side of it', () => {
  assert.deepEqual(times(['02290600'], '2028-02-28T00:00:00Z'), ['2028-02-29T06:00:00.000Z']);
  assert.deepEqual(times(['02290600'], '2028-03-01T00:00:00Z'), ['2028-02-29T06:00:00.000Z']);
});

test('cyclone dates: a day that does not exist near the advisory is dropped, not rolled over', () => {
  assert.deepEqual(times(['02290600', '02310000'], '2027-03-01T00:00:00Z'), []);
});
