import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createHttpClient } from '../lib/http.mjs';
import { fetchSachet } from '../sources/sachet.mjs';

/* The poll log has to tell a stale cached copy (large Age, old Last-Modified) from a stale feed. */

const FEED = 'https://sachet.ndma.gov.in/cap_public_website/rss/rss_india.xml';
const RSS = '<rss><channel><item><title>t</title><link>https://sachet.ndma.gov.in/cap_public_website/FetchXMLFile?identifier=1</link><pubDate>Wed, 30 Dec 2026 10:22:00 GMT</pubDate></item></channel></rss>';
const CAP = '<alert><identifier>1</identifier><status>Actual</status><msgType>Alert</msgType><info><event>Flood</event><area><areaDesc>Salem</areaDesc></area></info></alert>';
const SERVED = {
  date: 'Wed, 30 Dec 2026 18:40:00 GMT', 'last-modified': 'Wed, 30 Dec 2026 10:25:00 GMT', age: '29700', etag: '"abc123"'
};

function client(cache = {}) {
  const sent = [];
  const fetchImpl = async (url, opts) => {
    sent.push({ url, headers: opts.headers });
    if (url !== FEED) return new Response(CAP, { status: 200 });
    if (opts.headers['If-None-Match'] === SERVED.etag) return new Response(null, { status: 304, headers: { date: SERVED.date, age: '30000', etag: SERVED.etag } });
    return new Response(RSS, { status: 200, headers: SERVED });
  };
  return { http: createHttpClient({ allowedHosts: ['sachet.ndma.gov.in'], userAgent: 't', cache, fetchImpl }), sent };
}

test('getText reports the caching headers of the response, also on a 304', async () => {
  const { http } = client();
  const full = await http.getText(FEED, { conditional: true });
  assert.deepEqual(full.meta, { status: 200, date: SERVED.date, lastModified: SERVED['last-modified'], age: '29700', etag: '"abc123"' });
  const again = await http.getText(FEED, { conditional: true });
  assert.equal(again.notModified, true);
  assert.deepEqual(again.meta, { status: 304, date: SERVED.date, age: '30000', etag: '"abc123"' });
});

test('the SACHET poll log names the newest item and how the feed was served', async () => {
  const { http } = client();
  const lines = [];
  const first = await fetchSachet({ http, feeds: [FEED], now: Date.parse('2026-12-30T18:40:00Z'), log: (l) => lines.push(l) });
  assert.match(lines.at(-1), /; feed 200, newest item 2026-12-30T10:22:00\.000Z, Date Wed, 30 Dec 2026 18:40:00 GMT, Last-Modified Wed, 30 Dec 2026 10:25:00 GMT, Age 29700 s, ETag "abc123"$/);

  await fetchSachet({ http, feeds: [FEED], seenLinks: first.seenLinks, freshness: first.freshness, now: Date.parse('2026-12-30T19:10:00Z'), log: (l) => lines.push(l) });
  assert.match(lines.at(-1), /; feed 304, newest item 2026-12-30T10:22:00\.000Z, Date Wed, 30 Dec 2026 18:40:00 GMT, Age 30000 s, ETag "abc123"$/);
});

test('the SACHET feed asks caches for a fresh copy and still revalidates; CAP documents do not', async () => {
  const { http, sent } = client();
  await fetchSachet({ http, feeds: [FEED], now: Date.parse('2026-12-30T18:40:00Z') });
  await http.getText(FEED, { conditional: true, fresh: true });
  const [feed, doc, again] = sent;
  assert.equal(feed.url, FEED);
  assert.equal(feed.headers['Cache-Control'], 'no-cache');
  assert.equal(doc.headers['Cache-Control'], undefined, 'immutable CAP documents may come from a cache');
  assert.deepEqual([again.headers['Cache-Control'], again.headers['If-None-Match']], ['no-cache', '"abc123"'], 'an unchanged feed still costs a 304');
  assert.equal(new URL(feed.url).search, '', 'no cache-busting query');
});
