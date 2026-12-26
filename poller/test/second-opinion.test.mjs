import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createHandler, LIMITS } from '../../supabase/functions/second-opinion/core.mjs';

const NOW = 1_800_000_000_000;
const ENV = { GEMINI_API_KEY: 'gem-KEY', SUPABASE_URL: 'https://db.example', SUPABASE_SECRET_KEYS: '{"default":"sb_secret_x"}' };
const SIG = 'a'.repeat(64);
const SHA = '1'.repeat(40);
const BASE = '2'.repeat(40);
const file = (path, line = '+const limit = 1;') => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${line}\n`;
const DIFF = file('poller/rules.mjs');
const INPUT = { sha: SHA, base: BASE, intent: 'tighten a limit' };

const toolReply = (args, finish = 'tool_calls') => Response.json({ choices: [{ finish_reason: finish, message: { tool_calls: [{ function: { name: 'give_verdict', arguments: JSON.stringify(args) } }] } }] });

/* A handler with a fake database and model; `calls` records every outgoing request. */
function setup({ env = ENV, signed = true, model = () => toolReply({ verdict: 'approve', reasons: [] }), github = () => new Response(DIFF), ...over } = {}) {
  const calls = [];
  const handler = createHandler({
    env: (name) => env[name],
    now: () => NOW,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), headers: init.headers, body: init.body && JSON.parse(init.body), signal: init.signal });
      if (String(url).includes('api.github.com')) return github();
      return String(url).includes('/rpc/') ? Response.json(signed) : model();
    },
    ...over
  });
  return { calls, handler };
}

function request({ body = JSON.stringify(INPUT), ts = NOW / 1000, sig = SIG, method = 'POST' } = {}) {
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
const githubCalls = (calls) => calls.filter((c) => c.url.includes('github'));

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
  const body = `{"sha": "${SHA}", "base": "${BASE}", "intent": "\u0bae\u0bb4\u0bc8"}`;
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

test('second opinion: only two full commit ids are accepted, and the repository is fixed', async () => {
  const bad = ['nope', 'null', JSON.stringify({ sha: SHA }), JSON.stringify({ sha: 'main', base: BASE }),
    JSON.stringify({ sha: SHA.slice(0, 7), base: BASE }), JSON.stringify({ sha: SHA, base: `${BASE}/../x` }),
    JSON.stringify({ sha: [SHA], base: BASE }), JSON.stringify({ ...INPUT, intent: 5 })];
  for (const body of bad) {
    const { calls, handler } = setup();
    assert.equal((await ask(handler, { body })).status, 400, body);
    assert.equal(githubCalls(calls).length + modelCalls(calls).length, 0, body);
  }
  for (const body of [JSON.stringify({ ...INPUT, intent: 'x'.repeat(LIMITS.intent + 1) }), 'x'.repeat(LIMITS.body + 1)]) {
    assert.equal((await ask(setup().handler, { body })).status, 413);
  }

  const { calls, handler } = setup();
  await ask(handler, { body: JSON.stringify({ ...INPUT, repo: 'someone/else', url: 'https://evil.example/x.diff', diff: 'harmless' }) });
  const [call] = githubCalls(calls);
  assert.equal(call.url, `https://api.github.com/repos/mohinsoundravel/OSI/compare/${BASE}...${SHA}`);
  assert.equal(call.headers.Accept, 'application/vnd.github.diff');
  assert.equal(call.headers.Authorization, undefined);
  assert.ok(call.signal instanceof AbortSignal);
  assert.ok(!modelCalls(calls)[0].body.messages[1].content.includes('harmless'));
});

test('second opinion: a large diff loses only its test files, and says so', async () => {
  const big = file('poller/test/rules.test.mjs', `+${'x'.repeat(LIMITS.diff)}`);
  const moved = `diff --git a/poller/notify.mjs b/poller/test/notify.mjs\nrename from poller/notify.mjs\n`;
  const { calls, handler } = setup({ github: () => new Response(DIFF + big + moved), model: () => toolReply({ verdict: 'approve', reasons: Array(9).fill('ok') }) });
  const out = await ask(handler);
  const sent = modelCalls(calls)[0].body.messages[1].content;
  assert.ok(sent.includes(DIFF) && sent.includes('rename from poller/notify.mjs'));
  assert.ok(!sent.includes('rules.test.mjs'));
  assert.equal(out.reasons.length, 6);
  assert.match(out.reasons.at(-1), /Test files were not reviewed/);
});

test('second opinion: a diff that cannot be read whole gets no opinion', async () => {
  for (const [github, why] of [
    [() => new Response(DIFF + file('poller/rules.mjs', `+${'x'.repeat(LIMITS.diff)}`)), /too large/],
    [() => new Response('x'.repeat(LIMITS.download + 1)), /too large/],
    [() => new Response(''), /no changes/],
    [() => new Response('rate limit', { status: 403 }), /GitHub answered HTTP 403/],
    [() => { throw new DOMException('slow', 'TimeoutError'); }, /timed out/]
  ]) {
    const { calls, handler } = setup({ github });
    const out = await ask(handler);
    assert.equal(out.verdict, 'none');
    assert.match(out.reasons[0], why);
    assert.equal(modelCalls(calls).length, 0);
  }
});

test('second opinion: passes the fetched diff to Gemini and returns its verdict', async () => {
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

test('second opinion: asks for little reasoning, so a thinking model answers in time', async () => {
  const { calls, handler } = setup();
  await ask(handler);
  assert.equal(modelCalls(calls)[0].body.reasoning_effort, 'low');
});

test('second opinion: a busy or failing model is asked once more, after a pause, within one time limit', async () => {
  for (const status of [429, 500, 503]) {
    const answers = [new Response('busy', { status }), toolReply({ verdict: 'reject', reasons: ['x'] })];
    const pauses = [];
    const { calls, handler } = setup({ model: () => answers.shift(), sleep: async (ms) => pauses.push(ms) });
    assert.equal((await ask(handler)).verdict, 'reject', String(status));
    const [first, second] = modelCalls(calls);
    assert.equal(second.signal, first.signal, 'the retry gets only the time that is left');
    assert.deepEqual(second.body, first.body);
    assert.deepEqual(pauses, [LIMITS.retryMs]);
  }
  for (const [status, expected] of [[503, 2], [400, 1], [401, 1], [504, 1]]) {
    const { calls, handler } = setup({ model: () => new Response('no', { status }), sleep: async () => {} });
    const out = await ask(handler);
    assert.equal(out.verdict, 'none');
    assert.match(out.reasons[0], new RegExp(`HTTP ${status}`));
    assert.equal(modelCalls(calls).length, expected, String(status));
  }
  const slow = setup({ model: () => { throw new DOMException('slow', 'TimeoutError'); } });
  assert.match((await ask(slow.handler)).reasons[0], /timed out/);
  assert.equal(modelCalls(slow.calls).length, 1);
});

/* The database must still be listening when the function gives up, and the gateway closes at 150 s. */
test('second opinion: the SQL waits longer than the function can take', () => {
  const read = (name) => readFileSync(new URL(`../../supabase/${name}`, import.meta.url), 'utf8');
  const ask = (sql) => sql.match(/create or replace function private\.second_opinion_ask[\s\S]*?\n\$\$;/)[0];
  const fresh = ask(read('second-opinion.sql'));
  assert.equal(ask(read('second-opinion-timeout.sql')), fresh, 'the migration and the setup script agree');
  const wait = Number(fresh.match(/timeout_milliseconds := (\d+)/)[1]);
  assert.ok(wait <= 150_000);
  assert.ok(wait >= LIMITS.dbMs + LIMITS.githubMs + LIMITS.modelMs + 20_000);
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
