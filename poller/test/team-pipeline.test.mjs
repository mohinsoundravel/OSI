import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

/* The pipeline reads TEAM_WORK when it loads. */
const work = mkdtempSync(path.join(tmpdir(), 'osi-team-test-'));
process.env.TEAM_WORK = work;
const pipeline = await import('../../team/pipeline.mjs');
const { decidePlan, triage, lessons, failing, check, ledgerCommand, runstats } = pipeline;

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
  assert.deepEqual(p.agents, ['sc1', 'sc2', 'ld2']);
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
  assert.equal(by.second.status, 'open');
  assert.equal(by.second.proposed, 'duplicate');
  assert.match(by.second.why, /duplicate of first/);
  assert.equal(by.neighbour.status, 'open');
  assert.equal(by['old-low'].proposed, 'wontfix');
  assert.equal(by['old-low'].status, 'open');
  assert.equal(by['new-low'].proposed, undefined);
  assert.equal(by['night-2026-12-25:dated'].since, '2026-12-25');
  assert.equal(report.pending.length, 3);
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
    { id: 'k', t: 'known problem', s: 'open', sev: 'medium', f: 'package.json', l: 2, q: '"name"' },
    { id: 'done', t: 'fixed problem came back', s: 'fixed', sev: 'medium', f: 'package.json', l: 3 }
  ] });
  write('runs/r1/plan.json', { head });
  const cite = (id, over) => ({ id, title: id, severity: 'low', file: null, evidence: 'ran a command', ...over });
  write('runs/r1/findings/of1.json', { agent: 'of1', claim: 'k', findings: [
    cite('again', { ledger: 'k', severity: 'medium', file: 'package.json', line: 2, quote: '"name"' }),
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

test('the reviewed head is only ever a commit on main', () => {
  /* A copy of team/ in its own repo, so main and origin/main are under the test's control. */
  const repo = mkdtempSync(path.join(tmpdir(), 'osi-reviewed-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  const commit = (message) => {
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  cpSync(new URL('../../team', import.meta.url), path.join(repo, 'team'), { recursive: true });
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  const base = commit('base');
  const shipped = commit('shipped');
  git('checkout', '-q', '-b', 'side');
  const unshipped = commit('unshipped');

  const reviewed = (head) => {
    write('ledger.json', { head: 'abc1234', issues: [] });
    write('runs/h1/plan.json', { head });
    const said = execFileSync('node', [path.join(repo, 'team/pipeline.mjs'), 'ledger', 'reviewed', 'h1'], { env: { ...process.env, TEAM_WORK: work }, encoding: 'utf8' });
    return [read('ledger.json').head, said];
  };
  const short = (sha) => sha.slice(0, 7);
  const gone = '0123456789012345678901234567890123456789';
  assert.equal(reviewed(unshipped)[0], short(shipped), 'no remote ref: main');
  git('update-ref', 'refs/remotes/origin/main', base);
  assert.equal(reviewed(unshipped)[0], short(base), 'origin/main comes before main');
  assert.equal(reviewed(base)[0], short(base));
  const [kept, said] = reviewed(gone);
  assert.equal(kept, 'abc1234');
  assert.match(said, /kept.*abc1234/);
});

test('lessons are the last five of the team, oldest first', () => {
  const notes = [1, 2, 3, 4, 5, 6].map((n) => ({ agent: n % 2 ? 'al1' : 'alc', at: `2026-12-0${n}`, note: `LESSON: number ${n}` }));
  notes.push({ agent: 'db1', at: '2026-12-09', note: 'LESSON: other team' }, { agent: 'al1', at: '2026-12-09', note: 'plain note' });
  const out = lessons('al2', notes);
  assert.equal(out.length, 5);
  assert.match(out[0], /number 2/);
  assert.match(out[4], /number 6/);
});

const item = (id, title, file, line, over) => ({ id, title, file, line, severity: 'high', status: 'open', quote: null, since: '2026-12-20', ...over });

test('look-alike bugs are never merged without Rolex', () => {
  const pairs = [
    ['Cancelled SACHET warnings are still sent', 'poller/notify.mjs', 100, 'Expired SACHET warnings are still sent', 'poller/notify.mjs', 101],
    ['Warnings are lost when the send queue is full', 'poller/notify.mjs', 130, 'Warnings are sent twice after the queue is restored', 'poller/notify.mjs', 132],
    ['Dashboard says live when the phone is offline', 'src/app/state.js', 25, 'Office says live when the phone is offline', 'office/index.html', 1762],
    ['Old river forecasts keep raising active alerts after their source stops updating', 'poller/index.mjs', 347,
      'Old sea forecasts keep raising active alerts after their source stops updating', 'poller/index.mjs', 390]
  ];
  for (const severity of ['high', 'medium']) {
    for (const [a, af, al, b, bf, bl] of pairs) {
      const ledger = { issues: [item('a', a, af, al, { severity }), item('b', b, bf, bl, { severity })] };
      triage(ledger, { today: '2026-12-26', read: () => '' });
      assert.deepEqual(ledger.issues.map((i) => i.status), ['open', 'open'], `${severity}: ${a}`);
    }
  }
});

test('only the same file and quote is merged unasked, and never a high one', () => {
  const run = (severity) => {
    const ledger = { issues: [
      item('a', 'one wording', 'a.mjs', 5, { severity, quote: 'send(x)' }),
      item('b', 'quite another', 'a.mjs', 40, { severity, quote: 'send(x)' })
    ] };
    triage(ledger, { today: '2026-12-26', read: () => 'send(x)' });
    return ledger.issues[1];
  };
  assert.equal(run('medium').status, 'duplicate');
  assert.deepEqual([run('high').status, run('high').proposed], ['open', 'duplicate']);
});

test('a pair Rolex kept apart is not proposed again', () => {
  write('ledger.json', { head: 'abc1234', issues: [
    { id: 'a', t: 'digest marked sent when Telegram rejects it', s: 'open', sev: 'medium', f: 'a.mjs', l: 40 },
    { id: 'b', t: 'digest marked done when Telegram rejects it', s: 'open', sev: 'medium', f: 'a.mjs', l: 42, p: 'duplicate', d: '2026-12-20' }
  ] });
  ledgerCommand(['keep', 'b', 'a different path']);
  const [a, b] = read('ledger.json').issues;
  const ledger = { issues: [a, b].map((i) => item(i.id, i.t, i.f, i.l, { severity: i.sev, kept: i.nd || null })) };
  assert.equal(b.nd, 'duplicate');
  triage(ledger, { today: '2026-12-27', read: () => '' });
  assert.equal(ledger.issues[1].proposed, undefined);
});

const HEAD = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const pkg = readFileSync(new URL('../../package.json', import.meta.url), 'utf8').split('\n');
const found = (id, title, line, over) => ({ id, title, severity: 'medium', file: 'package.json', line, quote: pkg[line - 1].trim(), ...over });
const runCheck = (run, issues, findings) => {
  write('ledger.json', { head: HEAD, issues });
  write(`runs/${run}/plan.json`, { head: HEAD });
  write(`runs/${run}/findings/al1.json`, { agent: 'al1', findings });
  return check(run);
};

test('a different bug near a ledger item is accepted and linked, not swallowed', () => {
  const held = { id: 'held', t: 'Warnings held in the send queue go out after they have expired or been cancelled', s: 'open', sev: 'medium', f: 'package.json', l: 9 };
  const r = runCheck('r3', [held], [found('dropped', 'Warnings held in the send queue are dropped after eight failed sends', 5)]);
  assert.deepEqual(r.known, []);
  assert.equal(r.accepted[0].similarTo, 'held');
  assert.equal(r.wakeLead, false);
});

test('known needs the file plus the quote, or the line and nearly the same title', () => {
  const issue = { id: 'k', t: 'Expired warnings are still sent to the phone', s: 'open', sev: 'high', f: 'package.json', l: 3 };
  const near = runCheck('r4', [issue], [found('near', 'Expired warnings are still sent to the phone', 4, { severity: 'high' })]);
  assert.deepEqual(near.known.map((k) => k.ledger), ['k']);
  const other = runCheck('r5', [issue], [found('other', 'Cancelled warnings are still sent to the phone', 4, { severity: 'high', ledger: 'k' })]);
  assert.deepEqual(other.known, []);
  assert.equal(other.wakeLead, true);
  const elsewhere = runCheck('r6', [{ ...issue, f: 'README.md' }], [found('cited', 'Expired warnings are still sent to the phone', 3, { ledger: 'k' })]);
  assert.deepEqual(elsewhere.known, []);
  assert.equal(elsewhere.accepted[0].similarTo, undefined);
});

test('a night with no findings files still checks', () => {
  write('ledger.json', { head: HEAD, issues: [] });
  write('runs/r7/plan.json', { head: HEAD });
  assert.deepEqual(check('r7').accepted, []);
});

test('security wakes on every night that is not skipped', () => {
  for (const facts of [{ failingSources: ['sachet'] }, { weekday: 'Sun', proposals: 1 }, { ciFailed: true },
    { urgent: [{ file: 'poller/digest.mjs', severity: 'high' }] }]) {
    assert.ok(decidePlan({ ...quiet, ...facts }).teams.includes('security'), JSON.stringify(facts));
  }
});

test('undelivered messages, regressions and a bad live site stop a skip', () => {
  assert.ok(decidePlan({ ...quiet, undelivered: true }).teams.includes('alerts'));
  const back = decidePlan({ ...quiet, regressed: [{ file: 'sw.js', severity: 'medium' }] });
  assert.notEqual(back.mode, 'skip');
  assert.ok(back.teams.includes('dashboard'));
  assert.ok(decidePlan({ ...quiet, site: ['platform'] }).teams.includes('platform'));
});

test('the site check counts only when two in a row fail, or it stops running', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  const good = { ok: true, imageryOk: true, live: 9, configured: 9 };
  const bad = { ...good, ok: false, imageryOk: false };
  const at = (...history) => ({ checkedAt: '2026-12-26T07:00:00Z', history });
  assert.deepEqual(pipeline.siteTeams(at(good, bad), now), []);
  assert.deepEqual(pipeline.siteTeams(at(bad, bad), now), ['dashboard', 'platform']);
  assert.deepEqual(pipeline.siteTeams({ ...at(good), checkedAt: '2026-12-25T07:00:00Z' }, now), ['platform']);
  assert.deepEqual(pipeline.siteTeams(null, now), []);
});

test('layers the site check marks quiet do not count as sources missing', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  const short = { ok: true, imageryOk: true, live: 8, configured: 9 };
  const teams = (...history) => pipeline.siteTeams({ checkedAt: '2026-12-26T07:00:00Z', history }, now);
  assert.deepEqual(teams({ ...short, quiet: 1 }, { ...short, quiet: 1 }), []);
  assert.deepEqual(teams(short, short), ['platform'], 'rows from before quiet still count as short');
  assert.deepEqual(teams({ ...short, live: 7, quiet: 1 }, { ...short, live: 7, quiet: 1 }), ['platform']);
  assert.deepEqual(teams({ ...short, live: null, quiet: 1 }, { ...short, live: null, quiet: 1 }), ['platform']);

  const owner = (over) => {
    const bad = { ...short, ok: false };
    const site = { checkedAt: '2026-12-26T07:00:00Z', history: [bad, bad], imagery: { ok: true }, header: { live: 8, configured: 9 }, poller: { ageMinutes: 3 }, officeErrors: ['x'], ...over };
    return pipeline.goals({ scorecard: null, baseline: null, latest: null, site, now }).goals.find((g) => g.id === 'site').team;
  };
  assert.equal(owner({ quiet: ['ships'] }), 'office');
  assert.equal(owner({}), 'platform');
});

test('an evidence pack list names vendored files apart from the 60 places and says what it cut', () => {
  const vendored = Array.from({ length: 9 }, (_, i) => `office/vendor/lib/${i}.js`);
  const ours = Array.from({ length: 59 }, (_, i) => `src/${i}.js`);
  const list = pipeline.changedList([...vendored, ...ours, 'team/pipeline.mjs'], 'abc1234..def5678');
  assert.match(list, /^Changed files \(69\):$/m);
  assert.match(list, /^team\/pipeline\.mjs$/m);
  assert.ok(list.split('\n').includes(`Vendored files changed (9): ${vendored.join(', ')}`));
  assert.doesNotMatch(list, /more/);
  assert.match(pipeline.changedList([...ours, 'a', 'team/BUILD.md'], 'abc1234..def5678'), /\n\(and 1 more not listed\)$/);
  const many = pipeline.changedList(Array.from({ length: 23 }, (_, i) => `src/vendor/${i}.js`), 'abc1234..def5678');
  assert.match(many, /src\/vendor\/19\.js, and 3 more: git diff --name-only abc1234\.\.def5678 -- '\*vendor\/\*'$/);
  /* evidence() runs the whole test suite, so its use of the list is read from the source. */
  assert.match(String(pipeline.evidence), /changedList\(plan\.changed,/);
});

test('assign with a budget starts only what it can finish, and never defers a red or urgent item', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'osi-budget-'));
  const put = (file, value) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), JSON.stringify(value));
  };
  const cli = (...args) => JSON.parse(execFileSync('node', ['team/pipeline.mjs', 'assign', ...args],
    { env: { ...process.env, TEAM_WORK: dir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const issue = (id, sev, more = {}) => ({ id, t: id, s: 'open', f: 'poller/digest.mjs', sev, ...more });
  const ledger = () => put('ledger.json', { issues: [issue('p', 'low', { s: 'project', n: 1, nr: 'n1' }), issue('low1', 'low'), issue('low2', 'low'), issue('high1', 'high')] });
  ledger();
  put('runs/n1/plan.json', { project: 'p' });
  put('runs/n1/decision.json', { picks: [{ id: 'low1' }, { id: 'low2' }, { id: 'high1' }] });
  /* 100 tokens a build: the median of 300 / 3, 100 / 1 and 500 / 2. Nights without builds say nothing. */
  put('runstats.json', { history: [{ tokens: 300, builders: { al1: 2, al2: 1 } }, { tokens: 100, builders: { al1: 1 } }, { tokens: 500, builders: { al2: 2 } }, { tokens: 9000 }] });
  const ids = (out) => out.assignments.map((a) => a.id);
  const stalls = () => JSON.parse(readFileSync(path.join(dir, 'ledger.json'), 'utf8')).issues[0].n || 0;

  const all = cli('n1');
  assert.deepEqual(ids(all), ['p', 'low1', 'low2', 'high1']);
  assert.equal(all.deferred, undefined);

  /* Room for two builds, with one share held back to review, ship and record them. */
  const two = cli('n1', '--budget-left', '300');
  assert.deepEqual(ids(two), ['low1', 'high1']);
  assert.deepEqual(two.deferred, ['p', 'low2']);
  assert.equal(stalls(), 0, 'a project deferred for budget did not have its night');
  cli('n1', '--budget-left', '300');
  assert.equal(stalls(), 0);

  ledger();
  assert.deepEqual(ids(cli('n1', '--budget-left', '0')), ['high1']);
  put('runs/w1/watch.json', { decision: 'act', item: { key: 'ci', team: 'platform' } });
  assert.deepEqual(ids(cli('w1', '--budget-left', '0')), ['ci']);

  assert.throws(() => cli('n1', '--budget-left'), /--budget-left/);
  assert.throws(() => cli('n1', '--budget-left', 'lots'), /--budget-left/);

  /* No night on record has a build count: assume a typical one rather than start everything. */
  ledger();
  put('runstats.json', { history: [] });
  assert.deepEqual(ids(cli('n1', '--budget-left', '800000')), ['high1']);
});
