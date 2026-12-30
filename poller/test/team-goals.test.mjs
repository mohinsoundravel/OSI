import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

/* The pipeline reads TEAM_WORK when it loads. */
const work = mkdtempSync(path.join(tmpdir(), 'osi-goals-test-'));
process.env.TEAM_WORK = work;
const { goals, projects, decidePlan, ledgerCommand, check, watchDecide, watched, runstats, tryScore, startStep, siteCheckRun } = await import('../../team/pipeline.mjs');

const write = (file, value) => {
  mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
  writeFileSync(path.join(work, file), JSON.stringify(value));
};
const read = (file) => JSON.parse(readFileSync(path.join(work, file), 'utf8'));
const loadIssues = () => read('ledger.json').issues.map((i) => ({ id: i.id, title: i.t, status: i.s, severity: i.sev, team: i.tm, stalls: i.n }));

const NOW = Date.parse('2026-12-27T08:00:00Z');
const event = (caught, leadHours) => ({ kind: 'event', caught, leadHours, falseAlerts: 0, cycloneAlerts: 0, riverAlerts: 0 });
const noise = (riverAlerts) => ({ kind: 'noise', caught: null, leadHours: null, falseAlerts: 0, cycloneAlerts: 0, riverAlerts });
const card = (events) => ({ events });
const good = { ok: true, imageryOk: true, live: 9, configured: 9 };
const bad = { ...good, ok: false };
const siteAt = (history, over) => ({ checkedAt: '2026-12-27T07:00:00Z', history, imagery: { ok: true }, header: { live: 9, configured: 9 }, poller: { ageMinutes: 3 }, officeErrors: [], ...over });
const latest = (health = {}, over) => ({ generatedAt: '2026-12-27T07:50:00Z', health, ...over });
const facts = {
  now: NOW,
  scorecard: card({ a: event(true, 30), quiet: noise(2) }),
  baseline: card({ a: event(true, 30), quiet: noise(2) }),
  site: siteAt([good, good]),
  latest: latest({ rain: { ok: true, failures: 0 } }),
  trend: [{ run: 'night-2026-12-19', open: 90 }, { run: 'night-2026-12-27', open: 80 }],
  history: [{ run: 'night-2026-12-26', mode: 'full', tokens: 900 }, { run: 'night-2026-12-27', mode: 'light', tokens: 300 }]
};
const by = (result) => Object.fromEntries(result.goals.map((g) => [g.id, g]));

test('all goals met leaves no focus', () => {
  const r = goals(facts);
  assert.deepEqual(r.goals.map((g) => g.met), [true, true, true, true, true]);
  assert.equal(r.focus, null);
});

test('each goal says why it is not met, with the number', () => {
  const r = by(goals({
    ...facts,
    scorecard: card({ a: event(true, 8), b: event(false, -13.5), c: event(true, 20), quiet: noise(3) }),
    baseline: card({ quiet: noise(2) }),
    site: siteAt([good, bad, bad]),
    latest: latest({ rain: { ok: false, failures: 2 }, sea: { ok: false, failures: 1 } }),
    trend: [{ run: 'night-2026-12-19', open: 70 }, { run: 'night-2026-12-27', open: 80 }],
    history: [{ run: 'night-2026-12-26', mode: 'full', tokens: 300 }, { run: 'night-2026-12-27', mode: 'full', tokens: 900 }]
  }));
  assert.match(r.warnings.value, /1\/3 .*noise-window alerts 3 \(baseline 2\)/);
  assert.match(r.site.value, /2 .*in a row/);
  assert.match(r.sources.value, /rain/);
  assert.doesNotMatch(r.sources.value, /sea/);
  assert.match(r.backlog.value, /80.*70/);
  assert.match(r.cost.value, /900.*300/);
  assert.deepEqual(Object.values(r).map((g) => g.met), [false, false, false, false, false]);
});

test('noise above the baseline fails the warnings goal even with every event warned', () => {
  assert.equal(by(goals({ ...facts, scorecard: card({ a: event(true, 30), quiet: noise(5) }) })).warnings.met, false);
});

test('missing data is neither met nor missed, and a silent site check is missed', () => {
  const r = by(goals({ now: NOW, trend: [{ run: 'night-2026-12-27', open: 80 }], history: [] }));
  assert.deepEqual([r.warnings.met, r.sources.met, r.backlog.met, r.cost.met], [null, null, null, null]);
  assert.equal(by(goals({ ...facts, site: { ...siteAt([good]), checkedAt: '2026-12-26T00:00:00Z' } })).site.met, false);
});

test('the focus is the largest shortfall and names the team that owns it', () => {
  const missed = card({ a: event(false, null), b: event(false, null), c: event(true, 30), quiet: noise(0) });
  assert.deepEqual(goals({ ...facts, scorecard: missed, baseline: null }).focus, { id: 'warnings', team: 'alerts' });
  const red = siteAt([bad, bad, bad, bad], { officeErrors: ['x'] });
  assert.deepEqual(goals({ ...facts, scorecard: missed, baseline: null, site: red }).focus, { id: 'site', team: 'office' });
});

const issue = (id, over) => ({ id, title: id, status: 'project', severity: 'medium', file: 'poller/rules.mjs', ...over });

test('projects list the latest plan, most severe and longest untouched first', () => {
  const issues = [issue('r:new'), issue('r:old'), issue('r:worked'), issue('r:high', { severity: 'high', file: 'sw.js' }), issue('r:open', { status: 'open' })];
  const notes = [
    { agent: 'al2', at: '2026-12-20', note: 'PLAN: r:old first idea' },
    { agent: 'al2', at: '2026-12-22', note: 'PLAN: r:old: step 1 done, next step 2' },
    { agent: 'al2', at: '2026-12-25', note: 'PLAN: r:worked design' },
    { agent: 'al2', at: '2026-12-26', note: 'LESSON: r:new nothing' }
  ];
  const list = projects(issues, notes);
  assert.deepEqual(list.map((p) => p.id), ['r:high', 'r:new', 'r:old', 'r:worked']);
  assert.deepEqual([list[0].team, list[0].step], ['dashboard', 'design']);
  assert.deepEqual([list[2].step, list[2].plan], ['build', 'step 1 done, next step 2']);
});

test("the owner's project order comes before severity and age", () => {
  const issues = [issue('r:high', { severity: 'high' }), issue('r:second', { priority: 2 }), issue('r:first', { priority: 1, severity: 'low' })];
  assert.deepEqual(projects(issues, []).map((p) => p.id), ['r:first', 'r:second', 'r:high']);
  /* A stalled project still waits for the owner, whatever its order. */
  assert.deepEqual(projects([issue('r:stuck', { priority: 1, stalls: 3 }), issue('r:other')], []).map((p) => p.id), ['r:other', 'r:stuck']);
});

test('a project stays on the backlog, is never re-filed, and needs a plan to be made', () => {
  const head = 'abc1234';
  write('ledger.json', { head, issues: [{ id: 'k', t: 'sample urgent item', s: 'open', sev: 'high', f: 'package.json', l: 2, q: '"name"' }] });
  assert.throws(() => ledgerCommand(['set', 'k', 'project']), /reason/);
  ledgerCommand(['set', 'k', 'project', 'dropped', 'twice']);
  write('runs/p1/plan.json', { head: 'HEAD', mode: 'light' });
  write('runs/p1/findings/al1.json', { agent: 'al1', findings: [{ id: 'x', title: 'same', severity: 'high', file: 'package.json', line: 2, quote: '"name"' }] });
  assert.deepEqual(check('p1').known.map((k) => k.ledger), ['k']);
  ledgerCommand(['reviewed', 'p1']);
  assert.deepEqual(read('ledger.json').trend.at(-1), { run: 'p1', open: 1, urgent: 1, low: 0, fixed: 0 });
});

const quiet = { since: 'abc1234', changed: [], weekday: 'Tue' };

test('a project or a missed goal wakes its owner, so the night does not skip it', () => {
  const p = decidePlan({ ...quiet, project: { team: 'alerts', id: 'k' } });
  assert.deepEqual([p.mode, p.teams], ['light', ['alerts', 'security']]);
  assert.deepEqual(decidePlan({ ...quiet, focus: { id: 'site', team: 'dashboard' } }).teams, ['dashboard', 'security']);
  assert.equal(decidePlan({ ...quiet, focus: { id: 'cost', team: null } }).mode, 'skip');
});

test('many files owned by one team is still a light night', () => {
  const changed = Array.from({ length: 30 }, (_, i) => `poller/sources/s${i}.mjs`);
  assert.equal(decidePlan({ ...quiet, changed }).mode, 'light');
  assert.equal(decidePlan({ ...quiet, changed: [...changed, 'sw.js'] }).mode, 'full');
});

const calm = { now: NOW, monitor: 'success', ci: { conclusion: 'success', sha: 'aaaaaaa1111' }, siteRun: 'success', latest: latest(), site: siteAt([good, good]), drop: [], state: {}, head: 'bbbbbbb2222' };

test('nothing red is quiet, and one bad site check is not red', () => {
  assert.equal(watchDecide(calm).decision, 'quiet');
  assert.equal(watchDecide({ ...calm, site: siteAt([good, bad]) }).decision, 'quiet');
});

test('the most urgent red item wins and names its team', () => {
  const all = { ...calm, site: siteAt([bad, bad]), ci: { conclusion: 'failure', sha: 'aaaaaaa1111' }, drop: ['x'], monitor: 'failure' };
  const r = watchDecide(all);
  assert.deepEqual([r.decision, r.item.key, r.item.team], ['act', 'monitor', 'platform']);
  assert.equal(r.others.length, 3);
  assert.equal(watchDecide({ ...calm, site: siteAt([bad, bad]) }).item.team, 'dashboard');
  assert.equal(watchDecide({ ...calm, drop: ['x'] }).item.key, 'scorecard');
  assert.equal(watchDecide({ ...calm, latest: latest({ rain: { ok: false, failures: 3 } }) }).item.team, 'alerts');
  assert.equal(watchDecide({ ...calm, latest: latest({}, { generatedAt: '2026-12-27T01:00:00Z' }) }).item.key, 'stale-data');
});

test('an item already tried, or the owner\'s, is left alone until its cool-off ends', () => {
  const red = { ...calm, ci: { conclusion: 'failure', sha: 'aaaaaaa1111' } };
  const state = (outcome, at) => ({ 'ci': { outcome, at } });
  for (const [outcome, at] of [['claimed', '2026-12-27T07:00:00Z'], ['dropped', '2026-12-26T12:00:00Z'], ['owner', '2026-12-26T12:00:00Z'], ['fixed', '2026-12-27T01:00:00Z']]) {
    assert.equal(watchDecide({ ...red, state: state(outcome, at) }).decision, 'quiet', outcome);
  }
  assert.equal(watchDecide({ ...red, state: state('claimed', '2026-12-27T01:00:00Z') }).decision, 'act');
  const telegram = watchDecide({ ...calm, latest: latest({}, { notifications: { telegramConfigured: false, undelivered: { waiting: 2 } } }) });
  assert.deepEqual([telegram.decision, telegram.owner.length], ['quiet', 1]);
});

test('unreadable results are said out loud, and the nightly run is left alone', () => {
  const r = watchDecide({ ...calm, monitor: null, ci: null });
  assert.deepEqual([r.decision, r.unread], ['quiet', ['monitor runs', 'CI runs']]);
  assert.match(r.say, /could not read/);
  const night = watchDecide({ ...calm, monitor: 'failure', now: Date.parse('2026-12-26T21:30:00Z') });
  assert.equal(night.decision, 'quiet');
  assert.match(night.say, /nightly/);
});

test('watch outcomes and watch stats are written without rewriting nightly history', () => {
  const sql = watched("source:o'r", 'dropped');
  assert.match(sql, /'meta', *'watch'/);
  assert.match(sql, /o''r/);
  assert.throws(() => watched('monitor', 'maybe'), /outcome/);
  write('runs/w1/plan.json', { head: 'abc', mode: 'watch' });
  const stats = runstats('w1', { subagents: '2', tokens: '90000', minutes: '12' });
  assert.match(stats, /watches/);
  assert.match(stats, /"mode":"watch"/);
  write('runs/n1/plan.json', { head: 'abc', mode: 'light' });
  write('runstats.json', { history: [], watches: [{ run: 'w1' }] });
  assert.doesNotMatch(runstats('n1', { subagents: '2', tokens: '9', minutes: '1' }), /"run":"w1"/);
});

test('a watch key is safe to quote in a shell, whatever the published check says', () => {
  const nasty = latest({ "x'; rm -rf $(y) `z`": { ok: false, failures: 3 } });
  assert.match(watchDecide({ ...calm, latest: nasty }).item.key, /^[\w:,./ -]+$/);
});

/* From the review: what let a watch run work the same thing without end. */
const redCi = (sha) => ({ ...calm, ci: { conclusion: 'failure', sha } });
const HOUR = 3600_000;
const at = (ago) => new Date(NOW - ago).toISOString();

test('keys stay the same under a standing problem', () => {
  assert.equal(watchDecide(redCi('aaaaaaa1')).item.key, watchDecide(redCi('ccccccc3')).item.key);
  assert.equal(watchDecide({ ...calm, drop: ['x'], head: '1111111' }).item.key, watchDecide({ ...calm, drop: ['y'], head: '2222222' }).item.key);
  const two = watchDecide({ ...calm, latest: latest({ a: { ok: false, failures: 3 }, b: { ok: false, failures: 3 } }) });
  assert.deepEqual([two.item.key, two.others.map((o) => o.key)], ['source:a', ['source:b']]);
  assert.equal(watchDecide({ ...calm, site: siteAt([bad, bad], { officeErrors: ['x'] }) }).item.key, 'site');
});

test('a claim holds for six hours, boundary included', () => {
  const claimed = (ago) => watchDecide({ ...redCi('aaaaaaa1'), state: { ci: { outcome: 'claimed', at: at(ago), tries: 1 } } }).decision;
  assert.deepEqual([claimed(3 * HOUR), claimed(6 * HOUR), claimed(6 * HOUR + 1000)], ['quiet', 'quiet', 'act']);
});

test('two tries, then the item waits until it has been seen green', () => {
  const first = watchDecide(redCi('aaaaaaa1'));
  assert.equal(first.state.ci.tries, 1);
  const second = watchDecide({ ...redCi('bbbbbbb2'), now: NOW + 9 * HOUR, state: first.state, latest: latest({}, { generatedAt: at(-9 * HOUR) }), site: siteAt([good, good], { checkedAt: at(-9 * HOUR) }) });
  assert.deepEqual([second.decision, second.state.ci.tries], ['act', 2]);
  const spent = { ci: { outcome: 'fixed', at: at(30 * 24 * HOUR), tries: 2 } };
  const third = watchDecide({ ...redCi('ccccccc3'), state: spent });
  assert.deepEqual([third.decision, third.waiting, third.state.ci.tries], ['quiet', ['ci'], 2]);
  assert.match(third.say, /nightly run or the owner/);
  assert.equal(watchDecide({ ...calm, ci: null, state: { ci: { ...spent.ci, at: at(HOUR) } } }).state.ci.tries, 2);
  assert.equal(watchDecide({ ...calm, state: { ci: { ...spent.ci, at: at(HOUR) } } }).state.ci.tries, 0);
});

test('old watch keys are pruned unless still red', () => {
  const old = { outcome: 'dropped', at: at(8 * 24 * HOUR), tries: 1 };
  assert.deepEqual(Object.keys(watchDecide({ ...redCi('aaaaaaa1'), state: { gone: old, ci: { ...old, tries: 2 } } }).state), ['ci']);
});

test('a watch can never start to act close to the nightly run', () => {
  const when = (iso) => watchDecide({ ...redCi('aaaaaaa1'), now: Date.parse(iso), latest: latest({}, { generatedAt: iso }), site: siteAt([good, good], { checkedAt: iso }) }).decision;
  assert.equal(when('2026-12-26T20:29:00Z'), 'quiet'); /* 01:59 IST */
  assert.equal(when('2026-12-26T18:30:00Z'), 'quiet'); /* 00:00 IST */
  assert.equal(when('2026-12-26T18:29:00Z'), 'act');
  assert.equal(when('2026-12-26T23:00:00Z'), 'act'); /* 04:30 IST */
});

test('a scorecard that cannot run is a red item, not a crash', async () => {
  const score = await tryScore(async () => { throw new SyntaxError("Unexpected token ';'"); });
  assert.match(score.broken, /Unexpected token/);
  const r = watchDecide({ ...calm, ...score });
  assert.deepEqual([r.decision, r.item.key, r.item.team], ['act', 'scorecard', 'alerts']);
});

test('without the stored watch state nothing is acted on or overwritten', () => {
  const r = watchDecide({ ...redCi('aaaaaaa1'), state: null });
  assert.deepEqual([r.decision, r.state], ['quiet', null]);
  assert.match(r.say, /watch state/);
});

test('recording an outcome keeps the try count', () => {
  assert.match(watched('ci', 'fixed'), /office_docs\.data->'ci'/);
});

test('a goal or project night wakes the owning team alone, with security still collected', () => {
  const p = decidePlan({ ...quiet, focus: { id: 'site', team: 'dashboard' } });
  assert.deepEqual([p.teams, p.batches.map((b) => b.team), p.securityByHand], [['dashboard', 'security'], ['dashboard'], true]);
  assert.equal(decidePlan({ ...quiet, project: { team: 'alerts' }, ciFailed: true }).securityByHand, false);
});

test('a project gets three nights without progress, then waits for the owner', () => {
  write('ledger.json', { head: 'abc1234', issues: [{ id: 'p', t: 'p', s: 'project', sev: 'high', tm: 'alerts' }] });
  for (const run of ['n1', 'n1', 'n2', 'n3']) assert.equal(startStep(run)?.id, 'p', run);
  assert.equal(startStep('n4'), null);
  assert.equal(projects(loadIssues(), [])[0].step, 'owner');
  ledgerCommand(['progress', 'p']);
  assert.equal(startStep('n5')?.id, 'p');
});

test('planning the same night again keeps its project', () => {
  write('ledger.json', { head: 'abc1234', issues: [{ id: 'p', t: 'p', s: 'project', sev: 'high', n: 2 }, { id: 'q', t: 'q', s: 'project', sev: 'low' }] });
  assert.deepEqual([startStep('m1').id, startStep('m1').id], ['p', 'p']);
  assert.equal(loadIssues()[1].stalls, undefined);
});

test('watch: a Site check run that only found the data fresh does not hide a failed check', () => {
  const gh = (runs, jobs = {}) => (...args) => (args[1] === 'list'
    ? JSON.stringify(runs.map(([databaseId, conclusion]) => ({ databaseId, conclusion })))
    : jobs[args[2]] ?? `(failed: gh run: no run ${args[2]})`);
  const jobs = (check) => JSON.stringify({ jobs: [{ name: 'gate', conclusion: 'success' }, { name: 'check', conclusion: check }] });
  const gated = jobs('skipped');

  assert.equal(siteCheckRun(gh([[3, 'success'], [2, 'success']])), 'success', 'nothing failed: no run is opened');
  assert.equal(siteCheckRun(gh([[3, 'success'], [2, 'skipped'], [1, 'failure']], { 3: gated })), 'failure');
  assert.equal(siteCheckRun(gh([[4, 'success'], [3, 'success'], [1, 'failure']], { 4: gated, 3: jobs('success') })), 'success');
  assert.equal(siteCheckRun(gh([[3, 'success'], [1, 'failure']])), null, 'jobs that cannot be read are unknown');
  assert.equal(siteCheckRun(() => '(failed: gh run: offline)'), null);
});
