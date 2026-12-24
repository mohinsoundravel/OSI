/**
 * Chat-completions client for an OpenAI-compatible endpoint; by default Google's Gemini
 * API, whose free tier this project uses. No dependencies.
 *
 * Free tiers allow a few requests a minute and a small number a day, and their limits
 * change without notice, so every call is metered here:
 *   - a per-agent daily request cap, counted in the poller's state (IST days);
 *   - a minimum gap between requests;
 *   - a deadline for all agent work in one run, so a slow API cannot stall the poll.
 * Any refusal (cap, deadline, HTTP error, rate limit) throws LlmUnavailable. Callers catch
 * it and carry on without the agent: agents add to the rule-based alerts, never gate them.
 */

export const GEMINI_OPENAI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
const IST_MS = 5.5 * 3600 * 1000;

export class LlmUnavailable extends Error {
  constructor(message) {
    super(message);
    this.name = 'LlmUnavailable';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} o
 * @param {string} o.apiKey            Without a key the client is disabled (enabled: false).
 * @param {string} [o.baseUrl]         OpenAI-compatible base URL ending in '/'.
 * @param {object} [o.usage]           Mutable { date, counts } record kept in state between runs.
 * @param {object} [o.dailyCaps]       Requests per agent per day, e.g. { brief: 10 }.
 * @param {number} [o.minGapMs]        Minimum time between requests.
 * @param {number} [o.deadlineMs]      Epoch ms after which no request starts.
 */
export function createLlm({
  apiKey, baseUrl = GEMINI_OPENAI_URL, usage = {}, dailyCaps = {}, minGapMs = 4500,
  deadlineMs = Infinity, timeoutMs = 60000, fetchImpl = globalThis.fetch, now = () => Date.now(), log = () => {}
}) {
  const enabled = Boolean(apiKey);
  let lastRequestAt = 0;
  const day = () => new Date(now() + IST_MS).toISOString().slice(0, 10);

  function reserve(agent) {
    if (usage.date !== day()) {
      usage.date = day();
      usage.counts = {};
    }
    usage.counts ||= {};
    const cap = dailyCaps[agent] ?? 0;
    if ((usage.counts[agent] || 0) >= cap) throw new LlmUnavailable(`${agent}: daily cap of ${cap} requests reached`);
    usage.counts[agent] = (usage.counts[agent] || 0) + 1;
  }

  /**
   * One chat completion. Returns the assistant message object as received (tool calls and
   * any provider extras included, so it can be sent back unchanged in the next turn).
   */
  async function chat({ agent, model, messages, tools, toolChoice, maxTokens = 1200, temperature = 0.2 }) {
    if (!enabled) throw new LlmUnavailable('no API key configured');
    const wait = lastRequestAt + minGapMs - now();
    if (now() + Math.max(0, wait) > deadlineMs) throw new LlmUnavailable('agent time budget for this run is spent');
    reserve(agent);
    if (wait > 0) await sleep(wait);
    lastRequestAt = now();
    const body = { model, messages, max_tokens: maxTokens, temperature };
    if (tools?.length) {
      body.tools = tools;
      if (toolChoice) body.tool_choice = toolChoice;
    }
    let res;
    try {
      res = await fetchImpl(new URL('chat/completions', baseUrl), {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(1000, Math.min(timeoutMs, deadlineMs - now())))
      });
    } catch (err) {
      throw new LlmUnavailable(`request failed (${err.name})`);
    }
    const text = await res.text();
    if (!res.ok) {
      /* Error bodies can echo the request; keep a short, key-free excerpt. */
      const detail = text.replaceAll(apiKey, '[key]').replace(/\s+/g, ' ').slice(0, 200);
      throw new LlmUnavailable(`HTTP ${res.status}${res.status === 429 ? ' (rate limited)' : ''}: ${detail}`);
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new LlmUnavailable('response was not JSON');
    }
    const message = json?.choices?.[0]?.message;
    if (!message || typeof message !== 'object') throw new LlmUnavailable('response had no message');
    log(`llm ${agent}: ${model}, ${json.usage?.prompt_tokens ?? '?'} in / ${json.usage?.completion_tokens ?? '?'} out tokens`);
    return message;
  }

  return { enabled, chat, usage };
}
