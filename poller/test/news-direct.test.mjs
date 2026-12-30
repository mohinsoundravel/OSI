import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';

/* The real hazards.js and core.js; the globe and layer modules need a browser, so they are stubbed. */
const stub = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const STUBS = {
  './globe.js': stub('export const globeGroup = null; export const latLngToVector3 = null; export const withLift = null;'),
  './layers.js': stub('export const backendBase = () => globalThis.newsBase; export const getLatest = null; export const feedStaleWarning = null; export const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");')
};
register(stub(`const stubs = ${JSON.stringify(STUBS)};
export async function resolve(spec, ctx, next) {
  return ctx.parentURL?.endsWith('/src/app/hazards.js') && stubs[spec] ? { url: stubs[spec], shortCircuit: true } : next(spec, ctx);
}`));
globalThis.THREE = { Group: class {} };
globalThis.location = { hash: '', search: '' };

/* The 6 s spacing between GDELT queries is skipped; every other timer keeps its delay. */
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => realTimeout(fn, ms === 6000 ? 0 : ms, ...args);

const { fetchNewsItems } = await import('../../src/app/hazards.js');

const HOUR = 3600 * 1000;
const headline = (title) => ({ id: 'abc', title, url: 'https://example.com/a', at: new Date().toISOString(), category: 'hazard', place: 'Chennai', state: 'Tamil Nadu', lat: 13.08, lng: 80.27 });
const snapshot = (ageMs, items = [headline('Flood in Chennai')]) => ({ schema: 1, fetchedAt: new Date(Date.now() - ageMs).toISOString(), items });

/* Serves news.json and the gazetteer files; `gdelt(n)` answers the nth direct query. */
function network({ news, gdelt = () => new Response('', { status: 429 }), base = 'https://data.example' }) {
  const sent = [];
  globalThis.newsBase = base;
  globalThis.fetch = async (url) => {
    if (url.startsWith('https://api.gdeltproject.org/')) return gdelt(sent.push(url));
    if (url.startsWith('poller/data/')) return new Response(await readFile(new URL(`../../${url}`, import.meta.url), 'utf8'));
    return news ? Response.json(news) : new Response('', { status: 404 });
  };
  return sent;
}

test('a recent poller copy is used alone: no request goes to GDELT', async () => {
  const sent = network({ news: snapshot(HOUR) });
  const items = await fetchNewsItems();
  assert.deepEqual(items.map((i) => i.title), ['Flood in Chennai']);
  assert.equal(sent.length, 0);
});

test('after one failed GDELT query no further query is sent', async () => {
  const sent = network({ news: null });
  assert.deepEqual(await fetchNewsItems(), []);
  assert.equal(sent.length, 1);
});

test('a missing, empty, old or undated poller copy still asks GDELT', async () => {
  const undated = [undefined, null, 'not a date'].map((fetchedAt) => ({ ...snapshot(0), fetchedAt }));
  for (const news of [null, snapshot(0, []), snapshot(4 * HOUR), ...undated]) {
    const sent = network({ news });
    const items = await fetchNewsItems();
    assert.equal(sent.length, 1);
    assert.equal(items.length, news?.items.length || 0, 'whatever the poller had is kept');
  }
});

test('with no poller URL and GDELT refusing, the layer reports it', async () => {
  const sent = network({ news: null, base: '' });
  await assert.rejects(fetchNewsItems(), /GDELT unreachable and no poller data URL set/);
  assert.equal(sent.length, 1);
});
