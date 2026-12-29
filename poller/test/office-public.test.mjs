/** The office's public build log: who is credited from git, and that nothing else gets into the file. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkPublic, parseCredits, publicSignLines, SHIP_KEYS, TOP_KEYS, COUNT_KEYS } from '../../office/public-log.js';
import { buildPublic } from '../../scripts/office-public.mjs';
import { scriptHashes, policyHashes } from '../../scripts/office-csp.mjs';

const read = (f) => readFileSync(new URL(`../../office/${f}`, import.meta.url), 'utf8');
const { cast } = JSON.parse(read('roster.json'));
const ids = cast.map((a) => a.id);
const idOf = (name) => cast.find((a) => a.name === name).id;

test('credits come from Built-by and Reviewed-by lines', () => {
  const got = parseCredits('Name the agent', 'Why.\n\nBuilt-by: Vikram (Chair)\nReviewed-by: Rolex (Lead)\nReviewed-by: Tina (Security)\n', cast);
  assert.deepEqual(got, { builtBy: idOf('Vikram'), reviewedBy: [idOf('Rolex'), idOf('Tina')] });
});

test('credits come from merge subjects', () => {
  const p = (s) => parseCredits(s, '', cast);
  assert.deepEqual(p('Merge Sky tab: direction first, countdown (Gayathri, reviewed by Sandhanam)'), { builtBy: idOf('Gayathri'), reviewedBy: [idOf('Sandhanam')] });
  assert.deepEqual(p('Merge faster search (Sandhanam, reviewed by Bejoy and Anbu)'), { builtBy: idOf('Sandhanam'), reviewedBy: [idOf('Bejoy'), idOf('Anbu')] });
  assert.deepEqual(p("Merge Antigravity's place info alert areas (reviewed by Gayathri)"), { builtBy: 'ag1', reviewedBy: [idOf('Gayathri')] });
  assert.deepEqual(p("Merge Dilli's office fixes"), { builtBy: 'of1', reviewedBy: [] });
  assert.deepEqual(p('Merge fix/e-pf1'), { builtBy: 'pf1', reviewedBy: [] });
  assert.deepEqual(p('Merge town life'), { builtBy: null, reviewedBy: [] });
  /* Only a merge's subject credits anyone, and names not on the roster credit nobody. */
  assert.deepEqual(p('Fix a typo (Gayathri, reviewed by Sandhanam)'), { builtBy: null, reviewedBy: [] });
  assert.deepEqual(parseCredits('Add x', 'Built-by: Someone Else (Nowhere)\nReviewed-by: Nobody', cast), { builtBy: null, reviewedBy: [] });
});

const ok = () => ({
  repo: 'owner/repo', updated: '2026-12-29T06:38Z', counts: { commits: 3, reviews: 1, tests: 10 },
  ships: [{ sha: 'abcdef1', date: '2026-12-29T06:38Z', subject: 'Do a thing', builtBy: 'chair', reviewedBy: ['ld2'] }]
});

test('the public log allows only its listed fields', () => {
  assert.doesNotThrow(() => checkPublic(ok(), ids));
  const bad = (edit) => { const d = ok(); edit(d); return d; };
  const extras = [
    (d) => { d.ledger = []; }, (d) => { d.counts.findings = 2; }, (d) => { d.ships[0].body = 'x'; },
    (d) => { d.ships[0].note = 'x'; }, (d) => { d.meeting = { turns: [] }; }, (d) => { delete d.ships[0].reviewedBy; d.ships[0].reviewers = []; }
  ];
  for (const e of extras) assert.throws(() => checkPublic(bad(e), ids), /not allowed|reviewedBy/);
  assert.throws(() => checkPublic(bad((d) => { d.ships[0].builtBy = 'zz9'; }), ids), /builtBy/);
  assert.throws(() => checkPublic(bad((d) => { d.ships[0].reviewedBy = ['nobody']; }), ids), /reviewedBy/);
  assert.throws(() => checkPublic(bad((d) => { d.ships[0].sha = 'not a sha'; }), ids), /sha/);
  assert.throws(() => checkPublic(bad((d) => { d.counts.tests = -1; }), ids), /counts/);
  assert.deepEqual([TOP_KEYS, COUNT_KEYS, SHIP_KEYS].map(String), ['repo,updated,counts,ships', 'commits,reviews,tests', 'sha,date,subject,builtBy,reviewedBy']);
});

test('the public log holds no secret or private-board text', () => {
  const leaks = [
    'key sb_secret_abc123', 'sb_publishable_gDMz', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig', 'ghp_aaaaaaaaaaaaaaaaaaaaaaaa',
    'github_pat_11ABC', 'sk-abcdefghijklmnopqrstu', 'AKIAABCDEFGHIJKLMNOP', '-----BEGIN PRIVATE KEY-----', 'token=abc', 'password: hunter2',
    'mail me at someone@example.com', 'https://dyklaljuissqkduwhksf.supabase.co', 'pqoenpltdvgqkndcqzlo',
    `maps key AIza${'B'.repeat(35)}`, `bot 123456789:${'A1_-'.repeat(8)}abc in the alert`,
    'LESSON: check the thing', 'PLAN: step 2', 'VERDICT: reject', 'finding: XSS in panel', 'severity: high', '{"quote": "x"}'
  ];
  for (const leak of leaks) {
    const d = ok();
    d.ships[0].subject = leak;
    assert.throws(() => checkPublic(d, ids), /looks private/, leak);
  }
  /* Ordinary subjects pass, a pinned package version included. */
  const d = ok();
  d.ships[0].subject = 'Pin supabase-js@2.119.2 and keep the token refresh quiet';
  assert.doesNotThrow(() => checkPublic(d, ids));
});

/* A throwaway repo: one credited commit, a branch merged with credits in its subject, one with a secret. */
function fixtureRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'office-public-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Owner', GIT_AUTHOR_EMAIL: 'owner@example.invalid', GIT_COMMITTER_NAME: 'Owner', GIT_COMMITTER_EMAIL: 'owner@example.invalid' };
  let n = 0;
  /* Each commit a day after the last, so the log's order is fixed. */
  const git = (...a) => {
    const when = `2026-12-${String(10 + n).padStart(2, '0')}T10:00:00Z`;
    const r = spawnSync('git', a, { cwd: dir, env: { ...env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const commit = (msg) => {
    writeFileSync(path.join(dir, `f${n++}.txt`), String(n));
    git('add', '-A');
    git('commit', '-q', '-m', msg);
  };
  git('init', '-q', '-b', 'main');
  mkdirSync(path.join(dir, 'poller', 'test'), { recursive: true });
  writeFileSync(path.join(dir, 'poller', 'test', 'a.test.mjs'), "test('one', () => {});\n  test('two', () => {});\n// test( not at the start\n");
  commit('Start');
  commit('Add the alert rule\n\nWhy it matters.\n\nBuilt-by: Uppiliappan (Alerts)\nReviewed-by: Jose (Alerts)');
  git('checkout', '-q', '-b', 'build/sky');
  commit('Draw the sky chart');
  commit('Rotate token=abc123 in the sky config');
  git('checkout', '-q', 'main');
  commit('Unrelated fix on main');
  n++;
  git('merge', '-q', '--no-ff', 'build/sky', '-m', 'Merge Sky tab (Gayathri, reviewed by Sandhanam)');
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('the generator credits commits from git alone and writes only allowed fields', () => {
  const repo = fixtureRepo();
  try {
    const doc = buildPublic({ dir: repo.dir, repo: 'owner/repo', cast, limit: 40 });
    assert.deepEqual(Object.keys(doc), TOP_KEYS);
    const bySubject = Object.fromEntries(doc.ships.map((s) => [s.subject, s]));
    for (const s of doc.ships) assert.deepEqual(Object.keys(s), SHIP_KEYS);
    /* The merge itself is not a ship; the commits it brought in carry its credits. */
    assert.equal(doc.ships.some((s) => s.subject.startsWith('Merge')), false);
    assert.deepEqual(bySubject['Draw the sky chart'], { ...bySubject['Draw the sky chart'], builtBy: idOf('Gayathri'), reviewedBy: [idOf('Sandhanam')] });
    assert.equal(bySubject['Add the alert rule'].builtBy, idOf('Uppiliappan'));
    assert.deepEqual(bySubject['Add the alert rule'].reviewedBy, [idOf('Jose')]);
    assert.equal(bySubject['Unrelated fix on main'].builtBy, null);
    /* The secret-looking subject is withheld, not copied. */
    assert.ok(bySubject['(subject withheld)']);
    assert.equal(JSON.stringify(doc).includes('abc123'), false);
    assert.deepEqual(doc.counts, { commits: 5, reviews: 3, tests: 2 });
    assert.equal(doc.updated, doc.ships[0].date);
    assert.equal(doc.ships[0].subject, 'Unrelated fix on main');
    assert.equal(buildPublic({ dir: repo.dir, repo: 'owner/repo', cast, limit: 2 }).ships.length, 2);
  } finally {
    repo.done();
  }
});

test('the committed public.json passes the same check', () => {
  const doc = JSON.parse(read('public.json'));
  assert.doesNotThrow(() => checkPublic(doc, ids));
  assert.ok(doc.ships.length > 0);
  assert.equal(publicSignLines(doc)[0], 'Recent public work');
});

test('the office page allows exactly its own inline scripts by hash', () => {
  const html = read('index.html');
  assert.deepEqual(policyHashes(html), scriptHashes(html), 'run node scripts/office-csp.mjs --write');
  const csp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)[1];
  assert.match(csp, /default-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-eval/);
  assert.doesNotMatch(/script-src[^;]*/.exec(csp)[0], /unsafe-inline|https?:|\*/);
  assert.equal(/connect-src ([^;]*)/.exec(csp)[1], "'self' blob: https://dyklaljuissqkduwhksf.supabase.co wss://dyklaljuissqkduwhksf.supabase.co");
  /* No script from another host. */
  assert.equal(/<script[^>]+src="(https?:)?\/\//.test(html), false);
  assert.equal(html.includes('cdn.jsdelivr.net'), false);
});
