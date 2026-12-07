import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseToml, validateConfig } from './preflight.js';

const base = (over = {}) => ({
  name: 'pixel-tech-diagnostic',
  main: 'worker.js',
  vars: { AI_PROVIDER: 'workers-ai', AI_MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', AI_BASE_URL: '' },
  ai: [{ binding: 'AI' }],
  ...over
});

test('preflight: parses the tables, vars and kv blocks this project uses', () => {
  const t = parseToml(`
name = "pixel-tech-diagnostic"
compatibility_date = "2026-12-01"
workers_dev = true

[assets]
directory = "./"
binding = "ASSETS"

[ai]
binding = "AI"

[vars]
AI_PROVIDER = "workers-ai"   # trailing comment
AI_MAX_TOKENS = "600"

[[kv_namespaces]]
binding = "RECORDS"
id = "9a5d33b15af740f79a5687a4a0e1e65c"
`);
  assert.equal(t.name, 'pixel-tech-diagnostic');
  assert.equal(t.workers_dev, true);
  assert.equal(t.assets.binding, 'ASSETS');
  assert.equal(t.ai.binding, 'AI');
  assert.equal(t.vars.AI_PROVIDER, 'workers-ai');
  assert.equal(t.vars.AI_MAX_TOKENS, '600');
  assert.equal(t.kv_namespaces[0].id, '9a5d33b15af740f79a5687a4a0e1e65c');
});

test('preflight: the exact production failure is refused before deploy', () => {
  const r = validateConfig(base({ vars: { AI_PROVIDER: 'openai-compatible', AI_BASE_URL: 'https://openrouter.ai/api/v1', AI_MODEL: 'MODEL_ID' } }), { haveKey: true });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /placeholder/.test(e)));
});

test('preflight: unsupported provider, http base URL and missing key are refused', () => {
  assert.equal(validateConfig(base({ vars: { AI_PROVIDER: 'gemini' } })).ok, false);
  const http = validateConfig(base({ vars: { AI_PROVIDER: 'openai-compatible', AI_BASE_URL: 'http://x.test', AI_MODEL: 'gpt-4' } }), { haveKey: true });
  assert.ok(http.errors.some((e) => /https/.test(e)));
  const noKey = validateConfig(base({ vars: { AI_PROVIDER: 'openai-compatible', AI_BASE_URL: 'https://x.test/v1', AI_MODEL: 'gpt-4' } }));
  assert.equal(noKey.ok, false);
  assert.ok(noKey.errors.some((e) => e.includes('AI_API_KEY')));
});

test('preflight: workers-ai declared without the binding is refused', () => {
  const r = validateConfig(base({ ai: undefined }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /no \[ai\] binding/.test(e)));
});

test('preflight: a KV placeholder id is refused, so sync cannot look configured while broken', () => {
  const r = validateConfig(base({ kv_namespaces: [{ binding: 'RECORDS', id: 'id' }] }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /kv namespace/.test(e)));
});

test('preflight: the shipped config passes', () => {
  const r = validateConfig(base({ kv_namespaces: [{ binding: 'RECORDS', id: '9a5d33b15af740f79a5687a4a0e1e65c' }] }));
  assert.equal(r.ok, true, r.errors.join('; '));
});

test('preflight: a model id from the wrong provider catalogue is refused', () => {
  const wrong = validateConfig(base({ vars: { AI_PROVIDER: 'workers-ai', AI_MODEL: 'gemini-2.5-flash' } }));
  assert.equal(wrong.ok, false);
  assert.ok(wrong.errors.some((e) => /@cf\//.test(e)));
  const alsoWrong = validateConfig(base({ vars: { AI_PROVIDER: 'openai-compatible', AI_BASE_URL: 'https://x.test/v1', AI_MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' } }), { haveKey: true });
  assert.equal(alsoWrong.ok, false);
});
