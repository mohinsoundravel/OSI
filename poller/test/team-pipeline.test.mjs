import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

/* The pipeline reads TEAM_WORK when it loads. */
const work = mkdtempSync(path.join(tmpdir(), 'osi-team-test-'));
process.env.TEAM_WORK = work;
const { decidePlan, triage, lessons, failing, check, ledgerCommand, runstats } = await import('../../team/pipeline.mjs');

const write = (file, value) => {
  mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
  writeFileSync(path.join(work, file), JSON.stringify(value));
};
const read = (file) => JSON.parse(readFileSync(path.join(work, file), 'utf8'));
const quiet = { since: 'abc1234', changed: [], weekday: 'Tue' };

test('a quiet night is skipped, but still collects the security checks', () => {
  const p = decidePlan(quiet);
  assert.equal(p.mode, 'skip');
  assert.deepEqual(p.agents, []);
  assert.deepEqual(p.teams, ['security']);
});

test('anything that could hide a lost warning stops a skip', () => {
  const urgent = [{ file: 'poller/digest.mjs', severity: 'high', status: 'open' }];
  assert.ok(decidePlan({ ...quiet, urgent }).teams.includes('alerts'));
  assert.ok(decidePlan({ ...quiet, urgent }).teams.includes('lead'));
  assert.ok(decidePlan({ ...quiet, scorecardDrop: true }).teams.includes('alerts'));
  assert.ok(decidePlan({ ...quiet, failingSources: ['sachet'] }).teams.includes('alerts'));
  assert.ok(decidePlan({ ...quiet, failingSources: null }).teams.includes('alerts'));
  assert.ok(decidePlan({ ...quiet, ciFailed: true }).teams.includes('platform'));
  assert.ok(decidePlan({ ...quiet, ciFailed: null }).teams.includes('platform'));
  assert.equal(decidePlan({ ...quiet, changed: null }).mode, 'full');
  assert.equal(decidePlan({ ...quiet, since: null }).mode, 'full');
});

test('a small change wakes only the affected teams; a broad one is full', () => {
  const light = decidePlan({ ...quiet, changed: ['poller/feedback.mjs'] });
  assert.equal(light.mode, 'light');
  assert.deepEqual(light.teams, ['alerts', 'security']);
  assert.equal(light.batches.length, 2);
  const full = decidePlan({ ...quiet, changed: ['poller/rules.mjs', 'src/app/core.js', 'office/index.html'] });
  assert.equal(full.mode, 'full');
  assert.ok(full.teams.includes('lead'));
});

test('the critic never shares a subagent with the one who decides', () => {
  const p = decidePlan({ ...quiet, changed: ['poller/rules.mjs', 'src/app/core.js', 'office/index.html'] });
  assert.deepEqual(p.batches.filter((b) => b.team === 'lead').map((b) => b.members), [['ld1'], ['ld2']]);
});

test('a Sunday with proposals wakes Rolex even with no commits', () => {
  const p = decidePlan({ ...quiet, weekday: 'Sun', proposals: 2 });
  assert.equal(p.mode, 'light');
  assert.deepEqual(p.agents, ['ld2']);
  assert.equal(decidePlan({ ...quiet, weekday: 'Sun' }).mode, 'skip');
});

test('source health counts repeated failures only, and old data is unknown', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  const latest = { generatedAt: '2026-12-26T11:00:00Z', health: { a: { ok: false, failures: 1 }, b: { ok: false, failures: 3 } } };
  assert.deepEqual(failing(latest, now), ['b']);
  assert.equal(failing({ ...latest, generatedAt: '2026-12-25T00:00:00Z' }, now), null);
  assert.equal(failing(null, now), null);
});

test('triage explains every change and deletes nothing', () => {
  const issue = (id, over) => ({ id, status: 'open', severity: 'medium', file: 'a.mjs', line: 10, quote: null, since: '2026-12-01', title: id, ...over });
  const ledger = {
    issues: [
      issue('gone', { file: 'deleted.mjs' }),
      issue('gone-high', { file: 'deleted.mjs', severity: 'high' }),
      issue('requoted', { quote: 'old code', line: 90 }),
      issue('first', { title: 'digest marked sent when Telegram rejects it', line: 40 }),
      issue('second', { title: 'digest marked done when Telegram rejects it', line: 42, since: '2026-12-02' }),
      issue('neighbour', { title: 'fetch has no timeout at all', line: 41 }),
      issue('old-low', { severity: 'low', line: 200 }),
      issue('new-low', { severity: 'low', line: 300, since: '2026-12-20' }),
      issue('night-2026-12-25:dated', { since: null, line: 400 })
    ]
  };
  const report = triage(ledger, { today: '2026-12-26', read: (f) => (f === 'a.mjs' ? 'new code' : null) });
  const by = Object.fromEntries(ledger.issues.map((i) => [i.id, i]));
  assert.equal(ledger.issues.length, 9);
  assert.equal(by.gone.status, 'stale');
  assert.equal(by.requoted.status, 'stale');
  assert.equal(by['gone-high'].status, 'open');
  assert.equal(by['gone-high'].proposed, 'stale');
  assert.equal(by.second.status, 'duplicate');
  assert.match(by.second.why, /duplicate of first/);
  assert.equal(by.neighbour.status, 'open');
  assert.equal(by['old-low'].proposed, 'wontfix');
  assert.equal(by['old-low'].status, 'open');
  assert.equal(by['new-low'].proposed, undefined);
  assert.equal(by['night-2026-12-25:dated'].since, '2026-12-25');
  assert.equal(report.pending.length, 2);
  for (const i of ledger.issues) if (i.status !== 'open') assert.ok(i.why, i.id);
});

test('Rolex confirms or overturns a proposal with a reason', () => {
  write('ledger.json', { head: 'abc1234', issues: [
    { id: 'x', t: 'x', s: 'open', sev: 'low', p: 'wontfix', d: '2026-12-01' },
    { id: 'y', t: 'y', s: 'open', sev: 'low', p: 'wontfix', d: '2026-12-01' }
  ] });
  assert.throws(() => ledgerCommand(['confirm', 'x']), /reason/);
  assert.throws(() => ledgerCommand(['set', 'x', 'wontfix']), /reason/);
  ledgerCommand(['confirm', 'x', 'cosmetic', 'only']);
  ledgerCommand(['keep', 'y', 'still matters']);
  const [x, y] = read('ledger.json').issues;
  assert.deepEqual([x.s, x.why, x.p], ['wontfix', 'cosmetic only', undefined]);
  assert.deepEqual([y.s, y.p], ['open', undefined]);
  assert.notEqual(y.d, '2026-12-01');
});

test('check drops known items before citing, caps low findings and keeps regressions', () => {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const low = (n) => ({ id: `l${n}`, t: `low ${n}`, s: 'open', sev: 'low', f: 'office/index.html' });
  write('ledger.json', { head, issues: [
    ...[1, 2, 3, 4].map(low),
    { id: 'k', t: 'known problem', s: 'open', sev: 'medium', f: 'package.json', l: 2 },
    { id: 'done', t: 'fixed problem came back', s: 'fixed', sev: 'medium', f: 'package.json', l: 3 }
  ] });
  write('runs/r1/plan.json', { head });
  const cite = (id, over) => ({ id, title: id, severity: 'low', file: null, evidence: 'ran a command', ...over });
  write('runs/r1/findings/of1.json', { agent: 'of1', claim: 'k', findings: [
    cite('again', { ledger: 'k', severity: 'medium', file: 'no/such/file', line: 1, quote: 'x' }),
    cite('back', { ledger: 'done', severity: 'medium', title: 'regression seen' }),
    cite('alpha', { title: 'wall clock drifts' }),
    cite('beta', { title: 'sofa colour clashes' })
  ] });
  const r = check('r1');
  assert.deepEqual(r.known.map((k) => k.ledger), ['k']);
  assert.deepEqual(r.accepted.map((a) => a.id).sort(), ['alpha', 'back']);
  assert.match(r.dropped[0].reason, /cap 5/);
  assert.deepEqual(r.claims, [{ agent: 'of1', id: 'k' }]);
});

test('each reviewed run adds to the backlog trend and the run stats', () => {
  write('ledger.json', { head: 'abc1234', issues: [{ id: 'a', t: "it's open", s: 'open', sev: 'low' }] });
  write('runs/r2/plan.json', { head: 'def5678def', mode: 'light' });
  ledgerCommand(['reviewed', 'r2']);
  ledgerCommand(['reviewed', 'r2']);
  assert.deepEqual(read('ledger.json').trend, [{ run: 'r2', open: 1, urgent: 0, low: 1, fixed: 0 }]);
  write('runstats.json', { history: [{ run: "o'r" }] });
  const sql = runstats('r2', { subagents: '7', tokens: '900000', minutes: '25' });
  assert.match(sql, /'meta','runstats'/);
  assert.match(sql, /o''r/);
  assert.equal(read('runstats.json').history.length, 2);
  assert.throws(() => runstats('r2', { subagents: '7' }), /--tokens/);
});

test('lessons are the last five of the team, oldest first', () => {
  const notes = [1, 2, 3, 4, 5, 6].map((n) => ({ agent: n % 2 ? 'al1' : 'alc', at: `2026-12-0${n}`, note: `LESSON: number ${n}` }));
  notes.push({ agent: 'db1', at: '2026-12-09', note: 'LESSON: other team' }, { agent: 'al1', at: '2026-12-09', note: 'plain note' });
  const out = lessons('al2', notes);
  assert.equal(out.length, 5);
  assert.match(out[0], /number 2/);
  assert.match(out[4], /number 6/);
});
