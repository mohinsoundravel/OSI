import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { GEMINI_OPENAI_URL } from '../agents/llm.mjs';
import { run } from '../index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OFFICIAL = 'sachet:IN-1001_6';
const DERIVED = 'river:vaigai-dam:high';

/* A live poller over the fixtures whose baseline is already recorded. `refire` makes keys new again. */
async function setup({ stormWindKmh } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'osi-wait-'));
  const fixtures = path.join(dir, 'fixtures');
  const dataDir = path.join(dir, 'data');
  await cp(path.join(HERE, 'fixtures'), fixtures, { recursive: true });
  const configPath = path.join(HERE, 'monitor.test-config.json');
  if (stormWindKmh) {
    const file = path.join(fixtures, 'www.gdacs.org_gdacsapi_api_events_geteventlist_SEARCH');
    const list = JSON.parse(await readFile(file, 'utf8'));
    for (const f of list.features) if (f.properties.eventtype === 'TC') f.properties.severitydata = { ...f.properties.severitydata, severity: stormWindKmh };
    await writeFile(file, JSON.stringify(list));
  }
  const opts = { dataDir, fixturesDir: fixtures, configPath, log: () => {} };
  await run({ ...opts, now: '2026-10-23T06:00:00Z' });

  const sent = [];
  const telegram = { up: true };
  const telegramFetch = async (url, init) => {
    if (String(url).endsWith('/sendMessage')) {
      if (!telegram.up) return new Response('busy', { status: 502 });
      /* Alert messages only: the baseline notice and the morning digest are not under test. */
      const { text } = JSON.parse(init.body);
      if (/^(\(delayed\) )?(\[|Monitor digest)/.test(text)) sent.push(text);
    }
    return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
  };
  const stateFile = path.join(dataDir, 'state.json');
  return {
    sent,
    telegram,
    async refire(...keys) {
      const state = JSON.parse(await readFile(stateFile, 'utf8'));
      for (const k of keys) delete state.notified[k];
      await writeFile(stateFile, JSON.stringify(state));
    },
    /* The verifier's model never answers. A run that finishes anyway did not wait for it. */
    async runWithSilentModel(now) {
      const hung = [];
      let asked = 0;
      const llmFetch = (url, init) => {
        if (!JSON.parse(init.body).messages[0].content.startsWith('You check alerts')) return Promise.reject(new Error('no brief'));
        asked++;
        return new Promise((_, reject) => hung.push(reject));
      };
      const done = run({
        ...opts, now, telegramToken: 't', telegramChatId: '1', telegramFetch, llmFetch, llmMinGapMs: 0,
        llmProviders: [{ name: 'gemini', apiKey: 'k', baseUrl: GEMINI_OPENAI_URL, model: 'm' }]
      });
      let timer;
      const outcome = await Promise.race([
        done.then(() => 'finished'),
        new Promise((resolve) => { timer = setTimeout(resolve, 5000, 'waiting for the model'); })
      ]);
      clearTimeout(timer);
      const sentWhileSilent = [...sent];
      for (const reject of hung) reject(new Error('released'));
      await done;
      return { outcome, asked, sentWhileSilent };
    },
    cleanup: () => rm(dir, { recursive: true, force: true })
  };
}

const count = (texts, part) => texts.filter((t) => t.includes(part)).length;

test('an official alert is sent without waiting for the AI check of a derived one', async () => {
  const env = await setup();
  try {
    await env.refire(OFFICIAL, DERIVED);
    const r = await env.runWithSilentModel('2026-10-23T06:30:00Z');
    assert.equal(r.outcome, 'finished');
    assert.equal(r.asked, 0);
    assert.equal(r.sentWhileSilent.length, 2, 'one message each, nothing follows');
    assert.equal(count(r.sentWhileSilent, '\nOfficial - '), 1);
    assert.equal(count(r.sentWhileSilent, 'Vaigai'), 1);
  } finally {
    await env.cleanup();
  }
});

test('a queued official alert is retried without waiting for the AI check of a new derived one', async () => {
  const env = await setup();
  try {
    env.telegram.up = false;
    await env.refire(OFFICIAL);
    await env.runWithSilentModel('2026-10-23T06:30:00Z');
    env.telegram.up = true;
    await env.refire(DERIVED);
    const r = await env.runWithSilentModel('2026-10-23T06:45:00Z');
    assert.equal(r.outcome, 'finished');
    assert.equal(r.asked, 0);
    assert.equal(count(r.sentWhileSilent, '\nOfficial - '), 1);
    assert.equal(count(r.sentWhileSilent, 'Vaigai'), 1);
  } finally {
    await env.cleanup();
  }
});

test('a critical derived alert is sent without waiting for the AI check', async () => {
  /* A severe storm this close to the coast is critical. */
  const env = await setup({ stormWindKmh: 120 });
  try {
    await env.refire('cyclone:1000123:150:severe');
    const r = await env.runWithSilentModel('2026-10-23T06:30:00Z');
    assert.equal(r.outcome, 'finished');
    assert.equal(r.asked, 0);
    assert.equal(count(r.sentWhileSilent, '[CRITICAL] Severe cyclone'), 1);
  } finally {
    await env.cleanup();
  }
});

test('a high derived alert with only an unsendable official one beside it is still checked', async () => {
  const env = await setup();
  try {
    /* Low severity is below the send floor, so nothing official is waiting to go. */
    await env.refire('sachet:IN-1009_43', DERIVED);
    const r = await env.runWithSilentModel('2026-10-23T06:30:00Z');
    assert.equal(r.asked, 1);
  } finally {
    await env.cleanup();
  }
});
