import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.TEAM_WORK = mkdtempSync(path.join(tmpdir(), 'osi-roster-test-'));
const roster = await import('../../team/roster.mjs');
const { decidePlan } = await import('../../team/pipeline.mjs');

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const json = (file) => JSON.parse(readFileSync(path.join(ROOT, file), 'utf8'));
const config = json('team/teams.json');
const models = roster.modelNames(path.join(ROOT, 'office/assets'));

test('teams.json is a valid roster and office/roster.json matches it', () => {
  assert.deepEqual(roster.problems(config, models), []);
  assert.deepEqual(json('office/roster.json'), roster.rosterOf(config), 'run: node team/pipeline.mjs roster sync');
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
const facts = { trend: trend(['site'], ['site'], ['site']), issues: [{ id: 'x', status: 'project', stalls: 2 }, { id: 'y', status: 'project', stalls: 1 }] };
const hire = { id: 'db3', name: 'Meena', role: 'Offline maps', team: 'dashboard', body: 'mini_female_d', head: 'mini_male_c', reason: 'site goal red three nights', evidence: 'goal:site' };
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

const noted = (...rows) => rows.map(([agent, at]) => ({ agent, at, note: 'checked' }));
const today = '2027-01-20';
const idle = noted(['mg4', '2027-01-01T00:00:00Z'], ['al1', '2027-01-19T00:00:00Z']);

test('only an idle agent without a duty of its own is retired', () => {
  const next = roster.retire(config, { id: 'mg4', reason: 'no campus work' }, { notes: idle }, models, today);
  assert.equal(next.agents.mg4, undefined);
  assert.deepEqual(next.teams.hq.members, ['mg1', 'mg2', 'mg3']);
  assert.deepEqual(next.retired, ['mg4']);
  const gone = (id, notes = idle) => () => roster.retire(config, { id, reason: 'r' }, { notes }, models, today);
  for (const id of ['chair', 'mg1', 'ld2']) assert.throws(gone(id), /cannot be retired/);
  for (const id of ['alc', 'sc2']) assert.throws(gone(id), /duty of its own/);
  assert.throws(gone('al1'), /idle/);
  assert.throws(gone('mg4', []), /notes/);
  assert.throws(() => roster.retire(config, { id: 'mg4', reason: '' }, { notes: idle }, models, today), /reason/);
  assert.throws(() => roster.retire(config, { id: 'mg3', reason: 'r' }, { notes: idle }, models, '2027-01-05'), /idle/);
  const fresh = roster.hire(config, hire, facts, models, '2027-01-19');
  assert.throws(() => roster.retire(fresh, { id: 'db3', reason: 'r' }, { notes: idle }, models, today), /idle/);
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

test('a workflow change is built outside Security and reviewed by both of it', () => {
  const [a] = work([pick('a', 'security', '.github/workflows/ci.yml')]);
  assert.deepEqual(a.reviewers, ['sc1', 'sc2']);
  assert.equal(config.agents[a.builder].team, 'platform');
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

  put('runs/w1/watch.json', { decision: 'act', item: { key: 'ci', team: 'platform' } });
  run('assign', 'w1');
  assert.equal(JSON.parse(readFileSync(path.join(tw, 'runs/w1/assignments.json'), 'utf8')).assignments[0].kind, 'watch');

  const args = ['roster', 'hire', 'db3', '--name', 'Meena', '--role', 'Offline maps', '--team', 'dashboard', '--body', 'mini_female_d', '--head', 'mini_male_c',
    '--evidence', 'project:big', '--skill', 'vector tiles', '--reason', "tiles aren't covered"];
  const sql = run(...args);
  assert.match(sql, /insert into public\.team_notes.*'mg1'.*'HIRE: db3 .*tiles aren''t covered/);
  const teams = readFileSync(path.join(dir, 'team/teams.json'), 'utf8');
  assert.ok(!teams.includes('covered'), 'the reason stays out of the public repo');
  const written = JSON.parse(readFileSync(path.join(dir, 'office/roster.json'), 'utf8'));
  assert.equal(written.cast.at(-1).id, 'db3');
  const page = readFileSync(path.join(dir, 'office/index.html'), 'utf8');
  assert.deepEqual(JSON.parse(/const BUILTIN = ([\s\S]*?);\n\/\* roster:end/.exec(page)[1]), written);
  assert.throws(() => run(...args), /taken/);
  assert.ok(existsSync(path.join(dir, 'office/roster.json')));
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
