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
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { findChrome, launchChrome } from './chrome.mjs';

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

/* ---------- Static server for the site and the fixture data ---------- */

const SITE = args.site ? path.resolve(args.site) : ROOT;

/* The data host can be made to drop connections ('drop') or answer with an HTTP status, and
   latest.json can be served as just written by a healthy poller (fresh). */
const dataHost = { fault: null, fresh: false };

function startServer(dataDir) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(url.pathname);
      let base = SITE;
      if (rel.startsWith('/__data/')) {
        if (dataHost.fault === 'drop') {
          req.socket.destroy();
          return;
        }
        if (dataHost.fault) {
          res.writeHead(dataHost.fault, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
          res.end('data host fault');
          return;
        }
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
      let body = await readFile(file);
      if (dataHost.fresh && base === dataDir && rel === '/latest.json') {
        body = JSON.stringify({ ...JSON.parse(body), generatedAt: new Date().toISOString(), health: {} });
      }
      res.end(body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/* ---------- Minimal DevTools protocol client ---------- */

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

/* ---------- The 3D office ---------- */

/* Signed out, the office only ever asks Supabase for a session. With ?board= it is signed in to a
   made-up board, and the page can be told of a row change (__change) or a sign-out (__auth). */
const BOARD = [
  { collection: 'meta', id: 'stats', data: { fixes: { merged: 2, total: 3, commit: 'abc1234' }, tests: '12/12' } },
  { collection: 'meta', id: 'runstats', data: { backlog: [{ run: 'night-1', missed: 1 }] } },
  { collection: 'meta', id: 'meeting-1', data: { title: 'Stub picks', at: '2026-12-01T00:00:00Z',
    turns: ['al1', 'al2', 'db1', 'sc1', 'pf1', 'ld1', 'of1', 'mg1'].map((agent) => ({ agent, kind: 'present', text: 'Here.' })) } }
];
/* Stands in for office/vendor/supabase-js-*.js, a classic script that sets globalThis.supabase.
   Like the server, it never returns more than 1000 rows. ?board=big holds more than that, oldest
   log lines first and the agents after them. */
const SUPABASE_STUB = `globalThis.supabase = { createClient: () => {
  const signedIn = location.search.startsWith('?board');
  const channel = { on: (_e, _f, fn) => { globalThis.__change = fn; return channel; }, subscribe: (fn) => fn('SUBSCRIBED'), unsubscribe() {} };
  const small = ${JSON.stringify(BOARD)};
  const big = async () => {
    const { cast } = await (await fetch('roster.json')).json();
    const when = (n) => new Date(Date.now() - n * 60000).toISOString();
    const log = Array.from({ length: 1200 }, (_, i) => ({ collection: 'log', id: 'line-' + i, updated_at: when(1200 - i), data: { at: when(1200 - i), text: 'Line ' + i } }));
    const rest = cast.map((a) => ({ collection: 'agents', id: a.id, data: { status: 'working', doing: 'Job of ' + a.id, updatedAt: when(0) } }));
    rest.push({ collection: 'meta', id: 'phase', data: { text: 'Big board' } });
    return [...log, ...rest.map((r) => ({ ...r, updated_at: when(5000) }))];
  };
  const query = (tests, by, most) => ({
    eq: (k, v) => query([...tests, (r) => r[k] === v], by, most),
    neq: (k, v) => query([...tests, (r) => r[k] !== v], by, most),
    order: (k, { ascending = true } = {}) => query(tests, (a, b) => String(a[k]).localeCompare(String(b[k])) * (ascending ? 1 : -1), most),
    limit: (n) => query(tests, by, Math.min(n, most)),
    then: (done, fail) => (location.search === '?board=big' ? big() : Promise.resolve(small)).then((all) => {
      const rows = all.filter((r) => tests.every((t) => t(r)));
      if (by) rows.sort(by);
      return { data: rows.slice(0, most), error: null };
    }).then(done, fail)
  });
  return {
    auth: { getSession: async () => ({ data: { session: signedIn ? {} : null } }), onAuthStateChange: (fn) => { globalThis.__auth = fn; } },
    from: () => ({ select: () => query([], null, 1000) }),
    channel: () => channel
  };
} };`;

/* `roster` replaces what roster.json answers: { status, body }. Every script the office runs is its
   own file now, so any request to the old CDN is recorded (and fails). */
async function openOffice(browser, roster, cdn) {
  const page = await openPage(browser);
  browser.listeners.add(async (msg) => {
    if (msg.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = msg.params;
    if (request.url.includes('cdn.jsdelivr.net')) {
      cdn.push(request.url);
      return void page.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    }
    let status = 200;
    let type = 'text/javascript';
    let body;
    if (request.url.endsWith('/office/roster.json')) {
      if (!roster.answer) return void page.send('Fetch.continueRequest', { requestId }).catch(() => {});
      ({ status, body } = roster.answer);
      type = 'application/json';
    } else if (request.url.includes('/office/vendor/supabase-js-')) body = SUPABASE_STUB;
    if (body === undefined) return void page.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
    page.send('Fetch.fulfillRequest', {
      requestId, responseCode: status, body: Buffer.from(body).toString('base64'),
      responseHeaders: [{ name: 'content-type', value: type }, { name: 'access-control-allow-origin', value: '*' }]
    }).catch(() => {});
  });
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*cdn.jsdelivr.net*' }, { urlPattern: '*/office/vendor/supabase-js-*' }, { urlPattern: '*/office/roster.json' }] });
  return page;
}

async function officeChecks(browser, origin, problems) {
  const file = JSON.parse(await readFile(path.join(SITE, 'office', 'roster.json'), 'utf8'));
  /* The public build log the page shows signed out. Its commit subjects are anyone's words, so they are
     cut out of any text a check searches for words the page itself must not use. */
  const log = JSON.parse(await readFile(path.join(SITE, 'office', 'public.json'), 'utf8'));
  const own = (t) => log.ships.reduce((a, s) => a.split(s.subject).join(''), String(t));
  const answer = {};
  const cdn = [];
  const page = await openOffice(browser, answer, cdn);
  const boot = async (tag) => {
    await page.navigate(`${origin}/office/index.html?${tag}`);
    await page.waitFor(`location.search === '?${tag}' && !!window.__campus && !document.getElementById('load')`, 90000, 'office booted');
    /* Signed out, the public build log is read after boot; checks start once it is on the page. */
    if (!tag.startsWith('board')) await page.waitFor(`document.body.classList.contains('public')`, 10000, 'public view');
  };
  const names = `[...document.querySelectorAll('#labels .tag b')].map((e) => e.textContent)`;

  await check('office: the cast on the page is the one in roster.json', async () => {
    const changed = structuredClone(file);
    changed.cast[0].name = 'Renamed Person';
    answer.answer = { status: 200, body: JSON.stringify(changed) };
    await boot('roster=changed');
    const got = await page.evaluate(`({ source: window.__campus.rosterSource, names: ${names} })`);
    if (got.source !== 'roster.json' || got.names.join() !== changed.cast.map((a) => a.name).join()) throw new Error(JSON.stringify(got));
    return `${got.names.length} people`;
  });

  await check('office: a missing roster.json falls back to the built-in cast', async () => {
    answer.answer = { status: 404, body: 'not found' };
    await boot('roster=missing');
    const got = await page.evaluate(`({ source: window.__campus.rosterSource, names: ${names} })`);
    /* The 404 itself is the point of this check. */
    for (let i = page.problems.length - 1; i >= 0; i--) if (/roster\.json/.test(page.problems[i])) page.problems.splice(i, 1);
    if (got.source !== 'built-in' || got.names.join() !== file.cast.map((a) => a.name).join()) throw new Error(JSON.stringify(got));
    return null;
  });

  await check('office: every desk, seat and spot can be walked to without crossing a wall', async () => {
    answer.answer = null;
    await boot('roster=file');
    const got = await page.evaluate(`import('./campus.js').then(({ campusSpots }) => {
      const { nav, plan, seats, POIS, roster } = window.__campus;
      const walls = plan.sites.flatMap((s) => [...s.walls, ...s.lowWalls].flatMap((w) => w.segments));
      const hits = (a, b) => walls.some((r) => { for (let s = 0; s <= 100; s++) { const x = a[0] + (b[0] - a[0]) * s / 100; const z = a[1] + (b[1] - a[1]) * s / 100;
        if (Math.abs(x - r.x) < r.w / 2 && Math.abs(z - r.z) < r.d / 2) return true; } return false; });
      const goals = [];
      for (const a of roster.cast) for (const kind of ['desk', 'table']) {
        const s = seats[a.id]?.[kind];
        if (!s) { goals.push([a.id + ' has no ' + kind, null]); continue; }
        goals.push([a.id + ' ' + kind, s.out ? [s.out.x, s.out.z] : [s.x - Math.sin(s.rot) * 0.75, s.z - Math.cos(s.rot) * 0.75]]);
      }
      for (const p of POIS) if (p.act !== 'sit') goals.push([p.id, [p.x, p.z]]); else goals.push([p.id, [p.x + Math.sin(p.rot), p.z + Math.cos(p.rot)]]);
      const spots = campusSpots(plan);
      for (const s of spots) goals.push([s.id, nav.walkable(s.approach.x, s.approach.z) ? [s.approach.x, s.approach.z] : null]);
      /* In front of an office desk. */
      const from = [-6, 1];
      const bad = goals.filter(([, to]) => {
        if (!to || !nav.reachable(from, to)) return true;
        const pts = [from, ...nav.findPath(from, to)];
        /* The last hop onto a blocked spot is a step, not a walk through anything. */
        return pts.some((q, k) => k && hits(pts[k - 1], q));
      }).map(([name]) => name);
      return { goals: goals.length, spots: spots.length, bad, sites: plan.sites.map((s) => s.id) };
    })`);
    if (got.bad.length) throw new Error(got.bad.join(', '));
    await new Promise((r) => setTimeout(r, 1500));
    await page.shot('office-campus');
    await page.evaluate(`window.__campus.setView('b-hq')`);
    await new Promise((r) => setTimeout(r, 2500));
    await page.shot('office-hq');
    return `${got.goals} goals, ${got.spots} of them town spots, in ${got.sites.join(', ')}`;
  });

  await check('office: signed out, it shows the public build log, with a sign-in button and no card over it', async () => {
    answer.answer = null;
    const inCast = (id) => file.cast.some((a) => a.id === id);
    const acted = log.ships.filter((s) => inCast(s.builtBy)).slice(0, 4);
    const ship = acted[0];
    const look = async (width, height, name) => {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 800 });
      await boot(`public=${width}`);
      await page.waitFor(`document.body.classList.contains('public') && document.getElementById('phase').textContent === 'Recent work on main'`, 10000, 'public view');
      const seen = await page.evaluate(`(() => {
        const shown = (id) => { const e = document.getElementById(id); return !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden'; };
        return { login: shown('login'), owner: shown('ownerBtn'), badge: document.getElementById('sample').innerText, live: document.getElementById('liveText').textContent,
          text: document.body.innerText, sign: window.__town.sign() };
      })()`);
      if (seen.login || !seen.owner) throw new Error(`${width}: sign-in card ${seen.login}, button ${seen.owner}`);
      if (!/recent public work/.test(seen.badge) || /Offline|Sample/i.test(own(`${seen.live} ${seen.badge} ${seen.sign.join('|')}`))) throw new Error(`${width}: ${seen.live} / ${seen.badge} / ${seen.sign}`);
      /* What only the private board has: findings, the ledger, breach checks, and the old made-up numbers. */
      if (/Findings|Ledger|Breach|80\/80|Busy now/.test(own(seen.text))) throw new Error(`${width}: private wording on the page`);
      await new Promise((r) => setTimeout(r, 2500));
      await page.shot(name);
    };
    await look(1440, 900, 'office-public-1440');
    await page.evaluate(`document.getElementById('ownerBtn').click()`);
    const opened = await page.evaluate(`document.getElementById('login').classList.contains('open')`);
    await page.evaluate(`document.getElementById('loginClose').click()`);
    const closed = !(await page.evaluate(`document.getElementById('login').classList.contains('open')`));
    if (!opened || !closed) throw new Error(`Owner sign-in opened ${opened}, closed ${closed}`);
    /* With no credited commit there is nothing to link or act out: the panel says so. */
    if (!ship) {
      await page.evaluate(`window.__people['${file.cast[0].id}'].tag.click()`);
      await page.waitFor(`document.getElementById('panelBody').innerText.includes('No commit among the last')`, 5000, 'the no-credit line');
      await page.send('Emulation.clearDeviceMetricsOverride');
      if (cdn.length) throw new Error(`requests to the CDN: ${cdn.join(', ')}`);
      return 'no credited commit in public.json';
    }
    /* Tapping an agent shows what they shipped and who reviewed it, linked to GitHub. */
    await page.evaluate(`window.__people['${ship.builtBy}'].tag.click()`);
    const panel = await page.waitFor(`(() => { const a = document.querySelector('#panelBody a[href$="/commit/${ship.sha}"]'); return a && { href: a.href, text: document.getElementById('panelBody').innerText }; })()`, 5000, 'a commit link in the panel');
    if (panel.href !== `https://github.com/${log.repo}/commit/${ship.sha}` || !panel.text.includes(ship.subject)) throw new Error(JSON.stringify(panel));
    if (ship.reviewedBy.length && !panel.text.includes('reviewed by')) throw new Error(`no reviewer: ${panel.text}`);
    await page.shot('office-public-1440-agent');
    await page.evaluate(`document.getElementById('close').click()`);
    /* The replay acts out the newest credited ships from public.json. */
    const turns = await page.evaluate(`(() => {
      document.getElementById('meetPlay').click();
      const lines = [];
      /* Past the last turn the replay ends and Replay shows again. */
      for (let i = 0; i < 40; i++) {
        document.getElementById('meetNext').click();
        if (!document.getElementById('meetPlay').hidden) break;
        lines.push(document.getElementById('meetLine').textContent);
      }
      document.getElementById('meetStop').click();
      return lines;
    })()`);
    if (!turns.some((t) => t.includes('Presents') && t.includes(ship.sha)) || (acted.some((s) => s.reviewedBy.some(inCast)) && !turns.some((t) => t.includes('Reviews')))) throw new Error(JSON.stringify(turns));
    await look(390, 844, 'office-public-390');
    await page.evaluate(`window.__people['${ship.builtBy}'].tag.click()`);
    await page.waitFor(`!!document.querySelector('#panelBody a[href$="/commit/${ship.sha}"]')`, 5000, 'commit link on a phone');
    await new Promise((r) => setTimeout(r, 1500));
    await page.shot('office-public-390-agent');
    await page.send('Emulation.clearDeviceMetricsOverride');
    if (cdn.length) throw new Error(`requests to the CDN: ${cdn.join(', ')}`);
    return `${turns.length} replay turns, ${ship.sha} linked`;
  });

  await check('office: idle agents live in the town and come straight back to their desks', async () => {
    answer.answer = null;
    await boot('town=life');
    /* Each block is one synchronous run, so the page's own timers cannot re-apply the sample in between. */
    const got = await page.evaluate(`(() => {
      const people = Object.values(window.__people);
      const { spots, life } = window.__town;
      const now = new Date().toISOString();
      const time = (mode) => { for (let i = 0; i < 4 && document.getElementById('timeBtn').textContent !== 'Time: ' + mode; i++) document.getElementById('timeBtn').click(); };
      let clock = performance.now();
      const bad = new Set();
      const on = (p, s) => Math.hypot(p.root.position.x - s.x, p.root.position.z - s.z) < 0.05;
      const sim = (seconds) => {
        for (let t = 0; t < seconds * 20; t++) {
          clock += 50;
          for (const p of people) p.update(0.05, clock);
          if (t % 10) continue;
          const held = people.filter((p) => p.spot);
          if (new Set(held.map((p) => p.spot.id)).size !== held.length) bad.add('two agents on one spot');
          for (const p of held) if (!on(p, p.spot)) bad.add(p.agent.id + ' is off its spot');
          for (const p of people) if (p.status !== 'waiting' && p.spot) bad.add(p.agent.id + ' is in town while busy');
        }
      };
      const atDesk = (p) => p.seated && on(p, p.seatFor('desk'));
      time('day');
      const firstLoad = people.filter((p) => p.spot).map((p) => p.status);
      for (const p of people) p.apply({ status: 'waiting', updatedAt: now });
      const visited = new Set();
      for (let i = 0; i < 40; i++) { sim(10); for (const p of people) if (p.spot) visited.add(p.spot.type); }
      /* Pull back someone sitting in the park, and someone still on the way out. */
      const idle = people.filter((p) => !p.agent.roams);
      for (let i = 0; i < 600 && !idle.some((p) => p.spot && p.spot.building === 'park'); i++) sim(1);
      const seatedOne = idle.find((p) => p.spot && p.spot.building === 'park');
      for (let i = 0; i < 600 && !idle.some((p) => p !== seatedOne && p.path.length && p.away && p.root.position.z > 20); i++) sim(1);
      const walker = idle.find((p) => p !== seatedOne && p.path.length && p.away && p.root.position.z > 20);
      const pulled = [seatedOne, walker].filter(Boolean);
      const held = pulled.map((p) => p.reserved);
      for (const p of pulled) p.apply({ status: 'working', doing: 'Back to work', updatedAt: now });
      const freed = held.every((s) => !s || !s.taken || !pulled.some((p) => p.agent.id === s.taken));
      sim(1);
      const paces = pulled.map((p) => p.pace);
      let seconds = 1;
      while (seconds < 60 && !pulled.every(atDesk)) { sim(1); seconds++; }
      const back = pulled.filter(atDesk).length;
      time('night');
      for (const p of idle) p.apply({ status: 'waiting', updatedAt: now });
      sim(60);
      const astray = idle.filter((p) => !(p.spot && p.spot === life.homeOf(p.agent.id) && p.sleeping)).map((p) => p.agent.id);
      const labels = idle.map((p) => p.activity).filter((a) => a !== 'asleep');
      /* A meeting still takes everyone to the table, from bed too. */
      for (const p of people) p.apply({ status: 'debating', updatedAt: now });
      sim(90);
      const away = people.filter((p) => !(p.seated && on(p, p.seatFor('table')))).map((p) => p.agent.id);
      const left = spots.filter((s) => s.taken).map((s) => s.id);
      time('auto');
      return { firstLoad, visited: [...visited], pulled: pulled.length, freed, paces, back, seconds, astray, labels, away, left, bad: [...bad] };
    })()`);
    if (!got.firstLoad.length || got.firstLoad.some((s) => s !== 'waiting')) got.bad.push('first load did not place the idle agents');
    if (!['seat', 'chair', 'bench', 'stand'].every((t) => got.visited.includes(t))) got.bad.push(`visited ${got.visited}`);
    if (got.pulled !== 2 || got.back !== 2 || !got.freed || got.paces.some((v) => v !== 4)) got.bad.push(`pull back: ${JSON.stringify(got)}`);
    if (got.astray.length || got.labels.length) got.bad.push(`not at home: ${got.astray} ${got.labels}`);
    if (got.away.length || got.left.length) got.bad.push(`meeting: ${got.away} ${got.left}`);
    if (got.bad.length) throw new Error(got.bad.join('; '));
    return `${got.firstLoad.length} placed at load, visited ${got.visited.join('/')}, 2 back at their desks in ${got.seconds} s`;
  });

  /* Runs the page's people forward in one go: its own timers cannot cut in. */
  const SIM = `const people = Object.values(window.__people); window.__clock ||= performance.now();
    const sim = (seconds) => { for (let t = 0; t < seconds * 20; t++) { window.__clock += 50; for (const p of people) p.update(0.05, window.__clock); } };
    const idle = people.filter((p) => !p.agent.roams);
    const time = (mode) => { for (let i = 0; i < 4 && document.getElementById('timeBtn').textContent !== 'Time: ' + mode; i++) document.getElementById('timeBtn').click(); };`;

  await check('office: Nod and Cheer leave a sleeper in bed', async () => {
    await boot('town=nod');
    const got = await page.evaluate(`(() => { ${SIM}
      time('night');
      for (const p of people) p.apply({ status: 'waiting', updatedAt: new Date().toISOString() });
      sim(60);
      const p = idle.find((q) => q.spot?.type === 'bed');
      p.tag.click();
      const clips = ['yes', 'jump'].map((act) => { document.querySelector('#panelBody [data-act=' + act + ']').click(); sim(8); return p.current.getClip().name; });
      time('auto');
      return { clips, sleeping: p.sleeping, lying: p.model.rotation.x < -1 };
    })()`);
    /* Lying down, the standing emotes are not played at all: they stay asleep. */
    if (!got.sleeping || !got.lying || got.clips.some((c) => c !== 'idle')) throw new Error(JSON.stringify(got));
    return null;
  });

  await check('office: at night agents lie asleep in their beds, and in the morning sit up before they walk', async () => {
    await boot('town=sleep');
    /* Bed frame (campus.js BED): mattress top 0.51, headboard face 1.58 behind the spot, foot end 0.245 ahead of it. */
    const BED = `const local = (s, x, z) => { const dx = x - s.x; const dz = z - s.z; return [dx * Math.cos(s.rot) - dz * Math.sin(s.rot), dx * Math.sin(s.rot) + dz * Math.cos(s.rot)]; };
      const bone = (p, n) => { let b = null; p.model.traverse((o) => { if (o.isBone && o.name === n) b = o; }); return b.getWorldPosition(new THREE.Vector3()); };
      const rise = (p) => { const f = bone(p, 'root'); const h = bone(p, 'head'); return Math.asin(Math.abs(h.y - f.y) / h.distanceTo(f)) * 180 / Math.PI; };
      const zz = (p) => p.root.children.some((o) => o.isSprite && o.visible);`;
    const night = await page.evaluate(`import('three').then((THREE) => { ${SIM} ${BED}
      time('night');
      for (const p of people) p.apply({ status: 'waiting', updatedAt: new Date().toISOString() });
      sim(60);
      const bad = [];
      const sleepers = idle.filter((p) => p.spot?.type === 'bed');
      if (sleepers.length !== idle.length) bad.push((idle.length - sleepers.length) + ' not in bed');
      for (const p of sleepers) {
        const s = p.spot;
        const id = p.agent.id;
        p.root.updateMatrixWorld(true);
        const tilt = rise(p);
        if (tilt > 25) bad.push(id + ' body ' + tilt.toFixed(0) + ' deg from the floor');
        const parts = {};
        p.model.traverse((o) => { if (o.isSkinnedMesh) parts[o.name.includes('head') ? 'head' : 'body'] = new THREE.Box3().setFromObject(o, true); });
        for (const [name, b] of Object.entries(parts)) {
          const corners = [[b.min.x, b.min.z], [b.max.x, b.max.z]].map(([x, z]) => local(s, x, z));
          const across = corners.map((c) => c[0]);
          const ahead = corners.map((c) => c[1]);
          /* Some heads of hair are a little wider than the bed. */
          const side = name === 'head' ? 0.62 : 0.55;
          if (Math.min(...across) < -side || Math.max(...across) > side) bad.push(id + ' ' + name + ' over the side ' + across.map((v) => v.toFixed(2)));
          if (Math.min(...ahead) < -1.59 || Math.max(...ahead) > 0.3) bad.push(id + ' ' + name + ' past the bed ends ' + ahead.map((v) => v.toFixed(2)));
          if (b.min.y < (name === 'head' ? 0.5 : 0.47)) bad.push(id + ' ' + name + ' sinks to ' + b.min.y.toFixed(2));
        }
        const c = parts.head.getCenter(new THREE.Vector3());
        const [ax, az] = local(s, c.x, c.z);
        if (Math.abs(ax) > 0.25 || az > -0.9 || az < -1.58 || c.y < 0.62) bad.push(id + ' head at ' + [ax, c.y, az].map((v) => v.toFixed(2)));
        if (p.current.getClip().name !== 'idle' || p.path.length) bad.push(id + ' plays ' + p.current.getClip().name);
        if (p.activity !== 'asleep' || !zz(p)) bad.push(id + ' label ' + p.activity + ', Zz ' + zz(p));
      }
      const p = sleepers[0];
      const site = window.__campus.plan.sites.find((b) => b.id === p.spot.building);
      const chest = new THREE.Vector3(0, 0.9, -0.8).applyMatrix4(p.root.matrixWorld).toArray();
      return { bad, count: sleepers.length, id: p.agent.id, name: p.agent.name, at: site.at, chest };
    })`);
    if (night.bad.length) throw new Error(night.bad.join('; '));
    /* A mouse click on the sleeper's chest, by the head end, opens their panel. */
    await page.evaluate(`window.__view([${night.chest}], 7, 0.85, 0)`);
    await new Promise((r) => setTimeout(r, 1200));
    const at = await page.evaluate(`import('three').then((THREE) => {
      const p = window.__people['${night.id}'];
      const { camera, renderer } = window.__campus;
      const v = new THREE.Vector3(0, 0.9, -0.8).applyMatrix4(p.root.matrixWorld).project(camera);
      const r = renderer.domElement.getBoundingClientRect();
      const x = r.left + (v.x + 1) / 2 * r.width;
      const y = r.top + (1 - v.y) / 2 * r.height;
      return { x, y, on: document.elementFromPoint(x, y)?.tagName };
    })`);
    if (at.on !== 'CANVAS') throw new Error(`the sleeper is under ${at.on}, not in the open`);
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
    const clicked = await page.waitFor(`document.querySelector('#panelBody h2')?.textContent`, 3000, 'a panel');
    if (clicked !== night.name) throw new Error(`clicking ${night.name} in bed opened ${clicked}`);
    await page.evaluate(`document.getElementById('close').click()`);
    /* The north row of the home, from the aisle. */
    const row = `window.__view([${night.at[0] + 0.8}, 0.6, ${night.at[1] - 3}], 8, 0.8, 0.5)`;
    await page.evaluate(row);
    await new Promise((r) => setTimeout(r, 2000));
    await page.shot('office-sleep-night');
    const day = await page.evaluate(`import('three').then((THREE) => { ${SIM} ${BED}
      const sleepers = idle.filter((p) => p.spot?.type === 'bed');
      const beds = new Map(sleepers.map((p) => [p, p.spot]));
      time('day');
      const bad = [];
      const up = new Map();
      for (let t = 0; t < 400; t++) {
        sim(0.05);
        for (const p of sleepers) {
          if (p.bed && p.path.length) bad.push(p.agent.id + ' walks while in bed');
          if (p.bed || up.has(p)) continue;
          /* Out of bed: standing in the aisle, after sitting up. */
          const [ax, az] = local(beds.get(p), p.root.position.x, p.root.position.z);
          up.set(p, t);
          if (az < 0.5 && Math.abs(ax) < 0.6) bad.push(p.agent.id + ' stands up inside the bed ' + [ax, az].map((v) => v.toFixed(2)));
          if (t < 16) bad.push(p.agent.id + ' out of bed ' + (t * 0.05).toFixed(2) + ' s after dawn');
        }
      }
      for (const p of sleepers) {
        if (!up.has(p)) bad.push(p.agent.id + ' never got up');
        if (p.bed || p.sleeping || p.model.rotation.x || zz(p) || rise(p) < 70) bad.push(p.agent.id + ' not upright: ' + rise(p).toFixed(0));
      }
      return { bad, n: sleepers.length };
    })`);
    if (day.bad.length) throw new Error(day.bad.join('; '));
    await page.evaluate(row);
    await new Promise((r) => setTimeout(r, 2000));
    await page.shot('office-sleep-day');
    await page.evaluate(`(() => { ${SIM} time('auto'); })()`);
    return `${night.count} asleep, ${night.name} clicked in bed, ${day.n} up and out by day`;
  });

  await check('office: a chat from town leaves office walks at their old speed', async () => {
    await boot('town=chat');
    const got = await page.evaluate(`(() => { ${SIM}
      time('day');
      for (const p of people) p.apply({ status: 'waiting', updatedAt: new Date().toISOString() });
      const [p, mate] = idle;
      for (const q of [p, mate]) { if (q.reserved) q.reserved.taken = null; q.reserved = null; q.standUp(); q.queue = []; q.path = []; q.waitUntil = 0; q.idleUntil = 1e12; }
      mate.root.position.set(-11, 0, 1);
      /* Signed out, everyone is idle and in town, so every bench can be held: then borrow one. */
      const benches = window.__town.spots.filter((s) => s.type === 'bench');
      const spot = benches.find((s) => !s.taken) || benches[0];
      spot.taken = null;
      p.settle(spot);
      p.startChat(mate, window.__clock);
      sim(1);
      const there = p.pace;
      /* Only as far as the chat: left longer, it would go back to town. */
      for (let i = 0; i < 400 && p.path.length; i++) sim(0.1);
      p.queue = [{ type: 'walk', to: { x: 12, z: -1 } }];
      p.path = []; p.waitUntil = 0; p.chat = mate.chat = null;
      sim(0.1);
      const got = { there, after: p.pace, walking: p.path.length };
      time('auto');
      return got;
    })()`);
    if (got.there !== 4 || got.after !== 1.7 || !got.walking) throw new Error(JSON.stringify(got));
    return null;
  });

  await check('office: the town sign follows the board, survives a bad row and forgets it on sign-out', async () => {
    await boot('board=sign');
    const read = `({ live: document.getElementById('liveText').textContent, sample: !document.getElementById('sample').hidden, sign: window.__town.sign() })`;
    await page.waitFor(`document.getElementById('liveText').textContent === 'Live'`, 10000, 'signed in and live').catch(async () => {
      throw new Error(JSON.stringify(await page.evaluate(read)));
    });
    const first = await page.evaluate(read);
    await page.evaluate(`window.__change({ eventType: 'UPDATE', new: { collection: 'meta', id: 'runstats', data: { backlog: [{ run: 'night-2', missed: ['warnings'] }] } } })`);
    const second = await page.evaluate(read);
    await page.evaluate(`window.__auth('SIGNED_OUT')`);
    await page.waitFor(`!document.getElementById('sample').hidden`, 5000, 'signed out');
    const out = await page.evaluate(read);
    const want = [`Busy now: 0 of ${file.cast.length}`,'Fixes merged: 2/3 at abc1234', 'Tests: 12/12', 'Warnings goal: no data', 'Last meeting: Stub picks'];
    if (first.sample || first.sign.join('|') !== want.join('|')) throw new Error(`first: ${JSON.stringify(first)}`);
    if (second.sign[3] !== 'Warnings goal: missed (night-2)') throw new Error(`update: ${JSON.stringify(second)}`);
    if (out.sign[0] !== 'Recent public work' || /abc1234|Stub|night-2|12\/12/.test(own(out.sign.join('|')))) throw new Error(`signed out: ${JSON.stringify(out)}`);
    return null;
  });

  await check('office: a board past the 1000-row read cap still shows every agent and the newest log lines', async () => {
    await boot('board=big');
    await page.waitFor(`document.getElementById('liveText').textContent === 'Live'`, 10000, 'signed in and live');
    const read = `(() => ({ missing: window.__campus.roster.cast.map((a) => a.id).filter((id) => window.__people[id].doing !== 'Job of ' + id),
      phase: document.getElementById('phase').textContent, newest: document.querySelector('#feed li span')?.firstChild.textContent }))()`;
    const got = await page.evaluate(read);
    if (got.missing.length || got.phase !== 'Big board' || got.newest !== 'Line 1199') throw new Error(JSON.stringify(got));
    const [id] = file.cast.map((a) => a.id);
    await page.evaluate(`(() => { const at = new Date().toISOString();
      window.__change({ eventType: 'INSERT', new: { collection: 'log', id: 'live', data: { at, text: 'Just now' } } });
      window.__change({ eventType: 'UPDATE', new: { collection: 'agents', id: '${id}', data: { status: 'working', doing: 'New job', updatedAt: at } } }); })()`);
    const after = await page.evaluate(`({ newest: document.querySelector('#feed li span').firstChild.textContent, doing: window.__people['${id}'].doing })`);
    if (after.newest !== 'Just now' || after.doing !== 'New job') throw new Error(`realtime: ${JSON.stringify(after)}`);
    return `all ${file.cast.length} agents beside 1200 log lines`;
  });

  await check('office: a replay brings the agents out in town to the table and lets them go again', async () => {
    await boot('board=replay');
    await page.waitFor(`document.getElementById('liveText').textContent === 'Live'`, 10000, 'signed in and live');
    const got = await page.evaluate(`(() => { ${SIM}
      time('day');
      const ids = ['al1', 'al2', 'db1', 'sc1', 'pf1', 'ld1', 'of1', 'mg1'];
      const seated = (p) => p.seated && Math.hypot(p.root.position.x - p.seatFor('table').x, p.root.position.z - p.seatFor('table').z) < 0.05;
      sim(30);
      const out = ids.filter((id) => window.__people[id].spot).length;
      document.getElementById('meetPlay').click();
      sim(35);
      const missing = ids.filter((id) => !seated(window.__people[id]));
      document.getElementById('meetStop').click();
      sim(60);
      const stayed = ids.filter((id) => seated(window.__people[id]));
      time('auto');
      return { out, missing, stayed };
    })()`);
    if (!got.out || got.missing.length || got.stayed.length) throw new Error(JSON.stringify(got));
    return `${got.out} of 8 speakers were out in town`;
  });

  await check('office: a full roster of 22 all have their own desk and place at the table', async () => {
    const full = structuredClone(file);
    for (let n = 0; full.cast.length < 22; n++) {
      const team = Object.keys(full.teams)[n % Object.keys(full.teams).length];
      full.cast.push({ id: `new${n}`, name: `Hire ${n}`, role: 'Hire', team, body: 'mini_male_a', head: 'mini_male_b', building: full.teams[team].building });
    }
    answer.answer = { status: 200, body: JSON.stringify(full) };
    await boot('roster=full');
    const got = await page.evaluate(`(() => {
      const { nav, seats, roster } = window.__campus;
      return ['desk', 'table'].map((kind) => {
        const all = roster.cast.map((a) => seats[a.id]?.[kind]).filter(Boolean);
        return { kind, seats: new Set(all.map((s) => s.x.toFixed(2) + ',' + s.z.toFixed(2))).size,
          stuck: all.filter((s) => !nav.reachable([0, 1], s.out ? [s.out.x, s.out.z] : [s.x - Math.sin(s.rot) * 0.75, s.z - Math.cos(s.rot) * 0.75])).length };
      });
    })()`);
    if (got.some((k) => k.seats !== 22 || k.stuck)) throw new Error(JSON.stringify(got));
    /* By day from town and by night from bed (the night runs meet at 02:17 IST), whatever the runner's clock.
       The page's clock stands still here: everything must run on the frames alone. */
    const beds = [];
    for (const mode of ['day', 'night']) {
      const away = await page.evaluate(`(() => {
        const people = Object.values(window.__people);
        const run = (n) => { for (const p of people) for (let i = 0; i < n; i++) p.update(0.05, performance.now()); };
        for (let i = 0; i < 4 && document.getElementById('timeBtn').textContent !== 'Time: ${mode}'; i++) document.getElementById('timeBtn').click();
        for (const p of people) p.apply({ status: 'waiting', updatedAt: new Date().toISOString() });
        run(1200);
        window.__inBed = people.filter((p) => p.sleeping).length;
        for (const p of people) p.apply({ status: 'debating', updatedAt: new Date().toISOString() });
        run(2000);
        return people.filter((p) => !p.seated || Math.hypot(p.root.position.x - p.seatFor('table').x, p.root.position.z - p.seatFor('table').z) > 0.05).map((p) => p.agent.name);
      })()`);
      beds.push(await page.evaluate('window.__inBed'));
      if (away.length) throw new Error(`${mode}: not at the table: ${away.join(', ')}`);
    }
    if (beds[0] || !beds[1]) throw new Error(`asleep before the meeting: ${beds[0]} by day, ${beds[1]} by night`);
    await page.evaluate(`(() => { for (let i = 0; i < 4 && document.getElementById('timeBtn').textContent !== 'Time: auto'; i++) document.getElementById('timeBtn').click(); })()`);
    await page.evaluate(`window.__campus.setView('table')`);
    await new Promise((r) => setTimeout(r, 2500));
    await page.shot('office-table-full');
    return `${beds[1]} of 22 got up from bed for a night meeting`;
  });
  /* A phone held upright, with the render call watched so a check can ask the camera what it sees. */
  const phone = async (width, height, tag) => {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true });
    await boot(tag);
    await page.evaluate(`(() => { const r = window.__campus.renderer; const draw = r.render.bind(r);
      r.render = (scene, camera) => { window.__seen = { scene, camera }; draw(scene, camera); }; })()`);
  };
  const look = async (id) => {
    await page.evaluate(`window.__campus.setView('${id}')`);
    await new Promise((r) => setTimeout(r, 2500));
  };

  await check('office: on a phone the town views face south and the square shows its sign face-on', async () => {
    answer.answer = null;
    await phone(390, 844, 'phone=town');
    const turned = [];
    for (const id of ['cafe', 'library', 'homes-west', 'homes-east', 'park', 'square']) {
      await look(`b-${id}`);
      /* The azimuth about the target, read off the camera: 0 looks north, at everything that faces south. */
      const az = await page.evaluate(`(() => { const d = window.__seen.camera.getWorldDirection(window.__seen.camera.position.clone()); return Math.atan2(-d.x, -d.z); })()`);
      if (Math.abs(az) > 0.1) turned.push(`${id} ${az.toFixed(2)}`);
    }
    if (turned.length) throw new Error(`turned away: ${turned.join(', ')}`);
    const sign = await page.evaluate(`(() => { const { scene, camera } = window.__seen; const m = scene.getObjectByName('town-sign');
      const { width, height } = m.geometry.parameters;
      const at = [-1, 1].flatMap((x) => [-1, 1].map((y) => { const v = camera.position.clone().set(x * width / 2, y * height / 2, 0).applyMatrix4(m.matrixWorld).project(camera);
        return [(v.x + 1) / 2 * innerWidth, (1 - v.y) / 2 * innerHeight]; }));
      const xs = at.map((p) => p[0]); const ys = at.map((p) => p[1]);
      return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys), w: innerWidth, h: innerHeight }; })()`);
    await page.shot('office-phone-square');
    const width = sign.right - sign.left;
    if (width < 200 || sign.left < 0 || sign.right > sign.w || sign.top < 0 || sign.bottom > sign.h) throw new Error(JSON.stringify(sign));
    return `sign ${Math.round(width)} px wide`;
  });

  await check('office: name tags do not pile up on the phone overview', async () => {
    const counts = [];
    for (const [width, height] of [[390, 844], [360, 800]]) {
      await phone(width, height, `phone=${width}`);
      await look('overview');
      const got = await page.evaluate(`(() => {
        const boxes = [...document.querySelectorAll('#labels .tag, #labels .sign:not(.meeting)')].filter((e) => e.offsetParent !== null && getComputedStyle(e).display !== 'none')
          .map((e) => e.getBoundingClientRect());
        let pairs = 0;
        boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => { if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 4 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 4) pairs++; }));
        return { pairs, signs: [...document.querySelectorAll('#labels .sign:not(.meeting)')].filter((e) => e.style.display !== 'none').length };
      })()`);
      await page.shot(`office-phone-${width}`);
      /* main, with no town, had 7 overlapping pairs on both screens. */
      if (got.pairs > 7 || !got.signs) throw new Error(`${width}x${height}: ${JSON.stringify(got)}`);
      counts.push(`${got.pairs} at ${width}x${height}`);
    }
    /* The one picked out keeps its name on the overview. */
    await page.evaluate(`document.querySelector('#labels .tag').click()`);
    await look('overview');
    const shown = await page.evaluate(`[...document.querySelectorAll('#labels .tag')].filter((e) => e.style.display !== 'none').map((e) => e.classList.contains('sel'))`);
    if (String(shown) !== 'true') throw new Error(`selected agent: ${JSON.stringify(shown)}`);
    await page.send('Emulation.clearDeviceMetricsOverride');
    return `overlapping pairs ${counts.join(', ')}`;
  });
  await check('office: no script or request goes to the old CDN', async () => {
    if (cdn.length) throw new Error(cdn.join(', '));
    return null;
  });
  problems.push(...page.problems);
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
  const chromePath = await findChrome(args.chrome);
  /* Every host except the local server resolves to nothing: no external dependency. */
  const browser = await launchChrome(chromePath, path.join(tmp, 'profile'), ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost']);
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

    await check('a satellite that cannot be propagated puts no NaN on the globe', async () => {
      const bad = await page.evaluate(`(async () => {
        const [icons, sats, { data }, { appState }] = await Promise.all(['icons', 'satellites', 'state', 'app-state'].map((m) => import('./src/app/' + m + '.js')));
        /* No awaits from here on, so no keyframe or animation frame can interleave. */
        const [it, other] = data.satellites;
        const saved = { lat: it.lat, lng: it.lng, ref: appState.selectedRef, propagate: satellite.propagate };
        const attr = () => icons.layerObjects.satellites.geometry.getAttribute('position');
        const bad = [];
        try {
          for (const [name, lat, lng] of [['NaN lat', NaN, 0], ['NaN lng', 0, NaN], ['missing', undefined, undefined], ['text', 'x', 'x']]) {
            Object.assign(it, { lat, lng });
            icons.updateLayer('satellites');
            const a = attr().array;
            if (a.length !== data.satellites.length * 3) bad.push(name + ': slot count changed');
            if (!a.every(Number.isFinite)) bad.push(name + ': NaN after a layer refresh');
            if (!a.slice(3, 6).some((x) => x !== 0)) bad.push(name + ': ' + other.name + ' was not placed');
          }
          appState.selectedRef = { key: 'satellites', id: it.id };
          satellite.propagate = () => ({ position: { x: NaN, y: NaN, z: NaN } });
          const before = attr().version;
          sats.updateSatPositions();
          if (attr().version === before) bad.push('selected: positions were not updated');
          if (!attr().array.every(Number.isFinite)) bad.push('selected: NaN after a frame');
        } finally {
          satellite.propagate = saved.propagate;
          appState.selectedRef = saved.ref;
          Object.assign(it, { lat: saved.lat, lng: saved.lng });
          icons.updateLayer('satellites');
        }
        return bad.join('; ');
      })()`);
      if (bad) throw new Error(bad);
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
      /* The hero line names the next pass and where to look, in words, or says there is none. */
      const hero = await page.waitFor(`(() => { const t = ${text('#skyHeroLead')}; return /^(.+ in (\\d+ h )?\\d+ (min|s)( \\d+ s)?, look [a-z-]+ \\([NESW]{1,3}\\)|Now: .+, look [NESW]{1,3} \\([a-z-]+\\), \\d+° up|No (bright )?naked-eye passes in the next 36 h)$/.test(t) ? t : null; })()`, 10000, 'hero line');
      await page.shot('sky');
      return `${status}; ${hero}`;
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
            /* Headers arrive, then the download stops part way. */
            if (mode === 'stall') return Promise.resolve(new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"generatedAt":')); } })));
            const age = mode === 'old' ? 3 * 3600 * 1000 : 0;
            const health = mode === 'partial' ? { sachet: { ok: false } } : mode === 'nonhazard' ? { fires: { ok: false }, news: { ok: false } } : {};
            /* A warning over the spot that ran out an hour ago, in a feed written before that. */
            const active = mode === 'expired' ? [{ key: 'sachet:old', origin: 'official', severity: 'high', title: 'Expired heat warning',
              lat: 11, lng: 78, expires: new Date(Date.now() - 3600 * 1000).toISOString() }] : [];
            return Promise.resolve(new Response(JSON.stringify({ generatedAt: new Date(Date.now() - age).toISOString(), active, layers: {}, health })));
          };
        })();`
      });
      const settled = {
        loading: `true`,
        failed: `/error/.test(${text('[data-src=alerts]')})`,
        stall: `/error/.test(${text('[data-src=alerts]')})`,
        old: `/stale/.test(${text('[data-src=alerts]')})`,
        partial: `/stale/.test(${text('[data-src=alerts]')})`,
        quiet: `/live/.test(${text('[data-src=alerts]')})`,
        expired: `/live/.test(${text('[data-src=alerts]')})`,
        nonhazard: `/live/.test(${text('[data-src=alerts]')})`
      };
      const why = { loading: 'still loading', failed: 'HTTP 500', stall: 'timeout after 15s', old: 'last ran 3h ago', partial: 'sachet', quiet: null, expired: null, nonhazard: null };
      for (const mode of Object.keys(settled)) {
        await page.navigate(`${origin}/index.html?feed=${mode}`);
        await page.waitFor(`location.search === '?feed=${mode}' && document.body.classList.contains('booted')`, 20000, `${mode} page booted`);
        /* A stalled download has to run into the 15 s fetch limit first. */
        await page.waitFor(settled[mode], mode === 'stall' ? 45000 : 20000, `${mode} feed state`);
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
      const kept = await page.evaluate(`import('/src/app/layers.js').then((m) => {
        const at = (h) => new Date(Date.now() + h * 3600 * 1000).toISOString();
        const a = (key, expires) => ({ key, lat: 11, lng: 78, title: key, expires });
        return m.normalizeBackend({ generatedAt: at(-1.2), active: [a('sachet:gone', at(-1)), a('sachet:on', at(2)), a('sachet:open', null)], layers: {} })
          .filter((it) => it.isAlert).map((it) => it.id).join(',');
      })`);
      if (kept !== 'sachet:on,sachet:open') throw new Error(`warnings kept from a feed with one expired: ${kept}`);
      return null;
    });

    await check('the status pill counts active alerts, also ones that were there on a first visit', async () => {
      /* A first visit: nothing is stored, so warnings already active are baseline and raise no event. */
      const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          const q = new URLSearchParams(location.search);
          if (!q.has('pill')) return;
          for (const k of ['gm.ruleInit', 'gm.seen', 'gm.events']) localStorage.removeItem(k);
          if (q.has('quake')) localStorage.setItem('gm.events', JSON.stringify([{ id: 'q', severity: 'low', title: 'M4.0 far away', kind: 'Earthquakes', ruleName: 'Quake', lat: 35, lng: 140, ts: Date.now(), baseline: false, fields: [] }]));
          const real = window.fetch.bind(window);
          window.fetch = (url, opts) => {
            if (!String(url).includes('/latest.json')) return real(url, opts);
            const at = (h) => new Date(Date.now() + h * 3600 * 1000).toISOString();
            const a = (key, origin, expires) => ({ key, origin, severity: 'critical', title: key, lat: 11, lng: 78, expires, zones: ['Tamil Nadu & coast', 'Indian subcontinent'] });
            /* One warning in two zones, listed twice, counts once. */
            const active = [a('sachet:red', 'official', at(6)), a('sachet:red', 'official', at(6)), a('river:x:high', 'derived', undefined)];
            return Promise.resolve(new Response(JSON.stringify({ generatedAt: at(q.get('pill') === 'old' ? -10 : 0), active, layers: {}, health: {} })));
          };
        })();`
      });
      const pill = text('#statusText');
      const open = async (query, state) => {
        await page.navigate(`${origin}/index.html?${query}`);
        await page.waitFor(`location.search === '?${query}' && document.body.classList.contains('booted')`, 20000, `${query}: page booted`);
        await page.waitFor(`/${state}/.test(${text('[data-src=alerts]')})`, 20000, `${query}: feed ${state}`);
        /* The pill redraws every second. */
        await new Promise((r) => setTimeout(r, 1500));
        return page.evaluate(pill);
      };
      const want = (got, re, what) => { if (!re.test(got)) throw new Error(`${what}: pill reads "${got}"`); };
      /* The pill shares the phone's top bar with the search box. CI's fonts are wider than a phone's or
         most laptops', so the fit is measured in a wide one, also with two-digit counts. */
      const fits = async (what, short) => {
        await page.evaluate(`document.getElementById('statusPill').style.fontFamily = '"DejaVu Sans", sans-serif'`);
        for (const [width, height] of [[390, 844], [360, 800]]) {
          await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true });
          await new Promise((r) => setTimeout(r, 1500));
          const m = await page.evaluate(`(() => {
            const el = document.getElementById('statusText');
            const size = () => ({ over: document.documentElement.scrollWidth - innerWidth, right: document.querySelector('#topbar .search').getBoundingClientRect().right,
              search: document.getElementById('search').getBoundingClientRect().width, pill: el.textContent });
            const now = size();
            el.textContent = now.pill.replace(/^\\d+ alerts/, '88 alerts').replace(/\\d+\\/\\d+ live$/, '12/12 live');
            const worst = size();
            el.textContent = now.pill;
            return { now, worst };
          })()`);
          for (const x of [m.now, m.worst]) {
            if (x.over > 1 || x.right > width + 0.5 || x.search < 60) throw new Error(`${what} at ${width}px does not fit: ${JSON.stringify(x)}`);
          }
          want(m.now.pill, short, `${what} at ${width}px`);
        }
        await page.shot(`pill-${what}`);
        await page.evaluate(`document.getElementById('statusPill').style.fontFamily = ''`);
        await page.send('Emulation.clearDeviceMetricsOverride');
      };
      try {
        const first = await open('pill=fresh', 'live');
        want(first, /^2 alerts \u00b7 \d/, 'active baseline warning');
        want(first, /^(?!.*(official|warning|No new))/i, 'derived signals are not warnings');
        await page.evaluate(`import('/src/app/state.js').then((m) => { for (const a of m.data.alerts) a.expires = new Date(Date.now() - 1000).toISOString(); })`);
        await new Promise((r) => setTimeout(r, 1500));
        want(await page.evaluate(pill), /^No new alerts \u00b7/, 'expired since the last poll');
        want(await open('pill=fresh&quake=1', 'live'), /^2 alerts \u00b7 1 new \u00b7/, 'new event beside active alerts');
        await fits('active', /^2 alerts \u00b7 \d+\/\d+ live$/);
        want(await open('pill=old', 'stale'), /^Alerts unknown \u00b7 \d/, 'old feed holding a warning');
        want(await open('pill=old&quake=1', 'stale'), /^Alerts unknown \u00b7 1 new \u00b7/, 'old feed with a new event');
        await fits('unknown', /^Alerts unknown \u00b7 \d+\/\d+ live$/);
      } finally {
        await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
        await page.send('Emulation.clearDeviceMetricsOverride');
        await page.evaluate(`for (const k of ['gm.ruleInit', 'gm.seen', 'gm.events']) localStorage.removeItem(k)`);
      }
      return null;
    });

    await check('a large download that keeps arriving is not cut off at 15 s', async () => {
      /* Time is simulated: the download's time limit is held back and fired only once 30 s of
         chunks have passed it, so a busy or throttled page cannot change the result. */
      const got = await page.evaluate(`import('/src/app/core.js').then(async (m) => {
        const realFetch = window.fetch;
        const realTimeout = window.setTimeout;
        const timers = [];
        let body;
        window.fetch = () => Promise.resolve(new Response(new ReadableStream({ start(c) { body = c; } })));
        window.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return 0; };
        let p;
        try { p = m.getJson('/__slow.json'); } finally { window.fetch = realFetch; window.setTimeout = realTimeout; }
        const result = p.then((v) => 'got ' + v.length, (e) => e.message);
        const enc = new TextEncoder();
        body.enqueue(enc.encode('['));
        for (let s = 1.5; s <= 30; s += 1.5) {
          for (const t of timers.filter((x) => !x.fired && x.ms <= s * 1000)) { t.fired = true; t.fn(); }
          await new Promise((r) => realTimeout(r, 0));
          try { body.enqueue(enc.encode(s < 30 ? '1,' : '1]')); } catch { break; }
        }
        try { body.close(); } catch { /* cancelled by the limit */ }
        return result;
      })`);
      if (got !== 'got 20') throw new Error(`slow download: ${got}`);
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
      /* Place info must use the same area and named-place matching as watch spots. */
      const alertsRow = `[...document.querySelectorAll('#detail .kv')].find((r) => r.children[0]?.textContent === 'Alerts within 75 km')?.children[1]?.textContent || ''`;
      for (const sp of spots) {
        await page.evaluate(typeInto('#search', `${sp.lat}, ${sp.lng}`));
        await page.waitFor(`document.querySelector('#searchResults [data-hit="0"]') && !document.getElementById('searchResults').hidden`, 8000, `search hit for ${sp.name}`);
        await page.evaluate(click('#searchResults [data-hit="0"]'));
        const coord = `${sp.lat.toFixed(4)}, ${sp.lng.toFixed(4)}`;
        await page.waitFor(`${text('#detail')}.includes(${JSON.stringify(coord)})`, 8000, `place info for ${sp.name}`);
        const got = await page.evaluate(alertsRow);
        const title = expected[sp.name];
        if (title ? !got.includes(title) : got !== 'none') {
          throw new Error(`place info ${sp.name}: expected ${title || 'none'}, got "${got}"`);
        }
      }
      await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      await page.evaluate(`localStorage.removeItem('gm.spots'); localStorage.removeItem('gm.spotSeen')`);
      return null;
    });

    await check('place info lists the most severe alerts first and counts the rest', async () => {
      const low = (n) => ({ key: `sachet:LOW${n}`, origin: 'official', kind: 'rain', severity: 'low', title: `Low rain ${n}`, lat: 10.5, lng: 77.5 });
      const dam = { key: 'reservoir:DAM1:release:critical', origin: 'derived', kind: 'dam', severity: 'critical', title: 'Dam release DAM1', lat: 10.5, lng: 77.5 };
      const feed = { active: [low(1), low(2), low(3), low(4), dam], layers: {}, health: {} };
      const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          if (!location.search.includes('placesort=1')) return;
          const real = window.fetch.bind(window);
          window.fetch = (url, opts) => (String(url).includes('/latest.json')
            ? Promise.resolve(new Response(JSON.stringify({ generatedAt: new Date().toISOString(), ...${JSON.stringify(feed)} })))
            : real(url, opts));
        })();`
      });
      await page.navigate(`${origin}/index.html?placesort=1`);
      await page.waitFor(`location.search === '?placesort=1' && document.body.classList.contains('booted')`, 20000, 'placesort page booted');
      await page.waitFor(`${text('#brief')}.includes('Dam release DAM1')`, 20000, 'critical alert loaded');
      await page.evaluate(typeInto('#search', '10.5, 77.5'));
      await page.waitFor(`document.querySelector('#searchResults [data-hit="0"]') && !document.getElementById('searchResults').hidden`, 8000, 'search hit for 10.5, 77.5');
      await page.evaluate(click('#searchResults [data-hit="0"]'));
      await page.waitFor(`${text('#detail')}.includes('10.5000, 77.5000')`, 8000, 'place info for 10.5, 77.5');
      const got = await page.evaluate(`[...document.querySelectorAll('#detail .kv')].find((r) => r.children[0]?.textContent === 'Alerts within 75 km')?.children[1]?.textContent || ''`);
      await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      if (!got.startsWith('[critical] Dam release DAM1')) throw new Error(`expected critical alert first, got "${got}"`);
      if (!/\+1 more\b/.test(got)) throw new Error(`expected "+1 more" count, got "${got}"`);
      return null;
    });

    await check('sky tab: hero line, passes by night, Bright only, calendar file and phone compass', async () => {
      /* The pass worker is replaced by fixed passes around now, so the check does not depend on the date. */
      const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          if (!location.search.includes('sky=1')) return;
          const Real = window.Worker;
          const M = 60000, H = 3600000;
          const pass = (id, name, startIn, over) => ({ id, name, start: Date.now() + startIn, end: Date.now() + startIn + 5 * M, durationS: 300,
            startAz: 315, startEl: 10, maxT: Date.now() + startIn + 2.5 * M, maxEl: 30, maxAz: 225, endAz: 135, endEl: 10, mag: null, ...over });
          const passes = [pass('25544', 'ISS (ZARYA)', -M, { maxEl: 54, mag: -3.2 })];
          /* Starts high with its top close by: the labels must not run into each other. */
          passes.push(pass('20580', 'HST', 1.5 * H, { startAz: 0, startEl: 46, maxAz: 30, maxEl: 67, endAz: 120, endEl: 10 }));
          for (let i = 0; i < 15; i++) passes.push(pass('20580', 'HST', H + i * 2.2 * H, { maxEl: i % 3 ? 25 : 45, startAz: 200, endAz: 10, ...(i === 1 ? { fades: true, endEl: 35 } : {}) }));
          window.Worker = class {
            constructor(url, opts) { if (!/pass-worker/.test(url)) return new Real(url, opts); }
            postMessage(m) { setTimeout(() => this.onmessage && this.onmessage({ data: { type: 'passes', requestId: m.requestId, passes } }), 50); }
            terminate() {}
          };
          window.__ics = [];
          const create = URL.createObjectURL.bind(URL);
          URL.createObjectURL = (b) => { if (b instanceof Blob) b.text().then((t) => window.__ics.push(t)); return create(b); };
        })();`
      });
      try {
        await page.navigate(`${origin}/index.html?sky=1`);
        await page.waitFor(`location.search === '?sky=1' && document.body.classList.contains('booted')`, 20000, 'sky page booted');
        await page.waitFor(`/live\\s*[\\d,]+/.test(${text('[data-src=satellites]')})`, 30000, 'satellites loaded');
        await page.evaluate(click('[data-tab=sky]'));
        await page.waitFor(`!!document.querySelector('[data-sky=locate]')`, 5000, 'Update button');
        await page.evaluate(click('[data-sky=locate]'));
        await page.waitFor(`/17 visible passes in the next 36 h/.test(${text('#skyStatus')})`, 15000, '17 passes listed');
        const bad = [];
        /* Hero: the pass in progress, with the direction to look; its row is marked. */
        const hero = await page.evaluate(text('#skyHeroLead'));
        if (!/^Now: ISS, look [NESW]{1,3} \([a-z-]+\), \d+° up$/.test(hero)) bad.push(`hero: ${hero}`);
        const live = await page.evaluate(`[...document.querySelectorAll('#skyPasses .sky-pass-item.live')].map((e) => e.querySelector('.sky-name').textContent.trim())`);
        if (live.length !== 1 || !/^ISS.*Now$/.test(live[0])) bad.push(`live rows: ${JSON.stringify(live)}`);
        /* Rows say where each pass appears first, in words; a fading pass says so. */
        const dirs = await page.evaluate(`[...document.querySelectorAll('#skyPasses .sky-dir')].map((e) => e.textContent)`);
        if (!dirs.length || !dirs.every((d) => /^Appears in the [NESW]{1,3}, /.test(d))) bad.push(`row directions: ${dirs[0]}`);
        if (!dirs.some((d) => /fades into shadow at 35° in the N$/.test(d))) bad.push('no "fades into shadow" row');
        /* Grouped by night, 12 rows then "Show all". */
        const groups = await page.evaluate(`[...document.querySelectorAll('#skyPasses .sky-group')].map((e) => e.firstChild.textContent.trim())`);
        if (groups.length < 2 || !groups.every((g) => /^(Tonight|This morning|This evening|Tomorrow (morning|night)|[A-Z][a-z]+day (morning|night))$/.test(g)) || new Set(groups).size !== groups.length) bad.push(`groups: ${groups}`);
        const rows = () => page.evaluate(`document.querySelectorAll('#skyPasses .sky-pass-row').length`);
        if (await rows() !== 12) bad.push(`collapsed rows: ${await rows()}`);
        await page.evaluate(click('[data-sky=all]'));
        if (await rows() !== 17) bad.push(`after Show all: ${await rows()}`);
        /* The chart marks where the selected pass appears. */
        const dial = await page.evaluate(`(() => { const s = document.querySelector('#skyChart .sky-start'); const l = document.querySelector('#skyChart .sky-appears'); return !!s && /^Appears here/.test(l?.textContent || '') && !!document.querySelector('#skyChart .sky-pass[marker-end]'); })()`);
        if (!dial) bad.push('chart has no "Appears here" mark');
        /* A pass that starts high: "Appears here (46° up)" and "67°" stay apart and inside the chart. */
        const labelsApart = `(() => { const svg = document.querySelector('#skyChart svg'); const vb = svg.viewBox.baseVal;
          const a = svg.querySelector('.sky-appears')?.getBBox(); const b = svg.querySelector('.sky-max-label')?.getBBox();
          if (!a || !b) return 'missing label';
          const inside = (r) => r.x >= 0 && r.y >= 0 && r.x + r.width <= vb.width && r.y + r.height <= vb.height;
          const hit = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
          return hit ? 'labels overlap: ' + JSON.stringify([a, b]) : !inside(a) || !inside(b) ? 'label outside the chart' : ''; })()`;
        await page.evaluate(`[...document.querySelectorAll('#skyPasses .sky-pass-row')].find((b) => /already 46° up/.test(b.textContent)).click()`);
        const apart = await page.evaluate(labelsApart);
        if (apart) bad.push(`north-up chart: ${apart}`);
        /* A focused row keeps focus and the list keeps its rows across a 5 s update. */
        await page.evaluate(`document.querySelectorAll('#skyPasses .sky-pass-row')[3].focus()`);
        const before = await page.evaluate(`(() => { const a = document.activeElement; window.__focused = a; return a.dataset.pass; })()`);
        await new Promise((r) => setTimeout(r, 5600));
        const kept = await page.evaluate(`document.activeElement === window.__focused && window.__focused.isConnected && document.querySelectorAll('#skyPasses .sky-pass-row').length`);
        if (kept !== 17) bad.push(`focus or rows lost after a tick (${before}): ${kept}`);
        /* Bright only: ISS by magnitude, HST passes 40 deg or higher; the rule is stated; saved. */
        await page.evaluate(click('[data-sky-set=brightOnly]'));
        const bright = await page.evaluate(`[document.querySelectorAll('#skyPasses .sky-pass-row').length, ${text('.sky-rule')}, localStorage.getItem('gm.skySettings')]`);
        if (bright[0] !== 7 || !/magnitude 1\.5 or brighter .*\(1\), otherwise at least 40° up \(6/.test(bright[1]) || !/"brightOnly":true/.test(bright[2])) bad.push(`bright only: ${JSON.stringify(bright)}`);
        await page.evaluate(click('[data-sky-set=brightOnly]'));
        /* Calendar file: built here, UTC, direction in the summary, 5-minute alarm. */
        await page.evaluate(click('#skyPasses [data-ics]'));
        const ics = await page.waitFor(`window.__ics[0]`, 5000, 'calendar file');
        for (const re of [/^BEGIN:VCALENDAR\r\n/, /\r\nDTSTART:\d{8}T\d{6}Z\r\n/, /\r\nDTEND:\d{8}T\d{6}Z\r\n/, /\r\nSUMMARY:ISS pass\\, look NW\r\n/, /\r\nBEGIN:VALARM\r\n[\s\S]*TRIGGER:-PT5M[\s\S]*END:VALARM\r\n/, /END:VCALENDAR\r\n$/]) {
          if (!re.test(ics)) bad.push(`ics lacks ${re}`);
        }
        if (/LOCATION|GEO:|10\.01|77\.48/.test(ics)) bad.push('ics carries the location');
        /* Point my phone: a faked compass turns the chart and says which way to turn. */
        await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
        await page.evaluate(`DeviceOrientationEvent.requestPermission = async () => 'granted'`);
        await page.evaluate(click('[data-sky=compass]'));
        await page.waitFor(`document.querySelector('[data-sky=compass]').getAttribute('aria-pressed') === 'true'`, 3000, 'compass on');
        await page.evaluate(`window.dispatchEvent(new DeviceOrientationEvent('deviceorientationabsolute', { alpha: 90, beta: 0, gamma: 0, absolute: true }))`);
        const turn = await page.waitFor(`(() => { const t = ${text('#skyTurn')}; return /(Turn (left|right) \\d+°|Ahead of you|Behind you: turn around) to face .*Facing W\\.$/.test(t) ? t : null; })()`, 3000, 'turn hint');
        const apartTurned = await page.evaluate(labelsApart);
        if (apartTurned) bad.push(`turned chart: ${apartTurned}`);
        const rotated = await page.evaluate(`/turned to the way the phone points \\(W\\)/.test(document.querySelector('#skyChart svg').getAttribute('aria-label'))`);
        if (!rotated) bad.push('chart not turned to the heading');
        const overflow = await page.evaluate(`(() => { const t = document.getElementById('tab-sky'); return t.scrollWidth - t.clientWidth; })()`);
        if (overflow > 1) bad.push(`sky tab is ${overflow}px too wide on a phone`);
        await page.shot('sky-phone');
        /* Leaving the tab stops the compass; it starts again only from a tap. */
        await page.evaluate(click('[data-tab=rules]'));
        await page.waitFor(`document.querySelector('[data-sky=compass]').getAttribute('aria-pressed') === 'false'`, 3000, 'compass stopped on leaving the tab');
        await page.evaluate(click('[data-tab=sky]'));
        await page.evaluate(`window.dispatchEvent(new DeviceOrientationEvent('deviceorientationabsolute', { alpha: 90, beta: 0, gamma: 0, absolute: true }))`);
        if (await page.evaluate(`document.querySelector('[data-sky=compass]').getAttribute('aria-pressed')`) !== 'false') bad.push('compass came back without a tap');
        await page.send('Emulation.clearDeviceMetricsOverride');
        /* No aria-live on ticking text: only the hidden announcer is live. */
        const lives = await page.evaluate(`[...document.querySelectorAll('#tab-sky [aria-live]')].map((e) => e.id)`);
        if (String(lives) !== 'skyAnnounce') bad.push(`aria-live regions: ${lives}`);
        if (bad.length) throw new Error(bad.join('; '));
        return `${hero}; ${groups.join(' / ')}; ${turn}`;
      } finally {
        await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      }
    });

    /* ---------- First screen for a visitor from a shared link ---------- */
    /* Pages with ?first= start as a first visit: no location, intro not seen. Geolocation calls and
       storage writes are counted; ?first=prompt makes the site look like it has no location permission yet. */
    const firstVisit = await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const q = new URLSearchParams(location.search);
        if (!q.has('first')) return;
        if (!sessionStorage.getItem('firstDone')) {
          localStorage.removeItem('gm.observer'); localStorage.removeItem('gm.introSeen');
          sessionStorage.setItem('firstDone', '1');
        }
        window.__geo = 0; window.__sets = [];
        const g = navigator.geolocation;
        const get = g.getCurrentPosition.bind(g), watch = g.watchPosition.bind(g);
        g.getCurrentPosition = (...a) => { window.__geo++; return get(...a); };
        g.watchPosition = (...a) => { window.__geo++; return watch(...a); };
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (k, v) { if (this === localStorage) window.__sets.push(k); return set.call(this, k, v); };
        if (q.get('first') === 'prompt') navigator.permissions.query = async () => ({ state: 'prompt' });
        if (q.has('fake')) {
          const Real = window.Worker;
          const M = 60000;
          const pass = (id, name, startIn, mag = null) => ({ id, name, start: Date.now() + startIn, end: Date.now() + startIn + 5 * M, durationS: 300,
            startAz: 200, startEl: 10, maxT: Date.now() + startIn + 2.5 * M, maxEl: 30, maxAz: 270, endAz: 10, endEl: 10, mag });
          let passes = [{ id: '25544', name: 'ISS (ZARYA)', start: Date.now() - M, end: Date.now() + 5 * M, durationS: 360,
            startAz: 315, startEl: 10, maxT: Date.now() + 2 * M, maxEl: 54, maxAz: 225, endAz: 135, endEl: 10, mag: -3.2 },
            pass('20580', 'HST', 120 * M)];
          /* fake=late: Hubble and Tiangong first, the ISS only after the 12 rows shown; fake=noiss: no ISS at all. */
          if (q.get('fake') === 'late' || q.get('fake') === 'noiss') {
            passes = [pass('20580', 'HST', 30 * M), pass('48274', 'CSS (TIANHE)', 60 * M)];
            for (let i = 0; i < 12; i++) passes.push(pass('20580', 'HST', (2 + i * 2) * 60 * M));
            if (q.get('fake') === 'late') passes.push(pass('25544', 'ISS (ZARYA)', 30 * 60 * M, -2.8));
          }
          window.Worker = class {
            constructor(url, opts) { if (!/pass-worker/.test(url)) return new Real(url, opts); }
            postMessage(m) { window.__asked = m.observer; setTimeout(() => this.onmessage && this.onmessage({ data: { type: 'passes', requestId: m.requestId, passes } }), 50); }
            terminate() {}
          };
        }
      })();`
    });
    const firstPage = async (query, label) => {
      await page.evaluate(`sessionStorage.removeItem('firstDone')`).catch(() => {});
      await page.navigate(`${origin}/index.html?${query}`);
      await page.waitFor(`location.search === '?${query}' && document.body.classList.contains('booted')`, 20000, `${label} booted`);
    };
    const observerWrites = `window.__sets.filter((k) => /observer/.test(k)).length`;
    const pressEscape = async () => {
      for (const type of ['rawKeyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    };

    await check('first screen on a narrow desktop: the intro stays clear of the map buttons and its buttons fit', async () => {
      const seen = [];
      try {
        for (const [width, height] of [[901, 900], [1024, 768]]) {
          await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
          await firstPage(`first=prompt&w=${width}`, `${width} px page`);
          await page.waitFor(`!!document.getElementById('intro')`, 5000, 'intro card');
          /* After its entry animation. */
          await new Promise((r) => setTimeout(r, 800));
          const r = await page.evaluate(`(() => {
            const box = (e) => { const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; };
            const hit = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
            const card = box(document.getElementById('intro'));
            const controls = [...document.querySelectorAll('#mapControls .mc-style, #mapControls .mc-zoom')].filter((e) => e.getBoundingClientRect().width > 0).map(box);
            const buttons = [...document.querySelectorAll('#intro .intro-actions .btn')].map((e) => ({ text: e.textContent, ...box(e), over: e.scrollWidth - e.clientWidth }));
            return { card, covers: controls.filter((c) => hit(card, c)).length, onScreen: card.t >= 0 && card.b <= innerHeight,
              spill: buttons.filter((b) => b.over > 1 || b.l < card.l - 0.5 || b.r > card.r + 0.5).map((b) => b.text) };
          })()`);
          if (r.covers || !r.onScreen || r.spill.length) throw new Error(`${width}x${height}: ${JSON.stringify(r)}`);
          seen.push(`${width}: card ${Math.round(r.card.r - r.card.l)} px wide, bottom at ${Math.round(r.card.b)}`);
        }
      } finally {
        await page.send('Emulation.clearDeviceMetricsOverride');
      }
      return seen.join('; ');
    });

    await check('first screen: one line on what this is, and the ISS button opens a sample sky without asking for GPS', async () => {
      await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      try {
        await firstPage('first=prompt', 'first visit');
        const intro = await page.waitFor(`(() => { const b = document.getElementById('intro'); if (!b) return null; const r = b.getBoundingClientRect();
          return { text: b.querySelector('.intro-text').textContent, button: b.querySelector('[data-intro=iss]').textContent, inside: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth }; })()`, 5000, 'intro card');
        if (!/live globe of disasters, flights and satellites.*Tamil Nadu/.test(intro.text)) throw new Error(`intro says "${intro.text}"`);
        /* No location allowed yet: the button says it shows a sample, not "your sky". */
        if (intro.button !== 'See the ISS over Chennai (sample)' || !intro.inside) throw new Error(`intro: ${JSON.stringify(intro)}`);
        await page.shot('intro-phone');
        /* Escape typed elsewhere (here: the search box) leaves the card alone. */
        await page.evaluate(`document.getElementById('search').focus()`);
        await pressEscape();
        if (!(await page.evaluate(`!!document.getElementById('intro')`))) throw new Error('Escape outside the card closed it');
        await page.evaluate(`document.getElementById('search').blur()`);
        await page.evaluate(click('[data-intro=iss]'));
        const sample = await page.waitFor(`(() => { const t = ${text('#skySample')}; return /^Sample: Chennai — Use my location$/.test(t) ? t : null; })()`, 8000, 'sample city label');
        const state = await page.evaluate(`({ tab: document.getElementById('tab-sky').classList.contains('active'), sheet: document.getElementById('left').classList.contains('open'),
          intro: !!document.getElementById('intro'), seen: localStorage.getItem('gm.introSeen'), geo: window.__geo, writes: ${observerWrites}, stored: localStorage.getItem('gm.observer') })`);
        if (!state.tab || !state.sheet) throw new Error(`Sky tab not opened: ${JSON.stringify(state)}`);
        if (state.intro || state.seen !== 'true') throw new Error(`intro not dismissed and remembered: ${JSON.stringify(state)}`);
        if (state.geo !== 0 || state.writes !== 0 || state.stored !== null) throw new Error(`sample used GPS or was stored: ${JSON.stringify(state)}`);
        await page.waitFor(`/Satellite data from (just now|\\d+ (min|h) ago|\\d+ days ago)\\./.test(${text('#skyMeta')})`, 30000, 'satellite data age');
        await page.shot('sample-phone');
        /* A returning visitor: no intro over the globe. */
        await page.navigate(`${origin}/index.html?first=prompt&again=1`);
        await page.waitFor(`location.search === '?first=prompt&again=1' && document.body.classList.contains('booted')`, 20000, 'returning visit booted');
        if (await page.evaluate(`!!document.getElementById('intro')`)) throw new Error('intro came back after it was dismissed');
        /* Escape from inside the card closes it, and that is remembered too. */
        await firstPage('first=prompt&esc=1', 'escape visit');
        await page.waitFor(`!!document.getElementById('intro')`, 5000, 'intro card');
        await page.evaluate(`document.querySelector('#intro [data-intro=iss]').focus()`);
        await pressEscape();
        const closed = await page.evaluate(`[!!document.getElementById('intro'), localStorage.getItem('gm.introSeen')]`);
        if (closed[0] || closed[1] !== 'true') throw new Error(`Escape in the card: ${JSON.stringify(closed)}`);
        /* Permission already granted: the button promises, and uses, this device's location (rounded). */
        await firstPage('first=granted', 'granted visit');
        await page.waitFor(`document.querySelector('#intro [data-intro=iss]')?.textContent === 'See the ISS from your sky'`, 5000, 'intro card offering your own sky');
        await page.evaluate(click('[data-intro=iss]'));
        await page.waitFor(`/Your location 10\\.01, 77\\.48/.test(${text('#tab-sky')})`, 10000, 'own location used');
        if (await page.evaluate(`!!document.getElementById('skySample')`)) throw new Error('sample label shown for a real location');
        return sample;
      } finally {
        await page.send('Emulation.clearDeviceMetricsOverride');
      }
    });

    await check('?sky=chennai opens a labelled sample sky: no GPS call, nothing stored, switch to GPS on tap', async () => {
      await firstPage('first=prompt&sky=chennai', 'sample link');
      const label = await page.waitFor(`(() => { const t = ${text('#skySample')}; return t || null; })()`, 8000, 'sample label');
      if (label !== 'Sample: Chennai — Use my location') throw new Error(`label "${label}"`);
      await page.waitFor(`/(visible pass|naked-eye passes)/.test(${text('#skyStatus')})`, 60000, 'passes for the sample city');
      const s = await page.evaluate(`({ tab: document.getElementById('tab-sky').classList.contains('active'), intro: !!document.getElementById('intro'),
        geo: window.__geo, writes: ${observerWrites}, stored: localStorage.getItem('gm.observer'), alerts: !!document.querySelector('[data-sky-set=passAlerts]'),
        air: [...document.querySelectorAll('#tab-sky .sky-title')].map((e) => e.textContent).find((t) => /^Aircraft/.test(t)) })`);
      if (!s.tab || s.intro) throw new Error(`tab or intro: ${JSON.stringify(s)}`);
      if (s.geo !== 0 || s.writes !== 0 || s.stored !== null) throw new Error(`GPS called or sample stored: ${JSON.stringify(s)}`);
      if (s.alerts || !/near Chennai/.test(s.air)) throw new Error(`sample offers alerts or says "near you": ${JSON.stringify(s)}`);
      /* Unknown names are ignored, and ?sky=1 (older test links) is no sample. */
      await firstPage('first=prompt&sky=paris', 'unknown city');
      const other = await page.evaluate(`({ sample: !!document.getElementById('skySample'), intro: !!document.getElementById('intro') })`);
      if (other.sample || !other.intro) throw new Error(`?sky=paris: ${JSON.stringify(other)}`);
      /* The switch button asks for the location once, then the sample is gone. */
      await firstPage('first=granted&sky=london', 'sample to GPS');
      await page.waitFor(`/^Sample: London/.test(${text('#skySample')})`, 8000, 'London sample');
      await page.evaluate(click('#skySample [data-sky=locate]'));
      await page.waitFor(`/Your location 10\\.01, 77\\.48/.test(${text('#tab-sky')})`, 10000, 'switched to GPS');
      const after = await page.evaluate(`({ geo: window.__geo, sample: !!document.getElementById('skySample'), stored: localStorage.getItem('gm.observer') })`);
      if (after.geo !== 1 || after.sample || !/"lat":10.01/.test(after.stored || '')) throw new Error(`after switching: ${JSON.stringify(after)}`);
      return label;
    });

    await check('the ISS button leads with the ISS: its pass is the hero and the marked row, or the hero says there is none', async () => {
      const sky = () => page.evaluate(`({ kicker: ${text('#skyKicker')}, lead: ${text('#skyHeroLead')}, note: ${text('#skyIss')}, meta: ${text('#skyMeta')},
        on: [...document.querySelectorAll('#skyPasses .sky-pass-row.on')].map((e) => e.querySelector('.sky-name').firstChild.textContent.trim()) })`);
      /* Hubble and Tiangong pass first; the ISS only tomorrow, after the 12 rows shown. */
      await firstPage('first=prompt&fake=late', 'ISS later');
      await page.waitFor(`!!document.getElementById('intro')`, 5000, 'intro card');
      await page.evaluate(click('[data-intro=iss]'));
      await page.waitFor(`/15 visible passes in the next 36 h/.test(${text('#skyStatus')})`, 15000, 'faked passes listed');
      const late = await sky();
      if (!/^Next ISS pass · /.test(late.kicker) || !/^ISS in \d+ h( \d+ min)?, look /.test(late.lead) || late.note) throw new Error(`hero after the button: ${JSON.stringify(late)}`);
      if (late.on.length !== 1 || late.on[0] !== 'ISS') throw new Error(`marked row after the button: ${JSON.stringify(late.on)}`);
      if (/ISS/.test(late.meta)) throw new Error(`the meta line repeats the ISS: ${late.meta}`);
      await page.shot('iss-first');
      /* Picking another row still moves the mark. */
      await page.evaluate(`[...document.querySelectorAll('#skyPasses .sky-pass-row')].find((b) => /CSS/.test(b.textContent)).click()`);
      const picked = await sky();
      if (picked.on.length !== 1 || picked.on[0] !== 'CSS') throw new Error(`after picking Tiangong: ${JSON.stringify(picked.on)}`);
      /* Without the button (a shared sample link), the Sky tab keeps time order: Hubble first. */
      await firstPage('first=prompt&sky=chennai&fake=late', 'sample link, ISS later');
      await page.waitFor(`/15 visible passes in the next 36 h/.test(${text('#skyStatus')})`, 15000, 'faked passes listed');
      const plain = await sky();
      if (!/^HST in \d+ min, look /.test(plain.lead) || plain.note || plain.on[0] !== 'HST') throw new Error(`sky tab without the button: ${JSON.stringify(plain)}`);
      /* No ISS pass at all: said plainly, with the next one that can be seen. */
      await firstPage('first=prompt&fake=noiss', 'no ISS');
      await page.waitFor(`!!document.getElementById('intro')`, 5000, 'intro card');
      await page.evaluate(click('[data-intro=iss]'));
      await page.waitFor(`/14 visible passes in the next 36 h/.test(${text('#skyStatus')})`, 15000, 'faked passes listed');
      const none = await sky();
      if (none.note !== 'No ISS pass you can see in the next 36 h; next visible: HST' || !/^HST in \d+ min, look /.test(none.lead)) throw new Error(`no ISS: ${JSON.stringify(none)}`);
      return `${late.kicker}: ${late.lead} | ${none.note}`;
    });

    await check('pass preview: a labelled dot flies the arc, stops on tab change, and stays still with reduced motion', async () => {
      await firstPage('first=prompt&sky=chennai&fake=1', 'preview page');
      await page.waitFor(`/2 visible passes in the next 36 h/.test(${text('#skyStatus')})`, 15000, 'faked passes listed');
      const asked = await page.evaluate(`window.__asked`);
      if (JSON.stringify(asked) !== '{"lat":13.08,"lng":80.27}') throw new Error(`worker asked for ${JSON.stringify(asked)}`);
      const dot = `document.querySelector('#skyChart .sky-preview')`;
      const where = `(() => { const c = document.querySelector('#skyChart .sky-preview circle'); return c ? c.getAttribute('cx') + ',' + c.getAttribute('cy') : null; })()`;
      /* The preview's label never sits on "Appears here" or the top label. */
      const labelClear = `(() => { const t = document.querySelector('#skyChart .sky-preview text')?.getBBox(); if (!t) return 'no preview label';
        const hit = (b) => b && t.x < b.x + b.width && b.x < t.x + t.width && t.y < b.y + b.height && b.y < t.y + t.height;
        return ['.sky-max-label', '.sky-appears'].filter((s) => hit(document.querySelector('#skyChart ' + s)?.getBBox())).join(' ') || ''; })()`;
      const pressed = `document.querySelector('[data-sky=preview]').getAttribute('aria-pressed')`;
      await page.evaluate(click('[data-sky=preview]'));
      const a = await page.waitFor(where, 3000, 'preview dot');
      if (await page.evaluate(`${dot}.textContent`) !== 'preview') throw new Error('preview dot not labelled');
      const clash = [];
      for (let i = 0; i < 6; i++) {
        const hit = await page.evaluate(labelClear);
        if (hit) clash.push(hit);
        await new Promise((r) => setTimeout(r, 150));
      }
      if (clash.length) throw new Error(`preview label overlaps: ${clash.join(', ')}`);
      const b = await page.evaluate(where);
      if (!b || a === b) throw new Error(`dot did not move: ${a} -> ${b}`);
      if (await page.evaluate(pressed) !== 'true') throw new Error('button not pressed while previewing');
      /* Leaving the tab stops it. */
      await page.evaluate(click('[data-tab=rules]'));
      await page.waitFor(`${pressed} === 'false' && !${dot}`, 3000, 'preview stopped on leaving the tab');
      await page.evaluate(click('[data-tab=sky]'));
      /* Left alone, it ends by itself after about 6 s. */
      await page.evaluate(click('[data-sky=preview]'));
      await page.waitFor(where, 3000, 'preview dot again');
      await page.waitFor(`${pressed} === 'false' && !${dot}`, 9000, 'preview ended on its own');
      /* Reduced motion: one still dot, no animation. */
      await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      try {
        await page.evaluate(click('[data-sky=preview]'));
        const c = await page.waitFor(where, 3000, 'still preview dot');
        await new Promise((r) => setTimeout(r, 1200));
        const d = await page.evaluate(where);
        if (c !== d) throw new Error(`dot moved with reduced motion: ${c} -> ${d}`);
        /* Still, the dot sits at the top of the pass: its label must still keep off the top label. */
        const still = await page.evaluate(labelClear);
        if (still) throw new Error(`still preview label overlaps: ${still}`);
        await page.evaluate(click('[data-sky=preview]'));
        await page.waitFor(`!${dot}`, 3000, 'still preview closed');
        /* A still preview of a pass ends when the selection moves off it, here because Bright only hides it. */
        await page.evaluate(`[...document.querySelectorAll('#skyPasses .sky-pass-row')].find((b) => /HST/.test(b.textContent)).click()`);
        await page.evaluate(click('[data-sky=preview]'));
        await page.waitFor(where, 3000, 'still preview of HST');
        await page.evaluate(click('[data-sky-set=brightOnly]'));
        await page.waitFor(`${pressed} === 'false' && !${dot}`, 3000, 'preview cleared when its pass left the list');
        await page.evaluate(click('[data-sky-set=brightOnly]'));
      } finally {
        await page.send('Emulation.setEmulatedMedia', { features: [] });
      }
      return `${a} -> ${b}`;
    });
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: firstVisit.identifier });

    await check('link previews: title and absolute og and twitter tags, image served', async () => {
      const tags = await page.evaluate(`(() => { const m = (sel) => document.querySelector(sel)?.getAttribute('content') || '';
        return { title: document.title, ogTitle: m('meta[property="og:title"]'), ogDesc: m('meta[property="og:description"]'), ogImage: m('meta[property="og:image"]'),
          ogUrl: m('meta[property="og:url"]'), card: m('meta[name="twitter:card"]'), twImage: m('meta[name="twitter:image"]') }; })()`);
      const SITE_URL = 'https://mohinsoundravel.github.io/OSI/';
      if (!/^OSI — live disaster, flight and satellite globe$/.test(tags.title)) throw new Error(`title "${tags.title}"`);
      if (!tags.ogTitle || tags.ogDesc.length < 50) throw new Error(`og title or description: ${JSON.stringify(tags)}`);
      if (tags.ogUrl !== SITE_URL || tags.card !== 'summary_large_image') throw new Error(`og:url or card: ${JSON.stringify(tags)}`);
      for (const img of [tags.ogImage, tags.twImage]) {
        if (!img.startsWith(SITE_URL) || !/\.png$/.test(img)) throw new Error(`image URL not absolute: ${img}`);
        const res = await page.evaluate(`fetch(${JSON.stringify(`/${img.slice(SITE_URL.length)}`)}).then(async (r) => ({ ok: r.ok, type: r.headers.get('content-type'), bytes: (await r.arrayBuffer()).byteLength }))`);
        if (!res.ok || res.type !== 'image/png' || res.bytes > 300 * 1024) throw new Error(`preview image: ${JSON.stringify(res)}`);
      }
      /* The office page, linked from the credit line, has its own preview: the team, not the globe. */
      const office = await page.evaluate(`fetch('/office/index.html').then((r) => r.text()).then((html) => {
        const d = new DOMParser().parseFromString(html, 'text/html'); const m = (sel) => d.querySelector(sel)?.getAttribute('content') || '';
        return { title: d.title, ogTitle: m('meta[property="og:title"]'), ogDesc: m('meta[property="og:description"]'), ogImage: m('meta[property="og:image"]'),
          ogUrl: m('meta[property="og:url"]'), card: m('meta[name="twitter:card"]'), twImage: m('meta[name="twitter:image"]') }; })`);
      if (!/AI agent team/.test(office.title) || !/AI agent team/.test(office.ogTitle) || office.ogDesc.length < 50) throw new Error(`office title or description: ${JSON.stringify(office)}`);
      if (office.ogUrl !== `${SITE_URL}office/` || office.card !== 'summary_large_image' || office.twImage !== office.ogImage) throw new Error(`office og:url, card or image: ${JSON.stringify(office)}`);
      if (!office.ogImage.startsWith(SITE_URL) || !/\.png$/.test(office.ogImage) || office.ogImage === tags.ogImage) throw new Error(`office image URL: ${office.ogImage}`);
      const shot = await page.evaluate(`(async () => { const url = ${JSON.stringify(`/${office.ogImage.slice(SITE_URL.length)}`)};
        const r = await fetch(url); const bytes = (await r.arrayBuffer()).byteLength;
        const img = new Image(); img.src = url; await img.decode().catch(() => {});
        return { ok: r.ok, type: r.headers.get('content-type'), bytes, w: img.naturalWidth, h: img.naturalHeight }; })()`);
      if (!shot.ok || shot.type !== 'image/png' || shot.bytes > 300 * 1024 || shot.w !== 1200 || shot.h !== 630) throw new Error(`office preview image: ${JSON.stringify(shot)}`);
      return `${tags.ogImage}; office ${office.ogImage} (${Math.round(shot.bytes / 1024)} KB)`;
    });

    await check('credit line: built by, agent team and code links, keyboard reachable, clear of every control', async () => {
      const REPO = 'https://github.com/mohinsoundravel/OSI';
      const seen = [];
      /* Its links, whether each is on screen and not under anything, and what else it touches. */
      const probe = `(() => {
        const box = (e) => e.getBoundingClientRect();
        const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        const links = [...document.querySelectorAll('#credit a')];
        const shown = (r) => r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth;
        const controls = [...document.querySelectorAll('button, input, select, a, .chip, .status-pill, #mapInfo, #intro, #toasts > *')]
          .filter((e) => !e.closest('#credit') && !e.contains(document.getElementById('credit')) && box(e).width > 0 && getComputedStyle(e).visibility !== 'hidden');
        return {
          text: (document.getElementById('credit')?.textContent || '').replace(/\\s+/g, ' ').trim(),
          links: links.map((a) => { const r = box(a); const c = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return { text: a.textContent, href: a.getAttribute('href'), url: a.href, shown: shown(r), top: c === a || a.contains(c), h: Math.round(r.height),
              touches: controls.filter((e) => hit(r, box(e))).map((e) => e.id || e.className || e.tagName) }; })
        };
      })()`;
      const expect = (r, where) => {
        if (r.text !== 'Built by Mohin · AI agent team · Code') throw new Error(`${where}: credit says "${r.text}"`);
        const hrefs = r.links.map((l) => `${l.text}=${l.href}`).join(' ');
        if (hrefs !== `Mohin=${REPO} AI agent team=./office/ Code=${REPO}`) throw new Error(`${where}: links ${hrefs}`);
        const bad = r.links.filter((l) => !l.shown || !l.top || l.touches.length || l.h < 20);
        if (bad.length) throw new Error(`${where}: ${JSON.stringify(bad)}`);
      };
      try {
        for (const [width, height] of [[1440, 900], [1024, 768], [901, 900]]) {
          await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
          await page.navigate(`${origin}/index.html?credit=${width}`);
          await page.waitFor(`location.search === '?credit=${width}' && document.body.classList.contains('booted')`, 20000, `${width} px page booted`);
          await new Promise((r) => setTimeout(r, 900));
          const r = await page.evaluate(probe);
          expect(r, `${width}x${height}`);
          if (width === 1440) await page.shot('credit-desktop');
          seen.push(`${width}: ok`);
        }
        /* The office link opens the office. */
        const office = await page.evaluate(`fetch(document.querySelector('#credit a[href="./office/"]').href).then((r) => r.ok && r.url)`);
        if (!/\/office\/$/.test(office || '')) throw new Error(`office link: ${office}`);
        /* Keyboard: Tab from the top of the page reaches all three links. */
        await page.evaluate(`document.activeElement?.blur()`);
        const reached = new Set();
        for (let i = 0; i < 80 && reached.size < 3; i++) {
          for (const type of ['rawKeyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
          const t = await page.evaluate(`document.activeElement?.closest('#credit') ? document.activeElement.textContent : ''`);
          if (t) reached.add(t);
        }
        if (reached.size !== 3) throw new Error(`Tab reached only ${JSON.stringify([...reached])}`);
        /* Phone: nothing on the first screen; the credit is in the Controls sheet. */
        await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
        await page.navigate(`${origin}/index.html?credit=390`);
        await page.waitFor(`location.search === '?credit=390' && document.body.classList.contains('booted')`, 20000, 'phone page booted');
        await new Promise((r) => setTimeout(r, 900));
        const first = await page.evaluate(probe);
        if (first.links.some((l) => l.shown)) throw new Error(`credit on the phone's first screen: ${JSON.stringify(first.links)}`);
        await page.evaluate(click('#toggleLeft'));
        await new Promise((r) => setTimeout(r, 900));
        expect(await page.evaluate(probe), '390x844 Controls sheet');
        await page.shot('credit-phone');
        seen.push('390: off the first screen, in the Controls sheet');
      } finally {
        await page.send('Emulation.clearDeviceMetricsOverride');
      }
      return seen.join('; ');
    });

    await check('the brief dates a cyclone\'s closest pass, past or still to come', async () => {
      const at = (hours) => new Date(Date.now() + hours * 3600 * 1000).toISOString();
      const storm = (eventId, name, track) => ({ eventId, name, alertLevel: 'Orange', lat: track[0].lat, lng: track[0].lng, track });
      const past = [{ t: at(-48), lat: 13.1, lng: 80.8 }, { t: at(-24), lat: 14, lng: 85 }];
      const ahead = [{ t: at(-1), lat: 12, lng: 86 }, { t: at(30), lat: 13.1, lng: 80.9 }];
      const feed = {
        active: [], health: {},
        layers: { sea: [{ name: 'Chennai', lat: 13.1, lng: 80.45 }], cyclones: [storm('1', 'GONE', past), storm('2', 'COMING', ahead)] }
      };
      const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          if (!location.search.includes('passes=1')) return;
          const real = window.fetch.bind(window);
          window.fetch = (url, opts) => (String(url).includes('/latest.json')
            ? Promise.resolve(new Response(JSON.stringify({ generatedAt: new Date().toISOString(), ...${JSON.stringify(feed)} })))
            : real(url, opts));
        })();`
      });
      await page.navigate(`${origin}/index.html?passes=1`);
      await page.waitFor(`location.search === '?passes=1' && document.body.classList.contains('booted')`, 20000, 'passes page booted');
      const rows = await page.waitFor(`(() => { const t = [...document.querySelectorAll('#brief .brief-text')].map((e) => e.firstChild.textContent).filter((x) => /^Cyclone (GONE|COMING)/.test(x)); return t.length === 2 ? t : null; })()`, 20000, 'cyclone rows in the brief');
      const [was, will] = await page.evaluate(`import('./src/app/hazards.js').then((m) => ${JSON.stringify([past[0].t, ahead[1].t])}.map((t) => m.istText(t)))`);
      for (const [name, when] of [['GONE', was], ['COMING', will]]) {
        const row = rows.find((t) => t.startsWith(`Cyclone ${name}`));
        if (!new RegExp(`^Cyclone ${name}, closest ~\\d+ km off Chennai at ${when}$`).test(row)) throw new Error(`expected the pass dated ${when}, got "${row}"`);
      }
      await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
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
      /* Emergency transponder codes are named in plain words on the globe and in the feed. */
      const tag = await page.waitFor(`[...document.querySelectorAll('#tags .gtag')].map((e) => e.textContent).find((t) => /emergency code 7[67]00 \\((radio failure|general emergency)\\)$/.test(t)) || null`, 30000, 'emergency flight tag in plain words').catch(async (err) => {
        throw new Error(`${err.message}; tags: ${JSON.stringify(await page.evaluate(`[...document.querySelectorAll('#tags .gtag')].map((e) => e.textContent).slice(0, 12)`))}; feed: ${await page.evaluate(text('#feed'))}`.slice(0, 900));
      });
      const jargon = await page.evaluate(`[...document.querySelectorAll('#tags .gtag, #feed .ev')].map((e) => e.textContent).filter((t) => /\\bSQK\\b|Squawk/i.test(t))`);
      if (jargon.length) throw new Error(`jargon left: ${jargon.slice(0, 3)}`);
      await page.shot('demo');
      return `${n} events; ${tag}`;
    });

    await check('feed rows name their severity and work from the keyboard', async () => {
      const row = `document.querySelector('#feed .ev')`;
      const said = await page.evaluate(`${row}.querySelector('.meta').textContent`);
      if (!/^(Low|Medium|High|Critical) /.test(said)) throw new Error(`row says "${said}"`);
      await page.evaluate(`${row}.focus()`);
      if (!(await page.evaluate(`document.activeElement === ${row}`))) throw new Error('a row cannot take focus');
      const id = await page.evaluate(`${row}.dataset.ev`);
      for (const type of ['rawKeyDown', 'char', 'keyUp']) {
        await page.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type === 'char' ? '\r' : undefined });
      }
      await page.waitFor(`document.getElementById('detailWrap').classList.contains('open')`, 5000, 'detail opened with Enter');
      /* Opening an event redraws the feed: the focus must survive it. */
      const kept = await page.evaluate(`document.activeElement.dataset.ev || document.activeElement.tagName`);
      if (kept !== id) throw new Error(`focus went to ${kept}`);
      await page.evaluate(click('[data-action="close-detail"]'));
      return said.trim();
    });

    await check('a critical pop-up stays until it is dismissed, others leave', async () => {
      /* Not on the demo page the check before leaves open: its bursts of events merge pop-ups. */
      await page.navigate(`${origin}/index.html`);
      await page.waitFor(`location.search === '' && document.body.classList.contains('booted')`, 20000, 'live page booted');
      const show = (severity, title) => page.evaluate(`import('/src/app/rules.js').then((m) => { m.toast({ severity: '${severity}', title: '${title}' }); })`);
      const has = (title) => `[...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('${title}'))`;
      await show('critical', 'Stays');
      await page.waitFor(has('Stays'), 5000, 'critical pop-up');
      for (const n of [2, 3]) {
        await show('critical', `Stays ${n}`);
        await page.waitFor(has(`Stays ${n}`), 5000, `critical pop-up ${n}`);
      }
      /* More than fit at once: none of the critical ones may be pushed out. */
      for (const n of [1, 2, 3]) {
        await show('medium', `Leaves ${n}`);
        await page.waitFor(has(`Leaves ${n}`), 5000, `pop-up ${n}`);
      }
      await page.waitFor(`!${has('Leaves')}`, 20000, 'medium pop-ups to leave');
      const kept = await page.evaluate(`document.querySelectorAll('.toast.critical').length`);
      if (kept !== 3) throw new Error(`${kept} of 3 critical pop-ups still there`);
      const role = await page.evaluate(`document.querySelector('.toast').getAttribute('role')`);
      if (role !== 'alert') throw new Error(`role ${role}`);
      await page.evaluate(`document.querySelectorAll('.toast-close').forEach((b) => b.click())`);
      await page.waitFor(`!${has('Stays')}`, 5000, 'dismissed');
      return null;
    });

    await check('critical pop-ups that do not fit are counted and come back', async () => {
      const shown = `[...document.querySelectorAll('.toast.critical')].filter((t) => t.getClientRects().length).map((t) => t.querySelector('.toast-text').textContent)`;
      const line = `(document.querySelector('#toasts .toast-more')?.textContent || '')`;
      const show = async (severity, title) => {
        await page.evaluate(`import('/src/app/rules.js').then((m) => { m.toast({ severity: '${severity}', title: '${title}' }); })`);
        await page.waitFor(`[...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('${title}'))`, 5000, title);
      };
      try {
        for (const [cap, width, height, mobile] of [[3, 1280, 800, false], [2, 390, 844, true]]) {
          await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
          await page.navigate(`${origin}/index.html?cap=${cap}`);
          await page.waitFor(`location.search === '?cap=${cap}' && document.body.classList.contains('booted')`, 20000, `cap ${cap}: page booted`);
          for (let n = 1; n <= cap; n++) await show('critical', `Unread ${n}`);
          if (await page.evaluate(line)) throw new Error(`cap ${cap}: a count line with nothing hidden`);
          for (let n = cap + 1; n <= cap + 2; n++) await show('critical', `Unread ${n}`);
          /* A medium pop-up still shows beside them, and is not counted. */
          await show('medium', 'Passing');
          const full = await page.evaluate(`({ shown: ${shown}, line: ${line} })`);
          if (full.shown.length !== cap) throw new Error(`cap ${cap}: ${full.shown.length} critical pop-ups on screen`);
          if (full.line !== '+2 more critical') throw new Error(`cap ${cap}: count line says "${full.line}"`);
          const read = new Set();
          for (let left = cap + 2; left > 0; left--) {
            const now = await page.evaluate(shown);
            if (now.length !== Math.min(cap, left)) throw new Error(`cap ${cap}: ${now.length} on screen with ${left} unread`);
            now.forEach((t) => read.add(t));
            await page.evaluate(`[...document.querySelectorAll('.toast.critical')].find((t) => t.getClientRects().length).querySelector('.toast-close').click()`);
            await page.waitFor(`document.querySelectorAll('.toast.critical').length === ${left - 1}`, 5000, `cap ${cap}: dismissed`);
            const want = left - 1 > cap ? `+${left - 1 - cap} more critical` : '';
            await page.waitFor(`${line} === '${want}'`, 2000, `cap ${cap}: count line "${want}"`);
          }
          if (read.size !== cap + 2) throw new Error(`cap ${cap}: only ${read.size} of ${cap + 2} were ever on screen`);
        }
      } finally {
        await page.send('Emulation.clearDeviceMetricsOverride');
      }
      return null;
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

    await check('a saved copy of the alert feed never reads as live', async () => {
      const local = origin.replace('127.0.0.1', 'localhost');
      const pill = text('[data-src=alerts]');
      const open = async (q) => {
        await page.navigate(`${local}/index.html?saved=${q}`);
        await page.waitFor(`location.search === '?saved=${q}' && document.body.classList.contains('booted') && Boolean(navigator.serviceWorker.controller)`, 20000, `${q}: page under the service worker`);
        for (const key of ['alerts', 'cyclones', 'sea']) {
          await page.waitFor(`/\\b(live|stale|error)\\b/.test(${text(`[data-src=${key}]`)})`, 30000, `${q}: ${key} settled`);
        }
        /* The brief and the pill redraw on timers of up to 1.5 s. */
        await new Promise((r) => setTimeout(r, 2500));
        return page.evaluate(`({ src: ${pill}, brief: ${text('#brief')}, cyclones: ${text('[data-src=cyclones]')}, sea: ${text('[data-src=sea]')} })`);
      };
      dataHost.fresh = true;
      const seen = [];
      try {
        const fresh = await open('fresh');
        if (![fresh.src, fresh.cyclones, fresh.sea].every((t) => /\blive\b/.test(t))) throw new Error(`a fresh feed should be live: ${JSON.stringify(fresh)}`);
        await page.waitFor(`caches.keys().then(async (ks) => { for (const k of ks) if (await (await caches.open(k)).match('${local}/__data/latest.json')) return true; return false; })`, 10000, 'feed saved by the worker');
        for (const fault of ['drop', 500]) {
          dataHost.fault = fault;
          const s = await open(fault);
          if (/\blive\b/.test(s.src)) throw new Error(`${fault}: the saved copy reads as live: ${JSON.stringify(s).slice(0, 400)}`);
          if (!/stale/.test(s.src) || !/\d/.test(s.src)) throw new Error(`${fault}: the saved warnings are not shown as stale: ${JSON.stringify(s).slice(0, 400)}`);
          if (!s.brief.includes('Alert status unknown') || !s.brief.includes('saved copy')) throw new Error(`${fault}: brief does not say unknown and why: ${s.brief.slice(0, 300)}`);
          for (const key of ['cyclones', 'sea']) {
            if (!/\bstale\b/.test(s[key]) || !s[key].includes('saved copy')) throw new Error(`${fault}: ${key} from the saved copy does not read as stale: ${s[key]}`);
          }
          seen.push(`${fault}: ${s.src}`);
        }
      } finally {
        dataHost.fault = null;
        dataHost.fresh = false;
      }
      return seen.join('; ');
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

    await officeChecks(browser, origin, page.problems);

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
