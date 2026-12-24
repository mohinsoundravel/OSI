/**
 * Chat-completions client over OpenAI-compatible endpoints, with a fallback chain of
 * providers: by default the Claude API (paid, small budget) first, then Google's Gemini free
 * tier. No dependencies.
 *
 * Every call is metered here:
 *   - a per-agent daily request cap, counted in the poller's state (IST days);
 *   - a minimum gap between requests (free tiers allow a few a minute);
 *   - a deadline for all agent work in one run, so a slow API cannot stall the poll;
 *   - an estimated running spend per paid provider, which disables that provider once it
 *     reaches its budget (the prepaid credit is the hard limit; this keeps a margin).
 * If a provider fails (HTTP error, rate limit, budget), the next one is tried. When all fail
 * the call throws LlmUnavailable; callers catch it and carry on without the agent: agents
 * add to the rule-based alerts, never gate them.
 */

export const GEMINI_OPENAI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
export const CLAUDE_OPENAI_URL = 'https://api.anthropic.com/v1/';
const IST_MS = 5.5 * 3600 * 1000;

export class LlmUnavailable extends Error {
  constructor(message) {
    super(message);
    this.name = 'LlmUnavailable';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Providers from environment variables, in fallback order. `tier` picks the model per
 * provider ('fast' for the brief and verifier, 'strong' for code maintenance).
 *   GEMINI_API_KEY (+ GEMINI_MODEL): Gemini free tier, the primary.
 *   ANTHROPIC_API_KEY (+ ANTHROPIC_MODEL, CLAUDE_BUDGET_USD): Claude through its
 *     OpenAI-compatible endpoint, used when Gemini fails or is rate limited. Haiku 5.5 is
 *     priced at $0.10 / $0.50 per million input / output tokens for prompts up to 100K tokens.
 *   LLM_API_KEY + LLM_BASE_URL + LLM_MODEL: any other OpenAI-compatible provider.
 */
export function providersFromEnv(env, tier = 'fast') {
  const list = [];
  if (env.GEMINI_API_KEY) {
    list.push({ name: 'gemini', apiKey: env.GEMINI_API_KEY, baseUrl: GEMINI_OPENAI_URL, model: env.GEMINI_MODEL || (tier === 'strong' ? 'gemini-flash-latest' : 'gemini-flash-lite-latest') });
  }
  if (env.ANTHROPIC_API_KEY) {
    list.push({
      name: 'claude', apiKey: env.ANTHROPIC_API_KEY, baseUrl: CLAUDE_OPENAI_URL,
      model: env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
      /* Recent Claude models reject temperature below 1 and may reject a named tool_choice. */
      noTemperature: true, autoToolChoiceOnly: true,
      pricePerMTok: { input: 0.10, output: 0.50 }, budgetUsd: Number(env.CLAUDE_BUDGET_USD || 4.5)
    });
  }
  if (env.LLM_API_KEY && env.LLM_BASE_URL) {
    list.push({ name: 'custom', apiKey: env.LLM_API_KEY, baseUrl: env.LLM_BASE_URL, model: env.LLM_MODEL || 'default' });
  }
  return list;
}

/**
 * @param {object} o
 * @param {Array}  o.providers   [{ name, apiKey, baseUrl, model, noTemperature?, autoToolChoiceOnly?,
 *                               pricePerMTok?, budgetUsd? }]; with none the client is disabled.
 * @param {object} [o.usage]     Mutable { date, counts, spendUsd } record kept in state between runs.
 * @param {object} [o.dailyCaps] Requests per agent per day, e.g. { brief: 10 }.
 * @param {number} [o.minGapMs]  Minimum time between requests.
 * @param {number} [o.deadlineMs] Epoch ms after which no request starts.
 */
export function createLlm({
  providers = [], usage = {}, dailyCaps = {}, minGapMs = 4500,
  deadlineMs = Infinity, timeoutMs = 60000, fetchImpl = globalThis.fetch, now = () => Date.now(), log = () => {}
}) {
  const live = providers.filter((p) => p.apiKey);
  const enabled = live.length > 0;
  let lastRequestAt = 0;
  const day = () => new Date(now() + IST_MS).toISOString().slice(0, 10);
  usage.spendUsd ||= {};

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

  async function call(p, { agent, messages, tools, toolChoice, maxTokens, temperature }) {
    if (p.budgetUsd && (usage.spendUsd[p.name] || 0) >= p.budgetUsd) throw new LlmUnavailable(`${p.name}: budget of $${p.budgetUsd} spent`);
    const body = { model: p.model, messages, max_tokens: maxTokens };
    if (!p.noTemperature) body.temperature = temperature;
    if (tools?.length) {
      body.tools = tools;
      if (toolChoice && typeof toolChoice === 'object' && p.autoToolChoiceOnly) {
        /* Ask in words instead of forcing the tool. */
        body.tool_choice = 'auto';
        body.messages = [...messages, { role: 'user', content: `Call the ${toolChoice.function?.name} tool now with your answer.` }];
      } else if (toolChoice) body.tool_choice = toolChoice;
    }
    let res;
    try {
      res = await fetchImpl(new URL('chat/completions', p.baseUrl), {
        method: 'POST',
        headers: { Authorization: `Bearer ${p.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(1000, Math.min(timeoutMs, deadlineMs - now())))
      });
    } catch (err) {
      throw new LlmUnavailable(`${p.name}: request failed (${err.name})`);
    }
    const text = await res.text();
    if (!res.ok) {
      /* Error bodies can echo the request; keep a short, key-free excerpt. */
      const detail = text.replaceAll(p.apiKey, '[key]').replace(/\s+/g, ' ').slice(0, 200);
      throw new LlmUnavailable(`${p.name}: HTTP ${res.status}${res.status === 429 ? ' (rate limited)' : ''}: ${detail}`);
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new LlmUnavailable(`${p.name}: response was not JSON`);
    }
    const message = json?.choices?.[0]?.message;
    if (!message || typeof message !== 'object') throw new LlmUnavailable(`${p.name}: response had no message`);
    const inTok = Number(json.usage?.prompt_tokens) || 0;
    const outTok = Number(json.usage?.completion_tokens) || 0;
    if (p.pricePerMTok) {
      /* Without usage figures, assume a generous request so the budget still runs down. */
      const cost = inTok || outTok ? (inTok * p.pricePerMTok.input + outTok * p.pricePerMTok.output) / 1e6 : 0.01;
      usage.spendUsd[p.name] = Math.round(((usage.spendUsd[p.name] || 0) + cost) * 1e6) / 1e6;
    }
    log(`llm ${agent}: ${p.name} ${p.model}, ${inTok || '?'} in / ${outTok || '?'} out tokens`);
    /* Non-enumerable, so it is not sent back to the API with the conversation. */
    Object.defineProperty(message, 'truncated', { value: json.choices[0].finish_reason === 'length' });
    return message;
  }

  /**
   * One chat completion from the first provider that answers. Returns the assistant message
   * as received (tool calls and provider extras included, so it can be sent back unchanged).
   */
  async function chat({ agent, messages, tools, toolChoice, maxTokens = 1200, temperature = 0.2 }) {
    if (!enabled) throw new LlmUnavailable('no model API key configured');
    const wait = lastRequestAt + minGapMs - now();
    if (now() + Math.max(0, wait) > deadlineMs) throw new LlmUnavailable('agent time budget for this run is spent');
    reserve(agent);
    if (wait > 0) await sleep(wait);
    lastRequestAt = now();
    const errors = [];
    for (const p of live) {
      try {
        return await call(p, { agent, messages, tools, toolChoice, maxTokens, temperature });
      } catch (err) {
        errors.push(err.message);
        log(`llm ${agent}: ${err.message}`);
      }
    }
    throw new LlmUnavailable(errors.join(' | '));
  }

  return { enabled, chat, usage, providers: live.map((p) => `${p.name}:${p.model}`) };
}
