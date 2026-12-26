#!/usr/bin/env node
/**
 * Review pipeline for the OSI agent team. Every step that does not need judgement runs
 * here, without a model, so agents spend their tokens only on findings and votes.
 *
 *   route    [--since <sha>] [--run <id>]   which teams to wake for what changed
 *   evidence <run>                          one evidence pack per woken team
 *   check    <run>                          verify citations, drop duplicates, early-stop test
 *   tally    <run>                          points vote against the capacity limit
 *   ledger   show | add <run> | set <id> <status> [sha] | reviewed <run>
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
/* Stored compactly: { head, issues: [{ id, t, s, f, l, sev, fx }] }. */
const loadLedger = () => {
  const raw = readJson(LEDGER, { head: null, issues: [] });
  return {
    lastReviewedHead: raw.head,
    issues: raw.issues.map((i) => ({ id: i.id, title: i.t, status: i.s, file: i.f || null, line: i.l || null, severity: i.sev, fixedIn: i.fx || null }))
  };
};
const saveLedger = (l) => writeJson(LEDGER, {
  head: l.lastReviewedHead && l.lastReviewedHead.slice(0, 7),
  issues: l.issues.map((i) => Object.fromEntries(Object.entries({ id: i.id, t: String(i.title).slice(0, 140), s: i.status, f: i.file, l: i.line, sev: i.severity, fx: i.fixedIn && i.fixedIn.slice(0, 7) }).filter(([, v]) => v !== null && v !== undefined)))
});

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
  const open = loadLedger().issues.filter((i) => i.status === 'open').map((i) => `- ${i.id}: ${i.title}`).join('\n');
  const written = [];
  for (const team of plan.teams) {
    const slices = CONFIG.teams[team].evidence.map((s) => `## ${s}\n${SLICES[s](ctx)}`);
    let text = `${common}\n\n## Known open issues (do not re-report; cite the id if you have new evidence)\n${open || '(none)'}\n\n${slices.join('\n\n')}\n`;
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

export function check(run) {
  const dir = runDir(run);
  const plan = readJson(path.join(dir, 'plan.json'));
  const ledger = loadLedger();
  const accepted = [];
  const dropped = [];
  const top3 = {};
  let reporters = 0;
  for (const name of readdirSync(path.join(dir, 'findings')).filter((n) => n.endsWith('.json')).sort()) {
    const doc = readJson(path.join(dir, 'findings', name));
    const agent = doc.agent || name.replace(/\.json$/, '');
    reporters++;
    for (const id of (doc.top3 || []).slice(0, 3)) top3[`${agent}/${id}`] = true;
    for (const f of (doc.findings || []).slice(0, CONFIG.maxFindings + 3)) {
      const problem = !SEVERITY.includes(f.severity) ? `severity "${f.severity}"` : citation(plan.head, f);
      if (problem) {
        dropped.push({ agent, id: f.id, reason: problem });
        continue;
      }
      const known = ledger.issues.find((i) => i.id === f.ledger || (i.file && i.file === f.file && Math.abs((i.line || 0) - f.line) <= 10 && similar(i.title, f.title) >= 0.5));
      const dup = accepted.find((a) => (a.file === f.file && f.file !== null && Math.abs(a.line - f.line) <= 10) || similar(a.title, f.title) >= 0.6);
      if (dup) {
        dup.agents.push(agent);
        dup.aliases.push(`${agent}/${f.id}`);
        if (SEVERITY.indexOf(f.severity) < SEVERITY.indexOf(dup.severity)) dup.severity = f.severity;
        continue;
      }
      accepted.push({ ...f, key: `${agent}/${f.id}`, agents: [agent], aliases: [`${agent}/${f.id}`], known: known?.id || null });
    }
  }
  /* Early stop: one finding in the top 3 of most reporters means the debate round adds little. */
  const votes = accepted.map((a) => ({ key: a.key, n: new Set(a.aliases.filter((k) => top3[k]).map((k) => k.split('/')[0])).size }));
  const lead = votes.sort((a, b) => b.n - a.n)[0];
  const earlyStop = Boolean(lead && reporters > 1 && lead.n / reporters >= CONFIG.earlyStopShare);
  accepted.sort((a, b) => SEVERITY.indexOf(a.severity) - SEVERITY.indexOf(b.severity) || b.agents.length - a.agents.length);
  const result = { run, head: plan.head, reporters, earlyStop, leader: lead || null, accepted, dropped };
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

export function ledgerCommand([action, ...args]) {
  const ledger = loadLedger();
  const today = new Date().toISOString().slice(0, 10);
  if (action === 'add') {
    const merged = readJson(path.join(runDir(args[0]), 'merged.json'));
    let added = 0;
    for (const f of merged.accepted) {
      const known = ledger.issues.find((i) => i.id === f.known);
      if (known) {
        known.lastSeen = today;
        continue;
      }
      ledger.issues.push({ id: `${args[0]}:${f.id}`, title: f.title, file: f.file, line: f.line, severity: f.severity, status: 'open', source: args[0], firstSeen: today, lastSeen: today, proposer: f.agents[0], outcome: null });
      added++;
    }
    saveLedger(ledger);
    return `added ${added}, refreshed ${merged.accepted.length - added}`;
  }
  if (action === 'set') {
    const [id, status, sha] = args;
    const issue = ledger.issues.find((i) => i.id === id);
    if (!issue) throw new Error(`no ledger issue ${id}`);
    if (!['open', 'fixed', 'verified', 'wontfix', 'regressed'].includes(status)) throw new Error(`status ${status}`);
    Object.assign(issue, { status, fixedIn: sha || issue.fixedIn || null, lastSeen: today });
    saveLedger(ledger);
    return `${id} → ${status}`;
  }
  if (action === 'reviewed') {
    ledger.lastReviewedHead = readJson(path.join(runDir(args[0]), 'plan.json')).head;
    saveLedger(ledger);
    return `last reviewed head ${ledger.lastReviewedHead.slice(0, 7)}`;
  }
  const by = {};
  for (const i of ledger.issues) by[i.status] = (by[i.status] || 0) + 1;
  return `${ledger.issues.length} issues ${JSON.stringify(by)}, last reviewed ${String(ledger.lastReviewedHead).slice(0, 7)}`;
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
    case 'route': {
      /* --all wakes every team, for a full audit rather than a change review. */
      const plan = route({ since: rest.includes('--all') ? null : flag('since') || loadLedger().lastReviewedHead });
      if (flag('run')) writeJson(path.join(runDir(flag('run')), 'plan.json'), plan);
      return { ...plan, changed: `${plan.changed.length} files` };
    }
    case 'evidence': return evidence(rest[0]);
    case 'check': {
      const r = check(rest[0]);
      return { accepted: r.accepted.length, dropped: r.dropped, earlyStop: r.earlyStop, leader: r.leader };
    }
    case 'tally': return tally(rest[0]);
    case 'ledger': return ledgerCommand(rest);
    case 'say': return say(rest[0], rest[1], rest.slice(2).join(' '));
    default: return 'usage: route | evidence <run> | check <run> | tally <run> | ledger ... | say <agent> <status> <text>';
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
