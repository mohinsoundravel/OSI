import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/apply-agent-patch.sh', import.meta.url));
const FILES = {
  'scripts/evil.sh': 'echo evil\nline2\n',
  'poller/lib/http.mjs': 'export const allow = 1;\nline2\n',
  'poller/sources/x.mjs': 'export const a = 1;\nline2\n',
  'poller/sources/y.mjs': 'export const b = 1;\nline2\n'
};

/* A scratch repository with FILES committed; returns a function that applies a patch there. */
function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'osi-patch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  for (const [file, text] of Object.entries(FILES)) {
    mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  git('add', '-A');
  git('commit', '-qm', 'init');
  return {
    apply(patch) {
      writeFileSync(path.join(dir, '..', `${path.basename(dir)}.patch`), patch);
      const r = spawnSync('bash', [script, path.join(dir, '..', `${path.basename(dir)}.patch`)], { cwd: dir, encoding: 'utf8' });
      return { ok: r.status === 0, err: r.stderr };
    },
    read: (file) => (existsSync(path.join(dir, file)) ? readFileSync(path.join(dir, file), 'utf8') : null),
    status: () => git('status', '--porcelain').stdout
  };
}

const hunk = (from, to) => `@@ -1,2 +1,2 @@\n-${from}\n+${to}\n line2\n`;
const section = (a, b, from, to, header = `diff --git a/${a} b/${b}\n`) => `${header}--- a/${a}\n+++ b/${b}\n${hunk(from, to)}`;

test('agent patch: an in-place edit of a source parser is applied', (t) => {
  const repo = scratch(t);
  const r = repo.apply(section('poller/sources/x.mjs', 'poller/sources/x.mjs', 'export const a = 1;', 'export const a = 2;'));
  assert.ok(r.ok, r.err);
  assert.equal(repo.read('poller/sources/x.mjs'), 'export const a = 2;\nline2\n');
});

test('agent patch: renames hidden in headers and paths outside the allowlist are refused', (t) => {
  const cases = {
    'a header whose a/ and b/ differ': section('scripts/evil.sh', 'poller/sources/x.mjs', 'echo evil', 'echo pwned'),
    '--- and +++ that differ from the header': section('scripts/evil.sh', 'poller/sources/x.mjs', 'echo evil', 'echo pwned',
      'diff --git a/poller/sources/x.mjs b/poller/sources/x.mjs\n'),
    'a section without a git header': section('poller/sources/x.mjs', 'poller/sources/x.mjs', 'export const a = 1;', 'export const a = 2;')
      + section('scripts/evil.sh', 'poller/sources/y.mjs', 'echo evil', 'echo pwned', ''),
    'an in-place edit of a shared library': section('poller/lib/http.mjs', 'poller/lib/http.mjs', 'export const allow = 1;', 'export const allow = 0;')
  };
  for (const [what, patch] of Object.entries(cases)) {
    const repo = scratch(t);
    const r = repo.apply(patch);
    assert.ok(!r.ok, `refuses ${what}`);
    assert.match(r.err, /refused/, what);
    assert.equal(repo.status(), '', `nothing changed for ${what}`);
  }
});
