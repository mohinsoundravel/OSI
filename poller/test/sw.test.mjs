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
    const body = await (await response).text();
    return { body, settled: async () => { await Promise.all(waits); await new Promise((r) => setTimeout(r, 5)); } };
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
