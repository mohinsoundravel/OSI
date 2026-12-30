import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from '../index.mjs';
import { fetchSachet, parseCap } from '../sources/sachet.mjs';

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

const ref = (id, msgType, refs, extra = '') => `<alert><identifier>${id}</identifier><status>Actual</status><msgType>${msgType}</msgType><references>sender,${refs},2026-10-23T05:00:00Z</references><info><event>Flood</event>${extra}<area><areaDesc>Salem</areaDesc></area></info></alert>`;

test('a warning cancelled or superseded while unreadable is never sent when it can be read later', async () => {
  for (const msgType of ['Cancel', 'Update']) {
    for (const expires of ['', '<expires>2026-10-23T05:30:00Z</expires>']) {
      let page = 'not xml';
      const poll = poller({ feed: () => ({ text: rss(['A', 'B']) }), doc: (id) => (id === 'A' ? page : ref('B', msgType, 'A', expires)) });
      await poll(START);
      page = cap('A');
      const later = await poll(START + HOUR);
      assert.deepEqual(later.requested, ['A']);
      assert.ok(!later.active.A, `${msgType} ${expires}`);
    }
  }
});

test('a superseded Update that arrives late still removes what it replaced', async () => {
  let page = 'not xml';
  let ids = ['Z'];
  const poll = poller({ feed: () => ({ text: rss(ids) }), doc: (id) => ({ Z: cap('Z'), A: page, B: ref('B', 'Cancel', 'A') })[id] });
  await poll(START);
  ids = ['Z', 'A', 'B'];
  await poll(START + HOUR);
  page = ref('A', 'Update', 'Z');
  const later = await poll(START + 2 * HOUR);
  assert.deepEqual(Object.keys(later.active), []);
});

test('superseded identifiers are forgotten after 7 days', async () => {
  let ids = ['B'];
  const poll = poller({ feed: () => ({ text: rss(ids) }), doc: (id) => (id === 'B' ? ref('B', 'Cancel', 'A') : cap(id)) });
  await poll(START);
  ids = [];
  const later = await poll(START + 8 * 24 * HOUR);
  assert.deepEqual(Object.keys(later.seenLinks), []);
});

test('a CAP link that was given up is not the error shown for a feed outage', async () => {
  let feed = { text: rss(['1']) };
  const poll = poller({ feed: () => { if (!feed) throw new Error('HTTP 503'); return feed; }, doc: () => 'not xml' });
  await poll(START);
  feed = null;
  const r = await poll(START + 24 * HOUR);
  assert.match(r.errors[0], /HTTP 503/);
  assert.match(r.errors[1], /gave up/);
});

/* Polls the fixtures with document 1001 unreadable; feed: false makes the feed fetch fail too. */
async function degradedRuns(plan) {
  const dir = await mkdtemp(path.join(tmpdir(), 'osi-sachet-'));
  try {
    const fixtures = path.join(dir, 'fixtures');
    await cp(path.join(HERE, 'fixtures'), fixtures, { recursive: true });
    const name = 'sachet.ndma.gov.in_cap_public_website_';
    const doc = path.join(fixtures, `${name}FetchXMLFile_identifier_1001`);
    const feed = path.join(fixtures, `${name}rss_rss_india.xml`);
    const xml = await readFile(feed, 'utf8');
    const good = await readFile(doc, 'utf8');
    /* The fixtures' crafted and off-allowlist documents always fail; keep only the normal ones. */
    const only = xml.replace(/<item>(?:(?!<\/item>)[\s\S])*?<\/item>/g, (item) => (/identifier=100\d</.test(item) ? item : ''));
    const notices = [];
    for (const [i, step] of plan.entries()) {
      if (step === 'down') await rm(feed, { force: true });
      else await writeFile(feed, only);
      await writeFile(doc, step === 'good' ? good : '<html><a>t.me/fake_imd</a>');
      const r = await run({
        dataDir: path.join(dir, 'data'), fixturesDir: fixtures,
        configPath: path.join(HERE, 'monitor.test-config.json'), now: new Date(START + i * HOUR / 4).toISOString(), log: () => {}
      });
      notices.push(...r.messages.filter((m) => /degraded: sachet/i.test(m)));
    }
    return notices;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('the degraded notice does not repeat while the feed flaps over an unreadable document', async () => {
  const notices = await degradedRuns(['bad', 'bad', 'bad', 'down', 'bad', 'down', 'bad', 'down', 'bad']);
  assert.equal(notices.length, 1);
});

test('a lasting outage after a partial notice is reported once', async () => {
  const notices = await degradedRuns(['bad', 'bad', 'bad', 'down', 'down', 'down', 'down', 'bad', 'down', 'down', 'down']);
  assert.equal(notices.length, 2);
  assert.match(notices[1], /are paused/);
});

test('full recovery re-arms the degraded notice', async () => {
  const notices = await degradedRuns(['bad', 'bad', 'bad', 'good', 'down', 'down', 'down']);
  assert.equal(notices.length, 2);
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
    assert.match(notice, /Last error: \d+ alert document\(s\) could not be read\n/, 'no raw error text');
    assert.doesNotMatch(notice, /are paused/, 'other SACHET alerts still arrive');

    const gaveUp = await poll(25);
    assert.ok(gaveUp.messages.some((m) => /gave up on \d+ alert document/i.test(m)));
    /* No document is unreadable any more; a feed with nothing new for 25 h is reported stale instead. */
    assert.match(gaveUp.latest.health.sachet.error, /^no new official alert for 25 h/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* CAP 1.2 makes <info> optional; a Cancel needs only its references. */
const bareCancel = (id, refs) => `<alert><identifier>${id}</identifier><sender>s</sender><sent>2026-10-23T12:00:00+05:30</sent><status>Actual</status><msgType>Cancel</msgType><scope>Public</scope><references>sender,${refs},2026-10-23T05:00:00Z</references></alert>`;

test('a Cancel without an info block removes the warning it cancels', async () => {
  let ids = ['A'];
  const poll = poller({ feed: () => ({ text: rss(ids) }), doc: (id) => (id === 'C' ? bareCancel('C', 'A') : cap(id)) });
  assert.ok((await poll(START)).active.A);
  ids = ['A', 'C'];
  const r = await poll(START + HOUR);
  assert.deepEqual(Object.keys(r.active), [], 'the cancelled warning is no longer active');
  assert.equal(r.failing, 0, 'the Cancel is not treated as unreadable');
  assert.deepEqual(r.errors, []);
});

test('an alert that is not a Cancel still needs an info block', () => {
  assert.throws(() => parseCap('<alert><identifier>X</identifier><status>Actual</status><msgType>Alert</msgType></alert>'), /has no <info>/);
});

const DAY = 24 * HOUR;
const undated = (id, effective = '') => `<alert><identifier>${id}</identifier><status>Actual</status><msgType>Alert</msgType>${effective ? `<sent>${effective}</sent>` : ''}<info><event>Flood</event>${effective ? `<effective>${effective}</effective>` : ''}<area><areaDesc>Salem</areaDesc></area></info></alert>`;

test('a warning with no expiry is dropped five days after it took effect', async () => {
  const poll = poller({ feed: () => ({ text: rss(['A']) }), doc: () => undated('A', new Date(START).toISOString()) });
  assert.ok((await poll(START)).active.A);
  assert.ok((await poll(START + 5 * DAY - HOUR)).active.A, 'kept within the cap');
  assert.deepEqual(Object.keys((await poll(START + 5 * DAY)).active), [], 'dropped at the cap');
});

test('a warning with no expiry that is already older than the cap is not taken up', async () => {
  const poll = poller({ feed: () => ({ text: rss(['A']) }), doc: () => undated('A', new Date(START - 6 * DAY).toISOString()) });
  assert.deepEqual(Object.keys((await poll(START)).active), []);
});

test('a warning with no expiry and no date is aged from when it was first read', async () => {
  const poll = poller({ feed: () => ({ text: rss(['A']) }), doc: () => undated('A') });
  assert.ok((await poll(START)).active.A);
  assert.ok((await poll(START + 4 * DAY)).active.A);
  assert.deepEqual(Object.keys((await poll(START + 5 * DAY)).active), []);
});
