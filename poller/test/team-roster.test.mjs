import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.TEAM_WORK = mkdtempSync(path.join(tmpdir(), 'osi-roster-test-'));
const roster = await import('../../team/roster.mjs');
const { decidePlan } = await import('../../team/pipeline.mjs');

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const json = (file) => JSON.parse(readFileSync(path.join(ROOT, file), 'utf8'));
/* Behaviour is tested on a frozen roster, so that a hire or retirement can ship without editing a test.
   Only what must hold for any roster is asked of the live one. */
const config = json('poller/test/fixtures/team-roster.json');
const models = roster.modelNames(path.join(ROOT, 'office/assets'));

test('teams.json is a valid roster, and roster.json and the built-in copy match it', () => {
  const live = json('team/teams.json');
  assert.deepEqual(roster.problems(live, models), []);
  assert.deepEqual(json('office/roster.json'), roster.rosterOf(live), 'run: node team/pipeline.mjs roster sync');
  const html = readFileSync(path.join(ROOT, 'office/index.html'), 'utf8');
  if (roster.hasMarkers(html)) assert.equal(roster.withBuiltIn(html, roster.rosterOf(live)), html, 'run: node team/pipeline.mjs roster sync');
});

test('HQ joins with a manager and three assistants', () => {
  assert.deepEqual(config.teams.hq.members, ['mg1', 'mg2', 'mg3', 'mg4']);
  assert.equal(config.limits.maxAgents, 22);
  const out = roster.rosterOf(config);
  assert.equal(out.cast.length, 18);
  assert.deepEqual(out.cast.filter((a) => a.roams).map((a) => a.id), ['chair']);
  assert.deepEqual(Object.keys(out.buildings), ['office', 'hq']);
});

test('limits are enforced on the whole roster', () => {
  const big = structuredClone(config);
  big.limits.maxAgents = 17;
  assert.match(roster.problems(big, models).join(), /18 agents, the most is 17/);
  const crowded = structuredClone(config);
  crowded.teams.hq.members.push('al1');
  assert.match(roster.problems(crowded, models).join(), /hq has 5/);
});

const trend = (...missed) => missed.map((m, i) => ({ run: `night-${i}`, missed: m }));
const facts = { hires: [], trend: trend(['site'], ['site'], ['site']), issues: [{ id: 'x', status: 'project', stalls: 2 }, { id: 'y', status: 'project', stalls: 1 }] };
const hire = { run: 'night-2', id: 'db3', name: 'Meena', role: 'Offline maps', team: 'dashboard', body: 'mini_female_d', head: 'mini_male_c', reason: 'site goal red three nights', evidence: 'goal:site' };
const hireWith = (over, f = facts, c = config) => roster.hire(c, { ...hire, ...over }, f, models, '2026-12-27');

test('a hire with evidence joins its team and building', () => {
  const next = hireWith({});
  assert.deepEqual(next.teams.dashboard.members, ['db1', 'db2', 'db3']);
  assert.deepEqual(next.agents.db3, { name: 'Meena', role: 'Offline maps', team: 'dashboard', hired: '2026-12-27', office: { body: 'mini_female_d', head: 'mini_male_c', building: 'office' } });
  assert.equal(config.agents.db3, undefined);
});

test('a hire without cited evidence is refused', () => {
  assert.throws(() => hireWith({ reason: '' }), /reason/);
  assert.throws(() => hireWith({ evidence: undefined }), /evidence/);
  assert.throws(() => hireWith({ evidence: 'goal:cost' }), /3 nights/);
  assert.throws(() => hireWith({}, { ...facts, trend: trend(['site'], [], ['site']) }), /3 nights/);
  assert.throws(() => hireWith({ evidence: 'project:y', skill: 'tiles' }), /2 nights/);
  assert.throws(() => hireWith({ evidence: 'project:x' }), /skill/);
  assert.throws(() => hireWith({ evidence: 'project:x', skill: 'performance' }), /Sandhanam/);
  assert.ok(hireWith({ evidence: 'project:x', skill: 'vector tiles' }).agents.db3);
});

test('a hire cannot break a limit or reuse an id', () => {
  assert.throws(() => hireWith({ team: 'hq' }), /hq has 5/);
  assert.throws(() => hireWith({}, facts, { ...config, limits: { maxAgents: 18 } }), /the most is 18/);
  assert.throws(() => hireWith({ id: 'al1' }), /taken/);
  assert.throws(() => hireWith({}, facts, { ...config, retired: ['db3'] }), /taken/);
  assert.throws(() => hireWith({ name: 'Rolex' }), /name/);
  assert.throws(() => hireWith({ role: '<img>' }), /role/);
  assert.throws(() => hireWith({ team: 'nowhere' }), /team/);
  assert.throws(() => hireWith({ head: 'mini_robot' }), /model/);
});

test('one hire a run, and evidence is not spent twice', () => {
  const used = (over) => ({ ...facts, hires: [{ run: 'night-2', agent: 'pf3', evidence: 'goal:site', nights: ['night-0', 'night-1', 'night-2'], ...over }] });
  assert.throws(() => hireWith({}, used({ evidence: 'goal:cost' })), /one hire a run/);
  assert.throws(() => hireWith({ run: 'night-3' }, used({})), /already used/);
  assert.ok(hireWith({}, used({ agent: 'db3' })).agents.db3, 'a rework of the same hire');
  assert.ok(hireWith({ run: 'night-9' }, used({ run: 'old', nights: ['old-1'] })).agents.db3, 'missed three more nights since');
  assert.throws(() => hireWith({ evidence: 'project:x', skill: 'tiles', run: 'night-9' }, used({ run: 'old', evidence: 'project:x', nights: [] })), /already used/);
  assert.throws(() => hireWith({ run: undefined }), /--run/);
});

const noted = (...rows) => rows.map(([agent, at]) => ({ agent, at, note: 'checked' }));
const today = '2027-01-20';
const seen = { notes: noted(['mg4', '2027-01-01T00:00:00Z'], ['al1', '2027-01-19T00:00:00Z']), history: [{ at: '2027-01-02T00:00:00Z' }] };
const retire = (id, facts = seen, c = config, day = today) => roster.retire(c, { id, reason: 'no work' }, facts, models, day);

test('only an agent shown to be idle for two weeks is retired', () => {
  const next = retire('mg4');
  assert.equal(next.agents.mg4, undefined);
  assert.deepEqual(next.teams.hq.members, ['mg1', 'mg2', 'mg3']);
  assert.deepEqual(next.retired, ['mg4']);
  assert.throws(() => retire('al1'), /idle/);
  assert.throws(() => retire('mg4', { ...seen, history: [{ at: '2026-12-01T00:00:00Z' }] }, config, '2027-01-05'), /idle/);
  assert.throws(() => retire('mg4', { ...seen, history: [{ at: '2027-01-15T00:00:00Z' }] }), /14 days of run history/);
  assert.throws(() => retire('mg4', { ...seen, history: [] }), /14 days of run history/);
  assert.throws(() => retire('mg4', { ...seen, notes: [] }), /notes/);
  assert.throws(() => roster.retire(config, { id: 'mg4', reason: '' }, seen, models, today), /reason/);
  const fresh = roster.hire(config, hire, facts, models, '2027-01-19');
  assert.throws(() => retire('db3', seen, fresh), /idle/);
});

test('an agent never seen is not idle', () => {
  const chairOnly = { ...seen, notes: noted(['chair', '2027-01-19T00:00:00Z']) };
  for (const id of ['al1', 'db1', 'db2', 'pf1', 'pf2', 'of1', 'of2']) assert.throws(() => retire(id, chairOnly), /never seen/, id);
});

test('required approvers and reviewers, and the last of a team, stay', () => {
  for (const id of ['chair', 'mg1', 'ld1', 'ld2', 'sc1', 'sc2', 'alc', 'al2']) assert.throws(() => retire(id), /cannot be retired/, id);
  const alone = structuredClone(config);
  delete alone.agents.pf2;
  alone.teams.platform.members = ['pf1'];
  assert.throws(() => retire('pf1', seen, alone), /last of its team/);
});

const work = (picks, more = {}) => roster.assign(config, { run: 'night-1', picks, ...more });
const pick = (id, team, file) => ({ id, team, file });

test('every pick gets a builder and a different reviewer, and load is spread', () => {
  const out = work([pick('a', 'alerts'), pick('b', 'alerts'), pick('c', 'dashboard'), pick('d', 'office')]);
  assert.equal(out.length, 4);
  for (const a of out) assert.ok(!a.reviewers.includes(a.builder) && a.reviewers.length, a.id);
  assert.deepEqual(out.map((a) => a.builder).sort(), ['al1', 'al2', 'db1', 'of1']);
  assert.equal(new Set(out.map((a) => a.branch)).size, 4);
});

test('recent work decides who builds', () => {
  const load = { history: [{ builders: { al1: 3 } }] };
  assert.equal(work([pick('a', 'alerts')], load)[0].builder, 'al2');
});

test('a team repeats a builder only when it has no other, on a fresh branch', () => {
  const out = work([pick('a', 'dashboard'), pick('b', 'dashboard'), pick('c', 'dashboard')]);
  assert.deepEqual(out.map((a) => a.builder), ['db1', 'db2', 'db1']);
  assert.equal(new Set(out.map((a) => a.branch)).size, 3);
});

test('the manager, the critic and the orchestrator never build', () => {
  const out = work([pick('a', 'hq'), pick('b', 'hq'), pick('c', 'hq'), pick('d', 'hq')]);
  assert.ok(out.every((a) => ['mg2', 'mg3', 'mg4'].includes(a.builder)));
  assert.ok(out.every((a) => !a.reviewers.includes('mg1')));
  assert.throws(() => work([pick('a', 'lead')]), /no builder/);
});

test('a workflow change or a CI watch item is built outside Security and reviewed by both of it', () => {
  for (const p of [pick('a', 'security', '.github/workflows/ci.yml'), pick('b', 'platform', './.github/workflows/ci.yml'), { id: 'ci', team: 'platform', kind: 'watch' }]) {
    const [a] = work([p]);
    assert.deepEqual(a.reviewers, ['sc1', 'sc2'], p.id);
    assert.equal(config.agents[a.builder].team, 'platform');
  }
});

test('a roster change is the manager\'s, and Rolex reviews it', () => {
  for (const p of [{ id: 'roster-db3', team: 'hq', kind: 'roster' }, pick('hire', 'hq', './team/teams.json'), pick('h', 'security', 'office/roster.json')]) {
    const [a] = work([p]);
    assert.deepEqual([a.builder, a.reviewers, a.kind], ['mg1', ['ld2'], 'roster'], p.id);
  }
});

test('a team of one is still reviewed by someone else', () => {
  const next = retire('db1', { ...seen, notes: noted(['db1', '2027-01-01T00:00:00Z']) });
  const [a] = roster.assign(next, { run: 'n', picks: [pick('a', 'dashboard')] });
  assert.equal(a.builder, 'db2');
  assert.ok(a.reviewers.length && !a.reviewers.includes('db2') && next.agents[a.reviewers[0]]);
});

test('campus files belong to HQ, the rest of office/ to the Office team', () => {
  const p = decidePlan({ since: 'abc', changed: ['office/campus.js'], weekday: 'Tue' });
  assert.deepEqual(p.teams, ['security', 'hq']);
  assert.deepEqual(decidePlan({ since: 'abc', changed: ['office/index.html'], weekday: 'Tue' }).teams, ['security', 'office']);
});

test('the commands assign a run, and a hire rewrites teams, roster and the page copy', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'osi-roster-repo-'));
  cpSync(path.join(ROOT, 'team'), path.join(dir, 'team'), { recursive: true });
  cpSync(path.join(ROOT, 'office'), path.join(dir, 'office'), { recursive: true });
  cpSync(path.join(ROOT, 'poller/test/fixtures/team-roster.json'), path.join(dir, 'team/teams.json'));
  writeFileSync(path.join(dir, 'office/index.html'), '<script>\n/* roster:start */\nconst BUILTIN = {"cast":[]};\n/* roster:end */\n</script>\n');
  const tw = mkdtempSync(path.join(tmpdir(), 'osi-roster-work-'));
  const put = (file, value) => {
    mkdirSync(path.dirname(path.join(tw, file)), { recursive: true });
    writeFileSync(path.join(tw, file), JSON.stringify(value));
  };
  const run = (...args) => execFileSync('node', [path.join(dir, 'team/pipeline.mjs'), ...args], { env: { ...process.env, TEAM_WORK: tw }, encoding: 'utf8', stdio: 'pipe' });

  put('runs/n1/decision.json', { picks: [{ id: 'n1:a', reason: 'r' }, { id: 'old', reason: 'r' }] });
  put('runs/n1/merged.json', { accepted: [{ key: 'al1/a', id: 'a', team: 'alerts', file: 'poller/rules.mjs' }] });
  put('ledger.json', { head: null, issues: [{ id: 'old', s: 'open', f: 'src/x.js' }, { id: 'big', s: 'project', tm: 'platform', n: 2 }] });
  put('runs/n1/plan.json', { project: 'big' });
  run('assign', 'n1');
  const out = JSON.parse(readFileSync(path.join(tw, 'runs/n1/assignments.json'), 'utf8')).assignments;
  assert.deepEqual(out.map((a) => [a.id, a.kind, a.team]), [['big', 'project', 'platform'], ['n1:a', 'pick', 'alerts'], ['old', 'pick', 'dashboard']]);

  /* The pick's team comes from its code, not from who filed it; a project listed again is one job. */
  put('runs/n2/merged.json', { accepted: [{ key: 'ld1/a', id: 'a', team: 'lead', file: 'poller/rules.mjs' }, { key: 'sc1/b', id: 'b', team: 'security', file: 'poller/rules.mjs' }] });
  put('runs/n2/plan.json', { project: 'big' });
  put('runs/n2/decision.json', { picks: [{ id: 'ld1/a' }, { id: 'n2:b' }, { id: 'big' }, { id: 'roster-db3', kind: 'roster' }, { id: 'n2:b', team: 'security' }] });
  run('assign', 'n2');
  const two = JSON.parse(readFileSync(path.join(tw, 'runs/n2/assignments.json'), 'utf8')).assignments;
  assert.deepEqual(two.map((a) => [a.id, a.team]), [['big', 'platform'], ['ld1/a', 'alerts'], ['n2:b', 'alerts'], ['roster-db3', 'hq']]);
  assert.ok(two[2].reviewers.every((r) => ['alc', 'al2'].includes(r)));
  assert.deepEqual([two[3].builder, two[3].reviewers], ['mg1', ['ld2']]);
  put('runs/n3/plan.json', { project: 'big' });
  assert.throws(() => run('assign', 'n3'), /decision\.json/);

  put('runs/w1/watch.json', { decision: 'act', item: { key: 'ci', team: 'platform' } });
  run('assign', 'w1');
  assert.equal(JSON.parse(readFileSync(path.join(tw, 'runs/w1/assignments.json'), 'utf8')).assignments[0].kind, 'watch');

  const args = ['roster', 'hire', 'db3', '--name', 'Meena', '--role', 'Offline maps', '--team', 'dashboard', '--body', 'mini_female_d', '--head', 'mini_male_c',
    '--run', 'n1', '--evidence', 'project:big', '--skill', 'vector tiles', '--reason', "tiles aren't covered"];
  const sql = run(...args);
  assert.match(sql, /insert into public\.team_notes.*'mg1'.*'HIRE: db3 .*tiles aren''t covered/);
  const teams = readFileSync(path.join(dir, 'team/teams.json'), 'utf8');
  assert.ok(!teams.includes('covered'), 'the reason stays out of the public repo');
  const written = JSON.parse(readFileSync(path.join(dir, 'office/roster.json'), 'utf8'));
  assert.equal(written.cast.at(-1).id, 'db3');
  const page = readFileSync(path.join(dir, 'office/index.html'), 'utf8');
  assert.deepEqual(JSON.parse(/const BUILTIN = ([\s\S]*?);\n\/\* roster:end/.exec(page)[1]), written);
  assert.throws(() => run(...args), /taken/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(tw, 'ledger.json'), 'utf8')).hires, [{ run: 'n1', agent: 'db3', evidence: 'project:big', nights: [] }]);
  run('ledger', 'set', 'old', 'open');
  const second = args.map((a) => ({ db3: 'pf3', Meena: 'Kavin', dashboard: 'platform', n1: 'n2' })[a] || a);
  assert.throws(() => run(...second), /already used/);
  const review = JSON.parse(run('roster', 'review'));
  assert.equal(review.daysSinceActive.al1, null);
  assert.deepEqual(review.idle, []);

  writeFileSync(path.join(dir, 'office/index.html'), '<script>const BUILTIN = {};</script>\n');
  assert.throws(() => run('roster', 'sync'), /markers/);
});

test('a reviewed run remembers which goals it missed', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'osi-roster-goals-'));
  mkdirSync(path.join(dir, 'runs/n1'), { recursive: true });
  writeFileSync(path.join(dir, 'ledger.json'), '{"head":null,"issues":[]}');
  writeFileSync(path.join(dir, 'runs/n1/plan.json'), '{"head":"abcdef1234"}');
  writeFileSync(path.join(dir, 'runs/n1/goals.json'), '{"goals":[{"id":"site","met":false},{"id":"cost","met":null}]}');
  execFileSync('node', [path.join(ROOT, 'team/pipeline.mjs'), 'ledger', 'reviewed', 'n1'], { env: { ...process.env, TEAM_WORK: dir } });
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'ledger.json'), 'utf8')).trend[0].missed, ['site']);
});
