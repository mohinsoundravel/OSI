import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from '../index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NOW = Date.parse('2026-10-23T06:00:00Z');
const HOUR = 3600 * 1000;
/* Accepts every message, so keys are settled as they are in production. */
const answering = (status) => ({ telegramToken: 't', telegramChatId: '1', telegramFetch: async () => ({ ok: status === 200, status, json: async () => ({ ok: status === 200, result: [] }) }) });

/* One quake in Tamil Nadu whose magnitude and tsunami flag the test revises between runs. */
async function withQuake(body) {
  const dir = await mkdtemp(path.join(tmpdir(), 'osi-quake-'));
  const fixtures = path.join(dir, 'fixtures');
  const dataDir = path.join(dir, 'data');
  await cp(path.join(HERE, 'fixtures'), fixtures, { recursive: true });
  const at = async (hours, mag, tsunami = 0, status = 200) => {
    const features = mag ? [{ id: 'q1', properties: { mag, place: 'Tamil Nadu', time: NOW, tsunami }, geometry: { coordinates: [78.4, 11.2, 10] } }] : [];
    await writeFile(path.join(fixtures, 'earthquake.usgs.gov_earthquakes_feed_v1.0_summary_2.5_day.geojson'), JSON.stringify({ features }));
    const r = await run({ dataDir, fixturesDir: fixtures, configPath: path.join(HERE, 'monitor.test-config.json'), now: new Date(NOW + hours * HOUR).toISOString(), log: () => {}, ...answering(status) });
    return r.messages.join('\n').match(/M\d\.\d earthquake/g)?.join() || '';
  };
  try {
    await at(0);
    await body(at, path.join(dataDir, 'state.json'), path.join(dataDir, 'events.json'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('an upgraded or tsunami-flagged quake is sent again, once per step up', () => withQuake(async (at) => {
  assert.equal(await at(1, 5.0), 'M5.0 earthquake');
  assert.equal(await at(2, 5.8), 'M5.8 earthquake');
  assert.equal(await at(3, 6.8), 'M6.8 earthquake');
  assert.equal(await at(4, 6.8, 1), 'M6.8 earthquake');
  assert.equal(await at(5, 6.8, 1), '');
}));

test('a downward revision or flapping at a tier edge sends nothing', () => withQuake(async (at, stateFile) => {
  await at(1, 5.0);
  await at(2, 6.5);
  for (const [h, mag] of [[3, 6.4], [4, 6.5], [5, 6.4]]) assert.equal(await at(h, mag), '');
  /* Past the dedupe window while still listed, stepping down through every tier. */
  for (let day = 1; day <= 4; day++) assert.equal(await at(day * 24, 6.5), '');
  assert.equal(await at(97, 5.8), '');
  assert.equal(await at(98, 5.0), '');
  for (let day = 5; day <= 9; day++) assert.equal(await at(day * 24, 5.0), '');
  assert.equal(await at(217, 6.5), '');
  const { notified } = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.ok(Object.keys(notified).filter((k) => k.startsWith('usgs:')).length <= 2, 'at most one marker per tier sent');
}));

/* Rewrites the saved quake keys to the form written before they carried a tier. */
async function toOldKeys(stateFile, edit = () => {}) {
  const state = JSON.parse((await readFile(stateFile, 'utf8')).replaceAll('usgs:q1:critical', 'usgs:q1'));
  edit(state);
  await writeFile(stateFile, JSON.stringify(state));
}

test('a quake already sent under the old key is not sent again, but a later upgrade is', () => withQuake(async (at, stateFile) => {
  await at(1, 6.8);
  await toOldKeys(stateFile, (state) => assert.ok(state.notified['usgs:q1']));
  assert.equal(await at(2, 6.8), '');
  assert.equal(await at(3, 5.8), '');
  assert.equal(await at(4, 6.8, 1), 'M6.8 earthquake');
}));

test('a quake given up under the old key is not queued as new', () => withQuake(async (at, stateFile) => {
  await at(1, 6.8);
  await toOldKeys(stateFile, (state) => {
    state.undelivered['usgs:q1'] = state.notified['usgs:q1'];
    delete state.notified['usgs:q1'];
  });
  assert.equal(await at(2, 6.8), '');
}));

test('a quake held under the old key is sent once and not recorded twice', () => withQuake(async (at, stateFile, eventsFile) => {
  await at(1, 6.8);
  await toOldKeys(stateFile, (state) => {
    state.held['usgs:q1'] = state.notified['usgs:q1'];
    delete state.notified['usgs:q1'];
  });
  assert.equal(await at(2, 6.8), 'M6.8 earthquake');
  assert.equal(await at(3, 6.8), '');
  const events = JSON.parse(await readFile(eventsFile, 'utf8'));
  assert.equal(events.filter((e) => e.rule === 'usgs_quake').length, 1);
}));

test('a quake queued under the old key is not queued again, and keeps its requeue count', () => withQuake(async (at, stateFile) => {
  await at(1, 6.8, 0, 502);
  await toOldKeys(stateFile, (state) => {
    assert.deepEqual(state.outbox.flatMap((e) => e.keys), ['usgs:q1']);
    state.requeued['usgs:q1'] = 2;
  });
  assert.equal(await at(2, 6.8, 0, 502), '');
  const { requeued } = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.deepEqual(requeued, { 'usgs:q1:critical': 2 });
}));

test('a downward revision while the higher tier is still queued replaces the queued message', () => withQuake(async (at, stateFile) => {
  await at(1, 6.8, 0, 502);
  assert.equal(await at(2, 5.8, 0, 502), 'M5.8 earthquake');
  const { outbox } = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.deepEqual(outbox.filter((e) => /earthquake/.test(e.text)).map((e) => e.keys), [['usgs:q1:high']], 'only the current magnitude waits');
}));
