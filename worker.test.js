import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker, { handleApi, resetRateLimits, normalizeAIContext, buildPrompt, aiConfig, modelIsPlaceholder, SYSTEM_PROMPT } from './worker.js';

const TOKEN = 'test-token-0123456789abcdef';
const AI_ENV = { ACCESS_TOKEN: TOKEN, AI_PROVIDER: 'openai-compatible', AI_BASE_URL: 'https://ai.example.test/v1', AI_MODEL: 'test-model', AI_API_KEY: 'sk-SECRET-KEY-VALUE' };

beforeEach(() => resetRateLimits());

const call = (env, path, { method = 'GET', token = TOKEN, body, headers = {}, fetchImpl } = {}) =>
  handleApi(new Request(`https://app.test${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
  }), env, { fetchImpl });

const ctx = (over = {}) => ({
  context: {
    mode: 'technician',
    device: { type: 'Laptop', os: 'Windows 11' },
    reported: { symptoms: ['No internet'], text: 'Cannot browse' },
    evidence: [{ kind: 'check', test: 'Resolve a website name', result: 'Name does not resolve', notes: '' }],
    candidates: [{ path: 'Wi-Fi', title: 'DNS resolution fault', confidence: 'Possible', supporting: ['x'], missing: [] }],
    actions: [], conclusion: {}, ...over
  }
});

const okFetch = (capture) => async (url, init) => {
  if (capture) { capture.url = url; capture.init = init; capture.body = JSON.parse(init.body); }
  return new Response(JSON.stringify({ choices: [{ message: { content: ' Draft text. ' } }] }), { status: 200 });
};

test('API is disabled until ACCESS_TOKEN is configured', async () => {
  const r = await call({}, '/api/records?kind=case');
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error.code, 'not-configured');
  const short = await call({ ACCESS_TOKEN: 'short' }, '/api/records?kind=case');
  assert.equal(short.status, 503);
});

test('missing or wrong token is rejected; right token passes', async () => {
  const env = { ACCESS_TOKEN: TOKEN };
  assert.equal((await call(env, '/api/ai/assist', { method: 'POST', token: null, body: ctx() })).status, 401);
  assert.equal((await call(env, '/api/ai/assist', { method: 'POST', token: 'x'.repeat(30), body: ctx() })).status, 401);
  assert.equal((await call(env, '/api/status')).status, 200);
});

test('repeated wrong tokens are rate limited', async () => {
  const env = { ACCESS_TOKEN: TOKEN };
  let last;
  for (let i = 0; i < 12; i++) last = await call(env, '/api/records?kind=case', { token: 'y'.repeat(30) });
  assert.equal(last.status, 429);
});

test('status reports booleans and never leaks configuration values or secrets', async () => {
  const anon = await (await call(AI_ENV, '/api/status', { token: null })).json();
  assert.equal(anon.auth.authenticated, false);
  assert.equal(anon.ai.provider, undefined);
  const authed = await (await call(AI_ENV, '/api/status')).json();
  assert.equal(authed.ai.configured, true);
  const text = JSON.stringify(anon) + JSON.stringify(authed);
  assert.ok(!text.includes('SECRET-KEY'));
  assert.ok(!text.includes(TOKEN));
});

test('AI: unconfigured deployment gives a clear configuration error', async () => {
  const r = await call({ ACCESS_TOKEN: TOKEN }, '/api/ai/assist', { method: 'POST', body: ctx() });
  const j = await r.json();
  assert.equal(r.status, 503);
  assert.equal(j.error.code, 'not-configured');
  assert.ok(j.error.missing.includes('AI_API_KEY'));
});

test('AI: rejects a non-https provider URL and unknown adapter', () => {
  assert.equal(aiConfig({ ...AI_ENV, AI_BASE_URL: 'http://evil.example.test' }).configured, false);
  assert.equal(aiConfig({ ...AI_ENV, AI_PROVIDER: 'made-up' }).configured, false);
  assert.equal(aiConfig({ ...AI_ENV, AI_BASE_URL: 'http://localhost:11434/v1' }).configured, true);
  assert.equal(aiConfig(AI_ENV).configured, true);
});

test('AI: happy path calls the provider server-side with the key and returns a labelled draft', async () => {
  const cap = {};
  const r = await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: okFetch(cap) });
  const j = await r.json();
  assert.equal(r.status, 200);
  assert.equal(j.text, 'Draft text.');
  assert.match(j.label, /Unverified/);
  assert.equal(cap.url, 'https://ai.example.test/v1/chat/completions');
  assert.equal(cap.init.headers.authorization, 'Bearer sk-SECRET-KEY-VALUE');
  assert.equal(cap.body.model, 'test-model');
  assert.ok(!JSON.stringify(j).includes('SECRET-KEY'), 'key never returned');
});

test('AI: Anthropic adapter uses the messages API shape', async () => {
  const cap = {};
  const env = { ...AI_ENV, AI_PROVIDER: 'anthropic', AI_BASE_URL: 'https://api.anthropic.com' };
  const f = async (url, init) => { cap.url = url; cap.init = init; return new Response(JSON.stringify({ content: [{ type: 'text', text: 'Hi' }] }), { status: 200 }); };
  const r = await call(env, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: f });
  assert.equal(r.status, 200);
  assert.equal(cap.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(cap.init.headers['x-api-key'], 'sk-SECRET-KEY-VALUE');
});

test('AI: provider failures map to safe, specific errors without leaking details', async () => {
  const cases = [
    [401, 502, 'provider-auth'], [403, 502, 'provider-auth'], [429, 503, 'provider-rate-limited'],
    [500, 502, 'provider-error'], [400, 502, 'provider-rejected']
  ];
  for (const [upstream, status, code] of cases) {
    const r = await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: async () => new Response('upstream body with sk-SECRET-KEY-VALUE', { status: upstream }) });
    const j = await r.json();
    assert.equal(r.status, status, `upstream ${upstream}`);
    assert.equal(j.error.code, code);
    assert.ok(!JSON.stringify(j).includes('SECRET'));
    resetRateLimits();
  }
  const malformed = await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: async () => new Response('not json', { status: 200 }) });
  assert.equal((await malformed.json()).error.code, 'provider-malformed');
  const empty = await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: '  ' } }] }), { status: 200 }) });
  assert.equal((await empty.json()).error.code, 'provider-malformed');
  const down = await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.equal((await down.json()).error.code, 'provider-unreachable');
});

test('AI: oversize, wrong content type, bad JSON and empty cases are refused', async () => {
  const big = await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: JSON.stringify({ context: { mode: 'technician', evidence: [], pad: 'x'.repeat(70000) } }) });
  assert.equal(big.status, 413);
  const wrongType = await handleApi(new Request('https://app.test/api/ai/assist', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/plain' }, body: 'x' }), AI_ENV);
  assert.equal(wrongType.status, 415);
  const bad = await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: '{not json' });
  assert.equal(bad.status, 400);
  const empty = await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: { context: { mode: 'technician', evidence: [], reported: { symptoms: [], text: '' } } } });
  assert.equal(empty.status, 422);
  const badMode = await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: ctx({ mode: 'hack' }).context ? { context: { ...ctx().context, mode: 'hack' } } : {} });
  assert.equal(badMode.status, 400);
});

test('AI: server redacts sensitive text again and bounds the context before prompting', () => {
  const big = ctx({ evidence: Array.from({ length: 100 }, (_, i) => ({ kind: 'check', test: `t${i}`, result: 'r', notes: 'card 4539 1488 0343 6467 and password: abc123' })) });
  const n = normalizeAIContext(big);
  assert.equal(n.value.evidence.length, 40);
  const p = buildPrompt(n.value);
  assert.ok(!p.user.includes('4539 1488'));
  assert.ok(!p.user.includes('abc123'));
  assert.ok(p.user.includes('[redacted'));
});

test('AI: system prompt forbids invention and requires hypotheses and missing-evidence statements', () => {
  assert.match(SYSTEM_PROMPT, /Never invent test results/);
  assert.match(SYSTEM_PROMPT, /hypotheses/);
  assert.match(SYSTEM_PROMPT, /missing/);
  assert.match(SYSTEM_PROMPT, /Keep customer-reported symptoms separate/);
});

test('AI: per-minute rate limit applies', async () => {
  let last;
  for (let i = 0; i < 12; i++) last = await call({ ...AI_ENV, AI_RATE_PER_MIN: '3' }, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: okFetch() });
  assert.equal(last.status, 429);
  assert.ok((await last.json()).error.retryAfter >= 1);
});

test('CORS: unknown origins are refused, configured origins are allowed, same origin passes', async () => {
  const env = { ...AI_ENV, ALLOWED_ORIGIN: 'https://pixelprotechsolutions.co.za' };
  const evil = await call(env, '/api/status', { headers: { origin: 'https://evil.test' } });
  assert.equal(evil.status, 403);
  const ok = await call(env, '/api/status', { headers: { origin: 'https://pixelprotechsolutions.co.za' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://pixelprotechsolutions.co.za');
  const same = await call(env, '/api/status', { headers: { origin: 'https://app.test' } });
  assert.equal(same.status, 200);
  assert.equal(same.headers.get('access-control-allow-origin'), null);
});

test('records: sync storage not bound gives a clear error; bad kinds and ids are rejected', async () => {
  const noKv = await call({ ACCESS_TOKEN: TOKEN }, '/api/records?kind=case');
  assert.equal((await noKv.json()).error.code, 'not-configured');
  const kv = { async get() { return null; }, async put() {}, async list() { return { keys: [], list_complete: true }; } };
  const env = { ACCESS_TOKEN: TOKEN, RECORDS: kv };
  assert.equal((await call(env, '/api/records?kind=evil')).status, 400);
  assert.equal((await call(env, '/api/records/case/..%2F..%2Fsecret')).status, 400);
  assert.equal((await call(env, '/api/records/case/short')).status, 400);
  assert.equal((await call(env, '/api/records/case/validid-12345')).status, 404);
});

test('records: invalid case payloads are refused and the id must match the URL', async () => {
  const kv = { async get() { return null; }, async put() { throw new Error('should not store'); }, async list() { return { keys: [], list_complete: true }; } };
  const env = { ACCESS_TOKEN: TOKEN, RECORDS: kv };
  const r1 = await call(env, '/api/records/case/validid-12345', { method: 'PUT', body: { baseRev: 0, record: { id: 'validid-12345' } } });
  assert.equal(r1.status, 400);
  const r2 = await call(env, '/api/records/case/validid-12345', { method: 'PUT', body: { baseRev: 0, record: { id: 'otherid-99999' } } });
  assert.equal(r2.status, 400);
});

test('requests are logged without tokens, bodies or keys', async () => {
  const lines = [];
  const orig = console.log;
  console.log = (s) => lines.push(String(s));
  try { await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: okFetch() }); } finally { console.log = orig; }
  const log = lines.join('\n');
  assert.ok(log.includes('"route":"/api/ai/assist"'));
  assert.ok(!log.includes(TOKEN) && !log.includes('SECRET-KEY') && !log.includes('Cannot browse'));
});

test('static requests fall through to ASSETS; unknown API routes 404', async () => {
  const env = { ...AI_ENV, ASSETS: { fetch: async () => new Response('asset', { status: 200 }) } };
  const a = await worker.fetch(new Request('https://app.test/index.html'), env);
  assert.equal(await a.text(), 'asset');
  const n = await worker.fetch(new Request('https://app.test/api/nope', { headers: { authorization: `Bearer ${TOKEN}` } }), env);
  assert.equal(n.status, 404);
});

test('AI: a leftover template placeholder in AI_MODEL reports as unconfigured, not healthy', async () => {
  const env = { ...AI_ENV, AI_MODEL: 'MODEL_ID' };
  const cfg = aiConfig(env);
  assert.equal(cfg.configured, false);
  assert.equal(cfg.modelUsable, false);
  const status = await (await call(env, '/api/status')).json();
  assert.equal(status.ai.configured, false);
  assert.ok(status.ai.problems.some((p) => /placeholder/.test(p)));
  const r = await call(env, '/api/ai/assist', { method: 'POST', body: ctx() });
  assert.equal(r.status, 503);
});

test('AI: Workers AI binding needs no key or base URL', async () => {
  const ai = { async run(model, opts) { return { response: ` via ${model} / ${opts.max_tokens}` }; } };
  const env = { ACCESS_TOKEN: TOKEN, AI_PROVIDER: 'workers-ai', AI_MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', AI: ai };
  assert.equal(aiConfig(env).configured, true);
  const r = await call(env, '/api/ai/assist', { method: 'POST', body: ctx() });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).text, 'via @cf/meta/llama-3.3-70b-instruct-fp8-fast / 600');
  const noBinding = aiConfig({ ACCESS_TOKEN: TOKEN, AI_PROVIDER: 'workers-ai', AI_MODEL: 'x' });
  assert.equal(noBinding.configured, false);
  assert.ok(noBinding.missing.includes('AI'));
});

test('AI: upstream 402 is reported as a credit problem, and upstream bodies never leak', async () => {
  const body = JSON.stringify({ error: { message: 'This request requires more credits, key sk-SECRET-KEY-VALUE' } });
  const r = await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: async () => new Response(body, { status: 402 }) });
  const j = await r.json();
  assert.equal(r.status, 402);
  assert.equal(j.error.code, 'provider-no-credit');
  assert.equal(j.error.upstream.reason, 'billing');
  assert.ok(!JSON.stringify(j).includes('SECRET'));
  const bad = await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'model not found: x' } }), { status: 400 }) });
  const b = await bad.json();
  assert.equal(b.error.code, 'provider-model-not-found');
  const auth = await call(AI_ENV, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: async () => new Response('nope sk-SECRET-KEY-VALUE', { status: 401 }) });
  assert.equal((await auth.json()).error.code, 'provider-auth');
});

test('status: exposes the live build id when version metadata is bound, and nothing when it is not', async () => {
  const vm = { id: 'aed49341-28a7-4821-af33-af88bde437f4', tag: '', timestamp: '2026-12-07T12:00:00Z' };
  const withVm = await (await call({ ...AI_ENV, CF_VERSION_METADATA: vm }, '/api/status', { token: null })).json();
  assert.equal(withVm.build.id, vm.id);
  assert.equal(withVm.build.timestamp, vm.timestamp);
  const without = await (await call(AI_ENV, '/api/status', { token: null })).json();
  assert.equal(without.build, undefined);
});

test('CORS: a Pages subpath origin is allowed only when named, and wildcard opt-in works', async () => {
  const pages = 'https://pixelprotech-za.github.io';
  const env = { ...AI_ENV, ALLOWED_ORIGIN: pages };
  const ok = await call(env, '/api/status', { headers: { origin: pages } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), pages);
  const otherPages = await call(env, '/api/status', { headers: { origin: 'https://someone-else.github.io' } });
  assert.equal(otherPages.status, 403);
  const wild = await call({ ...AI_ENV, ALLOWED_ORIGIN: '*' }, '/api/status', { headers: { origin: pages } });
  assert.equal(wild.status, 200);
  assert.equal(wild.headers.get('access-control-allow-origin'), '*');
});

test('AI: Gemini via the OpenAI-compatible adapter: trailing slash trimmed, Bearer key, reasoning_effort only when valid', async () => {
  const gemini = { ...AI_ENV, AI_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/', AI_MODEL: 'gemini-test', AI_REASONING_EFFORT: 'low' };
  const cap = {};
  const r = await call(gemini, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: okFetch(cap) });
  assert.equal(r.status, 200);
  assert.equal(cap.url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(cap.init.headers.authorization, 'Bearer sk-SECRET-KEY-VALUE');
  assert.equal(cap.body.reasoning_effort, 'low');
  assert.equal(cap.body.model, 'gemini-test');
});

test('AI: reasoning_effort is omitted when unset or unrecognised, so other providers are unaffected', async () => {
  for (const effort of [undefined, '', 'turbo']) {
    const cap = {};
    const r = await call({ ...AI_ENV, AI_REASONING_EFFORT: effort }, '/api/ai/assist', { method: 'POST', body: ctx(), fetchImpl: okFetch(cap) });
    assert.equal(r.status, 200);
    assert.equal('reasoning_effort' in cap.body, false, `effort=${effort}`);
  }
});

test('AI: instruction text pasted into AI_MODEL is a placeholder; real model ids are not', () => {
  for (const bad of ['PUT-THE-MODEL-ID-HERE', '<model id>', 'your model', 'gemini-EXAMPLE-flash', 'replace_me', 'TODO', 'MODEL_ID', '', '   ']) {
    assert.equal(modelIsPlaceholder(bad), true, `should refuse: "${bad}"`);
    assert.equal(aiConfig({ ...AI_ENV, AI_MODEL: bad }).configured, false, `unconfigured: "${bad}"`);
  }
  for (const good of ['gemini-2.5-flash', 'gpt-4o-mini', 'claude-sonnet-4-5', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'mistral-small-latest', 'llama-3.3-70b-versatile']) {
    assert.equal(modelIsPlaceholder(good), false, `should accept: ${good}`);
    assert.equal(aiConfig({ ...AI_ENV, AI_MODEL: good }).configured, true, `configured: ${good}`);
  }
});
