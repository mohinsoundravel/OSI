import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.join(import.meta.dirname, '../..');
const RUN = 'night-2026-12-29';
const ITEM = 'auto-2:resume-after-limit';

/* A throwaway repository with the team scripts in it, and one unshipped commit on a fix branch. */
function sandbox(body = "it's $osi$ fixed\n\nlast line\n\n") {
  const repo = mkdtempSync(path.join(tmpdir(), 'osi-stash-repo-'));
  const work = mkdtempSync(path.join(tmpdir(), 'osi-stash-work-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  cpSync(path.join(ROOT, 'team'), path.join(repo, 'team'), { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'T');
  git('config', 'user.email', 't@example.invalid');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-qb', `fix/sc2-${RUN}`);
  writeFileSync(path.join(repo, 'a.txt'), body);
  git('add', '-A');
  git('commit', '-qm', 'Fix it');
  git('checkout', '-q', 'main');
  mkdirSync(path.join(work, 'runs', RUN), { recursive: true });
  writeFileSync(path.join(work, 'runs', RUN, 'assignments.json'), JSON.stringify({ assignments: [{ id: ITEM, team: 'security', builder: 'sc2', branch: `fix/sc2-${RUN}` }] }));
  const cli = (...args) => execFileSync('node', [path.join(repo, 'team/pipeline.mjs'), ...args], { env: { ...process.env, TEAM_WORK: work }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { repo, work, git, cli };
}

/* What the database would hold after running the statement. */
function stored(sql) {
  const patch = /from \(select (\$osi\d*\$)([\s\S]*?)\1::text as p\)/.exec(sql)[2];
  const sha256 = /'hex'\) = '([0-9a-f]{64})'/.exec(sql)[1];
  const fields = Object.fromEntries([...sql.matchAll(/'(run|item|team|builder|base|head)', '([^']*)'/g)].map((m) => [m[1], m[2]]));
  return { ...fields, sha256, patch };
}

test('stash prints one private row, saved only if the patch arrives unchanged, that restores the commit', () => {
  const { work, git, cli } = sandbox();
  const sql = cli('stash', RUN, ITEM);
  assert.match(sql, /^insert into public\.team_ledger\(id,data\)\nselect 'work-auto-2:resume-after-limit'/);
  /* office_docs is streamed to the office page. */
  assert.doesNotMatch(sql, /office_docs/);
  assert.match(sql, /where encode\(sha256\(convert_to\(p, 'UTF8'\)\), 'hex'\) = '/);
  const row = stored(sql);
  assert.equal(createHash('sha256').update(row.patch).digest('hex'), row.sha256);
  assert.equal(row.team, 'security');
  assert.equal(row.builder, 'sc2');

  writeFileSync(path.join(work, 'stash.json'), JSON.stringify([{ data: row }]));
  const out = cli('stash', 'restore', ITEM);
  assert.match(out, /gates.*review/i);
  git('checkout', '-q', '-b', 'again', row.base);
  git('am', '-q', path.join(work, 'stash.patch'));
  git('diff', '--exit-code', 'again', `fix/sc2-${RUN}`);
});

test('a changed patch, a huge one and a strange id are refused', () => {
  const { work, cli } = sandbox();
  const row = stored(cli('stash', RUN, ITEM));
  writeFileSync(path.join(work, 'stash.json'), JSON.stringify({ ...row, patch: `${row.patch} ` }));
  assert.throws(() => cli('stash', 'restore', ITEM), /sha256/);
  writeFileSync(path.join(work, 'stash.json'), JSON.stringify({ ...row, builder: 'x; rm -rf .' }));
  assert.throws(() => cli('stash', 'restore', ITEM), /builder/);
  assert.throws(() => cli('stash', 'drop', "x' or true; --"), /id/);
  assert.throws(() => sandbox('x'.repeat(50_000)).cli('stash', RUN, ITEM), /too big/);
});

test('saved work is deleted when dropped or shipped, kept on a revert', () => {
  const { work, git, cli } = sandbox();
  const gone = /delete from public\.team_ledger where id in \('work-auto-2:resume-after-limit'\) returning id;/;
  assert.match(cli('stash', 'drop', ITEM), gone);
  writeFileSync(path.join(work, 'ledger.json'), JSON.stringify({ head: null, issues: [{ id: ITEM, t: 't', s: 'project' }] }));
  const head = git('rev-parse', 'HEAD').trim();
  assert.match(cli('shipped', RUN, head, ITEM), gone);
  assert.doesNotMatch(cli('shipped', '--reverted', RUN, head, ITEM), /delete/);
});

test('unfinished lists saved work only once the run that saved it has gone quiet', () => {
  const { work, cli } = sandbox();
  const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
  const saved = { collection: 'stash', id: `work-${ITEM}`, data: { item: ITEM, run: RUN, team: 'security', builder: 'sc2' }, updated_at: ago(200) };
  const list = (...rows) => {
    writeFileSync(path.join(work, 'night.json'), JSON.stringify(rows));
    return cli('unfinished').trim();
  };
  assert.equal(list(saved), `none\nsaved: ${ITEM} (run ${RUN}, team security, built by sc2)`);
  assert.equal(list({ ...saved, updated_at: ago(10) }), 'none');
  assert.equal(list(saved, { collection: 'log', id: 'sc2-1', data: {}, updated_at: ago(10) }), 'none');
});

test('whoever built saved work builds its resumption, so never reviews it', () => {
  const { work, cli } = sandbox();
  const next = 'night-2026-12-30';
  const file = (name, value) => writeFileSync(path.join(work, name), JSON.stringify(value));
  mkdirSync(path.join(work, 'runs', next), { recursive: true });
  file(`runs/${next}/decision.json`, { picks: [{ id: ITEM, team: 'dashboard' }] });
  /* The usual spread would give db2 the build and db1, the author, the review. */
  file('runstats.json', { history: [{ builders: { db1: 3 } }] });
  const assigned = () => JSON.parse(cli('assign', next)).assignments[0];
  assert.deepEqual(assigned().reviewers, ['db1']);
  file('night.json', [{ collection: 'stash', id: `work-${ITEM}`, data: { item: ITEM, builder: 'db1' } }]);
  assert.equal(assigned().builder, 'db1');
  assert.ok(!assigned().reviewers.includes('db1'));
});
