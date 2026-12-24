import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildAlertMessages, flushOutbox } from '../notify.mjs';

const LIMIT = 3900;
const alert = (i, severity = 'high', pad = 600) => ({
  key: `k${i}`, severity, origin: 'official', title: `alert-${i}; ${'district, '.repeat(pad / 10)}`, source: 'src'
});

/* Every alert is carried by exactly one message, and that message holds its text. */
function assertCarried(messages, alerts) {
  assert.deepEqual(messages.flatMap((m) => m.alerts.map((a) => a.key)).sort(), alerts.map((a) => a.key).sort());
  for (const m of messages) {
    assert.ok(m.alerts.length > 0);
    assert.ok(m.text.length <= LIMIT, `${m.text.length} characters`);
    for (const a of m.alerts) assert.ok(m.text.includes(`alert-${a.key.slice(1)};`), `${a.key} is missing from its message`);
  }
}

test('an overflow digest is split into messages that each carry only the alerts they show', () => {
  const alerts = [...Array.from({ length: 30 }, (_, i) => alert(i)), ...Array.from({ length: 10 }, (_, i) => alert(30 + i, 'medium'))];
  const messages = buildAlertMessages(alerts);
  assert.ok(messages.length > 8);
  assertCarried(messages, alerts);
  assert.equal(messages[7].alerts[0].severity, 'high');
  assert.equal(messages.at(-1).alerts[0].severity, 'medium');
});

test('one over-long title is cut within its own message', () => {
  const alerts = [alert(0, 'medium', 100), alert(1, 'medium', 9000), alert(2, 'medium', 100)];
  const messages = buildAlertMessages(alerts);
  assert.equal(messages.length, 3);
  assertCarried(messages, alerts);
});

test('digest messages beyond the per-run cap stay queued and go out once on the next run', async () => {
  const alerts = Array.from({ length: 40 }, (_, i) => alert(i));
  const state = {
    outbox: buildAlertMessages(alerts).map((m) => ({ text: m.text, keys: m.alerts.map((a) => a.key), rank: 2, queuedAt: 1, attempts: 0 }))
  };
  const sent = [];
  const notifier = { live: true, deliver: async (text) => { sent.push(text); return { ok: true }; } };

  const first = await flushOutbox(state, notifier, { now: 1 });
  const firstKeys = first.delivered.flatMap((e) => e.keys);
  const queuedKeys = state.outbox.flatMap((e) => e.keys);
  assert.ok(queuedKeys.length > 0);
  assert.equal(new Set([...firstKeys, ...queuedKeys]).size, alerts.length);
  assert.equal(firstKeys.length + queuedKeys.length, alerts.length);

  const second = await flushOutbox(state, notifier, { now: 2 });
  assert.deepEqual(state.outbox, []);
  assert.deepEqual([...firstKeys, ...second.delivered.flatMap((e) => e.keys)].sort(), alerts.map((a) => a.key).sort());
  for (const a of alerts) assert.equal(sent.filter((t) => t.includes(`${a.title.split(';')[0]};`)).length, 1, a.key);
});
