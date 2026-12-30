import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from '../index.mjs';
import { fetchSachet } from '../sources/sachet.mjs';

/* A national feed that stops listing new documents still answers 200 or 304, so nothing failed:
   the silence itself has to be reported. */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FEED = 'https://sachet.ndma.gov.in/cap_public_website/rss/rss_india.xml';
const START = Date.parse('2026-10-23T06:00:00Z');
const HOUR = 3600 * 1000;

const capUrl = (id) => `https://sachet.ndma.gov.in/cap_public_website/FetchXMLFile?identifier=${id}`;
const rss = (items) => `<rss><channel>${items.map(([id, pub]) => `<item><title>t</title><link>${capUrl(id)}</link><pubDate>${pub}</pubDate></item>`).join('')}</channel></rss>`;
const cap = (id) => `<alert><identifier>${id}</identifier><status>Actual</status><msgType>Alert</msgType><info><event>Flood</event><area><areaDesc>Salem</areaDesc></area></info></alert>`;

function poller(feed, state = {}) {
  const http = { getText: async (url) => (url === FEED ? feed() : { text: cap(url.split('=')[1]) }) };
  return async (now) => {
    const r = await fetchSachet({ http, feeds: [FEED], prev: state.active, seenLinks: state.seenLinks, failedLinks: state.failedLinks, freshness: state.freshness, now });
    state = r;
    return r;
  };
}

test('SACHET is reported stale after 12 hours without a new document, and fresh again when one appears', async () => {
  let feed = { text: rss([['1', 'Fri, 23 Oct 2026 05:00:00 GMT']]) };
  const poll = poller(() => feed);

  const first = await poll(START);
  assert.equal(first.stale, null);
  assert.deepEqual(first.freshness, { lastNewAt: '2026-10-23T06:00:00.000Z', newestInFeed: '2026-10-23T05:00:00.000Z' });

  feed = { notModified: true };
  const quiet = await poll(START + 12 * HOUR - 60000);
  assert.equal(quiet.stale, null, 'under 12 h is not stale');
  assert.equal(quiet.freshness.newestInFeed, '2026-10-23T05:00:00.000Z', 'kept across an unchanged feed');

  const stale = await poll(START + 12 * HOUR);
  assert.equal(stale.stale, 'no new official alert for 12 h (newest in feed: 2026-10-23T05:00:00.000Z)');
  assert.equal((await poll(START + 15 * HOUR)).stale, 'no new official alert for 15 h (newest in feed: 2026-10-23T05:00:00.000Z)');

  feed = { text: rss([['2', 'Fri, 23 Oct 2026 21:10:00 GMT'], ['1', 'Fri, 23 Oct 2026 05:00:00 GMT']]) };
  const back = await poll(START + 16 * HOUR);
  assert.equal(back.stale, null);
  assert.deepEqual(back.freshness, { lastNewAt: '2026-10-23T22:00:00.000Z', newestInFeed: '2026-10-23T21:10:00.000Z' });
});

test('a feed that only repeats documents already read does not reset the clock', async () => {
  const poll = poller(() => ({ text: rss([['1', 'Fri, 23 Oct 2026 05:00:00 GMT']]) }));
  await poll(START);
  assert.match((await poll(START + 13 * HOUR)).stale, /^no new official alert for 13 h/);
});

test('without a recorded time, the clock starts at the last document read, not at the upgrade', async () => {
  const poll = poller(() => ({ notModified: true }), { seenLinks: { [capUrl('1')]: START, 'superseded:x': START + 3 * HOUR } });
  assert.equal((await poll(START + 12 * HOUR)).stale, 'no new official alert for 12 h (newest in feed: unknown)');
});

async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), 'osi-stale-'));
  const fixtures = path.join(dir, 'fixtures');
  await cp(path.join(HERE, 'fixtures'), fixtures, { recursive: true });
  const feed = path.join(fixtures, 'sachet.ndma.gov.in_cap_public_website_rss_rss_india.xml');
  const xml = (await readFile(feed, 'utf8')).replace(/\s*<item>(?:(?!<\/item>)[\s\S])*?<guid>100[45]<\/guid>[\s\S]*?<\/item>/g, '');
  await writeFile(feed, xml);
  return { dir, dataDir: path.join(dir, 'data'), fixtures, feed, xml };
}

test('a SACHET feed silent for 12 hours gives one degraded notice and recovers with the next new document', async () => {
  const env = await setup();
  const at = (h) => ({ dataDir: env.dataDir, fixturesDir: env.fixtures, configPath: path.join(HERE, 'monitor.test-config.json'), now: new Date(START + h * HOUR).toISOString(), log: () => {} });
  try {
    await run(at(0));
    const ok = await run(at(11.5));
    assert.ok(!ok.failures.includes('sachet'));

    const notices = [];
    let last;
    for (const h of [12, 12.5, 13, 13.5]) {
      last = await run(at(h));
      assert.ok(last.failures.includes('sachet'), `stale at +${h} h`);
      notices.push(...last.messages.filter((m) => /degraded: sachet/i.test(m)));
    }
    assert.equal(notices.length, 1, 'one degraded notice');
    assert.match(notices[0], /no new official alert for 13 h \(newest in feed: 2026-10-23T04:00:00\.000Z\)/);
    assert.equal(last.latest.health.sachet.ok, false);
    assert.match(last.latest.health.sachet.error, /^no new official alert for 13 h/);

    const doc = await readFile(path.join(env.fixtures, 'sachet.ndma.gov.in_cap_public_website_FetchXMLFile_identifier_1007'), 'utf8');
    await writeFile(path.join(env.fixtures, 'sachet.ndma.gov.in_cap_public_website_FetchXMLFile_identifier_1010'), doc.replaceAll('IN-1007_8', 'IN-1010_8'));
    await writeFile(env.feed, env.xml.replace('<item>', `<item><title>New</title><link>${capUrl('1010')}</link><guid>1010</guid><pubDate>Sat, 24 Oct 2026 01:30:00 GMT</pubDate></item><item>`));
    const back = await run(at(20));
    assert.ok(!back.failures.includes('sachet'));
    assert.ok(back.messages.some((m) => /recovered: sachet/i.test(m)));
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});
