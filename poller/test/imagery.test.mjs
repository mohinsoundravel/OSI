import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorClass, imageryRecovery, probeTile } from '../../src/app/imagery-recovery.js';

const image = () => new Response('x', { headers: { 'content-type': 'image/jpeg' } });
const flush = () => new Promise((r) => setImmediate(r));

/* The dashboard's side of the fallback, with a fake clock and a fake fetch. */
function rig() {
  const state = { tiles: true, net: async () => new Response('', { status: 403 }), timers: [] };
  const recovery = imageryRecovery({
    probe: () => probeTile('https://t/0/0/0', (url, opts) => state.net(url, opts)),
    onRestore: () => { state.tiles = true; },
    setTimer: (fn, ms) => { const t = { fn, ms }; state.timers.push(t); return t; },
    clearTimer: (t) => { state.timers = state.timers.filter((x) => x !== t); }
  });
  const fail = () => { state.tiles = false; return recovery.failed('HTTP 403', 16); };
  const tick = async () => { const t = state.timers.shift(); t.fn(); await flush(); await flush(); return t.ms / 60000; };
  return { state, recovery, fail, tick };
}

test('after the fallback, retries back off 1, 3, 10, then every 15 minutes, and a success brings tiles back', async () => {
  const { state, recovery, fail, tick } = rig();
  fail();
  const waits = [];
  for (let i = 0; i < 5; i++) waits.push(await tick());
  assert.deepEqual(waits, [1, 3, 10, 15, 15]);
  assert.equal(state.tiles, false);
  state.net = async () => image();
  await tick();
  assert.equal(state.tiles, true);
  assert.equal(state.timers.length, 0);
  assert.equal(recovery.last.message, 'HTTP 403');
  assert.equal(recovery.down, false);
});

test('a manual or online retry restores at once, and failures of it do not stretch the backoff', async () => {
  const { state, recovery, fail, tick } = rig();
  fail();
  await recovery.retry();
  await recovery.retry();
  assert.equal(state.timers.length, 1);
  assert.equal(await tick(), 1);
  state.net = async () => image();
  await recovery.retry();
  assert.equal(state.tiles, true);
});

test('falling back again before any tile loads keeps the longer wait and stays quiet; a loaded tile resets it', async () => {
  const { state, recovery, fail, tick } = rig();
  assert.equal(fail(), true);
  state.net = async () => image();
  await tick();
  assert.equal(fail(), false);
  assert.equal(await tick(), 3);
  recovery.healthy();
  assert.equal(fail(), true);
  assert.equal(await tick(), 1);
});

test('a probe is not answered from a cache, and says why it failed', async () => {
  let seen;
  await probeTile('u', async (url, opts) => { seen = opts; return image(); });
  assert.equal(seen.cache, 'no-store');
  const why = async (net) => errorClass(await probeTile('u', net).then(() => null, (e) => e));
  assert.equal(await why(async () => new Response('', { status: 503 })), 'HTTP 503');
  assert.equal(await why(async () => new Response('<html>', { headers: { 'content-type': 'text/html' } })), 'not an image');
  assert.equal(await why(async () => { throw new TypeError('Failed to fetch'); }), 'network error');
  assert.equal(await why(async () => { throw new DOMException('slow', 'TimeoutError'); }), 'timeout');
});
