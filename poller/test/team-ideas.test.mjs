import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

/* The pipeline reads TEAM_WORK when it loads. */
const work = mkdtempSync(path.join(tmpdir(), 'osi-ideas-test-'));
process.env.TEAM_WORK = work;
const { decidePlan, ideasCommand, ledgerCommand } = await import('../../team/pipeline.mjs');

const write = (file, value) => {
  mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
  writeFileSync(path.join(work, file), JSON.stringify(value));
};
const read = (file) => JSON.parse(readFileSync(path.join(work, file), 'utf8'));
const idea = (team, over) => ({ team, title: `${team} sample idea`, goal: 'warnings', benefit: 'b', cost: 'c', risk: 'r', attack: 'a', score: 7, needs: [], ...over });
const reset = (run, list, ledger = []) => {
  write('ledger.json', { head: 'abc1234', issues: ledger });
  write('ideas.json', {});
  write(`runs/${run}/ideas.json`, list);
};
const statuses = () => Object.fromEntries(read('ideas.json').items.map((i) => [i.team, i.status]));

test('the Sunday plan asks for ideas, even on a quiet night', () => {
  const quiet = { since: 'abc1234', changed: [] };
  const sunday = decidePlan({ ...quiet, weekday: 'Sun' });
  assert.deepEqual([sunday.mode, sunday.ideas], ['skip', true]);
  assert.equal(decidePlan({ ...quiet, weekday: 'Mon' }).ideas, false);
});

test('only an idea that serves a goal and needs nothing from the owner becomes a project', () => {
  reset('s1', [
    idea('alerts'),
    idea('dashboard', { goal: null, need: 'read it offline' }),
    idea('platform', { goal: 'cost', needs: ['paid'] }),
    idea('security', { needs: undefined }),
    idea('office', { score: 0 })
  ]);
  const sql = ideasCommand(['add', 's1']);
  assert.match(sql, /'meta', *'ideas'/);
  assert.deepEqual(statuses(), { alerts: 'project', dashboard: 'proposed', platform: 'proposed', security: 'proposed', office: 'rejected' });
  assert.deepEqual(read('ledger.json').issues.map((i) => [i.id, i.s, i.sev, i.tm]), [['idea-s1:alerts', 'project', 'low', 'alerts']]);
});

test('an idea project is not counted as a defect in the backlog', () => {
  reset('s2', [idea('alerts')]);
  ideasCommand(['add', 's2']);
  write('runs/s2/plan.json', { head: 'abc1234' });
  ledgerCommand(['reviewed', 's2']);
  assert.equal(read('ledger.json').trend.at(-1).open, 0);
});

test('one idea per team, each complete, and no repeats', () => {
  reset('s3', [idea('alerts'), idea('alerts', { title: 'second' }), idea('dashboard', { risk: '' }), idea('lead'), idea('office', { score: 11 })]);
  ideasCommand(['add', 's3']);
  assert.deepEqual(read('ideas.json').items.map((i) => i.title), ['alerts sample idea']);
  write('runs/s4/ideas.json', [idea('alerts')]);
  ideasCommand(['add', 's4']);
  assert.equal(read('ideas.json').items.length, 1);
});

test('at most three idea projects are open, and a finished one makes room', () => {
  reset('s5', ['alerts', 'dashboard', 'platform', 'security'].map((t) => idea(t)));
  ideasCommand(['add', 's5']);
  assert.equal(statuses().security, 'queued');
  ledgerCommand(['set', 'idea-s5:alerts', 'fixed', 'abcdef1']);
  write('runs/s6/ideas.json', []);
  ideasCommand(['add', 's6']);
  assert.deepEqual([statuses().alerts, statuses().security], ['done', 'project']);
});

test('a weak idea waits for the owner instead of starting', () => {
  reset('s8', [idea('alerts', { score: 5 }), idea('platform', { score: 6 })]);
  ideasCommand(['add', 's8']);
  assert.deepEqual(statuses(), { alerts: 'proposed', platform: 'project' });
});

test('adding merges into the stored list and drops nothing that is waiting', () => {
  const stored = Array.from({ length: 150 }, (_, n) => ({ id: `idea-old:${n}`, team: 'alerts', title: `old entry number ${n}`, status: 'proposed' }));
  reset('s9', [idea('office')]);
  write('ideas.json', { items: stored });
  const sql = ideasCommand(['add', 's9']);
  assert.equal(read('ideas.json').items.length, 151);
  assert.match(sql, /office_docs\.data->'items'/);
  assert.doesNotMatch(sql, /old entry number/);
  rmSync(path.join(work, 'ideas.json'));
  assert.throws(() => ideasCommand(['add', 's9']), /export ideas\.json/);
});

test('the owner approves or rejects, and the list shows what is still open', () => {
  reset('s7', [idea('dashboard', { goal: null, need: 'n' }), idea('platform', { needs: ['setting'], title: "it's one" })]);
  assert.match(ideasCommand(['add', 's7']), /it''s one/);
  assert.match(ideasCommand(['approve', 'idea-s7:dashboard']), /insert into/);
  ideasCommand(['reject', 'idea-s7:platform']);
  assert.deepEqual(statuses(), { dashboard: 'project', platform: 'rejected' });
  const list = ideasCommand([]);
  assert.match(list, /idea-s7:dashboard \[project\]/);
  assert.doesNotMatch(list, /idea-s7:platform/);
  assert.throws(() => ideasCommand(['approve', 'nope']), /no idea/);
});
