/**
 * Who is on the team, who may join or leave, and who does what tonight. Pure functions over
 * teams.json and exported facts; pipeline.mjs does the reading and writing.
 */
import { readdirSync } from 'node:fs';

const MAX_TEAM = 4;
/* Vikram and Napoleon run the night, Prabhanjan and Rolex decide and attack, Amar and Tina approve
   workflow changes, Jose and Uppiliappan review alert code. */
const PROTECTED = ['chair', 'mg1', 'ld1', 'ld2', 'sc1', 'sc2', 'alc', 'al2'];
const GOAL_NIGHTS = 3;
const PROJECT_NIGHTS = 2;
const IDLE_DAYS = 14;
const DAY_MS = 86_400_000;

export const modelNames = (dir) => readdirSync(dir).filter((f) => /^mini_.*\.glb$/.test(f)).map((f) => f.slice(0, -4));

const teamSize = (config, team) => new Set([...config.teams[team].members,
  ...Object.keys(config.agents).filter((id) => config.agents[id].team === team)]).size;

/* What must hold for any roster, whoever edited it. */
export function problems(config, models) {
  const out = [];
  const total = Object.keys(config.agents).length;
  if (total > config.limits.maxAgents) out.push(`${total} agents, the most is ${config.limits.maxAgents}`);
  for (const id of PROTECTED) if (!config.agents[id]) out.push(`${id} is missing`);
  for (const [name, team] of Object.entries(config.teams)) {
    if (teamSize(config, name) > MAX_TEAM) out.push(`${name} has ${teamSize(config, name)} agents, the most is ${MAX_TEAM}`);
    if (!team.members.length) out.push(`${name} has no members`);
    if (!config.buildings[team.office?.building]) out.push(`${name} has no building`);
    for (const id of [...team.members, ...(team.reviewers || [])]) if (!config.agents[id]) out.push(`${name} names unknown agent ${id}`);
  }
  for (const [id, a] of Object.entries(config.agents)) {
    if (!config.teams[a.team]) out.push(`${id} is in no team`);
    if (!config.buildings[a.office?.building]) out.push(`${id} has no building`);
    if (!models.includes(a.office?.body) || !models.includes(a.office?.head)) out.push(`${id} has an unknown model`);
  }
  return out;
}

/* office/roster.json: only what the public page draws. */
export function rosterOf(config) {
  return {
    teams: Object.fromEntries(Object.entries(config.teams).map(([id, t]) => [id, { label: t.label, ...t.office }])),
    cast: Object.entries(config.agents).map(([id, a]) => ({ id, name: a.name, role: a.role, team: a.team, ...a.office })),
    buildings: config.buildings
  };
}

/* The page's built-in copy sits between two markers, so a hire cannot leave it behind. */
const BUILT_IN = /(\/\* roster:start[^*]*\*\/\s*const \w+ = )[\s\S]*?(;\s*\/\* roster:end \*\/)/;
export const hasMarkers = (html) => BUILT_IN.test(html);
export const withBuiltIn = (html, roster) => html.replace(BUILT_IN, (_, before, after) => before + JSON.stringify(roster, null, 2) + after);

function checked(config, models) {
  const bad = problems(config, models);
  if (bad.length) throw new Error(bad.join('; '));
  return config;
}

/* A goal missed every one of the last three nights, or a project two nights without a step for want
   of a skill. trend, issues and hires come from the private ledger. Returns the nights cited. */
function proveNeed(config, { run, id: agent, evidence, skill }, { trend, issues, hires = [] }) {
  const [kind, ...rest] = String(evidence || '').split(':');
  const id = rest.join(':');
  /* A rework of the same hire is not a second one. */
  const others = hires.filter((h) => h.agent !== agent);
  if (others.some((h) => h.run === run)) throw new Error('one hire a run');
  let nights = [];
  if (kind === 'goal') {
    const last = trend.slice(-GOAL_NIGHTS);
    if (last.length < GOAL_NIGHTS || !last.every((t) => t.missed?.includes(id))) throw new Error(`goal ${id} has not been missed for ${GOAL_NIGHTS} nights running`);
    nights = last.map((t) => t.run);
  } else if (kind === 'project') {
    const issue = issues.find((i) => i.id === id && i.status === 'project');
    if (!(issue?.stalls >= PROJECT_NIGHTS)) throw new Error(`project ${id} has not stalled for ${PROJECT_NIGHTS} nights`);
    if (!/\S/.test(skill || '')) throw new Error('--skill: name the skill no current agent has');
    const has = Object.values(config.agents).find((a) => a.role.toLowerCase().includes(skill.toLowerCase()));
    if (has) throw new Error(`${has.name} already covers ${skill}`);
  } else throw new Error('--evidence goal:<goal id> or project:<ledger id>');
  /* A project buys one hire ever; a goal another only after three further missed nights. */
  if (others.some((h) => h.evidence === evidence && (kind === 'project' || h.nights.some((n) => nights.includes(n))))) throw new Error(`${evidence} was already used for a hire`);
  return nights;
}

/* What the ledger keeps about a hire, so the same evidence is not spent twice. */
export const hireRecord = (config, spec, facts) => ({ run: spec.run, agent: spec.id, evidence: spec.evidence, nights: proveNeed(config, spec, facts) });

export function hire(config, spec, facts, models, today) {
  const { run, id, name, role, team, body, head, reason } = spec;
  if (!/\S/.test(run || '')) throw new Error('--run is required');
  if (!/\S/.test(reason || '')) throw new Error('--reason is required');
  if (!/^[a-z][a-z0-9]{1,7}$/.test(id || '') || id === 'desk' || config.agents[id] || config.retired?.includes(id)) throw new Error(`id ${id} is taken or not 2 to 8 letters and digits`);
  /* Name and role are drawn on a public page. */
  if (!/^[A-Z][A-Za-z -]{1,19}$/.test(name || '') || Object.values(config.agents).some((a) => a.name.toLowerCase() === name.toLowerCase())) throw new Error(`name ${name} is taken or not plain letters`);
  if (!/^[^<>&"\\\r\n]{3,120}$/.test(role || '')) throw new Error('role: 3 to 120 plain characters');
  if (!Object.hasOwn(config.teams, team || '')) throw new Error(`no team ${team}`);
  proveNeed(config, spec, facts);
  const next = structuredClone(config);
  next.agents[id] = { name, role, team, hired: today, office: { body, head, building: spec.building || next.teams[team].office.building } };
  next.teams[team].members.push(id);
  return checked(next, models);
}

/* The last note, build or hire date; null when never seen, which is not the same as idle. */
export function lastActive(config, id, { notes = [], history = [] }) {
  const times = [
    config.agents[id].hired,
    ...notes.filter((n) => n.agent === id).map((n) => n.at),
    ...history.filter((h) => h.builders?.[id]).map((h) => h.at)
  ].map((t) => Date.parse(t)).filter(Number.isFinite);
  return times.length ? Math.max(...times) : null;
}

export function retire(config, { id, reason }, facts, models, today) {
  if (PROTECTED.includes(id)) throw new Error(`${id} cannot be retired`);
  if (!config.agents[id]) throw new Error(`no agent ${id}`);
  if (!/\S/.test(reason || '')) throw new Error('--reason is required');
  if (config.teams[config.agents[id].team].members.length < 2) throw new Error(`${id} is the last of its team`);
  if (!facts.notes?.length) throw new Error('export notes.json first: idleness is read from it');
  const longAgo = (at) => Date.parse(today) - at >= IDLE_DAYS * DAY_MS;
  if (!facts.history?.some((h) => longAgo(Date.parse(h.at)))) throw new Error(`export runstats.json first: ${IDLE_DAYS} days of run history are needed`);
  const active = lastActive(config, id, facts);
  if (active === null) throw new Error(`${id} was never seen, which does not show it is idle`);
  if (!longAgo(active)) throw new Error(`${id} has not been idle for ${IDLE_DAYS} days`);
  const next = structuredClone(config);
  delete next.agents[id];
  for (const t of Object.values(next.teams)) {
    t.members = t.members.filter((m) => m !== id);
    if (t.reviewers) t.reviewers = t.reviewers.filter((m) => m !== id);
  }
  /* A reused id would inherit the old notebook. */
  next.retired = [...(next.retired || []), id];
  return checked(next, models);
}

/* ---------- assignments ---------- */

const NIGHTS = 7;

const ROSTER_FILES = ['team/teams.json', 'office/roster.json'];
export const repoPath = (file) => file?.replace(/^(\.\/)+/, '');

/* picks: [{ id, team, file?, kind? }], already in the order they are to be worked. */
export function assign(config, { run, picks, history = [], notes = [], now = Date.now() }) {
  const recent = {};
  const add = (id, n) => (recent[id] = (recent[id] || 0) + n);
  for (const h of history.slice(-NIGHTS)) for (const [id, n] of Object.entries(h.builders || {})) add(id, n);
  for (const n of notes) if (now - Date.parse(n.at) <= NIGHTS * DAY_MS) add(n.agent, 1);

  const built = {};
  const reviewed = {};
  const free = (id) => {
    const a = config.agents[id];
    return !(a.manager || a.critic || a.orchestrator || a.decides);
  };
  const least = (ids, tonight, rank) => [...ids].sort((a, b) => (tonight[a] || 0) - (tonight[b] || 0) ||
    rank(a) - rank(b) || (recent[a] || 0) - (recent[b] || 0) || a.localeCompare(b))[0];

  return picks.map(({ id, team, file, kind = 'pick', author }) => {
    /* Roster changes are the manager's own, and the critic reviews them. */
    const rosterChange = kind === 'roster' || ROSTER_FILES.includes(repoPath(file));
    /* Both of Security approve a workflow change, so neither may write it. A CI fix may be one. */
    const workflow = repoPath(file)?.startsWith('.github/') || (kind === 'watch' && id === 'ci');
    const owner = rosterChange ? 'hq' : workflow && team === 'security' ? 'platform' : team;
    let builder = 'mg1';
    if (!rosterChange && config.agents[author]) builder = author;
    else if (!rosterChange) {
      let able = (config.teams[owner]?.members || []).filter(free);
      /* A checker builds only when nobody else in the team can. */
      if (able.some((m) => !config.agents[m].checker)) able = able.filter((m) => !config.agents[m].checker);
      builder = least(able, built, (m) => (config.agents[m].fixer ? 0 : 1));
      if (!builder) throw new Error(`no builder for ${id} in team ${team}`);
    }
    built[builder] = (built[builder] || 0) + 1;

    let reviewers;
    if (rosterChange) reviewers = ['ld2'];
    else if (workflow) reviewers = config.teams.security.reviewers.filter((m) => m !== builder);
    else {
      const pool = (config.teams[owner].reviewers || config.teams[owner].members).filter((m) => m !== builder);
      const own = (m) => (config.agents[m].team === owner ? 0 : 1);
      /* Retirements can leave a team of one: Security is always there to review it. */
      reviewers = [least(pool.length ? pool : config.teams.security.reviewers.filter((m) => m !== builder), reviewed, own)];
    }
    for (const r of reviewers) reviewed[r] = (reviewed[r] || 0) + 1;
    const branch = `fix/${builder}-${run}${built[builder] > 1 ? `-${built[builder]}` : ''}`;
    return { id, kind: rosterChange ? 'roster' : kind, team: owner, builder, reviewers, branch };
  });
}
