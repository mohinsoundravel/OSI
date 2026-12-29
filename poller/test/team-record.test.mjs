import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

/* The pipeline reads TEAM_WORK when it loads. */
const work = mkdtempSync(path.join(tmpdir(), 'osi-record-test-'));
process.env.TEAM_WORK = work;
const { goals, watchBoardSql } = await import('../../team/pipeline.mjs');
const { shippedSql, wrapupSql, unfinished } = await import('../../team/record.mjs');

const CLI = path.join(import.meta.dirname, '../../team/pipeline.mjs');
const cli = (...args) => execFileSync('node', [CLI, ...args], { env: { ...process.env, TEAM_WORK: work }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (file, value) => {
  mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
  writeFileSync(path.join(work, file), JSON.stringify(value));
};
const read = (file) => JSON.parse(readFileSync(path.join(work, file), 'utf8'));

const RUN = 'night-2026-12-29';
const START = '2026-12-28T20:50:21Z';
const at = (iso) => Date.parse(iso);
const commit = (sha, subject, when = '2026-12-28T21:02:00Z', body = '') => ({ sha: sha.padEnd(40, '0'), at: at(when), subject, body });
const phase = (text, updated = START, extra = {}) => ({ collection: 'meta', id: 'phase', data: { text, ...extra }, updated_at: updated });
const log = (id, data) => ({ collection: 'log', id, data, updated_at: data.at });

test('shipped marks only the named items, without overwriting the ledger row', () => {
  const sql = shippedSql({ run: RUN, sha: 'abc1234'.padEnd(40, '0'), subject: 'Fix it', ids: ["a:it's", 'b'] });
  assert.match(sql, /update public\.team_ledger set data = jsonb_set\(data, '\{issues\}'/);
  assert.match(sql, /e->>'id' in \('a:it''s', 'b'\)/);
  assert.match(sql, /"s":"fixed","fx":"abc1234"/);
  assert.doesNotMatch(sql, /set data = '/);
  assert.match(sql, /'chair-[^']*abc1234'/);
  assert.match(sql, /Vikram: shipped abc1234 \(Fix it\)/);
  assert.match(sql, /'Shipped ' \|\|/);
  assert.match(sql, /; verifying/);
});

test('a commit subject cannot break out of the SQL', () => {
  const sql = shippedSql({ run: RUN, sha: 'abc1234'.padEnd(40, '0'), subject: "x'); drop table t; --", ids: [] });
  assert.match(sql, /x''\); drop table t; --/);
  assert.doesNotMatch(sql, /[^']'\); drop table/);
  assert.doesNotMatch(sql, /team_ledger/);
});

test('a revert marks the items regressed', () => {
  const sql = shippedSql({ run: RUN, sha: 'abc1234'.padEnd(40, '0'), subject: 'Fix it', ids: ['b'], reverted: true });
  assert.match(sql, /"s":"regressed"/);
  assert.match(sql, /Vikram: reverted abc1234 \(Fix it\)/);
});

test('the shipped command records a finding that is not in the ledger yet, here and in the database', () => {
  write('ledger.json', { head: null, issues: [{ id: 'old:1', t: 'old', s: 'open', p: 'stale', why: 'x' }] });
  write(`runs/${RUN}/merged.json`, { accepted: [{ key: 'al1/F1', id: 'F1', title: 'new one', file: 'a.js', line: 2, severity: 'high', team: 'alerts' }] });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.dirname(CLI), encoding: 'utf8' }).trim();
  const sql = cli('shipped', RUN, head, 'old:1', 'al1/F1');
  assert.match(sql, new RegExp(`"id":"${RUN}:F1"`));
  const issues = read('ledger.json').issues;
  assert.deepEqual(issues.map((i) => [i.id, i.s, i.fx, i.p]), [['old:1', 'fixed', head.slice(0, 7), undefined], [`${RUN}:F1`, 'fixed', head.slice(0, 7), undefined]]);
  assert.throws(() => cli('shipped', RUN, head, 'nobody'), /nobody/);
  assert.throws(() => cli('shipped', RUN, 'f'.repeat(40), 'old:1'), /commit/);
});

const facts = () => ({
  run: RUN,
  since: START,
  now: at('2026-12-29T03:00:00Z'),
  commits: [
    commit('39e9e71', "Run the site's check"),
    commit('d1f1300', 'Date the pass'),
    commit('aaaaaaa', 'Before the run', '2026-12-28T20:00:00Z'),
    commit('bbbbbbb', 'Next day', '2026-12-29T05:00:00Z')
  ],
  issues: [{ id: 'x:1', status: 'fixed', fixedIn: '39e9e71' }],
  board: [
    phase(`Nightly run started (${RUN})`),
    { collection: 'meta', id: `meeting-${RUN}`, data: { at: '2026-12-28T20:57:22Z', decision: ["the site's trigger"] } }
  ]
});

const shipLine = (sha, run = RUN, extra = {}) => log(`chair-${extra.reverted ? 'reverted-' : ''}${run}-${sha}`, { at: '2026-12-28T21:10:00Z', run, sha: sha.padEnd(40, '0'), ids: [], text: `Vikram: shipped ${sha} (From the line)`, ...extra });

test('wrapup rebuilds the night from commits, ledger and meeting', () => {
  const r = wrapupSql(facts());
  assert.equal(r.shipped.length, 2);
  assert.match(r.sql, /'chair-minutes-night-2026-12-29'/);
  /* With no ship lines the window is all there is, and it says so. */
  assert.match(r.sql, /minutes night-2026-12-29: 2 commits on main in the window/);
  assert.match(r.sql, /"shipped":null,"reverted":null,"commits":2/);
  assert.match(r.sql, /Run the site''s check/);
  assert.match(r.sql, /x:1/);
  assert.match(r.sql, /the site''s trigger/);
  assert.doesNotMatch(r.sql, /Before the run|Next day/);
  assert.match(r.sql, /Night 2026-12-29 done: 2 commits on main in the window/);
  assert.match(r.sql, /"subagents":null,"tokens":null,"minutes":null/);
});

test('a second wrapup cannot add a second minutes line or runstats row', () => {
  const [a, b] = [wrapupSql(facts()), wrapupSql({ ...facts(), now: at('2026-12-29T09:00:00Z') })];
  const ids = (sql) => sql.match(/'chair-[\w-]+'/g);
  assert.deepEqual(ids(a.sql), ids(b.sql));
  /* The first write's time stays. */
  assert.match(a.sql, /excluded\.data - 'at'/);
  assert.match(a.sql, /where not coalesce\(public\.office_docs\.data->'history' @> '\[\{"run":"night-2026-12-29"\}\]'/);
});

test('only commits a ship line names count, when there is one', () => {
  const f = facts();
  f.board.push(shipLine('39e9e71'));
  const r = wrapupSql(f);
  assert.deepEqual(r.shipped.map((c) => c.sha.slice(0, 7)), ['39e9e71']);
  assert.match(r.sql, /minutes night-2026-12-29: 1 shipped/);
  assert.match(r.sql, /"shipped":1,"reverted":0/);
  assert.doesNotMatch(r.sql, /d1f1300|window/);
});

test('a revert, recorded or only in git, takes a commit out of the count', () => {
  const f = facts();
  f.board.push(shipLine('39e9e71'), shipLine('d1f1300'), shipLine('39e9e71', 'watch-2026-12-29-0300', { reverted: true }));
  f.commits.push(commit('ccccccc', 'Revert "Date the pass"', '2026-12-28T21:30:00Z', `This reverts commit ${'d1f1300'.padEnd(40, '0')}.`));
  const r = wrapupSql(f);
  assert.equal(r.shipped.length, 0);
  assert.equal(r.reverted.length, 2);
  assert.match(r.sql, /0 shipped, 2 reverted/);
});

test('without ship lines, a watch run\'s commit is not the night\'s', () => {
  const f = facts();
  f.commits.push(commit('eeeeeee', 'Watch fix'));
  f.board.push(shipLine('eeeeeee', 'watch-2026-12-29-0300'));
  assert.deepEqual(wrapupSql(f).shipped.map((c) => c.sha.slice(0, 7)), ['39e9e71', 'd1f1300']);
});

test('wrapup closes items a shipped line names that the ledger still shows open', () => {
  const f = facts();
  f.issues.push({ id: 'y:2', status: 'open' });
  f.board.push(shipLine('d1f1300', RUN, { ids: ['y:2'] }));
  const r = wrapupSql(f);
  assert.match(r.sql, /e->>'id' in \('y:2'\) and e->>'s' = 'open'/);
  assert.deepEqual(r.repair, [{ sha: 'd1f1300'.padEnd(40, '0'), ids: ['y:2'] }]);
  assert.doesNotMatch(wrapupSql(facts()).sql, /team_ledger/);
});

test('a second ship line for a commit adds ids, and a revert leaves other runs\' phases alone', () => {
  const ship = shippedSql({ run: RUN, sha: 'abc1234'.padEnd(40, '0'), subject: 'Fix it', ids: ['b'] });
  assert.match(ship, /on conflict \(collection,id\) do update set data = public\.office_docs\.data \|\| jsonb_build_object\('ids'/);
  const undo = shippedSql({ run: RUN, sha: 'abc1234'.padEnd(40, '0'), subject: 'Fix it', ids: ['b'], reverted: true });
  assert.match(undo, /where collection='meta' and id='phase' and data->>'run' = 'night-2026-12-29' and exists \(/);
  assert.doesNotMatch(ship, /count\(\*\) filter/);
});

/* A repo of its own: wrapup reads origin/main of the repo it sits in. */
function scratch() {
  const root = mkdtempSync(path.join(tmpdir(), 'osi-record-repo-'));
  const [origin, repo, state] = ['origin.git', 'repo', 'work'].map((d) => path.join(root, d));
  const env = { ...process.env, TEAM_WORK: state, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: '2026-12-28T21:00:00Z', GIT_COMMITTER_DATE: '2026-12-28T21:00:00Z' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
  mkdirSync(repo);
  mkdirSync(state);
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git('init', '-q', '-b', 'main');
  cpSync(path.dirname(CLI), path.join(repo, 'team'), { recursive: true });
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'side');
  git('commit', '-qm', 'side work', '--allow-empty');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'Merge side', 'side');
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'main');
  writeFileSync(path.join(state, 'board.json'), JSON.stringify([phase(`Nightly run started (${RUN})`)]));
  writeFileSync(path.join(state, 'ledger.json'), JSON.stringify({ head: null, issues: [{ id: 'y:2', t: 'y', s: 'open' }] }));
  const run = (...args) => execFileSync('node', [path.join(repo, 'team/pipeline.mjs'), ...args], { env, encoding: 'utf8', stdio: 'pipe' });
  return { root, state, git, run };
}

test('wrapup leaves merges out, and repairs the local ledger too', () => {
  const s = scratch();
  assert.doesNotMatch(s.run('wrapup', RUN), /Merge side/);
  const sha = execFileSync('git', ['rev-parse', 'HEAD^2'], { cwd: path.join(s.root, 'repo'), encoding: 'utf8' }).trim();
  writeFileSync(path.join(s.state, 'board.json'), JSON.stringify([phase(`Nightly run started (${RUN})`), shipLine(sha.slice(0, 40), RUN, { sha, ids: ['y:2'] })]));
  s.run('wrapup', RUN);
  const [item] = JSON.parse(readFileSync(path.join(s.state, 'ledger.json'), 'utf8')).issues;
  assert.deepEqual([item.s, item.fx], ['fixed', sha.slice(0, 7)]);
});

test('a failed fetch stops wrapup instead of recording nothing shipped', () => {
  const s = scratch();
  s.git('remote', 'set-url', 'origin', path.join(s.root, 'gone.git'));
  assert.throws(() => s.run('wrapup', RUN), /git fetch/);
});

test('a night is unfinished when it stopped 90 minutes ago with no minutes', () => {
  const now = at('2026-12-29T01:00:00Z');
  const started = phase(`Nightly run started (${RUN})`);
  assert.equal(unfinished([started], now), RUN);
  assert.equal(unfinished([phase('Shipped 3; verifying', START, { run: RUN })], now), RUN);
  assert.equal(unfinished([started], at('2026-12-28T22:00:00Z')), null);
  assert.equal(unfinished([phase(`Night 2026-12-29 done: 3 shipped`)], now), null);
  assert.equal(unfinished([phase('Shipped 1; verifying', START, { run: 'watch-2026-12-29-0300' })], now), null);
  assert.equal(unfinished([started, log('chair-minutes-night-2026-12-29', { at: START, text: 'x' })], now), null);
  assert.equal(unfinished([started, log('chair-5-minutes', { at: START, text: `Vikram: minutes ${RUN}: done` })], now), null);
  assert.equal(unfinished([started, log('chair-5-minutes', { at: START, text: `Vikram: minutes ${RUN}b: done` })], now), RUN);
  assert.equal(unfinished([], now), null);
});

test('a quiet phase over a busy log is a night still running', () => {
  const now = at('2026-12-28T22:31:00Z');
  const started = phase(`Nightly run started (${RUN})`);
  const line = (iso, extra) => ({ collection: 'log', id: `al1-${iso}`, data: { at: iso, text: 'Lawrence: working', ...extra }, updated_at: iso });
  assert.equal(unfinished([started, line('2026-12-28T22:30:00Z')], now), null);
  assert.equal(unfinished([started, line('2026-12-28T20:55:00Z')], now), RUN);
  assert.equal(unfinished([started, line('2026-12-28T22:30:00Z', { kind: 'watch' }), line('2026-12-28T22:30:30Z', { kind: 'wrapup' })], now), RUN);
});

test('the unfinished check reads the small export', () => {
  write('night.json', [phase(`Nightly run started (${RUN})`, '2020-01-01T00:00:00Z')]);
  assert.equal(cli('unfinished').trim(), RUN);
  const book = readFileSync(path.join(path.dirname(CLI), 'RUNBOOK.md'), 'utf8');
  assert.match(book, /night\.json/);
  assert.match(book, /id like 'meeting-%'\) and updated_at > now\(\) - interval '7 days'/);
});

test('a quiet watch run writes a log line, and leaves an unfinished night\'s phase alone', () => {
  const sql = watchBoardSql({ decision: 'quiet', say: "Watch: nothing red, the site's fine" }, 'watch-2026-12-29-0611', '2026-12-29T00:41:00Z');
  assert.match(sql, /'log','chair-watch-2026-12-29-0611'/);
  assert.match(sql, /Vikram: Watch: nothing red, the site''s fine/);
  assert.match(sql, /"kind":"watch"/);
  assert.match(sql, /where collection='meta' and id='phase' and not \(data->>'text' like 'Nightly run started%'/);
});

test('a runstats row with unknown tokens is left out of the cost goal', () => {
  const night = (tokens) => ({ mode: 'full', tokens });
  const cost = (history) => goals({ history }).goals.find((g) => g.id === 'cost');
  assert.equal(cost([night(100), night(200), night(null)]).met, false);
  assert.equal(cost([night(null), night(200)]).met, null);
});
