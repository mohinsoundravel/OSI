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

  const telegram = { reply: null, alerts: [], pings: [] };
  const fakeTelegram = async (url, init) => {
    if (!String(url).endsWith('/sendMessage')) return new Response('{"ok":true,"result":[]}');
    const { text } = JSON.parse(init.body);
    if (!text.includes('[CRITICAL] GDACS Red')) return new Response('{"ok":true}');
    telegram.alerts.push(text);
    return telegram.reply ? telegram.reply() : new Response('{"ok":true}');
  };
  /* Also covers any request that bypasses the injected fetch: tests never reach the network. */
  t.mock.method(globalThis, 'fetch', fakeTelegram);
  const poll = (minutes) => run({
    dataDir, fixturesDir: fixtures, configPath: path.join(HERE, 'monitor.test-config.json'), now: at(minutes), log: () => {},
    telegramToken: 'test-token', telegramChatId: '1', telegramFetch: fakeTelegram,
    healthcheckUrl: 'https://hc.example/ping',
    heartbeatFetch: async (url, init) => { telegram.pings.push({ url: String(url), body: init.body }); return { status: 200 }; }
  });
  const read = async (name) => JSON.parse(await readFile(path.join(dataDir, name), 'utf8'));
  try {
    await poll(0);
    const gdacsFile = path.join(fixtures, 'www.gdacs.org_gdacsapi_api_events_geteventlist_SEARCH');
    const gdacs = JSON.parse(await readFile(gdacsFile, 'utf8'));
    gdacs.features[0].properties.alertlevel = 'Red';
    await writeFile(gdacsFile, JSON.stringify(gdacs));
    await body({ telegram, poll, read });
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
}));
