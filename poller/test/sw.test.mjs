import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const RAW = 'https://raw.githubusercontent.com/me/repo/data/latest.json';

/* Runs the real sw.js against a minimal Cache: a put replaces the same URL and appends, and
   ignoreSearch returns the oldest match, as in browsers. */
async function worker() {
  const stores = new Map();
  const bare = (u) => u.split('?')[0];
  const urlOf = (r) => (typeof r === 'string' ? r : r.url);
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const map = stores.get(name);
    return {
      put: async (r, res) => { map.delete(urlOf(r)); map.set(urlOf(r), await res.text()); },
      match: async (r, opts = {}) => {
        const hit = [...map].find(([u]) => (opts.ignoreSearch ? bare(u) === bare(urlOf(r)) : u === urlOf(r)));
        return hit && new Response(hit[1]);
      }
    };
  };
  const on = {};
  const env = {
    URL, Response, Promise, Error,
    caches: { open },
    self: { location: { origin: 'https://me.github.io' }, addEventListener: (type, fn) => { on[type] = fn; } },
    setTimeout: (fn) => setTimeout(fn, 20), // the worker's seconds-long network limit, shortened
    fetch: null
  };
  vm.runInNewContext(await readFile(new URL('../../sw.js', import.meta.url), 'utf8'), env);
  const get = async (url, net) => {
    env.fetch = net;
    let response;
    const waits = [];
    on.fetch({ request: { url, method: 'GET' }, respondWith: (p) => { response = p; }, waitUntil: (p) => waits.push(p) });
    const res = await response;
    const body = await res.text();
    return {
      body, res, saved: res.headers.get('x-osi-saved-copy'),
      settled: async () => { await Promise.all(waits); await new Promise((r) => setTimeout(r, 5)); }
    };
  };
  const entries = () => [...stores.values()].reduce((n, m) => n + m.size, 0);
  return { get, entries };
}

const online = (body) => async () => new Response(body);
const offline = async () => { throw new TypeError('offline'); };

test('offline, data requests get the last saved copy and each file is stored once', async () => {
  const sw = await worker();
  await (await sw.get(`${RAW}?t=1`, online('old'))).settled();
  await (await sw.get(`${RAW}?t=2`, online('new'))).settled();
  assert.equal((await sw.get(`${RAW}?t=3`, offline)).body, 'new');
  assert.equal(sw.entries(), 1);
});

test('a slow link gets the saved copy, and the late response replaces it', async () => {
  const sw = await worker();
  await (await sw.get(`${RAW}?t=1`, online('old'))).settled();
  const late = () => new Promise((r) => setTimeout(() => r(new Response('new')), 60));
  const slow = await sw.get(`${RAW}?t=2`, late);
  assert.equal(slow.body, 'old');
  await new Promise((r) => setTimeout(r, 80));
  await slow.settled();
  assert.equal((await sw.get(`${RAW}?t=3`, offline)).body, 'new');
});

test('a copy served offline is marked as saved; a fresh one is not', async () => {
  const sw = await worker();
  const fresh = await sw.get(`${RAW}?t=1`, online('feed'));
  await fresh.settled();
  assert.equal(fresh.saved, null);
  assert.equal((await sw.get(`${RAW}?t=2`, offline)).saved, '1');
});

test('an HTTP error from the data host gets the saved copy, marked, and is not saved itself', async () => {
  const sw = await worker();
  await (await sw.get(`${RAW}?t=1`, online('feed'))).settled();
  for (const status of [500, 503, 429, 404]) {
    const got = await sw.get(`${RAW}?t=2`, async () => new Response('host error', { status }));
    await got.settled();
    assert.equal(got.body, 'feed', `HTTP ${status}`);
    assert.equal(got.res.status, 200);
    assert.equal(got.saved, '1');
  }
  assert.equal((await sw.get(`${RAW}?t=3`, offline)).body, 'feed');
});

test('with no saved copy an HTTP error reaches the page as it is', async () => {
  const sw = await worker();
  const got = await sw.get(`${RAW}?t=1`, async () => new Response('host error', { status: 500 }));
  assert.equal(got.res.status, 500);
  assert.equal(got.saved, null);
});

test('an opaque response is passed through untouched, even with a saved copy', async () => {
  const sw = await worker();
  await (await sw.get(`${RAW}?t=1`, online('feed'))).settled();
  const opaque = { ok: false, status: 0, type: 'opaque', headers: new Headers(), text: async () => '' };
  const got = await sw.get(`${RAW}?t=2`, async () => opaque);
  assert.equal(got.res, opaque);
});

const TILE = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/0/0/0';

/* A cache that keeps whole responses, and can refuse writes as a full disk does. */
async function tileWorker({ full = false, seeded } = {}) {
  const map = new Map(seeded ? [[TILE, seeded]] : []);
  const on = {};
  const env = {
    URL, Response, Promise, Error, Math,
    caches: { open: async () => ({
      match: async (r) => map.get(r.url)?.clone(),
      put: async (r, res) => { if (full) throw new Error('QuotaExceededError'); map.set(r.url, res); },
      keys: async () => []
    }) },
    self: { location: { origin: 'https://me.github.io' }, addEventListener: (type, fn) => { on[type] = fn; } },
    fetch: null
  };
  vm.runInNewContext(await readFile(new URL('../../sw.js', import.meta.url), 'utf8'), env);
  const get = async (net, cache = 'default') => {
    env.fetch = net;
    let response = null;
    on.fetch({ request: { url: TILE, method: 'GET', cache }, respondWith: (p) => { response = p; }, waitUntil: () => {} });
    return response && (await response).text();
  };
  return { get, size: () => map.size };
}

const tile = (body) => new Response(body, { headers: { 'content-type': 'image/jpeg' } });
const page = () => new Response('<html>sign in</html>', { headers: { 'content-type': 'text/html' } });

test('a failed, opaque or non-image tile response is never cached', async () => {
  const sw = await tileWorker();
  await sw.get(async () => new Response('', { status: 403 }));
  await sw.get(async () => ({ ok: false, status: 0, type: 'opaque', headers: new Headers(), text: async () => '' }));
  await sw.get(async () => page());
  assert.equal(sw.size(), 0);
  assert.equal(await sw.get(async () => tile('img')), 'img');
  assert.equal(sw.size(), 1);
});

test('a bad copy already cached is replaced, not served forever', async () => {
  const sw = await tileWorker({ seeded: page() });
  assert.equal(await sw.get(async () => tile('img')), 'img');
  assert.equal(await sw.get(offline), 'img');
});

test('a full cache does not turn a good tile into a failed one', async () => {
  const sw = await tileWorker({ full: true });
  assert.equal(await sw.get(async () => tile('img')), 'img');
});

test('a no-store probe goes to the network, past the worker', async () => {
  const sw = await tileWorker({ seeded: tile('old') });
  assert.equal(await sw.get(offline, 'no-store'), null);
});

test("the site's own files are checked with the server; data keeps the browser's caching", async () => {
  const sw = await worker();
  const seen = [];
  const net = async (_req, init) => { seen.push(init?.cache); return new Response('x'); };
  await (await sw.get('https://me.github.io/src/main.js', net)).settled();
  await (await sw.get(`${RAW}?t=1`, net)).settled();
  assert.deepEqual(seen, ['no-cache', undefined]);
});
