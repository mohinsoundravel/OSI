import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from '../index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEY = 'gdacs:TC-1000123:Red';
const at = (minutes) => new Date(Date.parse('2026-10-23T06:00:00Z') + minutes * 60000).toISOString();

/* A baseline run, then the cyclone turns Red: one new critical alert for the Telegram fake. */
async function scenario(t, body) {
  const dir = await mkdtemp(path.join(tmpdir(), 'osi-delivery-'));
  const fixtures = path.join(dir, 'fixtures');
  const dataDir = path.join(dir, 'data');
  await cp(path.join(HERE, 'fixtures'), fixtures, { recursive: true });

  const telegram = { reply: null, down: false, accepted: [], alerts: [], pings: [] };
  const fakeTelegram = async (url, init) => {
    if (!String(url).endsWith('/sendMessage')) return new Response('{"ok":true,"result":[]}');
    const { text } = JSON.parse(init.body);
    if (telegram.down) return new Response('', { status: 502 });
    if (!text.includes('[CRITICAL] GDACS Red')) { telegram.accepted.push(text); return new Response('{"ok":true}'); }
    telegram.alerts.push(text);
    return telegram.reply ? telegram.reply() : new Response('{"ok":true}');
  };
  /* Also covers any request that bypasses the injected fetch: tests never reach the network. */
  t.mock.method(globalThis, 'fetch', fakeTelegram);
  const poll = (minutes, options) => run({
    dataDir, fixturesDir: fixtures, configPath: path.join(HERE, 'monitor.test-config.json'), now: at(minutes), log: () => {},
    telegramToken: 'test-token', telegramChatId: '1', telegramFetch: fakeTelegram,
    healthcheckUrl: 'https://hc.example/ping',
    heartbeatFetch: async (url, init) => { telegram.pings.push({ url: String(url), body: init.body }); return { status: 200 }; },
    ...options
  });
  const read = async (name) => JSON.parse(await readFile(path.join(dataDir, name), 'utf8'));
  try {
    await poll(0);
    const gdacsFile = path.join(fixtures, 'www.gdacs.org_gdacsapi_api_events_geteventlist_SEARCH');
    const gdacs = JSON.parse(await readFile(gdacsFile, 'utf8'));
    gdacs.features[0].properties.alertlevel = 'Red';
    await writeFile(gdacsFile, JSON.stringify(gdacs));
    const refire = async (keys) => {
      const state = await read('state.json');
      for (const k of keys) delete state.notified[k];
      await writeFile(path.join(dataDir, 'state.json'), JSON.stringify(state));
    };
    await body({ dataDir, telegram, poll, read, refire });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('a failed send is retried, marked delayed, and only then counted as notified', (t) => scenario(t, async ({ telegram, poll, read }) => {
  telegram.reply = () => new Response('', { status: 502 });
  const failed = await poll(15);
  assert.equal(telegram.alerts.length, 1);
  assert.equal(Object.hasOwn((await read('state.json')).notified, KEY), false);
  assert.equal(failed.latest.notifications.undelivered.waiting, 1);
  assert.match(telegram.pings.at(-1).url, /\/fail$/);
  assert.match(telegram.pings.at(-1).body, /1 undelivered/);

  telegram.reply = null;
  const retried = await poll(30);
  assert.equal(telegram.alerts.length, 2);
  assert.match(telegram.alerts[1], /^\(delayed\) \[CRITICAL\] GDACS Red/);
  assert.equal(retried.fresh.length, 0, 'a queued alert is not detected a second time');
  assert.ok(Object.hasOwn((await read('state.json')).notified, KEY));
  assert.equal((await read('events.json')).filter((e) => e.id === KEY).length, 1);
  assert.deepEqual(retried.latest.notifications.undelivered, { waiting: 0, gaveUp: 0 });
  assert.doesNotMatch(telegram.pings.at(-1).url, /\/fail$/);

  await poll(45);
  assert.equal(telegram.alerts.length, 2, 'sent once');
}));

test('a queued cyclone message is marked so that it keeps its place', (t) => scenario(t, async ({ telegram, poll, read }) => {
  telegram.reply = () => new Response('', { status: 502 });
  await poll(15);
  assert.equal((await read('state.json')).outbox.find((e) => e.keys.includes(KEY)).cyclone, true);
}));

test('a 429 is not retried before retry_after has passed', (t) => scenario(t, async ({ telegram, poll }) => {
  telegram.reply = () => new Response(JSON.stringify({ ok: false, parameters: { retry_after: 1200 } }), { status: 429 });
  await poll(15);
  telegram.reply = null;
  await poll(30);
  assert.equal(telegram.alerts.length, 1, 'still inside the 20 minute wait');
  await poll(45);
  assert.equal(telegram.alerts.length, 2);
  assert.match(telegram.alerts[1], /^\(delayed\) /);
}));

test('retries stop after a bounded number of attempts and the loss stays visible', (t) => scenario(t, async ({ telegram, poll, read }) => {
  telegram.reply = () => { throw new TypeError('network down'); };
  let last;
  for (let i = 1; i <= 15; i++) last = await poll(15 * i);
  assert.equal(telegram.alerts.length, 12);
  assert.deepEqual(last.latest.notifications.undelivered, { waiting: 0, gaveUp: 1 });
  assert.match(telegram.pings.at(-1).body, /1 undelivered/);
  const state = await read('state.json');
  assert.equal(Object.hasOwn(state.notified, KEY), false);
  assert.ok(Object.hasOwn(state.undelivered, KEY));

  for (let i = 16; i <= 19; i++) {
    await poll(15 * i);
    assert.match(telegram.pings.at(-1).url, /\/fail$/, `run ${i}, after give-up`);
  }
}));

for (const [name, options] of [['a dry run', { dryRun: true }], ['a run without Telegram secrets', { telegramToken: '', telegramChatId: '' }]]) {
  test(`${name} neither sends nor discards the outbox`, (t) => scenario(t, async ({ telegram, poll, read }) => {
    telegram.reply = () => new Response('', { status: 502 });
    await poll(15);
    telegram.reply = null;
    await poll(30, options);
    assert.equal(telegram.alerts.length, 1);
    const state = await read('state.json');
    assert.equal(Object.hasOwn(state.notified, KEY), false);
    assert.equal(state.outbox.filter((e) => e.keys.includes(KEY)).length, 1);

    await poll(45);
    assert.equal(telegram.alerts.length, 2);
    assert.ok(Object.hasOwn((await read('state.json')).notified, KEY));
  }));
}

test('a run that cannot send for lack of Telegram secrets pings /fail, a dry run does not', (t) => scenario(t, async ({ telegram, poll }) => {
  for (const [i, missing] of [{ telegramToken: '' }, { telegramChatId: '' }].entries()) {
    const r = await poll(15 * (i + 1), missing);
    assert.match(telegram.pings.at(-1).url, /\/fail$/, Object.keys(missing)[0]);
    assert.equal(r.latest.heartbeat.signal, 'fail');
  }
  await poll(45, { dryRun: true, telegramToken: '', telegramChatId: '' });
  assert.doesNotMatch(telegram.pings.at(-1).url, /\/fail$/);
}));

test('a given-up critical alert that is still active is queued again once a send succeeds, a limited number of times', (t) => scenario(t, async ({ telegram, poll, read }) => {
  const down = () => new Response('', { status: 502 });
  telegram.reply = down;
  for (let i = 1; i <= 13; i++) await poll(15 * i);
  assert.equal(telegram.alerts.length, 12);

  /* 07:00 IST the next day: the morning digest gets through. */
  const nextMorning = 1170;
  telegram.reply = null;
  await poll(nextMorning);
  await poll(nextMorning + 15);
  assert.equal(telegram.alerts.length, 13);
  assert.ok(Object.hasOwn((await read('state.json')).notified, KEY));
  assert.equal((await read('events.json')).filter((e) => e.id === KEY).length, 1);
  assert.doesNotMatch(telegram.pings.at(-1).url, /\/fail$/);
}));

test('a message that Telegram never accepts is not queued again for ever', (t) => scenario(t, async ({ telegram, poll, read }) => {
  telegram.reply = () => new Response('', { status: 500 });
  /* Every morning digest succeeds, so Telegram is reachable while this one message keeps failing. */
  for (let day = 0; day < 6; day++) for (let i = 0; i <= 13; i++) await poll(day * 1440 + 1170 + 15 * i);
  assert.equal(telegram.alerts.length, 4 * 12);
  assert.ok(Object.hasOwn((await read('state.json')).undelivered, KEY));
}));


const HIGH_KEYS = ['sachet:IN-1001_6', 'sachet:IN-1002_43', 'river:vaigai-dam:high'];

for (const polls of [13, 60]) {
  test(`an outage of ${polls} polls loses neither the critical alert nor the high ones`, (t) => scenario(t, async ({ telegram, poll, read, refire }) => {
    await refire(HIGH_KEYS);
    telegram.down = true;
    const first = await poll(15);
    assert.equal(first.latest.notifications.undelivered.waiting, 4);
    for (let i = 2; i <= polls; i++) await poll(15 * i);

    telegram.down = false;
    /* 07:00 IST the next day, so the morning digest shows Telegram is back even with an empty queue. */
    for (let i = 0; i <= 3; i++) await poll(1170 + 15 * i);
    const state = await read('state.json');
    for (const key of [KEY, ...HIGH_KEYS]) assert.ok(Object.hasOwn(state.notified, key), key);
    assert.equal(telegram.accepted.filter((m) => /^(\(delayed\) )?\[HIGH\]/.test(m)).length, 3);
    assert.doesNotMatch(telegram.pings.at(-1).url, /\/fail$/);
  }));
}

/* A day entry of null makes the daily log step throw, after the alerts have gone out. */
const breakReporting = (dir) => writeFile(path.join(dir, 'weekly-log.json'), '{"days":[null]}');

test('a run that crashes after sending does not send the same alert again', (t) => scenario(t, async ({ dataDir, telegram, poll, read }) => {
  await breakReporting(dataDir);
  await assert.rejects(poll(15), TypeError);
  await assert.rejects(poll(30), TypeError);
  assert.equal(telegram.alerts.length, 1);
  assert.ok(Object.hasOwn((await read('state.json')).notified, KEY));
  assert.equal((await read('events.json')).filter((e) => e.id === KEY).length, 1);
}));

test('a run that crashes after a failed send keeps the alert queued', (t) => scenario(t, async ({ dataDir, telegram, poll }) => {
  await breakReporting(dataDir);
  telegram.reply = () => new Response('', { status: 502 });
  await assert.rejects(poll(15), TypeError);
  telegram.reply = null;
  await assert.rejects(poll(30), TypeError);
  await assert.rejects(poll(45), TypeError);
  assert.equal(telegram.alerts.length, 2);
  assert.match(telegram.alerts[1], /^\(delayed\) \[CRITICAL\] GDACS Red/);
}));

test('a given-up alert is queued again after a send, even if the run then crashes', (t) => scenario(t, async ({ dataDir, telegram, poll, refire }) => {
  telegram.reply = () => new Response('', { status: 502 });
  for (let i = 1; i <= 13; i++) await poll(15 * i);
  assert.equal(telegram.alerts.length, 12);

  telegram.reply = null;
  await refire(['sachet:IN-1001_6']);
  await breakReporting(dataDir);
  await assert.rejects(poll(210), TypeError);
  await assert.rejects(poll(225), TypeError);
  assert.equal(telegram.alerts.length, 13);
}));

test('a dry run that crashes leaves state.json as it was', (t) => scenario(t, async ({ dataDir, poll }) => {
  await breakReporting(dataDir);
  const before = await readFile(path.join(dataDir, 'state.json'), 'utf8');
  await assert.rejects(poll(15, { dryRun: true }), TypeError);
  assert.equal(await readFile(path.join(dataDir, 'state.json'), 'utf8'), before);
}));

test('a queued warning that has ended by the time Telegram is back is not sent late', (t) => scenario(t, async ({ dataDir, telegram, poll, read }) => {
  telegram.reply = () => new Response('', { status: 502 });
  await poll(15);
  assert.equal(telegram.alerts.length, 1);

  /* GDACS closes the event while the message waits in the queue. */
  const gdacsFile = path.join(dataDir, '..', 'fixtures', 'www.gdacs.org_gdacsapi_api_events_geteventlist_SEARCH');
  const original = JSON.parse(await readFile(gdacsFile, 'utf8'));
  const gdacs = { ...original, features: original.features.filter((f) => f.properties.eventtype !== 'TC') };
  await writeFile(gdacsFile, JSON.stringify(gdacs));
  telegram.reply = null;
  const r = await poll(30);
  assert.equal(telegram.alerts.length, 1, 'the ended warning is not delivered');
  const state = await read('state.json');
  assert.equal(state.outbox.filter((e) => e.keys.includes(KEY)).length, 0);
  assert.deepEqual(r.latest.notifications.undelivered, { waiting: 0, gaveUp: 0 });
  assert.doesNotMatch(telegram.pings.at(-1).url, /\/fail$/);

  /* It never reached the owner, so it is sent if the event is listed again, without a second record. */
  await writeFile(gdacsFile, JSON.stringify(original));
  await poll(45);
  assert.equal(telegram.alerts.length, 2);
  assert.equal((await read('events.json')).filter((e) => e.id === KEY).length, 1);
}));

test('a queued warning that drops out and returns while Telegram is down is sent and recorded once', (t) => scenario(t, async ({ dataDir, telegram, poll, read }) => {
  const gdacsFile = path.join(dataDir, '..', 'fixtures', 'www.gdacs.org_gdacsapi_api_events_geteventlist_SEARCH');
  const listed = await readFile(gdacsFile, 'utf8');
  const parsed = JSON.parse(listed);
  const dropped = JSON.stringify({ ...parsed, features: parsed.features.filter((f) => f.properties.eventtype !== 'TC') });
  telegram.down = true;
  let minutes = 15;
  await poll(minutes);
  for (let i = 0; i < 3; i++) {
    await writeFile(gdacsFile, dropped);
    await poll(minutes += 15);
    await writeFile(gdacsFile, listed);
    await poll(minutes += 15);
  }
  telegram.down = false;
  await poll(minutes += 15);
  await poll(minutes += 15);
  assert.equal(telegram.alerts.length, 1, 'sent once');
  assert.equal((await read('events.json')).filter((e) => e.id === KEY).length, 1, 'recorded once');
}));

test('a queued digest that carries an ended warning is rebuilt from the alerts still active', (t) => scenario(t, async ({ dataDir, telegram, poll, read }) => {
  const state = await read('state.json');
  const live = (await read('latest.json')).active.find((a) => a.severity === 'medium');
  assert.ok(live, 'the fixtures have an active medium alert');
  delete state.notified[live.key];
  state.outbox.push({ text: 'Monitor digest: 2 alert(s)\n- STALE LINE', keys: [live.key, 'sachet:ended'], rank: 1, queuedAt: Date.parse(at(0)), attempts: 1, failed: true });
  await writeFile(path.join(dataDir, 'state.json'), JSON.stringify(state));

  await poll(15);
  assert.ok(!telegram.accepted.some((m) => m.includes('STALE LINE')), 'the stale digest is not sent');
  assert.ok(telegram.accepted.some((m) => m.includes(live.title)), 'the active alert is sent with current text');
  const after = await read('state.json');
  assert.ok(Object.hasOwn(after.notified, live.key));
  assert.equal((await read('events.json')).filter((e) => e.id === live.key).length, 1, 'recorded once');
}));
