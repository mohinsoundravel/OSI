import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from '../index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = path.join(HERE, 'monitor.test-config.json');
const DAM = 'sachet:IN-1002_43';
const RIVER = 'river:vaigai-dam:high';
const DAM_TEXT = /Mettur/;
const at = (minutes) => new Date(Date.parse('2026-10-23T06:00:00Z') + minutes * 60000).toISOString();
const LATER = at(10 * 1440);

/* A baseline run, then the dam warning and the river rise are made new again under the given mutes. */
async function scenario(t, mutes, body) {
  const dir = await mkdtemp(path.join(tmpdir(), 'osi-mute-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixtures = path.join(dir, 'fixtures');
  const dataDir = path.join(dir, 'data');
  await cp(path.join(HERE, 'fixtures'), fixtures, { recursive: true });
  const sent = [];
  const telegramFetch = async (url, init) => {
    if (!String(url).endsWith('/sendMessage')) return new Response('{"ok":true,"result":[]}');
    sent.push(JSON.parse(init.body).text);
    return new Response('{"ok":true}');
  };
  t.mock.method(globalThis, 'fetch', telegramFetch);
  const poll = (minutes, options) => run({
    dataDir, fixturesDir: fixtures, configPath: CONFIG, now: at(minutes), log: () => {},
    telegramToken: 'test-token', telegramChatId: '1', telegramFetch, ...options
  });
  const read = async (name) => JSON.parse(await readFile(path.join(dataDir, name), 'utf8'));
  const edit = async (name, change) => {
    const value = await read(name);
    await writeFile(path.join(dataDir, name), JSON.stringify(change(value) ?? value));
  };
  await poll(0);
  await edit('state.json', (s) => { delete s.notified[DAM]; delete s.notified[RIVER]; s.mutes = mutes; });
  await edit('events.json', (events) => events.filter((e) => e.id !== DAM && e.id !== RIVER));
  sent.length = 0;
  /* Telegram texts that carry each alert, leaving out the digest. */
  const alerts = (pattern) => sent.filter((m) => /^\[HIGH\]/.test(m) && pattern.test(m));
  await body({ poll, read, edit, sent, alerts, fixtures });
}

const MUTED = { sachet: LATER, river: LATER };
const RIVER_TEXT = /River rise forecast: Vaigai/;

test('muted warnings are recorded once however many runs they stay held', (t) => scenario(t, MUTED, async ({ poll, read, alerts, fixtures }) => {
  const first = await poll(15);
  assert.ok(first.fresh.some((c) => c.key === DAM));

  /* The forecast peak moves a day: still the same warning, so no second forecast record. */
  const floodFile = path.join(fixtures, 'flood-api.open-meteo.com_v1_flood');
  const flood = JSON.parse(await readFile(floodFile, 'utf8'));
  const values = flood[0].daily.river_discharge;
  [values[9], values[10]] = [values[10], values[9]];
  await writeFile(floodFile, JSON.stringify(flood));

  const second = await poll(30);
  assert.equal(second.fresh.length, 0);
  await poll(45);
  assert.equal(alerts(DAM_TEXT).length + alerts(RIVER_TEXT).length, 0);
  const events = await read('events.json');
  for (const key of [DAM, RIVER]) assert.equal(events.filter((e) => e.id === key).length, 1, key);
  const state = await read('state.json');
  assert.equal(Object.values(state.forecastChecks).filter((c) => c.pointId === 'vaigai-dam').length, 1);
  for (const key of [DAM, RIVER]) {
    assert.ok(Object.hasOwn(state.held, key), key);
    assert.equal(Object.hasOwn(state.notified, key), false, key);
  }
}));

test('a warning still active after /unmute is sent exactly once', (t) => scenario(t, MUTED, async ({ poll, read, edit, alerts }) => {
  await poll(15);
  await edit('state.json', (s) => { s.mutes = {}; });
  await poll(30);
  await poll(45);
  assert.equal(alerts(DAM_TEXT).length, 1);
  assert.equal(alerts(RIVER_TEXT).length, 1);
  assert.equal((await read('events.json')).filter((e) => e.id === DAM).length, 1);
  const state = await read('state.json');
  assert.ok(Object.hasOwn(state.notified, DAM));
  assert.deepEqual(state.held, {});
}));

test('a warning still active when its mute runs out is sent', (t) => scenario(t, { sachet: at(20) }, async ({ poll, alerts }) => {
  await poll(15);
  assert.equal(alerts(DAM_TEXT).length, 0);
  await poll(30);
  assert.equal(alerts(DAM_TEXT).length, 1);
}));

test('a warning that ended while muted is not sent, and its key ages out', (t) => scenario(t, MUTED, async ({ poll, read, edit, alerts }) => {
  await poll(15);
  await edit('state.json', (s) => { s.mutes = {}; });
  const after = await poll(4 * 1440);
  assert.equal(after.candidates.some((c) => c.key === DAM), false);
  assert.equal(alerts(DAM_TEXT).length, 0);
  assert.equal(Object.hasOwn((await read('state.json')).held, DAM), false);
}));

test('a warning already sent is not held or sent again by a later mute', (t) => scenario(t, {}, async ({ poll, read, edit, alerts }) => {
  await poll(15);
  await edit('state.json', (s) => { s.mutes = MUTED; });
  await poll(30);
  assert.equal(Object.hasOwn((await read('state.json')).held || {}, DAM), false);
  await edit('state.json', (s) => { s.mutes = {}; delete s.held; });
  await poll(45);
  assert.equal(alerts(DAM_TEXT).length, 1);
}));

test('a warning held by config is settled, not kept for later', (t) => scenario(t, MUTED, async ({ poll, read, alerts }) => {
  const config = JSON.parse(await readFile(CONFIG, 'utf8'));
  config.ruleOverrides = { sachet_official: { enabled: false } };
  await poll(15, { configJson: JSON.stringify(config) });
  const state = await read('state.json');
  assert.ok(Object.hasOwn(state.notified, DAM));
  assert.equal(Object.hasOwn(state.held || {}, DAM), false);
  assert.equal(alerts(DAM_TEXT).length, 0);
}));
