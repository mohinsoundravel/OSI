/**
 * The agent loop: the model calls tools until it calls `finish`, whose arguments are the
 * agent's answer.
 *
 * Every record a data tool returns carries a `ref` (for example "rain:cuddalore"). The loop
 * collects the refs the model has actually been shown, so the agent's own validator can
 * reject any claim citing a ref the model never saw. That, plus fixed output schemas, is
 * the guard against made-up facts and against instructions hidden in feed text (headlines
 * and alert text are untrusted and only ever passed to the model as tool data).
 */
import { LlmUnavailable } from './llm.mjs';

const MAX_TOOL_CHARS = 6000;

function collectRefs(value, into) {
  if (Array.isArray(value)) for (const v of value) collectRefs(v, into);
  else if (value && typeof value === 'object') {
    if (typeof value.ref === 'string') into.add(value.ref);
    for (const v of Object.values(value)) if (v && typeof v === 'object') collectRefs(v, into);
  }
}

const asTool = (t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } });

/**
 * @param {object} o
 * @param {object} o.llm        From createLlm.
 * @param {string} o.agent      Budget name (brief, verify, maintain).
 * @param {string} o.system
 * @param {string} o.task       The user turn: what to do, with any fixed inputs.
 * @param {Array}  o.tools      [{ name, description, parameters, run(args) }]; run may be async.
 * @param {object} o.finish     { description, parameters }: the answer's JSON schema.
 * @param {number} [o.maxSteps] Model turns before the answer is forced.
 * @returns {Promise<{ answer: object, refs: Set<string>, steps: number, toolCalls: Array }>}
 */
export async function runAgent({ llm, agent, system, task, tools, finish, maxSteps = 6, maxTokens = 1200, log = () => {} }) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const finishTool = { name: 'finish', description: finish.description, parameters: finish.parameters };
  const toolDefs = [...tools, finishTool].map(asTool);
  const messages = [{ role: 'system', content: system }, { role: 'user', content: task }];
  const refs = new Set();
  const toolCalls = [];

  for (let step = 1; step <= maxSteps; step++) {
    const last = step === maxSteps;
    const message = await llm.chat({
      agent, messages, maxTokens,
      tools: toolDefs,
      toolChoice: last ? { type: 'function', function: { name: 'finish' } } : 'auto'
    });
    messages.push(message);
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (!calls.length) {
      messages.push({
        role: 'user',
        content: message.truncated
          ? 'Your reply was cut off. Do not explain; call the finish tool now with a short answer.'
          : 'Answer only by calling the finish tool.'
      });
      continue;
    }
    for (const call of calls) {
      const name = call.function?.name;
      let args;
      try {
        args = JSON.parse(call.function?.arguments || '{}');
      } catch {
        args = null;
      }
      if (name === 'finish') {
        if (!args || typeof args !== 'object') throw new LlmUnavailable('finish was called with unreadable arguments');
        return { answer: args, refs, steps: step, toolCalls };
      }
      const tool = byName.get(name);
      let result;
      if (!tool) result = { error: `unknown tool ${name}` };
      else if (!args) result = { error: 'arguments were not valid JSON' };
      else {
        try {
          result = await tool.run(args);
        } catch (err) {
          result = { error: String(err.message || err).slice(0, 300) };
        }
      }
      collectRefs(result, refs);
      toolCalls.push({ name, args });
      let content = JSON.stringify(result);
      if (content.length > MAX_TOOL_CHARS) content = `${content.slice(0, MAX_TOOL_CHARS)}... (truncated; narrow the query)`;
      messages.push({ role: 'tool', tool_call_id: call.id, content });
      log(`agent ${agent}: ${name}(${JSON.stringify(args).slice(0, 80)})`);
    }
  }
  throw new LlmUnavailable(`${agent}: no answer within ${maxSteps} steps`);
}

/** Keeps only the refs the model was shown; returns them, or null if any is unknown. */
export function knownRefs(cited, refs) {
  const list = Array.isArray(cited) ? cited.filter((r) => typeof r === 'string') : [];
  return list.length && list.every((r) => refs.has(r)) ? [...new Set(list)] : null;
}

/** Plain one-line text for Telegram: no control characters, capped length. */
export function cleanText(value, max) {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/*
 * Anything Telegram may turn into a tappable link: URIs (https://, tg://), mailto/tel/tg
 * without slashes, e-mail addresses, @usernames and bare domains such as t.me/x or
 * relief.in/claim. A domain must end in a label of two or more letters, so numbers like
 * "4.5 mm" or "96.1%" are kept.
 */
const LINK = /\b[a-z][a-z0-9+.-]*:\/\/\S*|\b(?:mailto|tel|tg|sms):\S+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|@[a-z]\w{2,}|(?<![\p{L}\p{N}.-])(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?![\p{L}\p{N}])(?:[/?#:]\S*)?/giu;

/** Model-written text: as cleanText, and without links (a headline could plant one). */
export const modelText = (value, max) => cleanText(String(value ?? '').replace(LINK, '[link removed]'), max);

/* What kind of evidence a record ref is: official warnings, measured or modelled data, news. */
export const refKind = (ref) => (ref.startsWith('sachet:') ? 'official' : ref.startsWith('news:') ? 'news' : 'data');
