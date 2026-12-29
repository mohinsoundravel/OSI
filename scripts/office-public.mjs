#!/usr/bin/env node
/**
 * Writes office/public.json, the build log the office shows to signed-out visitors, from git history
 * alone: for the newest commits on the ref, the date, subject, short id and who built and reviewed it
 * (Built-by / Reviewed-by lines, or the merge that brought it in), plus counts. Nothing is read from
 * the board, the ledger, notes or meetings, and the result must pass checkPublic before it is written.
 *
 * Usage: node scripts/office-public.mjs [--out office/public.json] [--ref HEAD] [--limit 40]
 *        [--repo owner/name] [--dir .]
 * The site publish job runs it on a full clone; the committed file is the fallback.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { checkPublic, isPrivate, parseCredits } from '../office/public-log.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function git(dir, args) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim()}`);
  return r.stdout;
}

/* Test cases defined in the repo's node tests: counted, not run, so it stays cheap. */
export function countTests(dir) {
  const tests = path.join(dir, 'poller', 'test');
  let n = 0;
  try {
    for (const f of readdirSync(tests)) if (f.endsWith('.test.mjs')) n += readFileSync(path.join(tests, f), 'utf8').match(/^\s*test\(/gm)?.length || 0;
  } catch { /* no tests folder */ }
  return n;
}

const minute = (iso) => new Date(iso).toISOString().slice(0, 16) + 'Z';

export function buildPublic({ dir = ROOT, ref = 'HEAD', limit = 40, repo = 'mohinsoundravel/OSI', cast }) {
  const ids = cast.map((a) => a.id);
  const log = git(dir, ['log', '--format=%H%x1f%P%x1f%cI%x1f%s%x1f%b%x1e', ref]);
  const commits = log.split('\x1e').map((r) => r.replace(/^\n/, '')).filter(Boolean).map((r) => {
    const [sha, parents, date, subject, body] = r.split('\x1f');
    return { sha, parents: parents.split(' ').filter(Boolean), date, subject, ...parseCredits(subject, body, cast) };
  });
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  /* A commit with no lines of its own is credited to whoever the merge that brought it in names. */
  for (const m of commits) {
    if (m.parents.length < 2 || (!m.builtBy && !m.reviewedBy.length)) continue;
    const brought = git(dir, ['rev-list', `^${m.parents[0]}`, ...m.parents.slice(1)]).split('\n').filter(Boolean);
    for (const sha of brought) {
      const c = bySha.get(sha);
      if (c && c.parents.length < 2 && !c.builtBy && !c.reviewedBy.length) Object.assign(c, { builtBy: m.builtBy, reviewedBy: m.reviewedBy });
    }
  }
  const own = commits.filter((c) => c.parents.length < 2);
  const ships = own.slice(0, limit).map((c) => {
    const subject = c.subject.trim().slice(0, 120);
    return {
      sha: c.sha.slice(0, 7),
      date: minute(c.date),
      subject: !subject || isPrivate(subject) ? '(subject withheld)' : subject,
      builtBy: c.builtBy,
      reviewedBy: c.reviewedBy
    };
  });
  const doc = {
    repo,
    updated: ships[0]?.date || minute(new Date(0).toISOString()),
    counts: { commits: own.length, reviews: own.filter((c) => c.reviewedBy.length).length, tests: countTests(dir) },
    ships
  };
  return checkPublic(doc, ids);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values: a } = parseArgs({
    options: {
      out: { type: 'string', default: path.join(ROOT, 'office', 'public.json') },
      ref: { type: 'string', default: 'HEAD' },
      limit: { type: 'string', default: '40' },
      repo: { type: 'string', default: process.env.GITHUB_REPOSITORY || 'mohinsoundravel/OSI' },
      dir: { type: 'string', default: ROOT }
    }
  });
  const { cast } = JSON.parse(readFileSync(path.join(a.dir, 'office', 'roster.json'), 'utf8'));
  const doc = buildPublic({ dir: a.dir, ref: a.ref, limit: Number(a.limit), repo: a.repo, cast });
  writeFileSync(a.out, `${JSON.stringify(doc, null, 1)}\n`);
  console.log(`${a.out}: ${doc.ships.length} ships, ${doc.ships.filter((s) => s.builtBy).length} credited; ${doc.counts.commits} commits, ${doc.counts.reviews} reviewed, ${doc.counts.tests} tests`);
}
