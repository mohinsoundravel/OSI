/* One-off: what GitHub Models offers this repo's GITHUB_TOKEN, and does tool calling work. */
const token = process.env.GITHUB_TOKEN;
const h = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' };
const cat = await fetch('https://models.github.ai/catalog/models', { headers: h });
const list = await cat.json().catch(() => null);
console.log('catalog HTTP', cat.status, Array.isArray(list) ? list.length : JSON.stringify(list).slice(0, 300));
for (const m of Array.isArray(list) ? list : []) {
  console.log(`${m.id} | tier ${m.rate_limit_tier} | in ${m.limits?.max_input_tokens} out ${m.limits?.max_output_tokens} | ${(m.capabilities || []).join(',')}`);
}
const tools = [{ type: 'function', function: { name: 'get_rain', description: 'Rain forecast for a district', parameters: { type: 'object', properties: { district: { type: 'string' } }, required: ['district'] } } }];
for (const model of (process.env.MODELS || '').split(',').filter(Boolean)) {
  const t0 = Date.now();
  const res = await fetch('https://models.github.ai/inference/chat/completions', {
    method: 'POST', headers: h,
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Is heavy rain expected in Cuddalore? Use the tool.' }], tools, max_tokens: 200 })
  });
  const text = await res.text();
  console.log(`\n== ${model}: HTTP ${res.status} in ${Date.now() - t0} ms`);
  for (const k of ['x-ratelimit-remaining-requests', 'x-ratelimit-limit-requests', 'x-ratelimit-remaining-tokens', 'retry-after']) if (res.headers.get(k)) console.log(k, res.headers.get(k));
  console.log(text.slice(0, 700));
}
