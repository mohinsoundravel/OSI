#!/usr/bin/env node
/**
 * Mutation check for the alert-critical code: plants one small bug at a time in a
 * temporary copy of the repo and runs `npm test`. A mutation that survives (tests
 * still pass) marks behaviour a bad merge could change unnoticed.
 *
 * Usage: node scripts/mutate.mjs [--jobs N] [--timeout seconds] [--only text] [--list] [--strict]
 * --only picks mutations whose id contains the text; --strict exits 1 if any survive.
 * Exit 2 means the run cannot be trusted: tests fail unmutated, or a mutation no
 * longer matches the source exactly once and must be updated here.
 */
import { execFileSync, spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['.git', 'node_modules', '.tmp', 'data']);

const FILES = {
  rules: 'poller/rules.mjs',
  geo: 'poller/lib/geo.mjs',
  places: 'poller/lib/places.mjs',
  sachet: 'poller/sources/sachet.mjs',
  notify: 'poller/notify.mjs',
  feedback: 'poller/feedback.mjs',
  index: 'poller/index.mjs'
};

/* [file, name, text found exactly once, replacement] */
const MUTATIONS = [
  ['rules', 'cap-severe-downgraded', "Severe: 'high', Moderate", "Severe: 'medium', Moderate"],
  ['rules', 'cap-unknown-low', "Unknown: 'medium' }", "Unknown: 'low' }"],
  ['rules', 'flood-kind-routine', "new Set(['rain', 'thunderstorm', 'other'])", "new Set(['rain', 'thunderstorm', 'other', 'flood'])"],
  ['rules', 'dam-after-flood', "['tsunami', 'dam', 'flood',", "['tsunami', 'flood', 'dam',"],
  ['rules', 'extremely-heavy-ignored', "if (a.severity === 'Extreme' || /extremely heavy/i", "if (a.severity === 'Extreme' || /extremely-heavy/i"],
  ['rules', 'very-heavy-low', "`)) return 'medium';\n  return 'low';", "`)) return 'low';\n  return 'low';"],
  ['rules', 'named-places-ignored', 'for (const place of a.places || []) {', 'for (const place of []) {'],
  ['rules', 'statewide-ignored', 'if (statewide) hit =', 'if (false) hit ='],
  ['rules', 'puducherry-not-covered', '(puducherry|pondicherry)', '(pondicherry)'],
  ['rules', 'past-urgency-kept', "if (a.urgency === 'Past') continue;", ''],
  ['rules', 'outside-zones-sent', "if (sachetScope === 'zones' && !hit.length) continue;", ''],
  ['rules', 'gdacs-red-not-critical', "e.alertLevel === 'Red' ? 'critical' : 'high'", "'high'"],
  ['rules', 'gdacs-key-ignores-level', 'key: `gdacs:${e.id}:${e.alertLevel}`', 'key: `gdacs:${e.id}`'],
  ['rules', 'quake-critical-raised', 'q.mag >= 6.5', 'q.mag >= 7.5'],
  ['rules', 'tsunami-needs-magnitude', '(q.mag < minMag && !q.tsunami)', '(q.mag < minMag)'],
  ['rules', 'cyclone-past-kept-out', 'const returning = Boolean(near) && Date.parse(near.at) < passed;', 'const returning = false;'],
  ['rules', 'cyclone-near-tier', 'const ringOf = (km) => (km <= 150 ? 150', 'const ringOf = (km) => (km <= 50 ? 150'],
  ['rules', 'river-key-ignores-severity', 'key: `river:${r.id}:${verdict.severity}`', 'key: `river:${r.id}`'],
  ['rules', 'rain-key-ignores-date', 'key: `rain:${r.id}:${v.severity}:${r.peakDate}`', 'key: `rain:${r.id}:${v.severity}`'],
  ['rules', 'rain-outside-zones-sent', 'if (!hit.length) continue;\n    out.push({\n      key: `rain:', 'out.push({\n      key: `rain:'],
  ['rules', 'gdacs-green-by-default', "config.gdacs?.minLevel || 'Orange'", "config.gdacs?.minLevel || 'Green'"],
  ['rules', 'cyclone-severe-default', 'config.cyclones?.severeKmh ?? 89', 'config.cyclones?.severeKmh ?? 119'],
  ['rules', 'dam-alerts-low', "kind: 'dam', severity: v.severity,", "kind: 'dam', severity: 'low',"],
  ['rules', 'cyclone-range-default', 'config.cyclones?.withinKm ?? 400', 'config.cyclones?.withinKm ?? 200'],

  ['geo', 'disabled-zone-active', 'const active = zones.filter((z) => z.enabled !== false);', 'const active = zones;'],
  ['geo', 'polygon-around-zone', 'if (pointInRing(zone.lat, zone.lng, ring)) return true;', ''],
  ['geo', 'polygon-vertex-ignored', 'return ring.some(([lng, lat]) => haversineKm(zone.lat, zone.lng, lat, lng) <= zone.radiusKm);', 'return false;'],
  ['geo', 'circle-radius-ignored', '<= z.radiusKm + c.radiusKm', '<= z.radiusKm'],
  ['geo', 'triangle-accepted', 'ring.length >= 4 ? ring : null', 'ring.length >= 3 ? ring : null'],
  ['places', 'aliases-ignored', '[d.name, ...(d.aliases || [])]', '[d.name]'],

  ['sachet', 'dam-kind-lost', 'releas(e|ed|ing) of water|outflow', 'releas(e|ed|ing) of water'],
  ['sachet', 'tsunami-kind-lost', "['tsunami', /\\btsunami\\b/i]", "['tsunami', /\\btsunamis\\b/i]"],
  ['sachet', 'expired-carried-over', 'if (endsAt(a, seenLinks[a.link] ?? now) > now) active[id] = a;', 'active[id] = a;'],
  ['sachet', 'expired-accepted', 'if (endsAt(a, now) <= now) return;', ''],
  ['sachet', 'no-expiry-dropped', "(a.expires ? Date.parse(a.expires) :", "(a.expires ? Date.parse(a.expires) : 0 &&"],
  ['sachet', 'no-expiry-kept-for-ever', 'const NO_EXPIRY_MAX_AGE_MS = 5 * 24 * 3600 * 1000;', 'const NO_EXPIRY_MAX_AGE_MS = Infinity;'],
  ['sachet', 'cancel-not-superseding', "a.msgType === 'Update' || a.msgType === 'Cancel'", "a.msgType === 'Update'"],
  ['sachet', 'bare-cancel-rejected', "(firstText(alert, 'msgType') === 'Cancel' ? '' : null)", 'null'],
  ['sachet', 'superseded-revived', 'if (Object.hasOwn(seen, `superseded:${id}`)) delete active[id];', ''],
  ['sachet', 'test-alerts-accepted', "if (a.status !== 'Actual') return;", ''],
  ['sachet', 'retry-never-gives-up', 'if (now - since < CAP_RETRY_MS) {', 'if (true) {'],
  ['sachet', 'retries-crowd-out-new', '[...untried, ...retries]', '[...retries, ...untried]'],
  ['sachet', 'stale-never-trips', 'const stale = silentMs >= STALE_AFTER_MS', 'const stale = false && silentMs >= STALE_AFTER_MS'],
  ['sachet', 'stale-clock-reset-by-repeats', 'const lastNewAt = untried.size ? now', 'const lastNewAt = items.length ? now'],
  ['sachet', 'empty-feed-ok', "if (!parsed.length) throw new Error", 'if (false) throw new Error'],
  ['sachet', 'headline-state-filter', '.filter((p) => states.includes(p.state.toLowerCase()))', ''],
  ['sachet', 'first-language-wins', "return english || infos[0] || null;", 'return infos[0] || null;'],

  ['notify', 'high-goes-to-digest', 'SEVERITY_RANK[a.severity] >= SEVERITY_RANK.high);\n  const rest = eligible.filter((a) => SEVERITY_RANK[a.severity] < SEVERITY_RANK.high)', 'SEVERITY_RANK[a.severity] > SEVERITY_RANK.high);\n  const rest = eligible.filter((a) => SEVERITY_RANK[a.severity] <= SEVERITY_RANK.high)'],
  ['notify', 'urgent-overflow-lost', 'buildDigests([...overflow, ...rest])', 'buildDigests(rest)'],
  ['notify', 'least-severe-first', '.sort(bySeverityThenCyclone);', ';'],
  ['rules', 'cyclone-not-first', " || (y.kind === 'cyclone') - (x.kind === 'cyclone');", ';'],
  ['notify', 'advice-dropped', 'if (a.instruction) lines.push', 'if (false) lines.push'],
  ['notify', 'unofficial-label-lost', "'Derived (not an official warning)'", "'Official'"],
  ['notify', 'few-send-attempts', 'const MAX_SEND_ATTEMPTS = 12;', 'const MAX_SEND_ATTEMPTS = 2;'],
  ['notify', 'held-queue-unbounded', 'state.outbox = queue.slice(0, MAX_HELD_MESSAGES);', 'state.outbox = queue;'],
  ['notify', 'rate-limit-ignored', 'if (now < (state.telegramRetryAt || 0)) return', 'if (false) return'],
  ['notify', 'retry-after-not-stored', 'if (res.retryAfter) state.telegramRetryAt = now + res.retryAfter * 1000;', ''],
  ['notify', 'gave-up-stays-queued', '!delivered.includes(e) && !gaveUp.includes(e)', '!delivered.includes(e)'],
  ['notify', 'long-message-untruncated', 's.length > TELEGRAM_LIMIT ?', 'false ?'],
  ['notify', 'ended-warning-sent-late', 'if (e.keys.every((k) => activeKeys.has(k))) return true;', 'return true;'],
  ['notify', 'rate-limit-keeps-sending', 'if (res.status === 429) break;', ''],
  ['notify', 'heartbeat-failure-as-success', "failed ? `${url.trim().replace(/\\/+$/, '')}/fail` : url.trim()", 'url.trim()'],

  ['feedback', 'mute-holds-critical', "a.severity !== 'critical' && Number.isFinite", 'Number.isFinite'],
  ['feedback', 'mute-never-ends', 'mutedUntil > now) held.push', 'mutedUntil > 0) held.push'],
  ['feedback', 'mute-unbounded', 'Math.min(MAX_MUTE_DAYS, Math.max', 'Math.min(3650, Math.max'],
  ['feedback', 'override-disable-ignored', "if (o.enabled === false) held.push", 'if (false) held.push'],
  ['feedback', 'default-mute-long', 'Number(rawDays) || 7', 'Number(rawDays) || 30'],

  ['index', 'outbox-keys-requeued', '!Object.hasOwn(state.undelivered, c.key) && !queued.has(c.key)', '!Object.hasOwn(state.undelivered, c.key)'],
  ['index', 'active-key-expires', 'if (Object.hasOwn(seen, k)) seen[k] = now;', ''],
  ['index', 'muted-marked-notified', 'if (muted.has(c.key)) state.held[c.key] = now;\n    else if', 'if'],
  ['index', 'queued-marked-notified', 'else if (!carried.has(c.key)) state.notified[c.key] = now;', 'else state.notified[c.key] = now;'],
  ['index', 'gave-up-forgotten', 'for (const k of e.keys) state.undelivered[k] = now;', ''],
  ['index', 'no-requeue-after-outage', 'delete state.undelivered[c.key];\n', '\n'],
  ['index', 'requeue-unbounded', '(state.requeued[c.key] || 0) >= MAX_REQUEUES) continue;', 'false) continue;'],
  ['index', 'quakes-not-evaluated', 'quakes: data.quakes ?? state.quakesSnapshot ?? []', 'quakes: []'],
  ['index', 'no-degraded-notice', 'const DEGRADED_AFTER_FAILURES = 3;', 'const DEGRADED_AFTER_FAILURES = 300;'],
  ['index', 'unreadable-cap-silent', 'if (lost) messages.push', 'if (false) messages.push'],
  ['index', 'schema-change-replays', 'state.initialized = false;\n    state.schema', 'state.schema'],
  ['index', 'dedupe-default-off', 'config.notify?.dedupeDays ?? 3', 'config.notify?.dedupeDays ?? 0'],
  ['index', 'heartbeat-ignores-undelivered', 'allFailed || undelivered.waiting > 0 || undelivered.gaveUp > 0 ||', 'allFailed ||']
].map(([file, name, find, replace]) => ({ id: `${file}/${name}`, file: FILES[file], find, replace }));

const { values: opts } = parseArgs({
  options: {
    jobs: { type: 'string' }, timeout: { type: 'string', default: '120' },
    only: { type: 'string', default: '' }, list: { type: 'boolean', default: false }, strict: { type: 'boolean', default: false }
  }
});
const jobs = Math.max(1, Number(opts.jobs) || Math.min(4, availableParallelism()));
const timeoutMs = Number(opts.timeout) * 1000;
const selected = MUTATIONS.filter((m) => m.id.includes(opts.only));

async function findStale() {
  const stale = [];
  for (const m of selected) {
    const count = (await readFile(path.join(ROOT, m.file), 'utf8')).split(m.find).length - 1;
    if (count !== 1) stale.push(`${m.id}: found ${count} times in ${m.file}`);
  }
  return stale;
}

/** 'pass', 'fail' or 'timeout'. The whole process group is killed, so a hung test leaves nothing behind. */
function npmTest(cwd) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    /* Set when this runs inside node --test, which would make the inner run report nothing. */
    delete env.NODE_TEST_CONTEXT;
    const child = spawn('npm', ['test'], { cwd, env, stdio: 'ignore', detached: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; process.kill(-child.pid, 'SIGKILL'); }, timeoutMs);
    child.on('error', reject);
    child.on('close', (code) => { clearTimeout(timer); resolve(timedOut ? 'timeout' : code === 0 ? 'pass' : 'fail'); });
  });
}

async function main() {
  if (opts.list) {
    for (const m of selected) console.log(m.id);
    return 0;
  }
  if (!selected.length) { console.error(`no mutation id contains "${opts.only}"`); return 2; }
  const stale = await findStale();
  if (stale.length) { console.error(`stale mutations, update scripts/mutate.mjs:\n${stale.join('\n')}`); return 2; }

  const started = Date.now();
  const base = await mkdtemp(path.join(tmpdir(), 'osi-mutate-'));
  const results = [];
  try {
    const dirs = [];
    for (let i = 0; i < Math.min(jobs, selected.length); i++) {
      dirs.push(path.join(base, String(i)));
      await cp(ROOT, dirs[i], { recursive: true, filter: (src) => !(path.dirname(src) === ROOT && SKIP.has(path.basename(src))) });
      /* The team pipeline and its tests read the git HEAD; a one-commit repo is enough. */
      const g = (...args) => execFileSync('git', ['-c', 'user.name=mutate', '-c', 'user.email=mutate@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: dirs[i], stdio: 'ignore' });
      g('init', '-q'); g('add', '-A'); g('commit', '-qm', 'base');
    }
    if (await npmTest(dirs[0]) !== 'pass') { console.error('npm test fails without any mutation; fix that first'); return 2; }
    const queue = [...selected];
    await Promise.all(dirs.map(async (dir) => {
      for (let m = queue.shift(); m; m = queue.shift()) {
        const file = path.join(dir, m.file);
        const original = await readFile(file, 'utf8');
        /* A replacer function, so "$" in the replacement stays literal. */
        await writeFile(file, original.replace(m.find, () => m.replace));
        const outcome = await npmTest(dir);
        await writeFile(file, original);
        results.push({ id: m.id, outcome });
        console.log(`${outcome === 'pass' ? 'SURVIVED' : outcome === 'timeout' ? 'killed (timeout)' : 'killed'}  ${m.id}`);
      }
    }));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  const survived = results.filter((r) => r.outcome === 'pass').map((r) => r.id).sort();
  console.log(`\n${survived.length} of ${results.length} mutations survived (${Math.round((100 * survived.length) / results.length)}%) in ${Math.round((Date.now() - started) / 1000)} s with ${jobs} job(s)`);
  for (const id of survived) console.log(`- ${id}`);
  return opts.strict && survived.length ? 1 : 0;
}

process.exitCode = await main();
