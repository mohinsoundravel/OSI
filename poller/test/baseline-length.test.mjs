import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from '../index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = path.join(HERE, 'monitor.test-config.json');
const DOC = 'sachet.ndma.gov.in_cap_public_website_FetchXMLFile_identifier_';
const FEED = 'sachet.ndma.gov.in_cap_public_website_rss_rss_india.xml';
const IDS = Array.from({ length: 10 }, (_, i) => 2001 + i);

test('the start message fits Telegram when ten warnings have very long area lists', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'osi-baseline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixtures = path.join(dir, 'fixtures');
  const dataDir = path.join(dir, 'data');
  await cp(path.join(HERE, 'fixtures'), fixtures, { recursive: true });

  const template = await readFile(path.join(fixtures, `${DOC}1002`), 'utf8');
  /* One area description is read up to 300 characters; two areas make a 600-character list. */
  const area = 'Salem district of Tamil Nadu, '.repeat(10);
  for (const id of IDS) {
    await writeFile(path.join(fixtures, `${DOC}${id}`), template
      .replaceAll('IN-1002_43', `IN-${id}`)
      .replaceAll('<cap:severity>Severe', '<cap:severity>Extreme')
      .replaceAll('Salem district of Tamil Nadu', area)
      .replace(/<cap:area>[\s\S]*?<\/cap:area>/, '$&$&'));
  }
  const items = IDS.map((id) => `<item><title>Flood ${id}</title><link>https://sachet.ndma.gov.in/cap_public_website/FetchXMLFile?identifier=${id}</link><guid>${id}</guid></item>`);
  await writeFile(path.join(fixtures, FEED), `<?xml version="1.0"?><rss version="2.0"><channel>${items.join('')}</channel></rss>`);

  const accepted = [];
  const telegramFetch = async (url, init) => {
    if (!String(url).endsWith('/sendMessage')) return new Response('{"ok":true,"result":[]}');
    const { text } = JSON.parse(init.body);
    if (text.length > 4096) return new Response('{"ok":false}', { status: 400 });
    accepted.push(text);
    return new Response('{"ok":true}');
  };
  t.mock.method(globalThis, 'fetch', telegramFetch);

  const result = await run({
    dataDir, fixturesDir: fixtures, configPath: CONFIG, now: '2026-10-23T06:00:00Z', log: () => {},
    telegramToken: 'test-token', telegramChatId: '1', telegramFetch
  });

  assert.ok(result.candidates.filter((c) => c.title.length > 600).length >= 10);
  const start = accepted.find((m) => m.startsWith('OSI monitor started.'));
  assert.ok(start, 'the start message was accepted');
  assert.ok(start.includes(`${result.candidates.length} alert(s) currently active`));
  assert.equal(start.split('\n').filter((l) => /^- \[critical\] .*Salem.*… \(official\)$/.test(l)).length, 10);
  const state = JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8'));
  assert.deepEqual(state.outbox, []);
});
