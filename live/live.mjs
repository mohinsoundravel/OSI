/* Live check on a runner: which models the key can use, then each agent once against the current data branch. Sends nothing, writes no state. */
import { readFile } from 'node:fs/promises';
import { createLlm, providersFromEnv } from '../poller/agents/llm.mjs';
import { runBriefAgent } from '../poller/agents/brief.mjs';
import { verifyAlert } from '../poller/agents/verifier.mjs';
import { investigate } from '../poller/agents/maintain.mjs';

const fastProviders = providersFromEnv(process.env, 'fast');
console.log('providers:', fastProviders.map((p) => `${p.name}:${p.model}`).join(', ') || 'none');
if (!fastProviders.length) process.exit(0);
const data = process.argv[2];
const latest = JSON.parse(await readFile(`${data}/latest.json`, 'utf8'));
const news = JSON.parse(await readFile(`${data}/news.json`, 'utf8')).items;
const L = latest.layers;
const view = {
  active: latest.active, sachet: L.sachet.map((a) => ({ ...a, identifier: a.id })), rain: L.rain, rivers: L.rivers,
  cyclones: L.cyclones, sea: L.sea, reservoirs: L.reservoirs, quakes: [], gdacs: [], news
};
const usage = {};
const llm = createLlm({ providers: fastProviders, usage, dailyCaps: { brief: 10, verify: 10, maintain: 16 }, minGapMs: 4500, deadlineMs: Date.now() + 9 * 60000, log: console.log });
let t0 = Date.now();
try {
  const b = await runBriefAgent({ llm, view, now: Date.now(), log: console.log });
  console.log(`\n=== BRIEF (${b.steps} steps, ${Date.now() - t0} ms)\n${b.text}\n`);
} catch (e) { console.log('BRIEF FAILED', e.message); }
const alert = { ...latest.active[0], severity: 'high' };
t0 = Date.now();
try {
  const c = await verifyAlert({ llm, view, alert, now: Date.now(), log: console.log });
  console.log(`\n=== VERIFY ${alert.key} (${Date.now() - t0} ms)\n${JSON.stringify(c)}\n`);
} catch (e) { console.log('VERIFY FAILED', e.message); }
t0 = Date.now();
try {
  const r = await investigate({
    source: 'news', health: { news: { failures: 7, error: 'only 1 placed headline in 24 h (test run; the source may be fine)' } },
    config: JSON.parse(await readFile('config/monitor.json', 'utf8')), llm, log: console.log
  });
  console.log(`\n=== MAINTAIN (${Date.now() - t0} ms)\n${JSON.stringify(r, null, 1)}`);
} catch (e) { console.log('MAINTAIN FAILED', e.message); }
console.log('requests used', JSON.stringify(usage));
