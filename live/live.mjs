/* Live check on a runner: which models the key can use, then each agent once against the current data branch. Sends nothing, writes no state. */
import { readFile } from 'node:fs/promises';
import { createLlm, GEMINI_OPENAI_URL } from '../poller/agents/llm.mjs';
import { runBriefAgent } from '../poller/agents/brief.mjs';
import { verifyAlert } from '../poller/agents/verifier.mjs';
import { investigate } from '../poller/agents/maintain.mjs';

const key = process.env.GEMINI_API_KEY;
console.log('key present:', Boolean(key));
if (!key) process.exit(0);
const res = await fetch(new URL('models', GEMINI_OPENAI_URL), { headers: { Authorization: `Bearer ${key}` } });
const models = await res.json().catch(() => ({}));
console.log('models HTTP', res.status, (models.data || []).map((m) => m.id).filter((id) => /gemini/.test(id)).join(' '));

const data = process.argv[2];
const latest = JSON.parse(await readFile(`${data}/latest.json`, 'utf8'));
const news = JSON.parse(await readFile(`${data}/news.json`, 'utf8')).items;
const L = latest.layers;
const view = {
  active: latest.active, sachet: L.sachet.map((a) => ({ ...a, identifier: a.id })), rain: L.rain, rivers: L.rivers,
  cyclones: L.cyclones, sea: L.sea, reservoirs: L.reservoirs, quakes: [], gdacs: [], news
};
const usage = {};
const fast = process.env.FAST || 'gemini-flash-lite-latest';
const strong = process.env.STRONG || 'gemini-flash-latest';
const llm = createLlm({ apiKey: key, usage, dailyCaps: { brief: 10, verify: 10, maintain: 16 }, minGapMs: 4500, deadlineMs: Date.now() + 9 * 60000, log: console.log });
let t0 = Date.now();
try {
  const b = await runBriefAgent({ llm, model: fast, view, now: Date.now(), log: console.log });
  console.log(`\n=== BRIEF (${fast}, ${b.steps} steps, ${Date.now() - t0} ms)\n${b.text}\n`);
} catch (e) { console.log('BRIEF FAILED', e.message); }
const alert = { ...latest.active[0], severity: 'high' };
t0 = Date.now();
try {
  const c = await verifyAlert({ llm, model: fast, view, alert, now: Date.now(), log: console.log });
  console.log(`\n=== VERIFY ${alert.key} (${Date.now() - t0} ms)\n${JSON.stringify(c)}\n`);
} catch (e) { console.log('VERIFY FAILED', e.message); }
t0 = Date.now();
try {
  const r = await investigate({
    source: 'news', health: { news: { failures: 7, error: 'only 1 placed headline in 24 h (test run; the source may be fine)' } },
    config: JSON.parse(await readFile('config/monitor.json', 'utf8')), llm, model: strong, log: console.log
  });
  console.log(`\n=== MAINTAIN (${strong}, ${Date.now() - t0} ms)\n${JSON.stringify(r, null, 1)}`);
} catch (e) { console.log('MAINTAIN FAILED', e.message); }
console.log('requests used', JSON.stringify(usage));
