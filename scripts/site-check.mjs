#!/usr/bin/env node
/**
 * Loads the live site in headless Chrome with the network open and records what a visitor sees:
 * satellite imagery, the offline-map fallback, "x/y sources live" (or the older "x/y live") in the header, errors and data age.
 * The other browser test blocks outside hosts, so it cannot see any of these fail.
 *
 * Usage: node scripts/site-check.mjs [--url <site>] [--out sitecheck.json] [--previous <file>] [--chrome <path>]
 * Exits 0 whenever a result was written; the result itself says ok true or false.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { findChrome, launchChrome } from './chrome.mjs';
import { AUXILIARY } from '../poller/index.mjs';

export const SITE_URL = 'https://mohinsoundravel.github.io/OSI/';
const TILE_URL = 'https://server.arcgisonline.com/';
const HISTORY = 20;
/* The dashboard's own limit for calling the poller's data stale. */
const STALE_MINUTES = 90;
/* Which poller sources feed each optional dashboard layer: the page's names differ. */
export const LAYER_SOURCES = {
  flights: ['flights', 'aircraft'], satellites: ['satellites'], ships: ['ships'], fires: ['fires'], news: ['news']
};

/* The result is committed to a public branch: keep strings short and drop query strings. */
const clean = (s) => String(s ?? '').replace(/(https?:\/\/[^\s?#'")]+)[?#][^\s'")]*/g, '$1').replace(/\s+/g, ' ').trim().slice(0, 200);
const keep = (list) => [...new Set(list.map(clean))].slice(0, 10);

/* Runs in the page before its own scripts: fallback toasts disappear after a few seconds,
   and the first globe draw has no DOM event. */
const PROBE = `(() => {
  window.__probe = { fallbackToast: false, firstFrameMs: null, bootedMs: null };
  new MutationObserver(() => {
    const p = window.__probe;
    if (/imagery is unreachable/i.test(document.getElementById('toasts')?.textContent || '')) p.fallbackToast = true;
    if (p.bootedMs === null && document.body?.classList.contains('booted')) p.bootedMs = Math.round(performance.now());
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });
  for (const C of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    for (const name of ['drawArrays', 'drawElements']) {
      const real = C?.prototype[name];
      if (!real) continue;
      C.prototype[name] = function (...a) {
        if (window.__probe.firstFrameMs === null && this.canvas.id === 'globe') window.__probe.firstFrameMs = Math.round(performance.now());
        return real.apply(this, a);
      };
    }
  }
})();`;

const PAGE_STATE = `(() => {
  const txt = (el) => (el?.textContent || '').replace(/\\s+/g, ' ').trim();
  return {
    ...window.__probe,
    booted: Boolean(document.body?.classList.contains('booted')),
    header: txt(document.getElementById('statusText')),
    mapButton: txt(document.getElementById('mapStyleBtn')),
    sources: [...document.querySelectorAll('#sourcesList [data-src]')].map((r) => ({
      key: r.dataset.src, status: txt(r.querySelector('[data-f=pill]')), error: txt(r.querySelector('[data-f=err]:not([hidden])'))
    }))
  };
})()`;

async function openPage(browser) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => browser.send(method, params, sessionId);
  const listen = (fn) => browser.listeners.add((msg) => { if (msg.sessionId === sessionId) fn(msg.method, msg.params); });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  const pageErrors = [];
  const consoleErrors = [];
  listen((method, p) => {
    if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails;
      pageErrors.push(d.exception?.description?.split('\n')[0] || d.text);
    } else if (method === 'Runtime.consoleAPICalled' && p.type === 'error') {
      consoleErrors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' '));
    } else if (method === 'Log.entryAdded' && p.entry.level === 'error' && p.entry.source !== 'network') {
      /* Failed requests are counted where they matter (tiles, source pills); CSP blocks land here. */
      consoleErrors.push(`${p.entry.source}: ${p.entry.text}`);
    }
  });
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await send('Network.enable');
  /* A first visit: every request comes from the page and is counted, none from a cache. */
  await send('Network.setBypassServiceWorker', { bypass: true });
  return { send, listen, evaluate, pageErrors, consoleErrors };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One visit. `prepare(page)` runs before the first navigation and `flags` go to Chrome; tests use
 * them to fake the outside hosts.
 */
export async function runCheck({ url = SITE_URL, chrome, prepare, flags = [], minMs = 20000, maxMs = 90000 } = {}) {
  const base = url.endsWith('/') ? url : `${url}/`;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'osi-site-'));
  const browser = await launchChrome(await findChrome(chrome), path.join(tmp, 'profile'), flags);
  try {
    const page = await openPage(browser);
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
    if (prepare) await prepare(page);

    const tiles = new Map();
    let latestId = null;
    let lastTileAt = 0;
    page.listen((method, p) => {
      if (method === 'Network.requestWillBeSent' && p.request.url.startsWith(TILE_URL)) {
        lastTileAt = Date.now();
        tiles.set(p.requestId, { base: p.request.url.includes('/World_Imagery/'), state: 'pending', error: null });
      } else if (method === 'Network.responseReceived') {
        if (/\/latest\.json(\?|$)/.test(p.response.url)) latestId = p.requestId;
        const t = tiles.get(p.requestId);
        if (!t) return;
        if (p.response.status >= 400) t.error = `http_${p.response.status}`;
        else if (!/^image\//.test(p.response.mimeType)) t.error = 'not_an_image';
        /* Settled here: the page drops a bad body unread, which Chrome reports as a cancel. */
        if (t.error) t.state = 'failed';
      } else if (method === 'Network.loadingFinished' && tiles.has(p.requestId)) {
        const t = tiles.get(p.requestId);
        if (!t.error) t.state = 'loaded';
      } else if (method === 'Network.loadingFailed' && tiles.has(p.requestId) && !tiles.get(p.requestId).error) {
        const t = tiles.get(p.requestId);
        /* The dashboard cancels requests for tiles that left the view. */
        if (p.canceled) t.state = 'aborted';
        else {
          t.state = 'failed';
          t.error ||= p.corsErrorStatus ? `cors:${p.corsErrorStatus.corsError}` : p.blockedReason ? `blocked:${p.blockedReason}` : p.errorText;
        }
      }
    });

    const start = Date.now();
    const nav = await page.send('Page.navigate', { url: base });
    let state = {};
    let tab = false;
    while (Date.now() - start < maxMs) {
      await sleep(1000);
      state = await page.evaluate(PAGE_STATE).catch(() => state) || state;
      if (!state.booted) continue;
      /* The source rows are only kept up to date while their tab is open. */
      if (!tab) tab = await page.evaluate(`(document.querySelector('[data-tab=sources]')?.click(), true)`);
      const busy = !state.sources?.length || state.sources.some((s) => s.status === 'idle' || s.status === 'loading')
        || [...tiles.values()].some((t) => t.state === 'pending') || Date.now() - lastTileAt < 5000;
      if (!busy && Date.now() - start >= minMs) break;
    }

    let latest = null;
    if (latestId) {
      try {
        latest = JSON.parse((await page.send('Network.getResponseBody', { requestId: latestId })).body);
      } catch { /* reported below as unreadable */ }
    }

    const office = await openPage(browser);
    await office.send('Page.navigate', { url: `${base}office/` });
    await sleep(Math.min(minMs, 10000));

    return summarise({
      url: base, navError: nav.errorText || null, state, tiles: [...tiles.values()], latest,
      pageErrors: page.pageErrors, consoleErrors: page.consoleErrors,
      officeErrors: [...office.pageErrors, ...office.consoleErrors]
    });
  } finally {
    browser.conn.close();
    browser.proc.kill('SIGKILL');
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

/** Turns what was seen into the published record and its verdict. */
export function summarise({ url, navError, state, tiles, latest, pageErrors, consoleErrors, officeErrors }, now = Date.now()) {
  const count = (list, s) => list.filter((t) => t.state === s).length;
  const baseTiles = tiles.filter((t) => t.base);
  const errors = {};
  for (const t of tiles) if (t.state === 'failed') errors[clean(t.error)] = (errors[clean(t.error)] || 0) + 1;
  const imagery = {
    requested: tiles.length, loaded: count(tiles, 'loaded'), failed: count(tiles, 'failed'), pending: count(tiles, 'pending'),
    baseRequested: baseTiles.length, baseLoaded: count(baseTiles, 'loaded'), errors,
    offlineFallback: Boolean(state.fallbackToast) || state.mapButton === 'Offline'
  };
  imagery.ok = !imagery.offlineFallback && imagery.baseLoaded > 0 && imagery.failed <= imagery.loaded;

  const m = /^(.*?) · (\d+)\/(\d+) (?:sources )?live$/.exec(state.header || '');
  const header = { text: clean(state.header), live: m ? Number(m[2]) : null, configured: m ? Number(m[3]) : null };
  const notLive = (state.sources || []).filter((s) => !['live', 'setup'].includes(s.status))
    .map((s) => ({ key: s.key, status: s.status, error: s.error ? clean(s.error) : null }));
  const generated = Date.parse(latest?.generatedAt);
  const poller = {
    generatedAt: Number.isNaN(generated) ? null : latest.generatedAt,
    ageMinutes: Number.isNaN(generated) ? null : Math.round((now - generated) / 60000),
    failing: Object.entries(latest?.health || {}).filter(([, h]) => !h.ok)
      .map(([key, h]) => ({ key: clean(key), failures: Number(h.failures) || 0, error: h.error ? clean(h.error) : null }))
  };

  /* An outage of an optional source must not hold the check red and hide the next real fault. The page's
     word is not enough: the poller's fresh data has to report every feed of the layer down too. */
  const health = poller.ageMinutes !== null && poller.ageMinutes <= STALE_MINUTES ? latest.health || {} : {};
  const sourceDown = (key) => {
    const feeds = (LAYER_SOURCES[key] || []).filter((n) => health[n]);
    return feeds.length > 0 && feeds.every((n) => AUXILIARY.has(n) && health[n].ok === false);
  };
  const quiet = notLive.filter((s) => ['stale', 'error'].includes(s.status) && sourceDown(s.key)).map((s) => s.key);
  const unexplained = header.live + quiet.length < header.configured || notLive.some((s) => !quiet.includes(s.key));

  const reasons = [];
  if (navError) reasons.push(`page did not load: ${clean(navError)}`);
  else if (!state.booted) reasons.push('page never finished booting');
  if (state.booted && state.firstFrameMs === null) reasons.push('the globe never drew a frame');
  if (!imagery.ok) {
    reasons.push(`imagery failed: ${imagery.loaded}/${imagery.requested} tiles loaded${imagery.offlineFallback ? ', offline map shown' : ''}`);
  }
  if (header.live === null) reasons.push('header has no "x/y live" count');
  else if (header.live < header.configured && unexplained) reasons.push(`${header.live}/${header.configured} sources live, not live: ${notLive.map((s) => s.key).join(', ')}`);
  if (poller.ageMinutes === null) reasons.push('the page got no readable latest.json');
  else if (poller.ageMinutes > STALE_MINUTES) reasons.push(`data is ${poller.ageMinutes} minutes old`);
  /* One failed fetch is routine; three polls in a row is not. */
  const stuck = poller.failing.filter((f) => f.failures >= 3 && !AUXILIARY.has(f.key));
  if (stuck.length) reasons.push(`poller sources failing: ${stuck.map((f) => f.key).join(', ')}`);
  if (pageErrors.length || consoleErrors.length) reasons.push(`${pageErrors.length + consoleErrors.length} errors on the dashboard`);
  if (officeErrors.length) reasons.push(`${officeErrors.length} errors on the office page`);

  return {
    schema: 1, checkedAt: new Date(now).toISOString(), url, ok: reasons.length === 0, reasons,
    boot: { bootedMs: state.bootedMs ?? null, firstFrameMs: state.firstFrameMs ?? null },
    imagery, header, notLive, quiet, poller,
    pageErrors: keep(pageErrors), consoleErrors: keep(consoleErrors), officeErrors: keep(officeErrors)
  };
}

/** Adds the last checks, oldest first and this one last, so "twice in a row" can be read from one file. */
export function withHistory(result, previous) {
  const entry = {
    checkedAt: result.checkedAt, ok: result.ok, imageryOk: result.imagery.ok,
    live: result.header.live, configured: result.header.configured, quiet: result.quiet.length, reasons: result.reasons.slice(0, 4)
  };
  const past = Array.isArray(previous?.history) ? previous.history : [];
  return { ...result, history: [...past, entry].slice(-HISTORY) };
}

async function main() {
  const { values: args } = parseArgs({
    options: { url: { type: 'string' }, out: { type: 'string', default: 'sitecheck.json' }, previous: { type: 'string' }, chrome: { type: 'string' } }
  });
  let previous = null;
  if (args.previous) {
    try {
      previous = JSON.parse(await readFile(args.previous, 'utf8'));
    } catch { /* first check, or an unreadable file: start a new history */ }
  }
  const result = withHistory(await runCheck({ url: args.url, chrome: args.chrome }), previous);
  await mkdir(path.dirname(path.resolve(args.out)), { recursive: true });
  await writeFile(args.out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({ ...result, history: result.history.length }, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
