import { test } from 'node:test';
import assert from 'node:assert/strict';

import { flushOutbox } from '../notify.mjs';

const entry = (text, rank, queuedAt, more = {}) => ({ text, rank, queuedAt, keys: [text], attempts: 0, ...more });
const up = (tried = []) => ({ live: true, deliver: async (text) => { tried.push(text.replace('(delayed) ', '')); return { ok: true }; } });
const down = { live: true, deliver: async () => ({ ok: false, status: 502 }) };

test('after an outage the newest warning of a severity goes first and older ones follow on later runs', async () => {
  const state = { outbox: Array.from({ length: 12 }, (_, i) => entry(`high${i + 1}`, 2, i + 1)) };
  const first = [];
  await flushOutbox(state, up(first), { now: 20 });
  assert.deepEqual(first, [12, 11, 10, 9, 8, 7, 6, 5].map((i) => `high${i}`));
  const later = [];
  await flushOutbox(state, up(later), { now: 21 });
  assert.deepEqual(later, [4, 3, 2, 1].map((i) => `high${i}`));
  assert.deepEqual(state.outbox, []);
});

test('newest first never crosses a severity, passes a cyclone or reorders monitor notices', async () => {
  const notice = (text, queuedAt) => entry(text, 1, queuedAt, { keys: [] });
  const state = { outbox: [
    notice('degraded', 1), entry('old-critical', 3, 1), entry('old-cyclone', 2, 1, { cyclone: true }), entry('old-medium', 1, 2),
    notice('recovered', 3), entry('new-high', 2, 4), entry('new-medium', 1, 5)
  ] };
  const tried = [];
  await flushOutbox(state, up(tried), { now: 9 });
  assert.deepEqual(tried, ['old-critical', 'old-cyclone', 'new-high', 'new-medium', 'old-medium', 'degraded', 'recovered']);
});

test('a long outage does not spend all attempts on the newest warning', async () => {
  const state = { outbox: [entry('older', 2, 1), entry('newest', 2, 2)] };
  for (let now = 3; now < 16; now++) assert.deepEqual((await flushOutbox(state, down, { now })).gaveUp, []);
});

test('newest messages that Telegram refuses do not keep the slots from older ones', async () => {
  const state = { outbox: [entry('old', 2, 1), ...Array.from({ length: 8 }, (_, i) => entry(`bad${i}`, 2, i + 2))] };
  const tried = [];
  const notifier = { live: true, deliver: async (text) => {
    tried.push(text.replace('(delayed) ', ''));
    return text.includes('bad') ? { ok: false, status: 400 } : { ok: true };
  } };
  await flushOutbox(state, notifier, { now: 20 });
  assert.ok(!tried.includes('old'));
  const { delivered } = await flushOutbox(state, notifier, { now: 21 });
  assert.deepEqual(delivered.map((e) => e.text), ['old']);
});
