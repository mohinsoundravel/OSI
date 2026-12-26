#!/usr/bin/env node
/**
 * Review pipeline for the OSI agent team. Every step that does not need judgement runs
 * here, without a model, so agents spend their tokens only on findings and votes.
 *
 *   plan     <run> [--mode full] [--scorecard-drop]   tonight's mode (skip | light | full) and who wakes
 *   route    [--since <sha>] [--run <id>]   which teams to wake for what changed
 *   evidence <run>                          one evidence pack per woken team
 *   check    <run>                          verify citations, drop duplicates, early-stop test
 *   tally    <run>                          points vote against the capacity limit
 *   ledger   show | add <run> | set <id> <status> [sha or reason] | reviewed <run>
 *            triage <run> | confirm <id> <reason> | keep <id> <reason>
 *   lessons  <agent>                        last lessons of the agent's team, from notes.json
 *   runstats <run> --subagents <n> --tokens <n> --minutes <n>   prints the board SQL
 *   say      <agent> <status> <text>        one status line for the live board
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/* Run files (evidence, findings, votes, status) and the ledger copy live outside the repo:
   the repo is public and findings describe unfixed weaknesses. The orchestrator loads the
   ledger from, and saves it back to, the private Supabase table team_ledger. */
const SWARM = process.env.TEAM_WORK || path.join(tmpdir(), 'osi-team');
const CONFIG = JSON.parse(readFileSync(path.join(HERE, 'teams.json'), 'utf8'));
const REPO = path.dirname(HERE);
const LEDGER = path.join(SWARM, 'ledger.json');
const SEVERITY = ['critical', 'high', 'medium', 'low'];
const PACK_LIMIT = 20_000;
/* A diff this size, or three touched teams, is no longer a small change. */
const LIGHT_FILES = 12;
const STALE_DATA_MS = 6 * 3600_000;
const WONTFIX_DAYS = 14;
const HISTORY = 30;
/* Statuses that still need work. */
const LIVE = ['open', 'regressed'];
const URGENT = ['critical', 'high'];

const sh = (cmd, args, opts = {}) => {
  try {
    return execFileSync(cmd, args, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
  } catch (err) {
    return `(failed: ${cmd} ${args[0]}: ${String(err.stderr || err.message).split('\n')[0].slice(0, 160)})`;
  }
};
const git = (...args) => sh('git', args);
const gh = (...args) => sh('gh', args);
const readJson = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback);
const writeJson = (file, value) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};
const runDir = (run) => {
  if (!/^[\w.-]+$/.test(run || '')) throw new Error('run id: letters, digits, dot, dash or underscore');
  return path.join(SWARM, 'runs', run);
};
/* Stored compactly: { head, trend, issues: [{ id, t, s, f, l, sev, fx, d, q, tm, p, why, nd }] }.
   d: date the age counts from. q: cited text. tm: filing team. p: proposed status awaiting Rolex.
   nd: proposals Rolex overturned, not to be made again. */
const KEYS = { id: 'id', t: 'title', s: 'status', f: 'file', l: 'line', sev: 'severity', fx: 'fixedIn', d: 'since', q: 'quote', tm: 'team', p: 'proposed', why: 'why', nd: 'kept' };
const loadLedger = () => {
  const raw = readJson(LEDGER, { head: null, issues: [] });
  return {
    lastReviewedHead: raw.head,
    trend: raw.trend || [],
    issues: raw.issues.map((i) => Object.fromEntries(Object.entries(KEYS).map(([short, long]) => [long, i[short] || null])))
  };
};
const saveLedger = (l) => writeJson(LEDGER, {
  head: l.lastReviewedHead && l.lastReviewedHead.slice(0, 7),
  trend: l.trend,
  issues: l.issues.map((i) => Object.fromEntries(Object.entries(KEYS)
    .map(([short, long]) => [short, short === 't' ? String(i.title).slice(0, 140) : short === 'fx' ? i.fixedIn && i.fixedIn.slice(0, 7) : i[long]])
    .filter(([, v]) => v !== null && v !== undefined)))
});

function areaOf(file) {
  const found = Object.entries(CONFIG.teams).find(([, t]) => !t.paths.includes('*') && file && matches(file, t.paths));
  return found ? found[0] : 'security';
}
const teamOf = (issue) => issue.team || areaOf(issue.file);
const openLows = (issues, team) => issues.filter((i) => LIVE.includes(i.status) && i.severity === 'low' && teamOf(i) === team).length;

/* ---------- route ---------- */

function matches(file, prefixes) {
  return prefixes.some((p) => p === '*' || file === p || file.startsWith(p));
}

export function route({ since, head = git('rev-parse', 'HEAD') }) {
  const changed = since ? git('diff', '--name-only', `${since}..${head}`).split('\n').filter(Boolean) : [];
  const woken = [];
  for (const [name, team] of Object.entries(CONFIG.teams)) {
    if (team.wakeWhenTeams) continue;
    if (team.always || !since || changed.some((f) => matches(f, team.paths))) woken.push(name);
  }
  for (const [name, team] of Object.entries(CONFIG.teams)) {
    if (team.wakeWhenTeams && woken.length >= team.wakeWhenTeams) woken.push(name);
  }
  return { head, since: since || null, changed, teams: woken, agents: woken.flatMap((t) => CONFIG.teams[t].members) };
}

/* ---------- plan ---------- */

/* Pure, so the choice can be tested and explained: facts in, mode and reasons out.
   Anything unknown wakes someone rather than skipping, since a missed warning costs more than a run. */
export function decidePlan({ since, changed, urgent = [], regressed = [], scorecardDrop = false, ciFailed = false, failingSources = [], undelivered = false, site = [], proposals = 0, weekday, force }) {
  const names = Object.keys(CONFIG.teams).filter((t) => !CONFIG.teams[t].wakeWhenTeams);
  const leads = Object.keys(CONFIG.teams).filter((t) => CONFIG.teams[t].wakeWhenTeams);
  const cleanup = weekday === 'Sun' && proposals > 0;
  const reasons = [];
  let mode = 'light';
  let teams = [];
  if (force === 'full' || !since || !changed) {
    mode = 'full';
    teams = [...names, ...leads];
    reasons.push(force === 'full' ? 'full run asked for' : !since ? 'no reviewed head yet' : 'the diff since the reviewed head could not be read');
  } else {
    const wake = new Set();
    const touched = names.filter((t) => !CONFIG.teams[t].always && changed.some((f) => matches(f, CONFIG.teams[t].paths)));
    touched.forEach((t) => wake.add(t));
    if (changed.length) reasons.push(`${changed.length} files changed`);
    for (const issue of urgent) wake.add(teamOf(issue));
    if (urgent.length) reasons.push(`${urgent.length} open high or critical`);
    if (scorecardDrop) {
      wake.add('alerts');
      reasons.push('alert scorecard dropped');
    }
    if (ciFailed !== false) {
      wake.add('platform');
      reasons.push(ciFailed ? 'a CI or Monitor run failed' : 'CI and Monitor results unreadable');
    }
    if (!failingSources || failingSources.length) {
      wake.add('alerts');
      reasons.push(failingSources ? `sources failing: ${failingSources.join(', ')}` : 'source health unreadable or old');
    }
    /* A revert leaves no diff behind, so the ledger is what remembers it. */
    for (const issue of regressed) wake.add(teamOf(issue));
    if (regressed.length) reasons.push(`${regressed.length} regressed`);
    if (undelivered) {
      wake.add('alerts');
      reasons.push('Telegram messages undelivered or not set up');
    }
    for (const team of site) wake.add(team);
    if (site.length) reasons.push('live site check failing');
    if (cleanup) reasons.push(`cleanup night, ${proposals} proposals`);
    if (!wake.size && !cleanup) {
      mode = 'skip';
      reasons.push('no commits, nothing urgent or regressed, no scorecard drop, delivery, sources, site and CI fine');
    } else {
      /* Keys, hooks and collaborators change without a commit, so no night that runs leaves Security out. */
      names.filter((t) => CONFIG.teams[t].always).forEach((t) => wake.add(t));
      if (changed.length > LIGHT_FILES || touched.length >= 3) mode = 'full';
    }
    teams = names.filter((t) => wake.has(t));
    if (mode === 'full' || urgent.length) teams.push(...leads);
  }
  /* One subagent per team, except the critic: arguing against your own pick is no check on it. */
  const batches = teams.flatMap((t) => {
    const { members } = CONFIG.teams[t];
    const critics = members.filter((m) => CONFIG.agents[m].critic);
    return [members.filter((m) => !critics.includes(m)), critics].filter((m) => m.length).map((m) => ({ team: t, members: m }));
  });
  if (cleanup && !batches.some((b) => b.members.includes('ld2'))) batches.push({ team: 'lead', members: ['ld2'] });
  /* Skip still collects the security pack: keys, hooks and collaborators can change without a commit. */
  if (mode === 'skip') teams = names.filter((t) => CONFIG.teams[t].always);
  return { mode, reasons, cleanup, teams, batches, agents: batches.flatMap((b) => b.members) };
}

function runsFailed(...queries) {
  const outputs = queries.map((args) => gh('run', 'list', ...args, '--json', 'conclusion', '-q', '.[].conclusion'));
  if (outputs.some((o) => o.startsWith('(failed'))) return null;
  return outputs.some((o) => /^(failure|timed_out|startup_failure)$/m.test(o));
}

export function failing(latest, now = Date.now()) {
  if (!latest?.health || !(now - Date.parse(latest.generatedAt) < STALE_DATA_MS)) return null;
  return Object.entries(latest.health).filter(([, h]) => !h.ok && h.failures >= 3).map(([k]) => k);
}

/* Which teams the live-site check (data branch sitecheck.json) calls for. One bad check can be a
   blip, so it takes two; no file means the check does not exist yet. */
export function siteTeams(check, now = Date.now()) {
  if (!check?.history) return [];
  const last = check.history.slice(-2);
  const twice = (bad) => last.length === 2 && last.every(bad);
  const notOk = twice((h) => !h.ok);
  return [
    (notOk || twice((h) => !h.imageryOk)) && 'dashboard',
    (notOk || twice((h) => h.live === null || h.live < h.configured) || !(now - Date.parse(check.checkedAt) <= 13 * 3600_000)) && 'platform'
  ].filter(Boolean);
}

function plan(run, { force, scorecardDrop }) {
  const ledger = loadLedger();
  const head = git('rev-parse', 'HEAD');
  const since = ledger.lastReviewedHead;
  const diff = since ? git('diff', '--name-only', `${since}..${head}`) : '';
  const changed = diff.startsWith('(failed') ? null : diff.split('\n').filter(Boolean);
  const latest = dataBranch('latest.json');
  const sent = latest?.notifications;
  const decided = decidePlan({
    since, changed, force, scorecardDrop,
    urgent: ledger.issues.filter((i) => LIVE.includes(i.status) && URGENT.includes(i.severity)),
    ciFailed: runsFailed(['-w', 'ci.yml', '-b', 'main', '-L', '1'], ['-w', 'monitor.yml', '-L', '8']),
    failingSources: failing(latest),
    undelivered: Boolean(sent && (sent.telegramConfigured === false || sent.undelivered?.waiting || sent.undelivered?.gaveUp)),
    regressed: ledger.issues.filter((i) => i.status === 'regressed'),
    site: siteTeams(dataBranch('sitecheck.json')),
    proposals: ledger.issues.filter((i) => i.proposed).length,
    weekday: new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' }).format(new Date())
  });
  const result = { run, head, since: since || null, changed: changed || [], ...decided };
  writeJson(path.join(runDir(run), 'plan.json'), result);
  return { ...result, changed: `${result.changed.length} files` };
}

/* ---------- lessons ---------- */

export function lessons(agent, notes = readJson(path.join(SWARM, 'notes.json'), [])) {
  const team = CONFIG.agents[agent]?.team;
  if (!team) throw new Error(`unknown agent ${agent}`);
  return notes
    .filter((n) => String(n.note).startsWith('LESSON:') && CONFIG.agents[n.agent]?.team === team)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .slice(-5)
    .map((n) => `- ${CONFIG.agents[n.agent].name}: ${n.note.slice(7).trim()}`);
}

/* ---------- evidence ---------- */

function dataBranch(file) {
  git('fetch', '-q', 'origin', 'data');
  const text = git('show', `origin/data:${file}`);
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const SLICES = {
  health(ctx) {
    const rows = Object.entries(ctx.latest?.health || {}).map(([k, h]) =>
      `- ${k}: ${h.ok ? 'ok' : 'FAILING'}, failures ${h.failures}, last ok ${h.lastOk}${h.error ? `, error: ${String(h.error).slice(0, 140)}` : ''}`);
    return `Source health (data branch, ${ctx.latest?.generatedAt}):\n${rows.join('\n')}`;
  },
  active(ctx) {
    const count = {};
    for (const a of ctx.latest?.active || []) count[`${a.origin || '?'} ${a.severity}`] = (count[`${a.origin || '?'} ${a.severity}`] || 0) + 1;
    return `Active alerts by origin and severity: ${JSON.stringify(count)}`;
  },
  notifications: (ctx) => `Notifications block: ${JSON.stringify(ctx.latest?.notifications || {}).slice(0, 800)}`,
  pollRuns: () => `Last 30 poll runs (conclusion event):\n${gh('run', 'list', '-w', 'monitor.yml', '-L', '30', '--json', 'conclusion,event,createdAt', '-q', '.[]|"\\(.createdAt) \\(.event) \\(.conclusion)"')}`,
  frontendFiles: () => `Largest dashboard modules (lines):\n${sh('sh', ['-c', 'wc -l src/app/*.js src/app/ui/*.js | sort -rn | head -12'])}`,
  browserTest: () => `Last CI runs on main (browser test is the "browser" job of CI):\n${gh('run', 'list', '-w', 'ci.yml', '-b', 'main', '-L', '5', '--json', 'conclusion,headSha', '-q', '.[]|"\\(.headSha[0:7]) \\(.conclusion)"')}`,
  officeBoard: () => `Office page: ${sh('sh', ['-c', 'wc -l office/index.html; ls office/assets | wc -l'])}\nCast in the page: ${sh('sh', ['-c', "grep -oE \"id: '[a-z0-9]+', name: '[A-Za-z]+'\" office/index.html | tr '\\n' ' '"])}\nRoster: ${Object.entries(CONFIG.agents).map(([id, a]) => `${id}=${a.name}`).join(' ')}\nBoard rows (live statuses, minutes, stats) are in office_docs in Supabase: read them with the connector, not from here.`,
  workflows: () => readdirSync(path.join(REPO, '.github/workflows')).map((f) => {
    const text = readFileSync(path.join(REPO, '.github/workflows', f), 'utf8');
    const keep = text.split('\n').filter((l) => /^\s*(on:|permissions:|\w[\w-]*: (read|write|none)|- uses:|uses:|workflow_dispatch|schedule|pull_request|push:|secrets\.)/.test(l));
    return `### ${f}\n${keep.map((l) => l.trimEnd()).join('\n')}`;
  }).join('\n'),
  ciRuns: () => `Last 15 runs, all workflows:\n${gh('run', 'list', '-L', '15', '--json', 'workflowName,conclusion,event,headBranch', '-q', '.[]|"\\(.workflowName) \\(.headBranch) \\(.event) \\(.conclusion)"')}`,
  agentUsage: (ctx) => `latest.agents: ${JSON.stringify(ctx.latest?.agents || {}).slice(0, 900)}`,
  secretsScan() {
    const patterns = { google: 'AIza[0-9A-Za-z_-]{35}', anthropic: 'sk-ant-[0-9A-Za-z_-]{20,}', github: '(ghp|gho|github_pat)_[0-9A-Za-z_]{20,}', telegram: '[0-9]{8,10}:[A-Za-z0-9_-]{35}', privateKey: 'BEGIN [A-Z ]*PRIVATE KEY' };
    git('fetch', '-q', '--all');
    const lines = Object.entries(patterns).map(([name, re]) => {
      const hits = sh('sh', ['-c', `git log --all -p --no-color | grep -cE '${re}' || true`]);
      return `- ${name}: ${hits} matching lines in all history`;
    });
    return `Secret patterns across all branches' history (counts only, no values):\n${lines.join('\n')}`;
  },
  publicData(ctx) {
    const state = dataBranch('state.json');
    return `Public latest.json keys: ${Object.keys(ctx.latest || {}).join(', ')}\nPublic state.json keys: ${Object.keys(state || {}).join(', ')}`;
  },
  repoAccess: () => ['collaborators', 'keys', 'hooks', 'rulesets'].map((what) =>
    `- ${what}: ${gh('api', `repos/mohinsoundravel/OSI/${what}`, '-q', 'map(.login // .title // .name // .config.url // "item") | join(", ")').slice(0, 300)}`).join('\n')
};

/* Kept apart from SLICES: what a visitor saw on the live site (scripts/site-check.mjs). */
SLICES.sitecheck = () => {
  const s = dataBranch('sitecheck.json');
  if (!s?.history) return 'Live site check: no sitecheck.json on the data branch. Say so: nothing has looked at the live site.';
  const [before, last] = [s.history.at(-2), s.history.at(-1)];
  const twice = (bad) => Boolean(before && bad(before) && bad(last));
  const high = [
    twice((h) => !h.imageryOk) && 'HIGH for Dashboard: imagery failed in the last 2 checks',
    twice((h) => h.live === null || h.live < h.configured) && 'HIGH for Platform: sources not live in the last 2 checks',
    twice((h) => !h.ok) && 'HIGH: the last 2 checks were not ok',
    Date.now() - Date.parse(s.checkedAt) > 13 * 3600 * 1000 && 'HIGH for Platform: no check for over 13 hours'
  ].filter(Boolean);
  const rows = s.history.slice(-6).map((h) => `- ${h.checkedAt} ${h.ok ? 'ok' : `NOT OK: ${h.reasons.join('; ')}`}`);
  const detail = JSON.stringify({ imagery: s.imagery, notLive: s.notLive, errors: [...s.pageErrors, ...s.consoleErrors, ...s.officeErrors] }).slice(0, 1500);
  return `Live site check (data branch sitecheck.json, ${s.checkedAt}):\n${[...high, ...rows].join('\n')}\nLatest: ${detail}`;
};

export function evidence(run) {
  const plan = readJson(path.join(runDir(run), 'plan.json'));
  if (!plan) throw new Error(`no plan.json for ${run}: run "route --run ${run}" first`);
  const ctx = { latest: dataBranch('latest.json') };
  const common = [
    `# Evidence pack, run ${run}`,
    `Frozen at ${plan.head}. Read code with \`git -C ${REPO} show ${plan.head.slice(0, 7)}:<path>\`.`,
    plan.since ? `Commits since the last review:\n${git('log', '--oneline', `${plan.since}..${plan.head}`)}` : 'First review: no earlier head.',
    plan.changed.length ? `Changed files (${plan.changed.length}):\n${plan.changed.slice(0, 60).join('\n')}` : '',
    `Tests: ${sh('sh', ['-c', 'npm test 2>&1 | grep -E "^# (tests|pass|fail)" | tr "\\n" " "'])}`
  ].filter(Boolean).join('\n\n');
  const issues = loadLedger().issues;
  const written = [];
  for (const team of plan.teams) {
    const slices = CONFIG.teams[team].evidence.map((s) => `## ${s}\n${SLICES[s](ctx)}`);
    /* Only this team's area: the full list crowded the slices out of the size limit. The lead sees all urgent ones. */
    const mine = issues.filter((i) => LIVE.includes(i.status) && (CONFIG.teams[team].wakeWhenTeams ? URGENT.includes(i.severity) : teamOf(i) === team))
      .map((i) => `- ${i.id} [${i.severity || 'unrated'}]${i.file ? ` ${i.file}${i.line ? `:${i.line}` : ''}` : ''} ${i.title}`).join('\n');
    const lows = openLows(issues, team);
    const room = Math.max(0, CONFIG.openLowCap - lows);
    const learnt = lessons(CONFIG.teams[team].members[0]).join('\n');
    let text = [
      common,
      `## Open ledger items in your area (never re-file these; to fix one, claim it)\n${mine || '(none)'}`,
      `## Low-severity findings\n${lows} open, cap ${CONFIG.openLowCap}: ${room ? `room for ${room} more` : 'file none'}.`,
      learnt ? `## Lessons from rejected or reverted work\n${learnt}` : '',
      ...slices
    ].filter(Boolean).join('\n\n') + '\n';
    if (text.length > PACK_LIMIT) text = `${text.slice(0, PACK_LIMIT)}\n\n(pack cut at ${PACK_LIMIT} characters)\n`;
    const file = path.join(runDir(run), 'evidence', `${team}.md`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    written.push(`${team}: ${text.length} chars`);
  }
  return written;
}

/* ---------- check ---------- */

const words = (s) => new Set(String(s).toLowerCase().match(/[a-z0-9]{3,}/g) || []);
function similar(a, b) {
  const x = words(a);
  const y = words(b);
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / Math.max(1, Math.min(x.size, y.size));
}

function citation(head, f) {
  if (f.file === null) return /\S/.test(f.evidence || '') ? null : 'no file and no evidence command';
  const text = git('show', `${head}:${f.file}`);
  if (text.startsWith('(failed')) return `${f.file} does not exist at ${head.slice(0, 7)}`;
  const lines = text.split('\n');
  if (!Number.isInteger(f.line) || f.line < 1 || f.line > lines.length) return `line ${f.line} is outside ${f.file} (${lines.length} lines)`;
  if (!f.quote) return 'no quote';
  const window = lines.slice(Math.max(0, f.line - 4), f.line + 3).join('\n');
  return window.includes(f.quote) ? null : `quote not found near ${f.file}:${f.line}`;
}

const titleMatch = (a, b) => {
  const x = words(a);
  const y = words(b);
  return [...x].filter((w) => y.has(w)).length / Math.max(1, new Set([...x, ...y]).size);
};

/* Whether a finding is already on the ledger. Only the same file and quoted code, or the same line
   under nearly the same title, sets it aside; anything looser is kept and linked, because a different
   bug next door would otherwise never be seen. A fixed item does not count (it may be a regression),
   nor does a worse severity than recorded. */
function onLedger(issues, f) {
  const file = f.file || null;
  const quote = f.quote ? String(f.quote).slice(0, 120).trim() : null;
  const near = (i, lines) => Boolean(file && i.line && Math.abs(i.line - f.line) <= lines);
  const here = issues.filter((i) => i.status !== 'duplicate' && (i.file || null) === file);
  const known = here.find((i) => [...LIVE, 'wontfix'].includes(i.status) &&
    !(i.severity && SEVERITY.indexOf(f.severity) < SEVERITY.indexOf(i.severity)) &&
    ((file && quote && i.quote?.trim() === quote) || ((!file || near(i, 2)) && titleMatch(i.title, f.title) >= 0.8)));
  if (known) return { known };
  const similarTo = here.find((i) => i.id === f.ledger) || here.find((i) => near(i, 10) && similar(i.title, f.title) >= 0.5);
  return { similarTo: similarTo?.id };
}

export function check(run) {
  const dir = runDir(run);
  const plan = readJson(path.join(dir, 'plan.json'));
  const ledger = loadLedger();
  const accepted = [];
  const dropped = [];
  const known = [];
  const claims = [];
  const lows = {};
  const top3 = {};
  let reporters = 0;
  /* A cleanup night can end with nobody filing anything. */
  const findingsDir = path.join(dir, 'findings');
  for (const name of existsSync(findingsDir) ? readdirSync(findingsDir).filter((n) => n.endsWith('.json')).sort() : []) {
    const doc = readJson(path.join(dir, 'findings', name));
    const agent = doc.agent || name.replace(/\.json$/, '');
    const team = CONFIG.agents[agent]?.team || 'security';
    reporters++;
    if (doc.claim) claims.push({ agent, id: doc.claim });
    for (const id of (doc.top3 || []).slice(0, 3)) top3[`${agent}/${id}`] = true;
    for (const f of (doc.findings || []).slice(0, CONFIG.maxFindings + 3)) {
      if (!SEVERITY.includes(f.severity)) {
        dropped.push({ agent, id: f.id, reason: `severity "${f.severity}"` });
        continue;
      }
      /* Duplicates first: a finding already on the ledger needs no citation work and no second entry. */
      const { known: old, similarTo } = onLedger(ledger.issues, f);
      if (old) {
        known.push({ agent, id: f.id, ledger: old.id, title: f.title });
        continue;
      }
      const problem = citation(plan.head, f);
      if (problem) {
        dropped.push({ agent, id: f.id, reason: problem });
        continue;
      }
      const dup = accepted.find((a) => (a.file === f.file && f.file !== null && Math.abs(a.line - f.line) <= 10) || similar(a.title, f.title) >= 0.6);
      if (dup) {
        dup.agents.push(agent);
        dup.aliases.push(`${agent}/${f.id}`);
        if (SEVERITY.indexOf(f.severity) < SEVERITY.indexOf(dup.severity)) dup.severity = f.severity;
        continue;
      }
      if (f.severity === 'low') {
        lows[team] ??= openLows(ledger.issues, team);
        if (lows[team] >= CONFIG.openLowCap) {
          dropped.push({ agent, id: f.id, reason: `${team} already has ${lows[team]} open low items (cap ${CONFIG.openLowCap})` });
          continue;
        }
        lows[team]++;
      }
      accepted.push({ ...f, ...(similarTo && { similarTo }), key: `${agent}/${f.id}`, team, agents: [agent], aliases: [`${agent}/${f.id}`] });
    }
  }
  /* Early stop: one finding in the top 3 of most reporters means the debate round adds little. */
  const votes = accepted.map((a) => ({ key: a.key, n: new Set(a.aliases.filter((k) => top3[k]).map((k) => k.split('/')[0])).size }));
  const lead = votes.sort((a, b) => b.n - a.n)[0];
  const earlyStop = Boolean(lead && reporters > 1 && lead.n / reporters >= CONFIG.earlyStopShare);
  accepted.sort((a, b) => SEVERITY.indexOf(a.severity) - SEVERITY.indexOf(b.severity) || b.agents.length - a.agents.length);
  /* A new urgent finding brings in the lead even on a night the plan left them asleep. */
  const wakeLead = accepted.some((a) => URGENT.includes(a.severity));
  const result = { run, head: plan.head, reporters, wakeLead, earlyStop, leader: lead || null, accepted, known, claims, dropped };
  writeJson(path.join(dir, 'merged.json'), result);
  return result;
}

/* ---------- tally ---------- */

export function tally(run) {
  const dir = runDir(run);
  const merged = readJson(path.join(dir, 'merged.json'));
  /* A vote for any agent's copy of a merged finding counts for the merged one. */
  const canonical = new Map(merged.accepted.flatMap((a) => a.aliases.map((k) => [k, a.key])));
  const points = {};
  const rejected = [];
  const voteDir = path.join(dir, 'votes');
  for (const name of existsSync(voteDir) ? readdirSync(voteDir).filter((n) => n.endsWith('.json')) : []) {
    const { agent, points: given = {} } = readJson(path.join(voteDir, name));
    const total = Object.values(given).reduce((s, n) => s + (Number(n) || 0), 0);
    if (total > CONFIG.pointsPerAgent || Object.values(given).some((n) => !Number.isInteger(n) || n < 0)) {
      rejected.push(`${agent}: ${total} points (limit ${CONFIG.pointsPerAgent}, whole numbers)`);
      continue;
    }
    for (const [key, n] of Object.entries(given)) {
      const target = canonical.get(key);
      if (target) points[target] = (points[target] || 0) + n;
    }
  }
  const ranked = merged.accepted.map((a) => ({ key: a.key, title: a.title, severity: a.severity, points: points[a.key] || 0 }))
    .sort((a, b) => b.points - a.points || SEVERITY.indexOf(a.severity) - SEVERITY.indexOf(b.severity));
  const result = { run, capacity: CONFIG.capacity, build: ranked.slice(0, CONFIG.capacity), later: ranked.slice(CONFIG.capacity), rejected };
  writeJson(path.join(dir, 'decision.json'), result);
  return result;
}

/* ---------- ledger ---------- */

/* How two items look like one problem. Only the same quoted code in the same file is certain;
   titles and nearby lines also match look-alike bugs, so those go to Rolex. */
function sameProblem(a, b) {
  if (a.file && a.file === b.file && a.quote && a.quote === b.quote) return { how: `same quote in ${a.file}`, certain: true };
  const overlap = titleMatch(a.title, b.title);
  if (Math.min(words(a.title).size, words(b.title).size) >= 4 && overlap >= 0.7) return { how: 'near-identical titles' };
  if (a.file && a.file === b.file && a.line && b.line && Math.abs(a.line - b.line) <= 3 && overlap >= 0.25) {
    return { how: `same file, lines ${a.line} and ${b.line}` };
  }
  return null;
}

/* Changes the ledger in place and returns what it did. `read` gives a file at HEAD, or null. */
export function triage(ledger, { today, read }) {
  const report = { stale: [], duplicate: [], wontfix: [], flagged: [] };
  const open = () => ledger.issues.filter((i) => i.status === 'open');
  for (const i of open()) i.since ||= /\d{4}-\d{2}-\d{2}/.exec(i.id)?.[0] || today;

  const overturned = (i, proposal) => String(i.kept || '').split(',').includes(proposal);
  for (const i of open()) {
    if (!i.file || overturned(i, 'stale')) continue;
    const text = read(i.file);
    const why = text === null ? `${i.file} no longer exists` : i.quote && !text.includes(i.quote) ? `quoted code is no longer in ${i.file}` : null;
    if (!why) continue;
    /* The code may only have moved, so nothing urgent is closed without a second look. */
    if (URGENT.includes(i.severity)) {
      Object.assign(i, { proposed: 'stale', why });
      report.flagged.push({ id: i.id, why });
    } else {
      Object.assign(i, { status: 'stale', proposed: null, why });
      report.stale.push({ id: i.id, why });
    }
  }

  const rank = (i) => (i.severity ? SEVERITY.indexOf(i.severity) : SEVERITY.length);
  const kept = [];
  for (const i of open().sort((a, b) => rank(a) - rank(b) || a.since.localeCompare(b.since))) {
    const matches = overturned(i, 'duplicate') ? [] : kept.map((k) => [k, sameProblem(k, i)]).filter(([, m]) => m);
    const match = matches.find(([, m]) => m.certain) || matches[0];
    if (!match) {
      kept.push(i);
      continue;
    }
    const [keeper, { how, certain }] = match;
    const why = `duplicate of ${keeper.id}: ${how}`;
    /* Closing an item drops it from briefs and counts, so nothing urgent goes unasked. */
    if (certain && !URGENT.includes(i.severity) && !URGENT.includes(keeper.severity)) {
      Object.assign(i, { status: 'duplicate', proposed: null, why });
      report.duplicate.push({ id: i.id, why });
    } else {
      Object.assign(i, { proposed: 'duplicate', why });
    }
  }

  for (const i of open()) {
    const age = Math.floor((Date.parse(today) - Date.parse(i.since)) / 86_400_000);
    if (i.severity !== 'low' || i.proposed || !(age > WONTFIX_DAYS)) continue;
    Object.assign(i, { proposed: 'wontfix', why: `low severity, open ${age} days` });
    report.wontfix.push({ id: i.id, why: i.why });
  }
  report.pending = ledger.issues.filter((i) => i.proposed).map((i) => ({ id: i.id, to: i.proposed, severity: i.severity, title: i.title, why: i.why }));
  return report;
}

function counts(issues) {
  const live = issues.filter((i) => LIVE.includes(i.status));
  return {
    open: live.length,
    urgent: live.filter((i) => URGENT.includes(i.severity)).length,
    low: live.filter((i) => i.severity === 'low').length,
    fixed: issues.filter((i) => i.status === 'fixed' || i.status === 'verified').length
  };
}

export function ledgerCommand([action, ...args]) {
  const ledger = loadLedger();
  const today = new Date().toISOString().slice(0, 10);
  if (action === 'triage') {
    if (git('rev-parse', '--verify', 'HEAD').startsWith('(failed')) throw new Error('no git HEAD: every file would look deleted');
    const report = triage(ledger, {
      today,
      read: (file) => {
        const text = git('show', `HEAD:${file}`);
        return text.startsWith('(failed') ? null : text;
      }
    });
    saveLedger(ledger);
    writeJson(path.join(runDir(args[0]), 'triage.json'), report);
    return `stale ${report.stale.length}, duplicate ${report.duplicate.length}, proposed wontfix ${report.wontfix.length}, awaiting Rolex ${report.pending.length}`;
  }
  if (action === 'confirm' || action === 'keep') {
    const [id, ...rest] = args;
    const reason = rest.join(' ');
    const issue = ledger.issues.find((i) => i.id === id);
    if (!issue?.proposed) throw new Error(`no proposal for ${id}`);
    if (!reason) throw new Error('a reason is required');
    const status = action === 'confirm' ? issue.proposed : issue.status;
    /* Keeping one restarts its age, so it is not proposed again next week. */
    const overturned = action === 'keep' ? [...new Set([...String(issue.kept || '').split(',').filter(Boolean), issue.proposed])] : [];
    /* wontfix may be proposed again after another fortnight; the other two would return tonight. */
    const kept = overturned.filter((p) => p !== 'wontfix').join(',') || issue.kept;
    Object.assign(issue, { status, proposed: null, why: reason, since: action === 'keep' ? today : issue.since, kept });
    saveLedger(ledger);
    return `${id} → ${status}`;
  }
  if (action === 'add') {
    const merged = readJson(path.join(runDir(args[0]), 'merged.json'));
    let added = 0;
    for (const f of merged.accepted) {
      let id = `${args[0]}:${f.id}`;
      if (ledger.issues.some((i) => i.id === id)) continue;
      ledger.issues.push({
        id, title: f.title, file: f.file, line: f.line, severity: f.severity, status: 'open',
        since: today, quote: f.quote ? String(f.quote).slice(0, 120) : null, team: f.team
      });
      added++;
    }
    saveLedger(ledger);
    return `added ${added}, already known ${merged.known.length}`;
  }
  if (action === 'set') {
    const [id, status, ...rest] = args;
    const issue = ledger.issues.find((i) => i.id === id);
    if (!issue) throw new Error(`no ledger issue ${id}`);
    if (!['open', 'fixed', 'verified', 'wontfix', 'regressed', 'stale', 'duplicate'].includes(status)) throw new Error(`status ${status}`);
    const sha = /^[0-9a-f]{7,40}$/.test(rest[0] || '') ? rest.shift() : null;
    const reason = rest.join(' ');
    if (['wontfix', 'stale', 'duplicate'].includes(status) && !reason) throw new Error(`${status} needs a reason`);
    Object.assign(issue, { status, fixedIn: sha || issue.fixedIn, proposed: null, why: reason || null });
    saveLedger(ledger);
    return `${id} → ${status}`;
  }
  if (action === 'reviewed') {
    ledger.lastReviewedHead = readJson(path.join(runDir(args[0]), 'plan.json')).head;
    ledger.trend = [...ledger.trend.filter((t) => t.run !== args[0]), { run: args[0], ...counts(ledger.issues) }].slice(-HISTORY);
    saveLedger(ledger);
    return `last reviewed head ${ledger.lastReviewedHead.slice(0, 7)}`;
  }
  const by = {};
  for (const i of ledger.issues) by[i.status] = (by[i.status] || 0) + 1;
  return `${ledger.issues.length} issues ${JSON.stringify(by)}, last reviewed ${String(ledger.lastReviewedHead).slice(0, 7)}`;
}

/* ---------- runstats ---------- */

export function runstats(run, numbers) {
  const planned = readJson(path.join(runDir(run), 'plan.json'));
  const row = { run, at: new Date().toISOString().slice(0, 19) + 'Z', mode: planned.mode };
  for (const key of ['subagents', 'tokens', 'minutes']) {
    if (!/^\d+$/.test(numbers[key] ?? '')) throw new Error(`--${key} needs a whole number`);
    row[key] = Number(numbers[key]);
  }
  const file = path.join(SWARM, 'runstats.json');
  const history = [...(readJson(file, {})?.history || []).filter((h) => h.run !== run), row].slice(-HISTORY);
  const doc = { latest: row, history, backlog: loadLedger().trend };
  writeJson(file, doc);
  return `insert into public.office_docs(collection,id,data) values ('meta','runstats','${JSON.stringify(doc).replace(/'/g, "''")}'::jsonb)
on conflict (collection,id) do update set data = excluded.data, updated_at = now();`;
}

/* ---------- say ---------- */

export function say(agent, status, text) {
  if (!CONFIG.agents[agent] && agent !== 'chair' && agent !== 'desk') throw new Error(`unknown agent ${agent}`);
  const line = `${new Date().toISOString().slice(0, 19)}Z|${status}|${String(text).replace(/[\r\n|]+/g, ' ').slice(0, 160)}`;
  mkdirSync(path.join(SWARM, 'status'), { recursive: true });
  appendFileSync(path.join(SWARM, 'status', `${agent}.log`), `${line}\n`);
  return line;
}

/* ---------- CLI ---------- */

function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (name) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  switch (cmd) {
    case 'plan': return plan(rest[0], { force: flag('mode'), scorecardDrop: rest.includes('--scorecard-drop') });
    case 'lessons': return lessons(rest[0]).join('\n') || '(no lessons yet)';
    case 'runstats': return runstats(rest[0], { subagents: flag('subagents'), tokens: flag('tokens'), minutes: flag('minutes') });
    case 'route': {
      /* --all wakes every team, for a full audit rather than a change review. */
      const plan = route({ since: rest.includes('--all') ? null : flag('since') || loadLedger().lastReviewedHead });
      if (flag('run')) writeJson(path.join(runDir(flag('run')), 'plan.json'), plan);
      return { ...plan, changed: `${plan.changed.length} files` };
    }
    case 'evidence': return evidence(rest[0]);
    case 'check': {
      const r = check(rest[0]);
      return { accepted: r.accepted.length, known: r.known.length, claims: r.claims, wakeLead: r.wakeLead, dropped: r.dropped, earlyStop: r.earlyStop, leader: r.leader };
    }
    case 'tally': return tally(rest[0]);
    case 'ledger': return ledgerCommand(rest);
    case 'say': return say(rest[0], rest[1], rest.slice(2).join(' '));
    default: return 'usage: plan <run> | lessons <agent> | runstats <run> | route | evidence <run> | check <run> | tally <run> | ledger ... | say <agent> <status> <text>';
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const out = main(process.argv.slice(2));
    console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
