import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck, summarise, withHistory, LAYER_SOURCES } from '../../scripts/site-check.mjs';
import { AUXILIARY } from '../index.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const NOW = Date.parse('2026-12-26T08:00:00Z');
const tile = (state, extra = {}) => ({ base: true, state, error: null, ...extra });
const seen = (over = {}) => ({
  url: 'https://x.test/', navError: null,
  state: { booted: true, firstFrameMs: 900, bootedMs: 800, header: '2 alerts · 13/13 live', mapButton: 'Hybrid', sources: [{ key: 'quakes', status: 'live', error: '' }] },
  tiles: [tile('loaded'), tile('loaded'), tile('aborted')],
  latest: { generatedAt: '2026-12-26T07:50:00Z', health: { gdacs: { ok: false, failures: 1, error: 'fetch failed' } } },
  pageErrors: [], consoleErrors: [], officeErrors: [], ...over
});

test('site check: a healthy visit is ok, and one failed poll is not a problem', () => {
  const r = summarise(seen(), NOW);
  assert.deepEqual(r.reasons, []);
  assert.equal(r.ok, true);
  assert.deepEqual([r.imagery.requested, r.imagery.loaded, r.imagery.failed], [3, 2, 0]);
  assert.equal(r.poller.ageMinutes, 10);
});

test('site check: each thing a visitor would notice makes it not ok', () => {
  const bad = (over, pattern) => {
    const r = summarise(seen(over), NOW);
    assert.equal(r.ok, false);
    assert.match(r.reasons.join(' | '), pattern);
    return r;
  };
  const failed = bad({ tiles: [tile('failed', { error: 'http_403' })] }, /imagery failed: 0\/1/);
  assert.deepEqual(failed.imagery.errors, { http_403: 1 });
  bad({ tiles: [] }, /imagery failed: 0\/0/);
  bad({ tiles: [tile('pending')] }, /imagery failed/);
  bad({ state: { ...seen().state, fallbackToast: true } }, /offline map shown/);
  bad({ state: { ...seen().state, mapButton: 'Offline' } }, /offline map shown/);
  const r = bad({ state: { ...seen().state, header: '2 alerts · 12/13 live', sources: [{ key: 'gdacs', status: 'error', error: 'network/CORS blocked' }] } }, /12\/13 sources live, not live: gdacs/);
  assert.deepEqual(r.notLive, [{ key: 'gdacs', status: 'error', error: 'network/CORS blocked' }]);
  bad({ state: { ...seen().state, header: 'Starting' } }, /no "x\/y live"/);
  // The header says "sources live" since the first-screen wording change; both forms are read.
  const worded = summarise({ ...seen(), state: { ...seen().state, header: '2 alerts · 12/13 sources live', sources: [{ key: 'gdacs', status: 'error', error: 'x' }] } });
  assert.deepEqual([worded.header.live, worded.header.configured], [12, 13]);
  bad({ latest: null }, /no readable latest\.json/);
  bad({ latest: { generatedAt: '2026-12-26T05:00:00Z' } }, /180 minutes old/);
  bad({ latest: { generatedAt: '2026-12-26T07:59:00Z', health: { sachet: { ok: false, failures: 3 } } } }, /poller sources failing: sachet/);
  bad({ pageErrors: ['TypeError: x'] }, /errors on the dashboard/);
  bad({ officeErrors: ['TypeError: y'] }, /errors on the office page/);
});

/* A visit where these layers are not live and the poller reports `health`. */
const short = (keys, health, { status = 'stale', live = 13 - keys.length, ...over } = {}) => summarise(seen({
  state: { ...seen().state, header: `2 alerts · ${live}/13 sources live`, sources: keys.map((key) => ({ key, status, error: 'x' })) },
  latest: { generatedAt: '2026-12-26T07:50:00Z', health }, ...over
}), NOW);
const down = { ok: false, failures: 36, error: 'getaddrinfo ENOTFOUND stream.example' };
const up = { ok: true, failures: 0 };

test('site check: an extra layer the poller says is down is quiet', () => {
  const r = short(['ships'], { ships: down, sachet: up });
  assert.deepEqual([r.ok, r.reasons, r.quiet], [true, [], ['ships']]);
  assert.deepEqual(r.notLive.map((s) => s.key), ['ships']);
  assert.deepEqual(r.poller.failing.map((f) => f.key), ['ships']);
  assert.equal(withHistory(r, null).history[0].quiet, 1);
  assert.deepEqual(short(['flights', 'satellites', 'news', 'fires'], { flights: down, aircraft: down, satellites: down, news: down, fires: down }).quiet,
    ['flights', 'satellites', 'news', 'fires']);
  /* One failing feed of a layer's two is no layer outage, and no reason either. */
  assert.deepEqual(short([], { flights: up, aircraft: down }).reasons, []);
});

test('site check: a layer is never quiet by its name alone', () => {
  const bad = (r, quiet = []) => {
    assert.equal(r.ok, false, r.reasons.join(' | '));
    assert.deepEqual(r.quiet, quiet);
    return r.reasons.join(' | ');
  };
  for (const key of ['ships', 'news', 'satellites']) assert.match(bad(short([key], { [key]: up })), /12\/13 sources live, not live/);
  bad(short(['ships'], {}));
  bad(short(['flights'], { flights: down, aircraft: up }));
  assert.match(bad(short(['ships', 'alerts'], { ships: down, sachet: down }), ['ships']), /not live: ships, alerts.*failing: sachet/);
  assert.match(bad(short(['ships'], { ships: down, sachet: down }), ['ships']), /^poller sources failing: sachet$/);
  assert.match(bad(short(['ships'], { ships: down }, { live: 11 }), ['ships']), /11\/13/);
  for (const status of ['idle', 'loading']) assert.match(bad(short(['ships'], { ships: down }, { status })), /12\/13/);
  assert.match(bad(short(['ships'], { ships: down }, { latest: null })), /12\/13.*no readable latest\.json/);
  assert.match(bad(short(['ships'], {}, { latest: { health: { ships: down } } })), /12\/13/);
  assert.match(bad(short(['ships'], {}, { latest: { generatedAt: '2026-12-26T05:00:00Z', health: { ships: down } } })), /180 minutes old/);
  assert.match(bad(short(['ships'], { ships: down }, { pageErrors: ['TypeError: x'] }), ['ships']), /^1 errors on the dashboard$/);
});

test('site check: the quiet layers are exactly the poller\'s auxiliary sources, under their page names', async () => {
  assert.deepEqual(Object.values(LAYER_SOURCES).flat().sort(), [...AUXILIARY].sort());
  const layers = await readFile(path.join(root, 'src/app/layers.js'), 'utf8');
  for (const key of Object.keys(LAYER_SOURCES)) assert.match(layers, new RegExp(`^  ${key}: \\{$`, 'm'));
});

test('site check: published strings are short and carry no query strings', () => {
  const r = summarise(seen({ consoleErrors: [`GET https://api.test/a?key=SECRET failed ${'x'.repeat(500)}`] }), NOW);
  assert.ok(!r.consoleErrors[0].includes('SECRET'));
  assert.ok(r.consoleErrors[0].length <= 200);
});

test('site check: history keeps the last 20 checks, newest last', () => {
  let file = null;
  for (let i = 0; i < 25; i++) file = withHistory(summarise(seen(), NOW + i * 1000), file);
  assert.equal(file.history.length, 20);
  assert.equal(file.history.at(-1).checkedAt, file.checkedAt);
  assert.equal(withHistory(summarise(seen(), NOW), { history: 'junk' }).history.length, 1);
});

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

test('site check workflow: only a job that runs no repository code can write', async () => {
  const yml = await readFile(path.join(root, '.github/workflows/site-check.yml'), 'utf8');
  assert.match(yml, /^permissions: \{\}$/m);
  const [check, publish] = yml.split(/^ {2}publish:$/m);
  assert.doesNotMatch(check, /contents: write/);
  assert.match(publish, /contents: write/);
  assert.doesNotMatch(publish, /\b(node|npm|npx|clone|checkout)\b +\S|scripts\//);
  assert.doesNotMatch(publish, /group: monitor/, 'joining that group cancels a waiting poll');
  const ci = await readFile(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /^ {4}needs: \[test, browser\]$/m, 'the checker tests never block publishing');
  for (const m of yml.matchAll(/uses:\s*(\S+)/g)) assert.match(m[1], /^actions\/[\w-]+@[0-9a-f]{40}$/);
});

/* A data branch in a local bare repo that the workflow scripts push to as if it were GitHub. */
function dataRemote(t) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'osi-sc-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const remote = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  for (const d of [remote, path.join(seed, 'briefs')]) mkdirSync(d, { recursive: true });
  git(remote, 'init', '-q', '--bare');
  git(seed, 'init', '-q', '-b', 'data');
  const commit = (files) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(seed, name), text);
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'data');
  };
  commit({ 'latest.json': '{"poll":1}', 'briefs/index.json': '{}' });
  git(seed, 'push', '-q', remote, 'data');
  /* The next push finds that another writer got there first. */
  const race = (files) => {
    commit(files);
    git(seed, 'push', '-q', remote, 'HEAD:refs/heads/other');
    const flag = path.join(tmp, 'raced');
    writeFileSync(path.join(remote, 'hooks/pre-receive'),
      `#!/bin/sh\n[ -e ${flag} ] && exit 0\ntouch ${flag}\nunset GIT_QUARANTINE_PATH\ngit update-ref refs/heads/data ${git(seed, 'rev-parse', 'HEAD')}\n`,
      { mode: 0o755 });
    return () => assert.ok(existsSync(flag), 'the race happened');
  };
  const run = (file, name, env = {}) => spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c',
    stepScript(readFileSync(path.join(root, '.github/workflows', file), 'utf8'), name)], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, RUNNER_TEMP: tmp, TOKEN: 'x', GITHUB_RUN_ID: '1', GITHUB_REPOSITORY: 'o/r',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/o/r.git', ...env
    }
  });
  const read = (name) => git(remote, 'show', `data:${name}`);
  const single = () => assert.equal(git(remote, 'rev-list', '--count', 'data'), '1', 'the data branch stays a single commit');
  return { tmp, git, remote, commit, seed, race, run, read, single };
}

test('site check workflow: publishing adds one file and keeps the rest of the data branch', (t) => {
  const d = dataRemote(t);
  mkdirSync(path.join(d.tmp, 'in'));
  const result = path.join(d.tmp, 'in/sitecheck.json');
  for (const junk of ['{oops', '{"a":1}', '{"schema":1,"ok":true,"history":[]} {}']) {
    writeFileSync(result, junk);
    assert.notEqual(d.run('site-check.yml', 'Validate the result').status, 0, `refuses ${junk}`);
  }
  writeFileSync(result, JSON.stringify(withHistory(summarise(seen(), NOW), null)));
  const valid = d.run('site-check.yml', 'Validate the result');
  assert.equal(valid.status, 0, valid.stderr);
  const pushed = d.run('site-check.yml', 'Add it to the data branch');
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(d.git(d.remote, 'ls-tree', '-r', '--name-only', 'data'), 'briefs/index.json\nlatest.json\nsitecheck.json');
  d.single();
});

test('site check workflow: a poll published meanwhile is not overwritten', (t) => {
  const d = dataRemote(t);
  mkdirSync(path.join(d.tmp, 'in'));
  writeFileSync(path.join(d.tmp, 'in/sitecheck.json'), '{"check":"new"}');
  const raced = d.race({ 'latest.json': '{"poll":2}' });
  const pushed = d.run('site-check.yml', 'Add it to the data branch');
  assert.equal(pushed.status, 0, pushed.stderr);
  raced();
  assert.equal(d.read('latest.json'), '{"poll":2}');
  assert.equal(d.read('sitecheck.json'), '{"check":"new"}');
  d.single();
});

test('site check workflow: after a poll it checks only when the last check is stale', (t) => {
  const d = dataRemote(t);
  const output = path.join(d.tmp, 'gh-output');
  const due = (trigger) => {
    writeFileSync(output, '');
    const r = d.run('site-check.yml', 'See whether a check is due', { TRIGGER: trigger, GITHUB_OUTPUT: output });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(output, 'utf8').trim();
  };
  const publish = (text) => {
    d.commit({ 'sitecheck.json': text });
    d.git(d.seed, 'push', '-q', d.remote, 'data');
  };
  const checked = (hoursAgo) => publish(JSON.stringify({ checkedAt: new Date(Date.now() - hoursAgo * 3600_000).toISOString() }));

  assert.equal(due('Monitor'), 'due=true', 'never checked');
  checked(6);
  assert.equal(due('Monitor'), 'due=false');
  assert.equal(due('CI'), 'due=true', 'a new site is always checked');
  assert.equal(due(''), 'due=true', 'so is the schedule or a run by hand');
  checked(8);
  assert.equal(due('Monitor'), 'due=true');
  for (const junk of ['{oops', '{}', '{"checkedAt":"soon"}', '{"checkedAt":"2999-01-01T00:00:00.000Z"}']) {
    publish(junk);
    assert.equal(due('Monitor'), 'due=true', junk);
  }
});

test('site check workflow: a run the gate ends neither queues behind a check nor cancels one', async () => {
  const yml = await readFile(path.join(root, '.github/workflows/site-check.yml'), 'utf8');
  assert.match(yml, /^ {4}workflows: \[CI, Monitor\]$/m);
  assert.doesNotMatch(yml, /^concurrency:/m, 'a workflow-wide group would hold the gate too');
  const [, gate, check, publish] = yml.split(/^ {2}(?:gate|check|publish):$/m);
  assert.doesNotMatch(gate, /concurrency:|: write/);
  assert.match(check, /^ {4}needs: gate\n {4}if: needs\.gate\.outputs\.due == 'true'$/m);
  assert.match(check, /group: \$\{\{ github\.event\.workflow_run\.name == 'Monitor' && 'site-check-stale' \|\| 'site-check' \}\}/,
    'a stale-data check must not cancel the pending check of a new site');
  assert.match(check, /if: github\.event\.workflow_run\.name == 'CI'\n {8}run: sleep 180/);
  assert.match(publish, /group: site-check-publish/);
});

/* ---------- real browser, outside hosts faked ---------- */

/* Set in CI's browser job; npm test stays browser-free. */
const skip = !process.env.SITE_CHECK_BROWSER && 'set SITE_CHECK_BROWSER=1 to run Chrome';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

/* The fixtures are recorded: move their times to today, so a working site has nothing stale. */
function freshen(dir) {
  const offset = Date.now() - Date.parse('2026-10-23T06:00:00Z');
  const shift = (v) => (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) ? new Date(Date.parse(v) + offset).toISOString() : v);
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const json = JSON.parse(readFileSync(path.join(dir, name), 'utf8'), (k, v) => (typeof v === 'string' ? shift(v) : v));
    if (name === 'latest.json') for (const key of Object.keys(json.health)) json.health[key] = { ok: true, failures: 0 };
    writeFileSync(path.join(dir, name), JSON.stringify(json));
  }
  writeFileSync(path.join(dir, 'ships.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), fields: ['mmsi', 'lat', 'lng'], ships: [[419000001, 10, 80]] }));
}

async function visit(t, { tiles, sources, healthy, script = '' }) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'osi-sc-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const poll = spawnSync(process.execPath, ['poller/index.mjs', '--data-dir', tmp, '--config', 'poller/test/monitor.test-config.json',
    '--fixtures', 'poller/test/fixtures', '--dry-run', '--now', '2026-10-23T06:00:00Z'], { cwd: root, encoding: 'utf8' });
  assert.equal(poll.status, 0, poll.stderr);
  if (healthy) freshen(tmp);
  else {
    const file = path.join(tmp, 'latest.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), generatedAt: new Date().toISOString() }));
  }

  const server = http.createServer(async (req, res) => {
    let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const base = rel.startsWith('/__data/') ? tmp : root;
    rel = rel.replace(/^\/__data/, '').replace(/\/$/, '/index.html');
    try {
      const body = await readFile(path.join(base, rel));
      res.writeHead(200, { 'content-type': TYPES[path.extname(rel)] || 'text/plain' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;

  return runCheck({
    url: origin, minMs: 12000, maxMs: 60000,
    flags: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    async prepare(page) {
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('gm.backendUrl', JSON.stringify('${origin}/__data'));${script}` });
      page.listen((method, p) => {
        if (method !== 'Fetch.requestPaused') return;
        const reply = p.request.url.startsWith('https://server.arcgisonline.com/') ? tiles : sources;
        const { requestId } = p;
        if (reply.error) page.send('Fetch.failRequest', { requestId, errorReason: reply.error }).catch(() => {});
        else {
          page.send('Fetch.fulfillRequest', {
            requestId, responseCode: reply.status, body: reply.body,
            responseHeaders: [{ name: 'content-type', value: reply.type }, { name: 'access-control-allow-origin', value: '*' }]
          }).catch(() => {});
        }
      });
      await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });
    }
  });
}

const okTiles = { status: 200, type: 'image/png', body: PNG };
const okSources = { status: 200, type: 'application/json', body: Buffer.from('{"features":[],"events":[]}').toString('base64') };

test('site check in Chrome: imagery and sources that work are reported as working', { skip, timeout: 120000 }, async (t) => {
  const r = await visit(t, { tiles: okTiles, sources: okSources, healthy: true });
  t.diagnostic(JSON.stringify(r));
  assert.ok(r.imagery.baseLoaded > 0 && r.imagery.failed === 0, JSON.stringify(r.imagery));
  assert.equal(r.imagery.offlineFallback, false);
  assert.equal(r.header.live, r.header.configured);
  assert.ok(r.boot.firstFrameMs > 0);
  assert.equal(r.ok, true, r.reasons.join(' | '));
});

test('site check in Chrome: refused imagery and a dead source are reported', { skip, timeout: 120000 }, async (t) => {
  for (const [tiles, cls] of [[{ status: 403, type: 'text/plain', body: '' }, /^http_403$/], [{ error: 'NameNotResolved' }, /ERR_NAME_NOT_RESOLVED/]]) {
    const r = await visit(t, { tiles, sources: { error: 'ConnectionRefused' }, script: `setTimeout(() => { console.error('bad thing'); throw new Error('boom'); }, 2000);` });
    assert.match(r.pageErrors.join(), /boom/);
    assert.match(r.consoleErrors.join(), /bad thing/);
    t.diagnostic(JSON.stringify(r));
    assert.equal(r.ok, false);
    assert.equal(r.imagery.loaded, 0);
    assert.equal(r.imagery.offlineFallback, true);
    assert.ok(Object.keys(r.imagery.errors).some((e) => cls.test(e)), JSON.stringify(r.imagery.errors));
    assert.ok(r.header.live < r.header.configured);
    assert.ok(r.notLive.some((s) => s.key === 'quakes'), JSON.stringify(r.notLive));
  }
});
