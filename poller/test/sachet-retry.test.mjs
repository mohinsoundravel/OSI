import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from '../index.mjs';
import { fetchSachet } from '../sources/sachet.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FEED = 'https://sachet.ndma.gov.in/cap_public_website/rss/rss_india.xml';
const START = Date.parse('2026-10-23T06:00:00Z');
const HOUR = 3600 * 1000;

const capUrl = (id) => `https://sachet.ndma.gov.in/cap_public_website/FetchXMLFile?identifier=${id}`;
const rss = (ids) => `<rss><channel>${ids.map((id) => `<item><title>t</title><link>${capUrl(id)}</link></item>`).join('')}</channel></rss>`;
const cap = (id) => `<alert><identifier>${id}</identifier><status>Actual</status><msgType>Alert</msgType><info><event>Flood</event><area><areaDesc>Salem</areaDesc></area></info></alert>`;

/* One poll per call, carrying state over the way index.mjs does. */
function poller({ feed, doc }) {
  let state = {};
  const requested = [];
  const http = {
    getText: async (url) => {
      if (url === FEED) return feed();
      requested.push(url.split('=')[1]);
      return { text: doc(url.split('=')[1]) };
    }
  };
  return async (now) => {
    requested.length = 0;
    const r = await fetchSachet({ http, feeds: [FEED], prev: state.active, seenLinks: state.seenLinks, failedLinks: state.failedLinks, now });
    state = r;
    return { ...r, requested: [...requested] };
  };
}

test('an unreadable CAP document is retried, also when the feed is unchanged, until it can be read', async () => {
  let page = '<html>Site under maintenance</html>';
  let feed = { text: rss(['1']) };
  const poll = poller({ feed: () => feed, doc: () => page });

  const bad = await poll(START);
  assert.ok(!bad.seenLinks[capUrl('1')], 'not marked seen');
  assert.equal(bad.failing, 1);

  feed = { notModified: true };
  page = cap('1');
  const good = await poll(START + HOUR);
  assert.ok(good.active['1'], 'alert recovered');
  assert.equal(good.failing, 0);
  assert.ok(good.seenLinks[capUrl('1')]);
});

test('a CAP document that keeps failing is given up after 24 hours and reported', async () => {
  const poll = poller({ feed: () => ({ text: rss(['1']) }), doc: () => 'not xml' });
  await poll(START);
  const before = await poll(START + 23 * HOUR);
  assert.deepEqual([before.failing, before.gaveUp.length], [1, 0]);

  const last = await poll(START + 24 * HOUR);
  assert.deepEqual([last.failing, last.gaveUp.length], [0, 1]);
  assert.match(last.errors[0], /gave up/);
  assert.deepEqual((await poll(START + 25 * HOUR)).requested, [], 'not requested again');
});

test('retries never crowd out documents that have not been tried yet', async () => {
  let ids = Array.from({ length: 40 }, (_, i) => `bad${i}`);
  const poll = poller({ feed: () => ({ text: rss(ids) }), doc: (id) => (id.startsWith('bad') ? 'not xml' : cap(id)) });
  await poll(START);
  ids = [...ids, 'new'];
  const r = await poll(START + HOUR);
  assert.ok(r.active.new);
  assert.equal(r.requested.length, 40);
});

test('unreadable CAP documents turn SACHET health not ok and reach the owner', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'osi-sachet-'));
  try {
    const fixtures = path.join(dir, 'fixtures');
    await cp(path.join(HERE, 'fixtures'), fixtures, { recursive: true });
    const doc = path.join(fixtures, 'sachet.ndma.gov.in_cap_public_website_FetchXMLFile_identifier_1001');
    await writeFile(doc, '<html>Site under maintenance</html>');
    const poll = (hours) => run({
      dataDir: path.join(dir, 'data'), fixturesDir: fixtures, configPath: path.join(HERE, 'monitor.test-config.json'),
      now: new Date(START + hours * HOUR).toISOString(), log: () => {}
    });

    const first = await poll(0);
    assert.equal(first.latest.health.sachet.ok, false);
    assert.match(first.latest.health.sachet.error, /cannot be read/);
    assert.equal(first.allFailed, false);
    await poll(1);
    const notice = (await poll(2)).messages.find((m) => /degraded: sachet/i.test(m));
    assert.match(notice, /cannot be read/);
    assert.doesNotMatch(notice, /are paused/, 'other SACHET alerts still arrive');

    const gaveUp = await poll(25);
    assert.ok(gaveUp.messages.some((m) => /gave up on \d+ alert document/i.test(m)));
    assert.equal(gaveUp.latest.health.sachet.ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
