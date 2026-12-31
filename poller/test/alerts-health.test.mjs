import { test } from 'node:test';
import assert from 'node:assert/strict';

import { answerCommand } from '../commands.mjs';

/* "No active alerts" from a source that is down, stuck or from old data must not read as all clear. */

const NOW = Date.parse('2026-12-31T06:00:00Z');
const NONE = 'No active alerts in your zones.';
const alert = { severity: 'high', title: 'Flood warning: Salem', origin: 'official' };
const latest = (over = {}) => ({ generatedAt: '2026-12-31T05:50:00Z', health: { sachet: { ok: true, error: null } }, active: [], ...over });
const ask = (l) => answerCommand('/alerts', l, { now: NOW });
const down = { sachet: { ok: false, error: 'HTTP 503 <secret-link>' } };
const stale = { sachet: { ok: false, error: 'no new official alert for 13 h (newest in feed: unknown)' } };

test('/alerts with healthy, current data has no caveat', () => {
  assert.equal(ask(latest()), NONE);
  assert.equal(ask(latest({ generatedAt: '2026-12-31T04:30:00Z' })), NONE, 'exactly 90 min is still current');
  assert.doesNotMatch(ask(latest({ active: [alert] })), /Caution/);
});

test('/alerts warns when SACHET is failing, and keeps listing alerts', () => {
  const none = ask(latest({ health: down }));
  assert.match(none, /^Caution: the official alert source \(SACHET\) is not working properly/);
  assert.ok(none.endsWith(NONE));
  assert.doesNotMatch(none, /secret-link/);
  assert.match(ask(latest({ health: down, active: [alert] })), /^Caution:[\s\S]*Active alerts \(1\):\n- \[high\] Flood warning: Salem/);
});

test('/alerts warns when the SACHET feed is stale', () => {
  assert.match(ask(latest({ health: stale })), /^Caution: no new official alert from SACHET for 13 h[\s\S]*No active alerts in your zones\.$/);
  assert.match(ask(latest({ health: stale, active: [alert] })), /^Caution: no new[\s\S]*Flood warning: Salem/);
});

test('/alerts warns when the data is old', () => {
  const old = latest({ generatedAt: '2026-12-31T04:29:00Z' });
  assert.match(ask(old), /^Caution: this data is over 90 minutes old \(updated 09:59 IST 2026-12-31\)/);
  assert.match(ask({ ...old, active: [alert] }), /Caution:[\s\S]*Flood warning: Salem/);
});

test('/alerts treats a garbage or missing time or health as unknown, not current', () => {
  for (const generatedAt of ['garbage', '', null, undefined]) {
    assert.match(ask(latest({ generatedAt })), /^Caution: the age of this data is unknown/, String(generatedAt));
  }
  for (const health of [undefined, {}, { sachet: {} }]) {
    assert.match(ask(latest({ health })), /^Caution: the official alert source/, JSON.stringify(health));
  }
});

const failing = (...names) => Object.fromEntries(names.map((n) => [n, { ok: false, error: 'HTTP 503 <secret-link>' }]));
const sachetOk = { sachet: { ok: true, error: null } };

test('/alerts names other failing hazard sources in one line, without their errors', () => {
  const health = { ...sachetOk, ...failing('cyclones', 'rivers', 'rain', 'ships') };
  const line = 'Caution: these sources are failing, so new warnings from them may be missing: cyclones, rivers, rain.';
  assert.equal(ask(latest({ health })), `${line}\n${NONE}`);
  assert.equal(ask(latest({ health, active: [alert] })), `${line}\nActive alerts (1):\n- [high] Flood warning: Salem (official)`);
});

test('/alerts does not warn when only auxiliary sources are failing', () => {
  assert.equal(ask(latest({ health: { ...sachetOk, ...failing('flights', 'aircraft', 'satellites', 'ships', 'news', 'fires') } })), NONE);
});

test('/alerts keeps the SACHET caution and does not list SACHET twice', () => {
  const reply = ask(latest({ health: { ...down, ...failing('cyclones') } }));
  assert.match(reply, /^Caution: the official alert source \(SACHET\)[^\n]*\nCaution: these sources are failing[^\n]*: cyclones\.\nNo active/);
});
