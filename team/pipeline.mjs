#!/usr/bin/env node
/**
 * Review pipeline for the OSI agent team. Every step that does not need judgement runs
 * here, without a model, so agents spend their tokens only on findings and votes.
 *
 *   goals    <run>                          each standing goal (team/GOALS.md) met or not, and the focus
 *   assign   <run>                          a builder and a different reviewer for each pick, project and watch item
 *            [--budget-left <tokens>]               defer what would not fit; never a watch item, critical or high
 *   roster   sync | review | hire <id> ... | retire <id> --reason <why>   the team and office/roster.json
 *   projects                                open projects, latest PLAN note first in line tonight
 *   progress <id>                           a project step advanced, or the owner unblocked it
 *   ideas    [add <run> | approve <id> | reject <id>]   weekly ideas: list, take in, owner's answer
 *   plan     <run> [--mode full] [--scorecard-drop]   tonight's mode (skip | light | full) and who wakes
 *   watch    <run>                          daytime check: quiet, or act on the most urgent red item
 *   watched  <key> <claimed|fixed|dropped|owner>      prints the SQL that remembers a watch outcome
 *   shipped  [--reverted] <run> <sha> <ledger-id...>  record a push at once: ledger, log, phase
 *   unfinished                              the night run that ended before its record, else none
 *   wrapup   <run> [--since <iso>] [--by watch]       rebuild a night's minutes, phase and stats from facts
 *   route    [--since <sha>] [--run <id>]   which teams to wake for what changed
 *   evidence <run>                          one evidence pack per woken team
 *   check    <run>                          verify citations, drop duplicates, early-stop test
 *   tally    <run>                          points vote against the capacity limit
 *   ledger   show | add <run> | set <id> <status> [sha or reason] | reviewed <run>
 *            triage <run> | confirm <id> <reason> | keep <id> <reason>
 *   lessons  <agent>                        last lessons of the agent's team, from notes.json
 *   runstats <run> --subagents <n> --tokens <n> --minutes <n>   prints the board SQL
 *   say      <agent> <status> <text>        one status line for the live board
 *   bridge   inbox | send | take | reply | done | relay | claim | release | release-run | takeover | claims   prints SQL (team/BRIDGE.md)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as roster from './roster.mjs';
import { bridge } from './bridge.mjs';
import { quote, shippedSql, startOf, unfinished, wrapupSql } from './record.mjs';
import { authorOf, dropSql, restored, saved, stashSql } from './stash.mjs';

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
/* Statuses that still need work. A project is one too, but is worked a step a night, not picked as a fix. */
const LIVE = ['open', 'regressed'];
const UNFINISHED = [...LIVE, 'project'];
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
   nd: proposals Rolex overturned, not to be made again. pr: owner's project order (1 first), set only by the owner. */
const KEYS = { id: 'id', t: 'title', s: 'status', f: 'file', l: 'line', sev: 'severity', fx: 'fixedIn', d: 'since', q: 'quote', tm: 'team', p: 'proposed', why: 'why', nd: 'kept', n: 'stalls', nr: 'stalledRun', pr: 'priority' };
const loadLedger = () => {
  const raw = readJson(LEDGER, { head: null, issues: [] });
  return {
    lastReviewedHead: raw.head,
    trend: raw.trend || [],
    hires: raw.hires || [],
    issues: raw.issues.map((i) => Object.fromEntries(Object.entries(KEYS).map(([short, long]) => [long, i[short] || null])))
  };
};
const saveLedger = (l) => writeJson(LEDGER, {
  head: l.lastReviewedHead && l.lastReviewedHead.slice(0, 7),
  trend: l.trend,
  ...(l.hires.length && { hires: l.hires }),
  issues: l.issues.map((i) => Object.fromEntries(Object.entries(KEYS)
    .map(([short, long]) => [short, short === 't' ? String(i.title).slice(0, 140) : short === 'fx' ? i.fixedIn && i.fixedIn.slice(0, 7) : i[long]])
    .filter(([, v]) => v !== null && v !== undefined)))
});

const owns = (team, file) => matches(file, team.paths) && !(team.except && matches(file, team.except));

function areaOf(file) {
  const found = Object.entries(CONFIG.teams).find(([, t]) => !t.paths.includes('*') && file && owns(t, file));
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
    if (team.always || !since || changed.some((f) => owns(team, f))) woken.push(name);
  }
  for (const [name, team] of Object.entries(CONFIG.teams)) {
    if (team.wakeWhenTeams && woken.length >= team.wakeWhenTeams) woken.push(name);
  }
  return { head, since: since || null, changed, teams: woken, agents: woken.flatMap((t) => CONFIG.teams[t].members) };
}

/* ---------- plan ---------- */

/* Pure, so the choice can be tested and explained: facts in, mode and reasons out.
   Anything unknown wakes someone rather than skipping, since a missed warning costs more than a run. */
export function decidePlan({ since, changed, urgent = [], regressed = [], scorecardDrop = false, ciFailed = false, failingSources = [], undelivered = false, site = [], proposals = 0, weekday, force, project, focus }) {
  const names = Object.keys(CONFIG.teams).filter((t) => !CONFIG.teams[t].wakeWhenTeams);
  const leads = Object.keys(CONFIG.teams).filter((t) => CONFIG.teams[t].wakeWhenTeams);
  const cleanup = weekday === 'Sun' && proposals > 0;
  const reasons = [];
  let mode = 'light';
  let teams = [];
  let securityByHand = false;
  if (force === 'full' || !since || !changed) {
    mode = 'full';
    teams = [...names, ...leads];
    reasons.push(force === 'full' ? 'full run asked for' : !since ? 'no reviewed head yet' : 'the diff since the reviewed head could not be read');
  } else {
    const wake = new Set();
    const touched = names.filter((t) => !CONFIG.teams[t].always && changed.some((f) => owns(CONFIG.teams[t], f)));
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
    const faults = wake.size > 0 || cleanup;
    /* Without these two a hard problem would wait for an unrelated commit. */
    if (project) {
      wake.add(project.team);
      reasons.push('a project step is due');
    }
    if (focus?.team) {
      wake.add(focus.team);
      reasons.push(`goal not met: ${focus.id}`);
    }
    if (!wake.size && !cleanup) {
      mode = 'skip';
      reasons.push('no commits, nothing urgent or regressed, no scorecard drop, delivery, sources, site and CI fine');
    } else {
      /* Keys, hooks and collaborators change without a commit, so no night that runs leaves Security out. */
      /* A night run only for a goal or project wakes its owner alone; Vikram reads the security pack, as on a skip. */
      securityByHand = !faults;
      names.filter((t) => CONFIG.teams[t].always).forEach((t) => wake.add(t));
      /* A wide diff inside one team's paths needs that team, not everyone. */
      if (touched.length >= 3 || (changed.length > LIGHT_FILES && touched.length > 1)) mode = 'full';
    }
    teams = names.filter((t) => wake.has(t));
    if (mode === 'full' || urgent.length) teams.push(...leads);
  }
  /* One subagent per team, except the critic: arguing against your own pick is no check on it. */
  const batches = teams.filter((t) => !(securityByHand && CONFIG.teams[t].always)).flatMap((t) => {
    const { members } = CONFIG.teams[t];
    const critics = members.filter((m) => CONFIG.agents[m].critic);
    return [members.filter((m) => !critics.includes(m)), critics].filter((m) => m.length).map((m) => ({ team: t, members: m }));
  });
  if (cleanup && !batches.some((b) => b.members.includes('ld2'))) batches.push({ team: 'lead', members: ['ld2'] });
  /* Skip still collects the security pack: keys, hooks and collaborators can change without a commit. */
  if (mode === 'skip') teams = names.filter((t) => CONFIG.teams[t].always);
  return { mode, reasons, cleanup, ideas: weekday === 'Sun', securityByHand, teams, batches, agents: batches.flatMap((b) => b.members) };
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
/* Sources the check marked quiet are a known outage, not a missing count. */
const shortOfSources = (live, configured, quiet = 0) => live + quiet < configured;

export function siteTeams(check, now = Date.now()) {
  if (!check?.history) return [];
  const last = check.history.slice(-2);
  const twice = (bad) => last.length === 2 && last.every(bad);
  const notOk = twice((h) => !h.ok);
  return [
    (notOk || twice((h) => !h.imageryOk)) && 'dashboard',
    (notOk || twice((h) => h.live === null || shortOfSources(h.live, h.configured, h.quiet)) || !(now - Date.parse(check.checkedAt) <= 13 * 3600_000)) && 'platform'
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
  const project = startStep(run);
  const decided = decidePlan({
    since, changed, force, scorecardDrop, project,
    focus: readJson(path.join(runDir(run), 'goals.json'))?.focus,
    urgent: ledger.issues.filter((i) => LIVE.includes(i.status) && URGENT.includes(i.severity)),
    ciFailed: runsFailed(['-w', 'ci.yml', '-b', 'main', '-L', '1'], ['-w', 'monitor.yml', '-L', '8']),
    failingSources: failing(latest),
    undelivered: Boolean(sent && (sent.telegramConfigured === false || sent.undelivered?.waiting || sent.undelivered?.gaveUp)),
    regressed: ledger.issues.filter((i) => i.status === 'regressed'),
    site: siteTeams(dataBranch('sitecheck.json')),
    proposals: ledger.issues.filter((i) => i.proposed).length,
    weekday: new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' }).format(new Date())
  });
  const result = { run, head, since: since || null, changed: changed || [], project: project?.id || null, ...decided };
  writeJson(path.join(runDir(run), 'plan.json'), result);
  return { ...result, changed: `${result.changed.length} files` };
}

/* ---------- goals ---------- */

const LEAD_HOURS = 12;
const SITE_SILENT_MS = 13 * 3600_000;
const runDay = (run) => Date.parse(/\d{4}-\d{2}-\d{2}/.exec(run)?.[0] || '');
const noiseAlerts = (card) => Object.values(card?.events || {}).filter((e) => e.kind === 'noise')
  .reduce((n, e) => n + e.falseAlerts + e.cycloneAlerts + e.riverAlerts, 0);

/* Whose problem a red site check is, from what the latest check saw. */
function siteOwner(check) {
  if (check.imagery?.ok === false) return 'dashboard';
  if (shortOfSources(check.header?.live, check.header?.configured, check.quiet?.length) || check.poller?.ageMinutes === null || check.poller?.ageMinutes > 90) return 'platform';
  return check.officeErrors?.length ? 'office' : 'dashboard';
}

/* Each goal is met (true), missed (false) or unmeasured (null); shortfall (0 to 1) ranks the missed
   ones, ties going to the one listed first, which is the one nearer a lost warning. */
export function goals({ scorecard, baseline, site, latest, trend = [], history = [], now = Date.now() }) {
  const out = [];
  const add = (id, met, value, shortfall = 0, team = null) =>
    out.push({ id, met, value, shortfall: met === false ? Math.min(1, Math.max(0.01, shortfall)) : 0, team });

  const events = Object.entries(scorecard?.events || {}).filter(([, e]) => e.kind === 'event');
  if (events.length) {
    const short = events.filter(([, e]) => !(e.caught && e.leadHours >= LEAD_HOURS)).map(([id]) => id);
    const noise = noiseAlerts(scorecard);
    const allowed = baseline?.events ? noiseAlerts(baseline) : null;
    const noisier = allowed !== null && noise > allowed;
    add('warnings', !short.length && !noisier,
      `${events.length - short.length}/${events.length} recorded events warned ${LEAD_HOURS} h ahead${short.length ? ` (short: ${short.join(', ')})` : ''}; noise-window alerts ${noise} (baseline ${allowed ?? 'none'})`,
      (short.length + (noisier ? 1 : 0)) / events.length, 'alerts');
  } else add('warnings', null, 'no scorecard');

  if (latest?.health && now - Date.parse(latest.generatedAt) < STALE_DATA_MS) {
    const all = Object.entries(latest.health);
    const down = all.filter(([, h]) => !h.ok && h.failures >= 2).map(([k]) => k);
    add('sources', !down.length, `${down.length}/${all.length} sources failed two checks in a row${down.length ? `: ${down.join(', ')}` : ''}`,
      down.length / all.length, 'alerts');
  } else add('sources', null, 'source health unreadable or old');

  if (site?.history?.length) {
    const silent = !(now - Date.parse(site.checkedAt) <= SITE_SILENT_MS);
    const green = [...site.history].reverse().findIndex((h) => h.ok);
    const red = green < 0 ? site.history.length : green;
    const recent = site.history.slice(-4);
    add('site', !red && !silent, silent ? `no live-site check since ${site.checkedAt}` : `${red} red live-site checks in a row`,
      silent ? 1 : recent.filter((h) => !h.ok).length / recent.length, silent ? 'platform' : siteOwner(site));
  } else add('site', null, 'no live-site check');

  const last = trend.at(-1);
  const before = last && trend.filter((t) => runDay(last.run) - runDay(t.run) >= 7 * 86_400_000).at(-1);
  if (before) {
    add('backlog', last.open < before.open, `${last.open} open items, ${before.open} a week or more earlier`,
      (last.open - before.open) / Math.max(1, before.open));
  } else add('backlog', null, `${last ? `${last.open} open items, ` : ''}less than a week of history`);

  /* A night rebuilt by wrapup has no token count: unknown is not zero. */
  const nights = history.filter((h) => h.mode !== 'watch' && Number.isFinite(h.tokens));
  const earlier = nights.slice(-8, -1).map((h) => h.tokens).sort((a, b) => a - b);
  if (earlier.length) {
    const median = (earlier[(earlier.length - 1) >> 1] + earlier[earlier.length >> 1]) / 2;
    const { tokens } = nights.at(-1);
    add('cost', tokens < median, `last night ${tokens} tokens, median of the ${earlier.length} before ${median}`, (tokens - median) / Math.max(1, median));
  } else add('cost', null, `${nights.length ? `last night ${nights[0].tokens} tokens, ` : ''}no earlier night to compare`);

  const worst = out.filter((g) => g.met === false).sort((a, b) => b.shortfall - a.shortfall)[0];
  return { goals: out, focus: worst ? { id: worst.id, team: worst.team } : null };
}

function goalsCommand(run) {
  const result = goals({
    scorecard: readJson(path.join(SWARM, 'scorecard.json'), null),
    baseline: readJson(path.join(REPO, 'backtest/scorecard.json'), null),
    site: dataBranch('sitecheck.json'),
    latest: dataBranch('latest.json'),
    trend: loadLedger().trend,
    history: readJson(path.join(SWARM, 'runstats.json'), null)?.history
  });
  writeJson(path.join(runDir(run), 'goals.json'), result);
  const lines = result.goals.map((g) => `${g.id}: ${g.met === null ? 'no data' : g.met ? 'met' : 'NOT MET'} - ${g.value}`);
  return [...lines, `focus: ${result.focus ? `${result.focus.id}${result.focus.team ? ` (${result.focus.team})` : ''}` : 'none'}`].join('\n');
}

/* ---------- projects ---------- */

const rank = (i) => (i.severity ? SEVERITY.indexOf(i.severity) : SEVERITY.length);

/* Nights a project may be worked without progress before only the owner can restart it. */
const PROJECT_STALLS = 3;

/* The first one is tonight's: the owner's order first (pr), then most severe, then longest without a step. */
export function projects(issues, notes) {
  const plans = {};
  for (const n of [...notes].sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    const m = /^PLAN:\s*(\S+?):?(?:\s+|$)([\s\S]*)$/.exec(String(n.note));
    if (m) plans[m[1]] = { plan: m[2].trim(), at: n.at, agent: n.agent };
  }
  return issues.filter((i) => i.status === 'project')
    .map((i) => ({ id: i.id, severity: i.severity, team: teamOf(i), title: i.title, stalls: i.stalls || 0, priority: Number(i.priority) || null, ...plans[i.id],
      step: i.stalls >= PROJECT_STALLS ? 'owner' : plans[i.id] ? 'build' : 'design' }))
    .sort((a, b) => (a.step === 'owner') - (b.step === 'owner') || (a.priority || 99) - (b.priority || 99) || rank(a) - rank(b) || String(a.at || '').localeCompare(String(b.at || '')) || a.id.localeCompare(b.id));
}

/* ---------- ideas ---------- */

const GOAL_IDS = ['warnings', 'sources', 'site', 'backlog', 'cost'];
/* Ideas share the one project step a night with dropped fixes, so only a few are open at once. */
const IDEA_PROJECTS = 3;
/* Below this score an idea does not start unasked. */
const IDEA_SCORE = 6;
const sameTitle = (a, b) => titleMatch(a, b) >= 0.8;

/* Only these start unasked. `needs` must say "nothing" out loud: silence goes to the owner. */
const free = (i) => GOAL_IDS.includes(i.goal) && Array.isArray(i.needs) && !i.needs.length;

function startProject(ledger, idea) {
  const open = ledger.issues.filter((i) => i.status === 'project' && i.id.startsWith('idea-')).length;
  idea.status = open < IDEA_PROJECTS ? 'project' : 'queued';
  if (idea.status !== 'project' || ledger.issues.some((i) => i.id === idea.id)) return;
  ledger.issues.push({ id: idea.id, title: idea.title, status: 'project', severity: 'low', team: idea.team, since: stamp().slice(0, 10) });
}

export function ideasCommand([action, arg]) {
  /* Saving over a ledger that was never exported would replace the real one with only the ideas. */
  if (action && !existsSync(LEDGER)) throw new Error('export ledger.json first');
  const file = path.join(SWARM, 'ideas.json');
  if (action && !existsSync(file)) throw new Error('export ideas.json first ({"items":[]} when there is no row)');
  const items = readJson(file, {})?.items || [];
  const ledger = loadLedger();
  /* The ledger says how a started idea ended. */
  for (const idea of items.filter((i) => i.status === 'project')) {
    const status = ledger.issues.find((i) => i.id === idea.id)?.status;
    if (status === 'fixed' || status === 'verified') idea.status = 'done';
    else if (status === 'wontfix') idea.status = 'rejected';
  }
  if (!action) {
    return items.filter((i) => !['done', 'rejected'].includes(i.status))
      .map((i) => `${i.id} [${i.status}] ${i.title} (${i.goal || i.need}; score ${i.score}; needs ${i.needs?.join(', ') ?? 'not said'})\n  benefit: ${i.benefit}; cost: ${i.cost}; risk: ${i.risk}`)
      .join('\n') || '(no open ideas)';
  }
  const before = new Map(items.map((i) => [i.id, JSON.stringify(i)]));
  const skipped = [];
  if (action === 'add') {
    const run = path.basename(runDir(arg));
    for (const idea of items.filter((i) => i.status === 'queued')) startProject(ledger, idea);
    for (const raw of readJson(path.join(runDir(arg), 'ideas.json'), [])) {
      const id = `idea-${run}:${raw.team}`;
      const complete = CONFIG.teams[raw.team] && !CONFIG.teams[raw.team].wakeWhenTeams &&
        ['title', 'benefit', 'cost', 'risk', 'attack'].every((k) => /\S/.test(raw[k] || '')) && (GOAL_IDS.includes(raw.goal) || /\S/.test(raw.need || '')) &&
        Number.isInteger(raw.score) && raw.score >= 0 && raw.score <= 10;
      if (!complete || items.some((i) => i.id === id || sameTitle(i.title, raw.title))) {
        skipped.push(`${raw.team}: ${complete ? 'one a team, and no repeats' : 'incomplete'}`);
        continue;
      }
      const idea = {
        id, team: raw.team, title: String(raw.title).slice(0, 140), goal: raw.goal || null, need: raw.need || null,
        benefit: raw.benefit, cost: raw.cost, risk: raw.risk, attack: raw.attack, score: raw.score, needs: raw.needs ?? null,
        status: raw.score ? 'proposed' : 'rejected'
      };
      if (raw.score >= IDEA_SCORE && free(idea)) startProject(ledger, idea);
      items.push(idea);
    }
  } else if (action === 'approve' || action === 'reject') {
    const idea = items.find((i) => i.id === arg);
    if (!idea) throw new Error(`no idea ${arg}`);
    if (action === 'approve') startProject(ledger, idea);
    else {
      idea.status = 'rejected';
      const issue = ledger.issues.find((i) => i.id === arg);
      if (issue) Object.assign(issue, { status: 'wontfix', why: 'the owner said no' });
    }
  } else throw new Error('ideas [add <run> | approve <id> | reject <id>]');
  saveLedger(ledger);
  writeJson(file, { items });
  /* Only what changed is sent, and merged by id, so an old or partial export cannot erase the rest. */
  const changed = { items: items.filter((i) => before.get(i.id) !== JSON.stringify(i)) };
  const count = (s) => items.filter((i) => i.status === s).length;
  return `-- ${count('proposed')} waiting for the owner, ${count('project')} projects, ${count('queued')} queued${skipped.length ? `; skipped ${skipped.join(', ')}` : ''}
insert into public.office_docs(collection,id,data) values ('meta','ideas','${quote(JSON.stringify(changed))}'::jsonb)
on conflict (collection,id) do update set data = jsonb_build_object('items',
  coalesce((select jsonb_agg(o) from jsonb_array_elements(coalesce(public.office_docs.data->'items', '[]'::jsonb)) o
    where not exists (select 1 from jsonb_array_elements(excluded.data->'items') c where c->>'id' = o->>'id')), '[]'::jsonb) || (excluded.data->'items')), updated_at = now();`;
}

/* Picks tonight's project and counts the night against it until `progress` says it advanced,
   so a run that dies counts too. */
export function startStep(run) {
  const ledger = loadLedger();
  const list = projects(ledger.issues, readJson(path.join(SWARM, 'notes.json'), []));
  const counted = ledger.issues.find((i) => i.status === 'project' && i.stalledRun === run);
  const next = counted ? list.find((p) => p.id === counted.id) : list[0];
  if (!next) return null;
  const issue = ledger.issues.find((i) => i.id === next.id);
  if (issue.stalledRun !== run) {
    /* Already at the limit and not this run's own count: nothing left to start. */
    if (next.step === 'owner') return null;
    Object.assign(issue, { stalls: (issue.stalls || 0) + 1, stalledRun: run });
    saveLedger(ledger);
  }
  return next;
}

/* ---------- watch ---------- */

/* Hours an item is left alone after a watch run has tried it, so one red is not worked over and over. */
const COOL_HOURS = { claimed: 6, fixed: 8, dropped: 24, owner: 24 };
/* After this many tries without being seen green, watch runs stop: a revert, an outage or a dead
   token would otherwise be worked every few hours for good. */
const WATCH_TRIES = 2;
const WATCH_KEEP_MS = 7 * 86_400_000;
/* IST. From midnight, so that nothing still running can meet the nightly run shipping. */
const NIGHT_END = 4 * 60 + 30;

export async function tryScore(load = scoreNow) {
  try {
    return { drop: await load(), broken: null };
  } catch (err) {
    return { drop: [], broken: String(err?.message || err).split('\n')[0].slice(0, 160) };
  }
}

/* Whether a key has been seen green: what cannot be read is not. */
function seenGreen(key, { now, monitor, ci, siteRun, latest, site, drop, broken }) {
  const sent = latest?.notifications;
  if (key === 'monitor') return monitor === 'success';
  if (key === 'ci') return ci?.conclusion === 'success';
  if (key === 'scorecard') return !broken && !drop.length;
  if (key === 'site') return Boolean(site?.history?.at(-1)?.ok);
  if (key === 'site-check-run') return siteRun === 'success';
  if (key === 'site-check-silent') return now - Date.parse(site?.checkedAt) <= SITE_SILENT_MS;
  if (key === 'stale-data') return now - Date.parse(latest?.generatedAt) <= 90 * 60_000;
  if (key === 'undelivered') return Boolean(sent && !sent.undelivered?.waiting && !sent.undelivered?.gaveUp);
  return key.startsWith('source:') && failing(latest, now) !== null && Boolean(latest.health[key.slice(7)]?.ok);
}

/* Pure. Red items are listed most urgent first: a warning not going out, then wrong or missing
   data, then what only hides or delays a later problem. state null: it could not be read. */
export function watchDecide({ now = Date.now(), monitor, ci, siteRun, latest, site, drop = [], broken = null, state = {} }) {
  const red = [];
  /* Keys are typed into a shell command, and their text comes from the public data branch. */
  const add = (key, team, what) => red.push({ key: key.replace(/[^\w:,./ -]/g, ''), team, what });
  const owner = [];
  const sent = latest?.notifications;
  if (sent?.telegramConfigured === false) owner.push('Telegram is not set up (secrets)');
  else if (sent?.undelivered?.waiting || sent?.undelivered?.gaveUp) add('undelivered', 'alerts', 'Telegram messages are not being delivered');
  if (monitor === 'failure') add('monitor', 'platform', 'the last Monitor run failed');
  if (latest && !(now - Date.parse(latest.generatedAt) <= 90 * 60_000)) add('stale-data', 'platform', `poller data is from ${latest.generatedAt}`);
  for (const name of failing(latest, now) || []) add(`source:${name}`, 'alerts', `source failing: ${name}`);
  if (broken) add('scorecard', 'alerts', `the scorecard would not run: ${broken}`);
  else if (drop.length) add('scorecard', 'alerts', `scorecard drop: ${drop.join('; ')}`);
  if (ci?.conclusion === 'failure') add('ci', 'platform', `CI failed on main at ${ci.sha.slice(0, 7)}`);
  const two = site?.history?.slice(-2) || [];
  if (two.length === 2 && two.every((h) => !h.ok)) add('site', siteOwner(site), `live-site check red twice: ${(two[1].reasons || []).join('; ')}`);
  if (siteRun === 'failure') add('site-check-run', 'platform', 'the Site check workflow failed');
  else if (site && !(now - Date.parse(site.checkedAt) <= SITE_SILENT_MS)) add('site-check-silent', 'platform', `no live-site check since ${site.checkedAt}`);

  const unread = [[monitor, 'monitor runs'], [ci, 'CI runs'], [siteRun, 'Site check runs'], [latest, 'latest.json'], [site, 'sitecheck.json'], [state, 'the watch state']]
    .filter(([v]) => v === null).map(([, name]) => name);

  const facts = { now, monitor, ci, siteRun, latest, site, drop, broken };
  const next = state && {};
  for (const [key, entry] of Object.entries(state || {})) {
    const isRed = red.some((r) => r.key === key);
    if (!isRed && !(now - Date.parse(entry.at) <= WATCH_KEEP_MS)) continue;
    next[key] = !isRed && seenGreen(key, facts) ? { ...entry, tries: 0 } : entry;
  }
  const spent = (r) => (state?.[r.key]?.tries || 0) >= WATCH_TRIES;
  const cooling = (r) => now - Date.parse(state?.[r.key]?.at) <= (COOL_HOURS[state?.[r.key]?.outcome] || 0) * 3600_000;
  const waiting = red.filter((r) => spent(r) || cooling(r));
  const open = red.filter((r) => !waiting.includes(r));
  const [item, ...others] = open;
  const night = Math.floor(now / 60_000 + 330) % 1440 < NIGHT_END;
  /* With no state there is no telling what was already tried. */
  const act = Boolean(item) && !night && state !== null;
  if (act) next[item.key] = { outcome: 'claimed', at: new Date(now).toISOString(), tries: (next[item.key]?.tries || 0) + 1 };
  const givenUp = red.filter(spent).length;
  const say = [
    act ? `Watch: acting on ${item.what} (${item.team})`
      : item ? `Watch: left ${item.what}${night ? ' to the nightly run' : ''}`
        : givenUp ? `Watch: ${givenUp} red item(s) tried ${WATCH_TRIES} times, left to the nightly run or the owner`
          : waiting.length ? `Watch: nothing new, ${waiting.length} red item(s) already tried`
            : 'Watch: nothing red',
    unread.length ? `could not read ${unread.join(', ')}` : '',
    owner.length ? `for the owner: ${owner.join(', ')}` : ''
  ].filter(Boolean).join('; ').slice(0, 300);
  return { decision: act ? 'act' : 'quiet', item: act ? item : null, others, waiting: waiting.map((r) => r.key), owner, unread, say, state: next };
}

const stamp = () => new Date().toISOString().slice(0, 19) + 'Z';

export function watched(key, outcome) {
  if (!key || !COOL_HOURS[outcome]) throw new Error(`outcome: ${Object.keys(COOL_HOURS).join(', ')}`);
  const row = JSON.stringify({ [key]: { outcome, at: stamp() } });
  /* Merged into the key, so the try count survives. */
  return `insert into public.office_docs(collection,id,data) values ('meta','watch','${quote(row)}'::jsonb)
on conflict (collection,id) do update set data = public.office_docs.data || jsonb_build_object('${quote(key)}',
  coalesce(public.office_docs.data->'${quote(key)}', '{}'::jsonb) || (excluded.data->'${quote(key)}')), updated_at = now();`;
}

/* Watch rows are appended in the database: a quiet run then needs no export of the run history. */
function watchStatsSql(row) {
  return `insert into public.office_docs(collection,id,data) values ('meta','runstats','${quote(JSON.stringify({ watches: [row] }))}'::jsonb)
on conflict (collection,id) do update set data = public.office_docs.data || jsonb_build_object('watches',
  (select jsonb_agg(e order by n) from (select e, n from jsonb_array_elements(coalesce(public.office_docs.data->'watches','[]'::jsonb) || (excluded.data->'watches')) with ordinality x(e,n) order by n desc limit 100) y)), updated_at = now();`;
}

/* The last finished run of a workflow; null when it cannot be read. Cancelled and running ones say nothing. */
function lastRun(...args) {
  const out = gh('run', 'list', ...args, '-L', '10', '--json', 'conclusion,headSha');
  if (out.startsWith('(failed')) return null;
  const done = JSON.parse(out).find((r) => /^(success|failure|timed_out|startup_failure)$/.test(r.conclusion));
  return done ? { conclusion: done.conclusion === 'success' ? 'success' : 'failure', sha: done.headSha } : { conclusion: 'success', sha: '' };
}

/* The last Site check run that looked at the site; null when that cannot be read. A run its gate
   ended (the data was fresh) concludes success too, and would hide a failed check. */
export function siteCheckRun(call = gh) {
  const out = call('run', 'list', '-w', 'site-check.yml', '-L', '100', '--json', 'conclusion,databaseId');
  if (out.startsWith('(failed')) return null;
  const done = JSON.parse(out).filter((r) => /^(success|failure|timed_out|startup_failure)$/.test(r.conclusion));
  const failed = done.findIndex((r) => r.conclusion !== 'success');
  if (failed < 0) return 'success';
  /* Only the successes since a failure are worth a request each. */
  for (const r of done.slice(0, failed)) {
    const view = call('run', 'view', String(r.databaseId), '--json', 'jobs');
    if (view.startsWith('(failed')) return null;
    if (JSON.parse(view).jobs.some((j) => j.name === 'check' && j.conclusion === 'success')) return 'success';
  }
  return 'failure';
}

async function scoreNow() {
  const { score, regressions, loadFixtures, loadContext } = await import('../backtest/score.mjs');
  const card = await score(await loadFixtures(path.join(REPO, 'backtest/fixtures')), await loadContext());
  writeJson(path.join(SWARM, 'scorecard.json'), card);
  return regressions(readJson(path.join(REPO, 'backtest/scorecard.json'), {}), card);
}

/* One unreadable thing must not blind the rest. */
const orNull = (read) => {
  try {
    return read() ?? null;
  } catch {
    return null;
  }
};

/* The status, one log line and the phase. An unfinished night's phase stays until it is wrapped up.
   kind: these rows must not look like a night run that is still alive (takeover). */
export function watchBoardSql({ decision, say }, run, at) {
  const agent = { status: decision === 'act' ? 'working' : 'waiting', doing: 'watch run', say, updatedAt: at };
  const line = { agent: 'chair', run, kind: 'watch', at, text: `Vikram: ${say}` };
  const phase = { text: `${say} (${at.slice(11, 16)}Z)`, run, kind: 'watch' };
  return `insert into public.office_docs(collection,id,data) values ('agents','chair','${quote(JSON.stringify(agent))}'::jsonb),
 ('log','${quote(`chair-${run}`)}','${quote(JSON.stringify(line))}'::jsonb)
on conflict (collection,id) do update set data = public.office_docs.data || excluded.data, updated_at = now();
update public.office_docs set data = '${quote(JSON.stringify(phase))}'::jsonb, updated_at = now() where collection='meta' and id='phase' and not (data->>'text' like 'Nightly run started%' or (data->>'text' like 'Shipped %' and coalesce(data->>'run','') like 'night-%'));`;
}

async function watch(run) {
  const dir = runDir(run);
  const head = git('rev-parse', 'HEAD');
  const result = watchDecide({
    ...await tryScore(),
    monitor: orNull(() => lastRun('-w', 'monitor.yml')?.conclusion),
    ci: orNull(() => lastRun('-w', 'ci.yml', '-b', 'main')),
    siteRun: orNull(() => siteCheckRun()),
    latest: orNull(() => dataBranch('latest.json')),
    site: orNull(() => dataBranch('sitecheck.json')),
    state: orNull(() => readJson(path.join(SWARM, 'watch.json'), null))
  });
  writeJson(path.join(dir, 'plan.json'), { run, head, mode: 'watch' });
  writeJson(path.join(dir, 'watch.json'), result);
  if (result.state) writeJson(path.join(SWARM, 'watch.json'), result.state);
  const at = stamp();
  const board = watchBoardSql(result, run, at);
  /* The whole state, with claims, green resets and pruning; never written when it was not read. */
  const kept = result.state && `insert into public.office_docs(collection,id,data) values ('meta','watch','${quote(JSON.stringify(result.state))}'::jsonb)
on conflict (collection,id) do update set data = excluded.data, updated_at = now();`;
  const stats = result.decision === 'act' ? null : watchStatsSql({ run, at, mode: 'watch', subagents: 0, tokens: 0, minutes: 0 });
  const { state, ...shown } = result;
  return { run, ...shown, sql: [board, kept, stats].filter(Boolean).join('\n') };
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
  officeBoard: () => `Office page: ${sh('sh', ['-c', 'wc -l office/index.html; ls office/assets | wc -l'])}\nCast in office/roster.json: ${readJson(path.join(REPO, 'office/roster.json'), { cast: [] }).cast.map((a) => `${a.id}=${a.name}`).join(' ')}\nRoster: ${Object.entries(CONFIG.agents).map(([id, a]) => `${id}=${a.name}`).join(' ')}\nBoard rows (live statuses, minutes, stats) are in office_docs in Supabase: read them with the connector, not from here.`,
  workflows: () => readdirSync(path.join(REPO, '.github/workflows')).map((f) => {
    const text = readFileSync(path.join(REPO, '.github/workflows', f), 'utf8');
    const keep = text.split('\n').filter((l) => /^\s*(on:|permissions:|\w[\w-]*: (read|write|none)|- uses:|uses:|workflow_dispatch|schedule|pull_request|push:|secrets\.)/.test(l));
    return `### ${f}\n${keep.map((l) => l.trimEnd()).join('\n')}`;
  }).join('\n'),
  /* Most Site check runs after a poll end at its gate; the sitecheck slice says what was seen. */
  ciRuns: () => `Last 15 runs, all workflows (successful Site check follow-on runs left out):\n${gh('run', 'list', '-L', '15', '--json', 'workflowName,conclusion,event,headBranch', '-q', '.[]|select((.workflowName=="Site check" and .event=="workflow_run" and .conclusion=="success")|not)|"\\(.workflowName) \\(.headBranch) \\(.event) \\(.conclusion)"')}`,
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
    twice((h) => h.live === null || shortOfSources(h.live, h.configured, h.quiet)) && 'HIGH for Platform: sources not live in the last 2 checks',
    twice((h) => !h.ok) && 'HIGH: the last 2 checks were not ok',
    Date.now() - Date.parse(s.checkedAt) > 13 * 3600 * 1000 && 'HIGH for Platform: no check for over 13 hours'
  ].filter(Boolean);
  const rows = s.history.slice(-6).map((h) => `- ${h.checkedAt} ${h.ok ? 'ok' : `NOT OK: ${h.reasons.join('; ')}`}`);
  const detail = JSON.stringify({ imagery: s.imagery, notLive: s.notLive, errors: [...s.pageErrors, ...s.consoleErrors, ...s.officeErrors] }).slice(0, 1500);
  return `Live site check (data branch sitecheck.json, ${s.checkedAt}):\n${[...high, ...rows].join('\n')}\nLatest: ${detail}`;
};

export function changedList(changed, range) {
  if (!changed.length) return '';
  /* Third-party copies would take the places of our own files, but they run on our origin, so they are still named. */
  const isVendored = (f) => /(^|\/)vendor\//.test(f);
  const ours = changed.filter((f) => !isVendored(f));
  const vendored = changed.filter(isVendored);
  const unnamed = vendored.length - 20;
  return [
    `Changed files (${changed.length}):`,
    ...ours.slice(0, 60),
    ours.length > 60 ? `(and ${ours.length - 60} more not listed)` : '',
    vendored.length ? `Vendored files changed (${vendored.length}): ${vendored.slice(0, 20).join(', ')}${unnamed > 0 ? `, and ${unnamed} more: git diff --name-only ${range} -- '*vendor/*'` : ''}` : ''
  ].filter(Boolean).join('\n');
}

export function evidence(run) {
  const plan = readJson(path.join(runDir(run), 'plan.json'));
  if (!plan) throw new Error(`no plan.json for ${run}: run "route --run ${run}" first`);
  const ctx = { latest: dataBranch('latest.json') };
  const common = [
    `# Evidence pack, run ${run}`,
    `Frozen at ${plan.head}. Read code with \`git -C ${REPO} show ${plan.head.slice(0, 7)}:<path>\`.`,
    plan.since ? `Commits since the last review:\n${git('log', '--oneline', `${plan.since}..${plan.head}`)}` : 'First review: no earlier head.',
    changedList(plan.changed, `${plan.since}..${plan.head}`),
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
    const big = projects(issues, readJson(path.join(SWARM, 'notes.json'), [])).filter((p) => CONFIG.teams[team].wakeWhenTeams || p.team === team)
      .map((p) => `- ${p.id} [${p.severity || 'unrated'}] ${p.title}: ${p.plan || 'no design yet'}`).join('\n');
    const room = Math.max(0, CONFIG.openLowCap - lows);
    const learnt = lessons(CONFIG.teams[team].members[0]).join('\n');
    let text = [
      common,
      `## Open ledger items in your area (never re-file these; to fix one, claim it)\n${mine || '(none)'}`,
      big ? `## Projects (worked one step a night; never re-file them)\n${big}` : '',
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
  const known = here.find((i) => [...UNFINISHED, 'wontfix'].includes(i.status) &&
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
  /* A new idea being built is not a known fault, so it must not read as a growing backlog. */
  const live = issues.filter((i) => UNFINISHED.includes(i.status) && !String(i.id).startsWith('idea-'));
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
  if (action === 'progress') {
    const issue = ledger.issues.find((i) => i.id === args[0] && i.status === 'project');
    if (!issue) throw new Error(`no project ${args[0]}`);
    Object.assign(issue, { stalls: null, stalledRun: null });
    saveLedger(ledger);
    return `${issue.id}: progress recorded`;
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
    if (!['open', 'fixed', 'verified', 'wontfix', 'regressed', 'stale', 'duplicate', 'project'].includes(status)) throw new Error(`status ${status}`);
    const sha = /^[0-9a-f]{7,40}$/.test(rest[0] || '') ? rest.shift() : null;
    const reason = rest.join(' ');
    if (['wontfix', 'stale', 'duplicate', 'project'].includes(status) && !reason) throw new Error(`${status} needs a reason`);
    Object.assign(issue, { status, fixedIn: sha || issue.fixedIn, proposed: null, why: reason || null, ...(status === 'project' && { stalls: null, stalledRun: null }) });
    saveLedger(ledger);
    return `${id} → ${status}`;
  }
  if (action === 'reviewed') {
    /* A head that is not on main can be lost, and an unreadable one wakes every team for a full review. */
    const main = git('rev-parse', '--verify', 'origin/main').startsWith('(failed') ? 'main' : 'origin/main';
    const base = git('merge-base', readJson(path.join(runDir(args[0]), 'plan.json')).head, main);
    const found = !base.startsWith('(failed');
    if (found) ledger.lastReviewedHead = base;
    /* A hire has to show a goal missed night after night, so each night keeps what it missed. */
    const missed = readJson(path.join(runDir(args[0]), 'goals.json'))?.goals.filter((g) => g.met === false).map((g) => g.id) || [];
    ledger.trend = [...ledger.trend.filter((t) => t.run !== args[0]), { run: args[0], ...counts(ledger.issues), ...(missed.length && { missed }) }].slice(-HISTORY);
    saveLedger(ledger);
    const head = String(ledger.lastReviewedHead).slice(0, 7);
    return found ? `last reviewed head ${head}` : `no commit of this run found on ${main}: kept last reviewed head ${head}`;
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
  if (planned.mode === 'watch') return watchStatsSql(row);
  const given = readJson(path.join(runDir(run), 'assignments.json'))?.assignments;
  if (given) row.builders = given.reduce((n, a) => ({ ...n, [a.builder]: (n[a.builder] || 0) + 1 }), {});
  const file = path.join(SWARM, 'runstats.json');
  const history = [...(readJson(file, {})?.history || []).filter((h) => h.run !== run), row].slice(-HISTORY);
  const doc = { latest: row, history, backlog: loadLedger().trend };
  writeJson(file, doc);
  return `insert into public.office_docs(collection,id,data) values ('meta','runstats','${JSON.stringify(doc).replace(/'/g, "''")}'::jsonb)
on conflict (collection,id) do update set data = excluded.data
  || case when public.office_docs.data ? 'watches' then jsonb_build_object('watches', public.office_docs.data->'watches') else '{}'::jsonb end, updated_at = now();`;
}

/* ---------- the record ---------- */

const commitOf = (sha) => {
  const out = git('log', '-1', '--format=%H%x00%s', `${sha}^{commit}`, '--');
  if (!/^[0-9a-f]{7,40}$/.test(sha || '') || out.startsWith('(failed')) throw new Error(`no commit ${sha}`);
  const [full, subject] = out.split('\0');
  return { sha: full, subject };
};

export function shippedCommand(args) {
  const reverted = args.includes('--reverted');
  const [run, sha, ...ids] = args.filter((a) => a !== '--reverted');
  const dir = runDir(run);
  const commit = commitOf(sha);
  if (ids.length && !existsSync(LEDGER)) throw new Error('export ledger.json first');
  const ledger = loadLedger();
  const accepted = readJson(path.join(dir, 'merged.json'))?.accepted || [];
  const found = ids.map((id) => {
    const issue = ledger.issues.find((i) => i.id === id);
    if (issue) return { issue };
    /* Tonight's own finding reaches the ledger at step 10, which a run may not live to see. */
    const f = accepted.find((a) => a.key === id || `${run}:${a.id}` === id);
    if (!f) throw new Error(`no ledger issue or finding ${id}`);
    const same = ledger.issues.find((i) => i.id === `${run}:${f.id}`);
    if (same) return { issue: same };
    const added = {
      id: `${run}:${f.id}`, title: f.title, file: f.file, line: f.line, severity: f.severity, team: f.team,
      since: stamp().slice(0, 10), quote: f.quote ? String(f.quote).slice(0, 120) : null
    };
    ledger.issues.push(added);
    return { issue: added, added: true };
  });
  /* The local copy changes too, or saving it at step 10 would undo the statement. */
  for (const { issue } of found) Object.assign(issue, { status: reverted ? 'regressed' : 'fixed', ...(!reverted && { fixedIn: commit.sha.slice(0, 7) }), proposed: null, why: null });
  if (ids.length) saveLedger(ledger);
  const stored = ids.length ? readJson(LEDGER).issues : [];
  const sql = shippedSql({
    run, ...commit, reverted,
    ids: found.map((f) => f.issue.id),
    add: found.filter((f) => f.added).map((f) => stored.find((i) => i.id === f.issue.id))
  });
  /* Shipped work needs no saved copy; `ids` are the ones it was stashed under. */
  return reverted || !ids.length ? sql : `${sql}\n${dropSql(ids)}`;
}

/* stash <run> <id> | stash restore <id> | stash drop <id> */
export function stashCommand([first, second]) {
  if (first === 'drop') return dropSql([second]);
  if (first === 'restore') {
    const row = restored(readJson(path.join(SWARM, 'stash.json'), null), second);
    const file = path.join(SWARM, 'stash.patch');
    writeFileSync(file, row.patch);
    return `In the repo: git worktree add -b <branch in assignments.json> <dir> ${row.base}, then in <dir>: git am ${file} && git rebase origin/main.\nThen all gates and a new review, never by ${row.builder}: no earlier approval counts.`;
  }
  const item = readJson(path.join(runDir(first), 'assignments.json'))?.assignments.find((a) => a.id === second);
  if (!item) throw new Error(`no assignment ${second} in ${first}`);
  /* Untrimmed: the patch must be byte for byte what git wrote. */
  const read = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 << 20 });
  const base = read('merge-base', 'origin/main', item.branch).trim();
  const head = read('rev-parse', item.branch).trim();
  if (base === head) throw new Error(`${item.branch} has no commit to stash`);
  const patch = read('format-patch', '--stdout', '--no-signature', '--no-binary', `${base}..${head}`);
  return stashSql({ run: first, item: second, team: item.team, builder: item.builder, base, head, patch });
}

const boardRows = (file = 'board.json') => {
  const board = readJson(path.join(SWARM, file), null);
  if (!board) throw new Error(`export ${file} first`);
  return board;
};

/* Commits on main as pushed. A failed read must not become "nothing shipped". */
function commitsSince(since) {
  const fetched = git('fetch', '-q', 'origin', 'main');
  if (fetched.startsWith('(failed')) throw new Error(`git fetch: ${fetched}`);
  const out = git('log', 'origin/main', '--no-merges', `--since=${since}`, '--format=%H%x00%ct%x00%s%x00%b%x01');
  if (out.startsWith('(failed')) throw new Error(`git log: ${out}`);
  return out.split('\x01').map((r) => r.replace(/^\n/, '')).filter(Boolean).map((r) => {
    const [sha, at, subject, body] = r.split('\0');
    return { sha, at: Number(at) * 1000, subject, body };
  });
}

export function wrapupCommand(run, { since, by } = {}) {
  runDir(run);
  const board = boardRows();
  if (!existsSync(LEDGER)) throw new Error('export ledger.json first');
  const start = since || startOf(board, run);
  if (!Number.isFinite(Date.parse(start))) throw new Error('wrapup: when did the run start? give --since <iso time>');
  const ledger = loadLedger();
  const result = wrapupSql({ run, since: start, by, board, issues: ledger.issues, commits: commitsSince(new Date(start).toISOString()) });
  /* The local copy changes too, or saving it at step 10 would reopen what the statement closed. */
  for (const { sha, ids } of result.repair) {
    for (const issue of ledger.issues.filter((i) => ids.includes(i.id))) Object.assign(issue, { status: 'fixed', fixedIn: sha.slice(0, 7), proposed: null, why: null });
  }
  if (result.repair.length) saveLedger(ledger);
  return result.sql;
}

/* ---------- assign and roster ---------- */

/* Tokens for one build with its share of the night, when no night on record says. */
const BUILD_COST = 400_000;

/* A build that cannot be reviewed, shipped and recorded is spent tokens, so one build's worth is held back.
   A red item and a critical or high fix are started whatever is left; they take room from the rest. */
function withinBudget(picks, budget, history) {
  const costs = (history || []).slice(-7)
    .map((h) => h.tokens / Object.values(h.builders || {}).reduce((a, b) => a + b, 0))
    .filter((c) => Number.isFinite(c) && c > 0).sort((a, b) => a - b);
  const cost = costs[Math.floor(costs.length / 2)] || BUILD_COST;
  const urgent = (p) => p.kind === 'watch' || URGENT.includes(p.found?.severity);
  const order = (p) => (urgent(p) ? 0 : p.kind === 'project' ? 2 : 1);
  let room = Math.floor(budget / cost) - 1;
  const kept = new Set([...picks].sort((a, b) => order(a) - order(b)).filter((p) => room-- > 0 || urgent(p)));
  return { kept: picks.filter((p) => kept.has(p)), deferred: picks.filter((p) => !kept.has(p)) };
}

function assignCommand(run, budget) {
  if (budget !== undefined && !/^\d+$/.test(budget)) throw new Error('--budget-left needs a whole number of tokens');
  const dir = runDir(run);
  const ledger = loadLedger();
  const accepted = readJson(path.join(dir, 'merged.json'))?.accepted || [];
  const decision = readJson(path.join(dir, 'decision.json'));
  const watched = readJson(path.join(dir, 'watch.json'));
  const project = readJson(path.join(dir, 'plan.json'))?.project;
  if (!decision && watched?.decision !== 'act') throw new Error(`no decision.json for ${run}: write it, with "picks": [] if nothing was picked`);
  const picks = [];
  /* The team follows the code, not whoever filed the finding; decision.json may say otherwise. */
  const resolve = (pick, kind) => {
    const id = pick.id || pick.key;
    const found = accepted.find((a) => a.key === id || `${run}:${a.id}` === id) || ledger.issues.find((i) => i.id === id);
    if (picks.some((p) => p.id === id || (found && p.found === found))) return;
    const file = roster.repoPath(pick.file || found?.file || undefined);
    const team = kind === 'roster' ? 'hq' : pick.team || (file ? areaOf(file) : found && teamOf(found));
    if (!team) throw new Error(`no team for ${id}: give "team" in decision.json`);
    /* Saved work goes back to whoever built it, so its author is never its reviewer. */
    picks.push({ id, team, file, kind, found, author: authorOf(readJson(path.join(SWARM, 'night.json'), []), id) });
  };
  if (project) resolve({ id: project }, 'project');
  for (const pick of decision?.picks || decision?.build || []) resolve(pick, pick.kind === 'roster' ? 'roster' : 'pick');
  if (watched?.decision === 'act') picks.push({ id: watched.item.key, team: watched.item.team, kind: 'watch' });
  const history = readJson(path.join(SWARM, 'runstats.json'), null)?.history;
  const { kept, deferred } = budget === undefined ? { kept: picks, deferred: [] } : withinBudget(picks, Number(budget), history);
  /* `plan` counted this night against the project; one never started must not move it towards the owner. */
  const unstarted = ledger.issues.find((i) => i.stalledRun === run && deferred.some((p) => p.kind === 'project' && p.id === i.id));
  if (unstarted) {
    Object.assign(unstarted, { stalls: unstarted.stalls - 1 || null, stalledRun: null });
    saveLedger(ledger);
  }
  const assignments = roster.assign(CONFIG, { run, picks: kept, history, notes: readJson(path.join(SWARM, 'notes.json'), []) });
  const result = { run, assignments, ...(deferred.length && { deferred: deferred.map((p) => p.id) }) };
  writeJson(path.join(dir, 'assignments.json'), result);
  return result;
}

const OFFICE = path.join(REPO, 'office');

/* Checked before anything is written: a page without the markers would keep an old roster unnoticed. */
function builtInPage() {
  const file = path.join(OFFICE, 'index.html');
  const html = readFileSync(file, 'utf8');
  if (!roster.hasMarkers(html)) throw new Error('office/index.html has no roster:start and roster:end markers around its built-in roster');
  return { file, html };
}

function syncRoster(config) {
  const { file, html } = builtInPage();
  const out = roster.rosterOf(config);
  writeJson(path.join(OFFICE, 'roster.json'), out);
  writeFileSync(file, roster.withBuiltIn(html, out));
  return `office/roster.json and the built-in copy: ${out.cast.length} of ${config.limits.maxAgents} agents`;
}

/* A hire or retirement edits teams.json and roster.json here and ships like any fix. The reason goes
   to the private notebook only: this repo is public. */
function rosterCommand([action, id, ...args]) {
  const models = roster.modelNames(path.join(OFFICE, 'assets'));
  const flags = {};
  for (let i = 0; i < args.length; i += 2) flags[args[i].replace(/^--/, '')] = args[i + 1];
  const facts = () => ({
    ...loadLedger(),
    notes: readJson(path.join(SWARM, 'notes.json'), []),
    history: readJson(path.join(SWARM, 'runstats.json'), null)?.history || []
  });
  if (action === 'sync') {
    const bad = roster.problems(CONFIG, models);
    if (bad.length) throw new Error(bad.join('; '));
    return syncRoster(CONFIG);
  }
  if (action === 'review') {
    const known = facts();
    const { trend, issues, notes, history } = known;
    const now = Date.now();
    return {
      agents: `${Object.keys(CONFIG.agents).length} of ${CONFIG.limits.maxAgents}`,
      teams: Object.fromEntries(Object.entries(CONFIG.teams).map(([name, t]) => [name, t.members.map((m) => CONFIG.agents[m].name).join(', ')])),
      missedEachOfLast3Nights: GOAL_IDS.filter((g) => trend.length >= 3 && trend.slice(-3).every((t) => t.missed?.includes(g))),
      stalledProjects: issues.filter((i) => i.status === 'project' && i.stalls >= 2).map((i) => ({ id: i.id, team: teamOf(i), title: i.title, nights: i.stalls })),
      /* Who retire would accept today. */
      idle: Object.keys(CONFIG.agents).filter((a) => {
        try {
          return Boolean(roster.retire(CONFIG, { id: a, reason: 'review' }, known, models, stamp().slice(0, 10)));
        } catch {
          return false;
        }
      }),
      /* null: never seen (no note, build or hire date), which does not count as idle. */
      daysSinceActive: Object.fromEntries(Object.keys(CONFIG.agents).map((a) => {
        const at = roster.lastActive(CONFIG, a, { notes, history });
        return [a, at === null ? null : Math.floor((now - at) / 86_400_000)];
      }))
    };
  }
  const today = stamp().slice(0, 10);
  if (action !== 'hire' && action !== 'retire') throw new Error('roster sync | review | hire <id> ... | retire <id> --reason <why>');
  builtInPage();
  const spec = { ...flags, id };
  const known = facts();
  const next = roster[action](CONFIG, spec, known, models, today);
  if (action === 'hire') {
    const record = roster.hireRecord(CONFIG, spec, known);
    const ledger = loadLedger();
    ledger.hires = [...ledger.hires.filter((h) => h.agent !== id), record];
    saveLedger(ledger);
  }
  writeJson(path.join(HERE, 'teams.json'), next);
  const done = syncRoster(next);
  const note = action === 'hire'
    ? `HIRE: ${id} ${flags.name}, ${flags.team}. Evidence ${flags.evidence}${flags.skill ? `, skill ${flags.skill}` : ''}. ${flags.reason}`
    : `RETIRE: ${id} ${CONFIG.agents[id].name}. ${flags.reason}`;
  return `-- ${done}. Commit team/teams.json and office/, have Rolex review it, then run:
insert into public.team_notes(agent,at,note) values ('mg1', now(), '${quote(note.slice(0, 400))}');`;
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
    case 'goals': return goalsCommand(rest[0]);
    case 'assign': return assignCommand(rest[0], rest.includes('--budget-left') ? flag('budget-left') ?? '' : undefined);
    case 'roster': return rosterCommand(rest);
    case 'projects': return projects(loadLedger().issues, readJson(path.join(SWARM, 'notes.json'), []));
    case 'progress': return ledgerCommand(['progress', rest[0]]);
    case 'ideas': return ideasCommand(rest);
    case 'watch': return watch(rest[0]);
    case 'watched': return watched(rest[0], rest[1]);
    case 'shipped': return shippedCommand(rest);
    case 'unfinished': {
      const board = boardRows('night.json');
      return [unfinished(board) || 'none', ...saved(board)].join('\n');
    }
    case 'stash': return stashCommand(rest);
    case 'wrapup': return wrapupCommand(rest[0], { since: flag('since'), by: flag('by') });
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
    case 'bridge': return bridge(rest, Object.keys(CONFIG.teams).filter((t) => !CONFIG.teams[t].wakeWhenTeams));
    default: return 'usage: assign <run> [--budget-left <tokens>] | roster sync|review|hire|retire | goals <run> | projects | progress <id> | ideas [add|approve|reject] | watch <run> | watched <key> <outcome> | shipped [--reverted] <run> <sha> <id...> | unfinished | stash <run> <id> | stash restore|drop <id> | wrapup <run> [--since iso] [--by watch] | plan <run> | lessons <agent> | runstats <run> | route | evidence <run> | check <run> | tally <run> | ledger ... | say <agent> <status> <text> | bridge <command>';
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const out = await main(process.argv.slice(2));
    console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
