import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, truncateSync, existsSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = new URL('../../', import.meta.url);
const monitor = await readFile(new URL('.github/workflows/monitor.yml', root), 'utf8');

/* Top-level jobs of a workflow as { id: text }, read without a YAML parser (zero dependencies). */
function jobs(yml) {
  const body = yml.split(/^jobs:\n/m)[1] ?? '';
  return Object.fromEntries(body.split(/^(?= {2}[\w-]+:\n)/m).filter((b) => /^ {2}[\w-]+:/.test(b)).map((b) => [b.match(/^ {2}([\w-]+):/)[1], b]));
}

/* The `run: |` script of the named step, dedented. */
function stepScript(yml, name) {
  const lines = yml.split('\n');
  let i = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(i >= 0, `step "${name}" exists`);
  while (!/^\s+run: \|$/.test(lines[++i]));
  const indent = lines[i + 1].match(/^ */)[0].length;
  const out = [];
  for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || lines[j].startsWith(' '.repeat(indent))); j++) out.push(lines[j].slice(indent));
  return out.join('\n');
}

test('monitor: code that parses feeds never shares a job with a write token', () => {
  assert.match(monitor, /^permissions: \{\}$/m, 'no workflow-wide permissions');
  const all = jobs(monitor);
  const runsCode = Object.entries(all).filter(([, text]) => /\bnode\s/.test(text));
  assert.ok(runsCode.length > 0);
  for (const [id, text] of runsCode) {
    assert.match(text, /contents: read/, `${id} declares a read-only token`);
    assert.doesNotMatch(text, /contents: write/, `${id} has no write token`);
  }
  const writers = Object.entries(all).filter(([, text]) => /contents: write/.test(text));
  assert.equal(writers.length, 1);
  for (const [id, text] of writers) {
    assert.doesNotMatch(text, /\b(node|npm|npx|clone|checkout)\b|scripts\/|poller\//, `${id} runs no repository code`);
    assert.match(text, /core\.hooksPath=\/dev\/null/, `${id} disables git hooks`);
    assert.match(text, /export PATH=\/usr\/bin:\/bin/, `${id} fixes PATH`);
  }
  for (const m of monitor.matchAll(/uses:\s*(\S+)/g)) assert.match(m[1], /^actions\/[\w-]+@[0-9a-f]{40}$/, `${m[1]} is pinned to a commit`);
});

test('monitor: publish refuses anything but expected, valid, bounded files', (t) => {
  const script = stepScript(monitor, 'Validate the poll output');
  const run = (branch, files) => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'osi-wf-'));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    for (const [rel, make] of Object.entries(files)) {
      const file = path.join(tmp, 'in', rel);
      mkdirSync(path.dirname(file), { recursive: true });
      make(file);
    }
    const r = spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', script], {
      encoding: 'utf8', env: { PATH: process.env.PATH, RUNNER_TEMP: tmp, BRANCH: branch }
    });
    return { ok: r.status === 0, err: r.stderr, out: path.join(tmp, 'out') };
  };
  const text = (s) => (f) => writeFileSync(f, s);
  const good = { 'data/latest.json': text('{"a":1}'), 'data/state.json': text('{}'), 'data/briefs/2026-W51.md': text('# brief'), 'data/briefs/index.json': text('{"briefs":[]}') };

  const ok = run('data', good);
  assert.ok(ok.ok, ok.err);
  for (const f of ['latest.json', 'state.json', 'briefs/2026-W51.md', 'briefs/index.json']) assert.ok(existsSync(path.join(ok.out, f)), f);

  const refused = {
    'a script': { 'data/run.sh': text('echo') },
    'a git directory': { 'data/.git/hooks/pre-commit': text('echo') },
    'a symlink': { 'data/link.json': (f) => symlinkSync('/etc/passwd', f) },
    'invalid JSON': { 'data/latest.json': text('{oops') },
    'an oversized file': { 'data/briefs/2026-W01.md': (f) => { writeFileSync(f, ''); truncateSync(f, 21 * 1024 * 1024); } },
    'diagnostics in a data run': { 'diagnostics.txt': text('x') }
  };
  for (const [what, extra] of Object.entries(refused)) {
    const r = run('data', { ...good, ...extra });
    assert.ok(!r.ok, `refuses ${what}`);
    assert.match(r.err, /refused/);
    assert.ok(!existsSync(r.out), `nothing staged for ${what}`);
  }

  const diag = run('diagnostics', { 'diagnostics.txt': text('sample') });
  assert.ok(diag.ok, diag.err);
  assert.ok(existsSync(path.join(diag.out, 'diagnostics.txt')));
  assert.ok(!run('diagnostics', { 'diagnostics.txt': text('x'), 'data/latest.json': text('{}') }).ok, 'data in a diagnostics run');
});
