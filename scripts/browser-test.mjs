#!/usr/bin/env node
/**
 * Browser smoke test for the dashboard, with no dependencies.
 *
 * 1. Runs the poller against the recorded fixtures into a temporary data folder.
 * 2. Serves the site and that data folder on 127.0.0.1.
 * 3. Drives headless Chrome over the DevTools protocol with every non-local host blocked,
 *    so the result does not depend on any third-party service being up.
 * 4. Fails on any uncaught page error and on any broken core flow (boot, layers, search,
 *    detail panel, legend, mobile layout, demo mode).
 *
 * Usage: node scripts/browser-test.mjs [--chrome /path/to/chrome] [--site dir] [--shots dir] [--keep-open]
 * --site serves the site from another folder (CI checks the exact files it is about to publish).
 * --data uses an existing poller data folder (for example a copy of the data branch) instead of
 *        a fixture run; checks that depend on fixture content are then skipped.
 * CHROME_PATH also selects the browser.
 */
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { connectWebSocket } from '../poller/lib/ws.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({
  options: {
    chrome: { type: 'string' },
    site: { type: 'string' },
    data: { type: 'string' },
    shots: { type: 'string' },
    'keep-open': { type: 'boolean', default: false }
  }
});

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8'
};

/* ---------- Chrome discovery ---------- */

async function findChrome() {
  const explicit = args.chrome || process.env.CHROME_PATH;
  if (explicit) return explicit;
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const r = spawnSync('which', [name], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  /* Playwright's bundled Chromium, if present (development containers). */
  const pw = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  if (existsSync(pw)) {
    for (const dir of (await readdir(pw)).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const p = path.join(pw, dir, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  throw new Error('No Chrome or Chromium found; set CHROME_PATH.');
}

/* ---------- Static server for the site and the fixture data ---------- */

const SITE = args.site ? path.resolve(args.site) : ROOT;

function startServer(dataDir) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(url.pathname);
      let base = SITE;
      if (rel.startsWith('/__data/')) {
        base = dataDir;
        rel = rel.slice('/__data'.length);
      }
      if (rel.endsWith('/')) rel += 'index.html';
      const file = path.resolve(base, `.${rel}`);
      if (!file.startsWith(base + path.sep)) throw Object.assign(new Error('outside root'), { code: 'ENOENT' });
      const info = await stat(file);
      if (!info.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*'
      });
      res.end(await readFile(file));
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/* ---------- Minimal DevTools protocol client ---------- */

async function launchChrome(chromePath, profileDir) {
  const flags = [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-extensions', '--disable-sync', '--mute-audio', '--hide-scrollbars',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist',
    /* Every host except the local server resolves to nothing: no external dependency. */
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, '--window-size=1440,900', 'about:blank'
  ];
  if (process.getuid && process.getuid() === 0) flags.unshift('--no-sandbox');
  const proc = spawn(chromePath, flags, { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`Chrome did not start: ${buf.slice(-500)}`)), 30000);
    proc.stderr.on('data', (chunk) => {
      buf += chunk;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}): ${buf.slice(-500)}`)); });
  });
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  const conn = await connectWebSocket(wsUrl, {
    allowLoopback: true,
    maxBytes: 2 * 1024 * 1024 * 1024,
    onMessage: (text) => {
      const msg = JSON.parse(text);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data || ''}`.trim()));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of listeners) fn(msg);
      }
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    conn.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { proc, conn, send, listeners };
}

async function openPage(browser) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => browser.send(method, params, sessionId);
  const problems = [];
  const notes = [];
  browser.listeners.add((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      problems.push(`uncaught: ${d.exception?.description || d.text} (${d.url || ''}:${d.lineNumber})`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      const text = msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
      problems.push(`console.error: ${text}`);
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      const e = msg.params.entry;
      /* Blocked external hosts are expected; anything else (CSP, local 404s) is a problem. */
      /* Optional poller files (ships.json without an AIS key) are allowed to be missing. */
      if (/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ERR_INTERNET_DISCONNECTED/.test(e.text)
        || (e.source === 'network' && !/127\.0\.0\.1/.test(e.url || ''))
        || (e.source === 'network' && /\/__data\/ships\.json$/.test(e.url || ''))) notes.push(e.text);
      else problems.push(`${e.source}: ${e.text} ${e.url || ''}`.trim());
    }
  });
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  };
  const waitFor = async (expression, timeoutMs = 20000, label = expression) => {
    const end = Date.now() + timeoutMs;
    let last;
    while (Date.now() < end) {
      try {
        last = await evaluate(expression);
        if (last) return last;
      } catch (err) {
        last = err.message;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`timed out waiting for: ${label} (last: ${JSON.stringify(last)})`);
  };
  const navigate = async (url) => {
    await send('Page.navigate', { url });
  };
  const shot = async (name) => {
    if (!args.shots) return;
    await mkdir(args.shots, { recursive: true });
    const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
    await writeFile(path.join(args.shots, `${name}.jpg`), Buffer.from(data, 'base64'));
  };
  return { send, evaluate, waitFor, navigate, shot, problems, notes };
}

/* ---------- The checks ---------- */

const results = [];
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - t0, detail });
    console.log(`ok   ${name}${detail ? ` (${detail})` : ''}`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, detail: err.message });
    console.log(`FAIL ${name}: ${err.message}`);
  }
}

const text = (sel) => `(document.querySelector(${JSON.stringify(sel)})?.textContent || '').replace(/\\s+/g, ' ').trim()`;
const click = (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`;
const typeInto = (sel, value) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false;
  el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`;

async function main() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'osi-browser-'));
  const dataDir = args.data ? path.resolve(args.data) : path.join(tmp, 'data');
  if (!args.data) await mkdir(dataDir);
  const poll = args.data ? { status: 0 } : spawnSync(process.execPath, [
    'poller/index.mjs', '--data-dir', dataDir, '--config', 'poller/test/monitor.test-config.json',
    '--fixtures', 'poller/test/fixtures', '--dry-run', '--now', '2026-10-23T06:00:00Z'
  ], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '', HEALTHCHECK_URL: '', AISSTREAM_API_KEY: '' } });
  if (poll.status !== 0) throw new Error(`fixture poll failed:\n${poll.stderr || poll.stdout}`);

  const server = await startServer(dataDir);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const chromePath = await findChrome();
  const browser = await launchChrome(chromePath, path.join(tmp, 'profile'));
  console.log(`Chrome: ${chromePath}\nSite:   ${origin} (files from ${path.relative(ROOT, SITE) || '.'})\n`);
  let failed = false;
  try {
    const page = await openPage(browser);
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('gm.backendUrl', JSON.stringify('${origin}/__data')); } catch (e) {}`
    });

    await check('boots without errors', async () => {
      await page.navigate(`${origin}/index.html`);
      await page.waitFor(`document.body.classList.contains('booted')`, 20000, 'body.booted');
      const gl = await page.evaluate(`(() => { const c = document.getElementById('globe'); return c.width > 0 && c.height > 0; })()`);
      if (!gl) throw new Error('globe canvas has no size');
      return null;
    });

    await check('poller data reaches the layers', async () => {
      const sats = await page.waitFor(`(() => { const t = ${text('[data-src=satellites]')}; const m = t.match(/live\\s*([\\d,]+)/); return m && Number(m[1].replace(/,/g, '')) > 0 ? m[1] : null; })()`, 30000, 'satellites live');
      const india = await page.waitFor(`(() => { const t = ${text('[data-src=alerts]')}; const m = t.match(/(?:live|stale)\\s*([\\d,]+)/); return m && Number(m[1].replace(/,/g, '')) > 0 ? m[1] : null; })()`, 30000, 'India alerts loaded');
      return `satellites ${sats}, India alerts ${india}`;
    });

    await check('hazard layers load: cyclone, sea, fires, news', async () => {
      const counts = {};
      for (const key of ['cyclones', 'sea', 'fires', 'news']) {
        counts[key] = await page.waitFor(`(() => { const t = ${text(`[data-src=${key}]`)}; const m = t.match(/(?:live|stale)\\s*([\\d,]+)/); return m && Number(m[1].replace(/,/g, '')) > 0 ? m[1] : null; })()`, 30000, `${key} loaded`);
      }
      return Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ');
    });

    await check('cyclone detail shows the estimated landfall', async () => {
      await page.evaluate(typeInto('#search', 'cyclone'));
      await page.waitFor(`[...document.querySelectorAll('#searchResults [data-hit]')].some((b) => /Cyclones/.test(b.textContent))`, 8000, 'cyclone in search results');
      await page.evaluate(`[...document.querySelectorAll('#searchResults [data-hit]')].find((b) => /Cyclones/.test(b.textContent)).click()`);
      const expected = args.data ? '[A-Za-z]' : '(Pulicat|Chennai)';
      const d = await page.waitFor(`(() => { const t = ${text('#detail')}; return /Landfall \\(estimate\\)(near ${expected}|track does not cross)/.test(t) ? t.slice(0, 160) : null; })()`, 8000, 'landfall in the cyclone detail');
      await new Promise((r) => setTimeout(r, 6000));
      await page.shot('cyclone');
      return d;
    });

    await check('search finds a district and opens its detail', async () => {
      await page.evaluate(typeInto('#search', 'Theni'));
      await page.waitFor(`document.querySelector('#searchResults [data-hit="0"]') && !document.getElementById('searchResults').hidden`, 8000, 'search results');
      await page.evaluate(click('#searchResults [data-hit="0"]'));
      const detail = await page.waitFor(`(() => { const t = ${text('#detail')}; return /Theni/i.test(t) ? t.slice(0, 80) : null; })()`, 8000, 'detail mentions Theni');
      return detail;
    });

    await check('satellite detail opens from search', async () => {
      await page.evaluate(typeInto('#search', 'ISS (ZARYA)'));
      await page.waitFor(`/ZARYA/.test(${text('#searchResults')})`, 8000, 'satellite in search results');
      const clicked = await page.evaluate(`(() => { const b = [...document.querySelectorAll('#searchResults [data-hit]')].find((x) => /Satellites/.test(x.textContent)); if (!b) return 'no button: ' + JSON.stringify(document.getElementById('searchResults').textContent.replace(/\\s+/g, ' ')) + ' | sats=' + document.querySelector('[data-src=satellites]').textContent.replace(/\\s+/g, ' '); try { b.click(); return 'clicked ' + b.dataset.hit; } catch (e) { return 'threw ' + e.stack; } })()`);
      if (!/^clicked/.test(clicked)) throw new Error(clicked);
      await page.waitFor(`/NORAD/.test(${text('#detail')})`, 8000, `NORAD ID in detail`).catch(async (err) => {
        throw new Error(`${err.message}; detail: ${await page.evaluate(text('#detail'))}`.slice(0, 400));
      });
      await page.shot('desktop-satellite');
      return null;
    });

    await check('sky tab: location, visible passes and aircraft near you', async () => {
      await browser.send('Browser.grantPermissions', { origin, permissions: ['geolocation'] });
      await page.send('Emulation.setGeolocationOverride', { latitude: 10.0123, longitude: 77.4789, accuracy: 800 });
      await page.evaluate(click('[data-tab=sky]'));
      await page.waitFor(`!!document.querySelector('[data-sky=locate]')`, 5000, 'Use my location button');
      await page.evaluate(click('[data-sky=locate]'));
      await page.waitFor(`/Your location 10\\.01, 77\\.48/.test(${text('#tab-sky')})`, 10000, 'location shown, rounded to 0.01 deg');
      const status = await page.waitFor(`(() => { const t = ${text('#tab-sky')}; const m = t.match(/(\\d+ visible pass(?:es)? in the next 36 h)/); return m ? m[1] : null; })()`, 30000, 'pass prediction finished');
      const stored = await page.evaluate(`localStorage.getItem('gm.observer')`);
      if (!/"lat":10.01,"lng":77.48/.test(stored || '')) throw new Error(`stored location not rounded: ${stored}`);
      await page.shot('sky');
      return status;
    });

    await check('legend opens', async () => {
      await page.evaluate(click('#legendBtn'));
      await page.waitFor(`!document.getElementById('legend').hidden && ${text('#legend')}.length > 10`, 5000, 'legend visible');
      await page.evaluate(click('#legendBtn'));
      return null;
    });

    await check('layer chip toggles a layer', async () => {
      const before = await page.evaluate(`document.querySelector('[data-chip=satellites]')?.getAttribute('aria-pressed')`);
      await page.evaluate(click('[data-chip=satellites]'));
      const after = await page.evaluate(`document.querySelector('[data-chip=satellites]')?.getAttribute('aria-pressed')`);
      await page.evaluate(click('[data-chip=satellites]'));
      if (before === after) throw new Error(`aria-pressed stayed ${before}`);
      return null;
    });

    await check('frames keep rendering', async () => {
      /* Software rendering in CI is slow; this only proves the render loop is alive. */
      const frames = await page.evaluate(`new Promise((res) => { let n = 0; const t0 = performance.now();
        const f = () => { n++; if (performance.now() - t0 < 3000) requestAnimationFrame(f); else res(n); }; requestAnimationFrame(f); })`);
      if (!(frames >= 2)) throw new Error(`only ${frames} frames in 3 s`);
      return `${(frames / 3).toFixed(1)} fps (software rendering)`;
    });

    await check('mobile layout has no horizontal scroll', async () => {
      await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await page.send('Emulation.setTouchEmulationEnabled', { enabled: true });
      await page.navigate(`${origin}/index.html?mobile=1`);
      await page.waitFor(`location.search === '?mobile=1' && document.body.classList.contains('booted')`, 20000, 'mobile page booted');
      const overflow = await page.evaluate(`document.documentElement.scrollWidth - window.innerWidth`);
      if (overflow > 1) throw new Error(`page is ${overflow}px wider than the screen`);
      const toggles = await page.evaluate(`[...document.querySelectorAll('.mobile-toggle')].filter((b) => getComputedStyle(b).display !== 'none' && b.getBoundingClientRect().width > 0).length`);
      if (toggles < 2) throw new Error('panel toggles hidden on mobile');
      await page.evaluate(click('#toggleLeft'));
      await page.waitFor(`document.getElementById('left').classList.contains('open')`, 4000, 'left panel opens');
      await page.shot('mobile-panel');
      await page.send('Emulation.clearDeviceMetricsOverride');
      await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      return null;
    });

    await check('a missing, failed or old alert feed never reads as all clear', async () => {
      /* latest.json is faked in the page, so the data folder stays untouched. */
      const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          const mode = new URLSearchParams(location.search).get('feed');
          if (!mode) return;
          localStorage.setItem('gm.spots', JSON.stringify([{ id: 't', name: 'Testspot', lat: 11, lng: 78, radiusKm: 25 }]));
          const real = window.fetch.bind(window);
          window.fetch = (url, opts) => {
            if (!String(url).includes('/latest.json')) return real(url, opts);
            if (mode === 'loading') return new Promise(() => {});
            if (mode === 'failed') return Promise.resolve(new Response('', { status: 500 }));
            const age = mode === 'old' ? 3 * 3600 * 1000 : 0;
            const health = mode === 'partial' ? { sachet: { ok: false } } : {};
            return Promise.resolve(new Response(JSON.stringify({ generatedAt: new Date(Date.now() - age).toISOString(), active: [], layers: {}, health })));
          };
        })();`
      });
      const settled = {
        loading: `true`,
        failed: `/error/.test(${text('[data-src=alerts]')})`,
        old: `/stale/.test(${text('[data-src=alerts]')})`,
        partial: `/stale/.test(${text('[data-src=alerts]')})`,
        quiet: `/live/.test(${text('[data-src=alerts]')})`
      };
      const why = { loading: 'still loading', failed: 'HTTP 500', old: 'last ran 3h ago', partial: 'sachet', quiet: null };
      for (const mode of Object.keys(settled)) {
        await page.navigate(`${origin}/index.html?feed=${mode}`);
        await page.waitFor(`location.search === '?feed=${mode}' && document.body.classList.contains('booted')`, 20000, `${mode} page booted`);
        await page.waitFor(settled[mode], 20000, `${mode} feed state`);
        /* The brief and the pill redraw on timers of up to 1.5 s. */
        await new Promise((r) => setTimeout(r, 2500));
        const s = await page.evaluate(`(() => ({
          brief: ${text('#brief')},
          pill: ${text('#statusText')},
          led: document.getElementById('statusLed').className,
          live: [...document.querySelectorAll('#sourcesList [data-f=pill]')].filter((p) => p.textContent === 'live').length
        }))()`);
        const fail = (msg) => { throw new Error(`${mode}: ${msg}: ${JSON.stringify(s).slice(0, 400)}`); };
        if (!s.pill.includes(`${s.live}/`)) fail('pill does not count only loaded sources');
        if (why[mode] === null) {
          if (!/No active official or derived alerts/.test(s.brief) || !/Testspot: no alert matched/.test(s.brief)) fail('fresh quiet feed should say no alert matched');
          if (!/No new alerts/.test(s.pill)) fail('pill should say no new alerts');
        } else {
          if (/all clear|No active|no alert matched/i.test(s.brief) || /No new alerts/.test(s.pill)) fail('reads as all clear');
          if (!s.brief.includes('Alert status unknown') || !s.brief.includes(why[mode])) fail('brief does not say unknown and why');
          if (!s.brief.includes('Testspot: alert status unknown')) fail('watch spot is not unknown');
          if (!/Alerts unknown/.test(s.pill)) fail('pill does not say alerts unknown');
          if (!/\b(idle|warn|bad)\b/.test(s.led)) fail('pill light stays green');
        }
      }
      await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      await page.evaluate(`localStorage.removeItem('gm.spots')`);
      return null;
    });

    await check('watch spots match a warned area, not only its centre point', async () => {
      const spot = (id, lat, lng) => ({ id, name: id, lat, lng, radiusKm: 25 });
      const spots = [spot('InArea', 11.8, 79.8), spot('SecondArea', 9.25, 76.25), spot('NearPlace', 13.38, 80.27),
        spot('NearCentre', 15.2, 75), spot('Outside', 20, 85)];
      const square = (lng, lat, size) => [[lng, lat], [lng + size, lat], [lng + size, lat + size], [lng, lat + size], [lng, lat]];
      const alert = (id, lat, lng) => ({ key: `sachet:${id}`, origin: 'official', kind: 'flood', severity: 'high', title: `Warning ${id}`, lat, lng });
      const feed = {
        active: [alert('AREA', 11, 79), alert('NAMED', 11, 77), alert('POINT', 15, 75)],
        layers: { sachet: [
          { id: 'AREA', polygons: [square(78, 10, 2), square(76, 9, 0.5)] },
          { id: 'NAMED', places: [{ name: 'Chennai', lat: 13.08, lng: 80.27 }] }
        ] },
        health: {}
      };
      const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          if (!location.search.includes('spots=1')) return;
          localStorage.setItem('gm.spots', ${JSON.stringify(JSON.stringify(spots))});
          localStorage.removeItem('gm.spotSeen');
          const real = window.fetch.bind(window);
          window.fetch = (url, opts) => (String(url).includes('/latest.json')
            ? Promise.resolve(new Response(JSON.stringify({ generatedAt: new Date().toISOString(), ...${JSON.stringify(feed)} })))
            : real(url, opts));
        })();`
      });
      await page.navigate(`${origin}/index.html?spots=1`);
      await page.waitFor(`location.search === '?spots=1' && document.body.classList.contains('booted')`, 20000, 'spots page booted');
      const expected = { InArea: 'Warning AREA', SecondArea: 'Warning AREA', NearPlace: 'Warning NAMED', NearCentre: 'Warning POINT', Outside: null };
      const rows = `[...document.querySelectorAll('#brief .brief-text')].map((e) => e.textContent)`;
      await page.waitFor(`${rows}.some((t) => t.startsWith('NearCentre: 1 alert'))`, 20000, 'spot rows in the brief');
      const brief = await page.evaluate(rows);
      /* The ids of the spot and alert pairs that have popped up. */
      const seen = await page.evaluate(`JSON.parse(localStorage.getItem('gm.spotSeen') || '[]')`);
      for (const [name, title] of Object.entries(expected)) {
        const row = brief.find((t) => t.startsWith(`${name}:`)) || '';
        const want = title ? `${name}: 1 alert, ${title}` : `${name}: no alert matched`;
        if (!row.startsWith(want)) throw new Error(`brief: expected "${want}", got "${row}"`);
        const popped = seen.filter((k) => k.startsWith(`${name}|`)).length;
        if (popped !== (title ? 1 : 0)) throw new Error(`${name}: ${popped} pop-ups, expected ${title ? 1 : 0}`);
      }
      await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      await page.evaluate(`localStorage.removeItem('gm.spots'); localStorage.removeItem('gm.spotSeen')`);
      return null;
    });

    await check('failed imagery falls back to the offline map, says why, and comes back on retry', async () => {
      /* The imagery host is faked in the page: 403 until the test lets it through. */
      const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          if (!location.search.includes('imagery=1')) return;
          const real = window.fetch.bind(window);
          const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
          window.fetch = (url, opts) => {
            if (!String(url).includes('arcgisonline.com')) return real(url, opts);
            return Promise.resolve(window.__imageryUp ? new Response(png, { headers: { 'content-type': 'image/png' } }) : new Response('', { status: 403 }));
          };
        })();`
      });
      await page.navigate(`${origin}/index.html?imagery=1`);
      await page.waitFor(`location.search === '?imagery=1' && document.body.classList.contains('booted')`, 20000, 'imagery page booted');
      const said = await page.waitFor(`[...document.querySelectorAll('.toast')].map((t) => t.textContent).find((t) => /imagery/i.test(t)) || null`, 60000, 'imagery toast');
      if (!/HTTP 403/.test(said) || !/Retry now/.test(said)) throw new Error(`toast: ${said}`);
      await page.evaluate(click('#legendBtn'));
      await page.waitFor(`/HTTP 403/.test(${text('#legend')})`, 5000, 'error in the legend');
      await page.evaluate(click('#legendBtn'));
      if (await page.evaluate(text('#mapStyleBtn')) !== 'Offline') throw new Error('not on the offline map');
      await page.evaluate(`window.__imageryUp = true`);
      await page.evaluate(click('.toast-action'));
      await page.waitFor(`${text('#mapStyleBtn')} !== 'Offline'`, 10000, 'tiles back on');
      await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      return null;
    });

    await check('demo mode loads synthetic events', async () => {
      await page.navigate(`${origin}/index.html?demo=1`);
      await page.waitFor(`location.search === '?demo=1' && document.body.classList.contains('booted')`, 20000, 'demo page booted');
      await page.waitFor(`!document.getElementById('demoPill').hidden`, 5000, 'DEMO pill');
      const n = await page.waitFor(`document.querySelectorAll('#feed .ev').length || null`, 30000, 'demo events in the feed');
      await page.shot('demo');
      return `${n} events`;
    });

    await check('offline cache installs every app file', async () => {
      /* The service worker registers on https or localhost only. */
      const local = origin.replace('127.0.0.1', 'localhost');
      await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `try { localStorage.setItem('gm.backendUrl', JSON.stringify('${local}/__data')); } catch (e) {}`
      });
      await page.navigate(`${local}/index.html`);
      await page.waitFor(`location.hostname === 'localhost' && document.body.classList.contains('booted')`, 20000, 'localhost page booted');
      const result = await page.waitFor(`(async () => {
        const reg = await navigator.serviceWorker.ready;
        const keys = await caches.keys();
        const shell = keys.find((k) => k.endsWith('-shell'));
        if (!reg.active || !shell) return null;
        return { cache: shell, files: (await (await caches.open(shell)).keys()).length };
      })()`, 20000, 'service worker active with a shell cache');
      return `${result.files} files in ${result.cache}`;
    });

    await check('notifications go through the service worker (needed on Android) and Notify is remembered', async () => {
      const local = origin.replace('127.0.0.1', 'localhost');
      await browser.send('Browser.grantPermissions', { origin: local, permissions: ['notifications'] });
      await page.evaluate(`localStorage.removeItem('gm.notify')`);
      /* The app does not await the notification and showing it loads the icons on the page's busy
         thread, which can take many seconds on a slow runner. So watch the app's own call settle. */
      await page.evaluate(`(() => {
        const proto = ServiceWorkerRegistration.prototype;
        const show = proto.showNotification;
        proto.showNotification = function (...a) {
          const p = show.apply(this, a);
          p.then(() => { window.__notifyResult = 'shown'; }, (e) => { window.__notifyResult = 'rejected: ' + e.message; });
          return p;
        };
      })()`);
      await page.evaluate(click('#btnNotify'));
      await page.waitFor(`document.getElementById('btnNotify').textContent === 'Notify on'`, 30000, 'Notify on');
      const result = await page.waitFor(`window.__notifyResult`, 60000, 'the app to call showNotification and it to settle');
      if (result !== 'shown') throw new Error(`showNotification ${result}`);
      const shown = await page.waitFor(`navigator.serviceWorker.getRegistration().then((r) => r.getNotifications()).then((n) => n.map((x) => x.title).join('|') || null)`, 30000, 'notification listed by the service worker');
      await page.navigate(`${local}/index.html?again=1`);
      await page.waitFor(`location.search === '?again=1' && document.body.classList.contains('booted')`, 20000, 'reloaded');
      const kept = await page.evaluate(`document.getElementById('btnNotify').textContent`);
      if (kept !== 'Notify on') throw new Error(`after reload the button says ${kept}`);
      return shown;
    });

    if (page.problems.length) {
      results.push({ name: 'no page errors', ok: false, detail: page.problems.slice(0, 20).join('\n  ') });
      console.log(`FAIL no page errors:\n  ${page.problems.slice(0, 20).join('\n  ')}`);
    } else {
      console.log(`ok   no page errors (${page.notes.length} blocked external requests, as intended)`);
    }
    failed = results.some((r) => !r.ok);
  } finally {
    if (!args['keep-open']) {
      browser.conn.close();
      browser.proc.kill('SIGKILL');
      server.close();
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed`);
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exitCode = 1;
}).finally(() => {
  /* Chrome or the server can keep the event loop alive after a failure. */
  if (!args['keep-open']) setTimeout(() => process.exit(), 500).unref();
});
