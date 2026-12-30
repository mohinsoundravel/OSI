import { test } from 'node:test';
import assert from 'node:assert/strict';

import { flushOutbox, withdrawEnded } from '../notify.mjs';

const entry = (text, rank, queuedAt) => ({ text, rank, queuedAt, keys: [text], attempts: 0 });

for (const [name, failure] of [['a 5xx', { ok: false, status: 502 }], ['a network error', { ok: false }]]) {
  test(`${name} on one entry does not hold back the others, most severe first`, async () => {
    const state = { outbox: [entry('medium', 1, 0), entry('poison', 3, 1), entry('critical', 3, 0), entry('high', 2, 0)] };
    const tried = [];
    const notifier = {
      live: true,
      deliver: async (text) => {
        tried.push(text.replace('(delayed) ', ''));
        return text.includes('poison') ? failure : { ok: true };
      }
    };
    const { delivered } = await flushOutbox(state, notifier, { now: 10 });
    assert.deepEqual(tried, ['poison', 'critical', 'high', 'medium']);
    assert.equal(delivered.length, 3);
    assert.deepEqual(state.outbox.map((e) => [e.text, e.attempts]), [['poison', 1]]);
  });
}

test('a total outage costs only the first entry an attempt per run', async () => {
  const state = { outbox: [entry('critical', 3, 0), entry('high', 2, 0)] };
  const notifier = { live: true, deliver: async () => ({ ok: false, status: 502 }) };
  for (let now = 1; now <= 5; now++) await flushOutbox(state, notifier, { now });
  assert.deepEqual(state.outbox.map((e) => e.attempts), [5, 0]);
});

test('only messages carrying an ended alert leave the queue; notices stay', () => {
  const notice = { text: 'Monitor degraded', keys: [], rank: 1, queuedAt: 0, attempts: 0 };
  const state = { outbox: [entry('live', 3, 0), entry('gone', 2, 0), { ...entry('digest', 1, 0), keys: ['live2', 'gone2'] }, notice] };
  const r = withdrawEnded(state, new Set(['live', 'live2']));
  assert.deepEqual(state.outbox.map((e) => e.text), ['live', 'Monitor degraded']);
  assert.deepEqual(r, { ended: ['gone', 'gone2'], resend: ['live2'] });
});
