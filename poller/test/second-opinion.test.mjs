import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createHandler, LIMITS } from '../../supabase/functions/second-opinion/core.mjs';

const NOW = 1_800_000_000_000;
const ENV = { GEMINI_API_KEY: 'gem-KEY', SUPABASE_URL: 'https://db.example', SUPABASE_SECRET_KEYS: '{"default":"sb_secret_x"}' };
const SIG = 'a'.repeat(64);
const DIFF = '--- a/poller/rules.mjs\n+++ b/poller/rules.mjs\n+const limit = 1;';

const toolReply = (args, finish = 'tool_calls') => Response.json({ choices: [{ finish_reason: finish, message: { tool_calls: [{ function: { name: 'give_verdict', arguments: JSON.stringify(args) } }] } }] });

/* A handler with a fake database and model; `calls` records every outgoing request. */
function setup({ env = ENV, signed = true, model = () => toolReply({ verdict: 'approve', reasons: [] }), ...over } = {}) {
  const calls = [];
  const handler = createHandler({
    env: (name) => env[name],
    now: () => NOW,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body), signal: init.signal });
      return String(url).includes('/rpc/') ? Response.json(signed) : model();
    },
    ...over
  });
  return { calls, handler };
}

function request({ body = JSON.stringify({ diff: DIFF, context: 'tighten a limit' }), ts = NOW / 1000, sig = SIG, method = 'POST' } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (ts !== null) headers['x-so-ts'] = String(ts);
  if (sig !== null) headers['x-so-sig'] = sig;
  return new Request('https://fn.example/second-opinion', { method, headers, body: method === 'POST' ? body : undefined });
}

const ask = async (handler, options) => {
  const res = await handler(request(options));
  return { status: res.status, ...(await res.json()) };
};
const modelCalls = (calls) => calls.filter((c) => c.url.includes('googleapis'));

test('second opinion: unsigned, stale or malformed requests reach neither database nor model', async () => {
  const { calls, handler } = setup();
  for (const options of [{ sig: null }, { ts: null }, { sig: 'xyz' }, { ts: NOW / 1000 - 301 }, { ts: NOW / 1000 + 301 }, { ts: 'soon' }]) {
    assert.equal((await ask(handler, options)).status, 401, JSON.stringify(options));
  }
  assert.equal((await ask(handler, { method: 'GET' })).status, 405);
  assert.equal(calls.length, 0);
});

test('second opinion: the database checks the signature over the exact bytes received', async () => {
  const bad = setup({ signed: false });
  assert.equal((await ask(bad.handler)).status, 401);
  assert.equal(modelCalls(bad.calls).length, 0);

  const good = setup();
  const body = '{"diff": "+ \u0bae\u0bb4\u0bc8", "context": ""}';
  await ask(good.handler, { body });
  const [rpc] = good.calls;
  assert.equal(rpc.url, 'https://db.example/rest/v1/rpc/second_opinion_verify');
  assert.equal(rpc.headers.apikey, 'sb_secret_x');
  assert.equal(rpc.headers.Authorization, undefined, 'secret keys are not JWTs');
  assert.deepEqual(rpc.body, { ts: NOW / 1000, body_sha256: createHash('sha256').update(body).digest('hex'), sig: SIG });

  const legacy = setup({ env: { GEMINI_API_KEY: 'k', SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'eyJ.a.b' } });
  await ask(legacy.handler);
  assert.equal(legacy.calls[0].headers.Authorization, 'Bearer eyJ.a.b');
});

test('second opinion: oversized input is refused whole, never cut down and approved', async () => {
  for (const body of [
    JSON.stringify({ diff: 'x'.repeat(LIMITS.diff + 1) }),
    JSON.stringify({ diff: DIFF, context: 'x'.repeat(LIMITS.context + 1) }),
    'x'.repeat(LIMITS.body + 1)
  ]) {
    const { calls, handler } = setup();
    const out = await ask(handler, { body });
    assert.equal(out.status, 413);
    assert.equal(out.verdict, 'none');
    assert.equal(modelCalls(calls).length, 0);
  }
  for (const body of ['nope', 'null', JSON.stringify({ diff: '' }), JSON.stringify({ diff: 5 })]) {
    assert.equal((await ask(setup().handler, { body })).status, 400, body);
  }
});

test('second opinion: passes the diff to Gemini and returns its verdict', async () => {
  const { calls, handler } = setup({ model: () => toolReply({ verdict: 'reject', reasons: ['mute can hide a red warning', 'r'.repeat(900), 7, '', ...Array(20).fill('more')] }) });
  const out = await ask(handler);
  assert.equal(out.status, 200);
  assert.equal(out.verdict, 'reject');
  assert.equal(out.reasons.length, 6);
  assert.ok(out.reasons.every((r) => typeof r === 'string' && r.length <= 300));
  const [call] = modelCalls(calls);
  assert.equal(call.headers.Authorization, 'Bearer gem-KEY');
  assert.ok(call.body.messages.at(-1).content.includes(DIFF));
  assert.ok(call.signal instanceof AbortSignal, 'the model call has a timeout');

  const plain = setup({ model: () => Response.json({ choices: [{ message: { content: '{"verdict":"approve","reasons":[]}' } }] }) });
  assert.equal((await ask(plain.handler)).verdict, 'approve');
});

test('second opinion: every failure is "no opinion", never an approval, and leaks nothing', async () => {
  const leak = `echo gem-KEY ${DIFF}`;
  const failures = [
    { model: () => new Response(leak, { status: 429 }) },
    { model: () => new Response(leak) },
    { model: () => { throw new DOMException(leak, 'TimeoutError'); } },
    { model: () => toolReply({ verdict: 'looks fine', reasons: [] }) },
    { model: () => toolReply({ verdict: 'approve', reasons: [] }, 'length') },
    { model: () => Response.json({}) },
    { env: { ...ENV, GEMINI_API_KEY: '' } },
    { fetchImpl: async () => { throw new Error(leak); } },
    { fetchImpl: async () => new Response(leak, { status: 404 }) }
  ];
  for (const failure of failures) {
    const res = await setup(failure).handler(request());
    const text = await res.text();
    assert.ok(res.status >= 500, text);
    assert.equal(JSON.parse(text).verdict, 'none');
    assert.ok(!text.includes('gem-KEY') && !text.includes('rules.mjs'), text);
  }
});
