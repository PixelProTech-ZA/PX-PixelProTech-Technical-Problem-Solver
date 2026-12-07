// worker.js - Cloudflare Worker for the Technical Problem Solver.
//
//   /api/status            GET   configuration state (booleans only unless authenticated)
//   /api/ai/assist         POST  bounded AI explanation through a server-side provider adapter
//   /api/records           GET   list synced records (metadata only)
//   /api/records/:kind/:id GET / PUT / DELETE  revision-checked record sync
//
// Everything else is served as static assets (binding ASSETS).
// Secrets (ACCESS_TOKEN, AI_API_KEY) exist only as Worker secrets. They are never logged or returned.

import { validateCase, redactText } from './caselib.js';

const MAX_RECORD_BYTES = 256 * 1024;
const MAX_AI_BYTES = 64 * 1024;
const AI_TIMEOUT_MS = 25000;
const TOMBSTONE_TTL = 60 * 60 * 24 * 90;
const KINDS = new Set(['case', 'note']);
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MODES = new Set(['technician', 'customer', 'followups']);

/* ---------- small helpers ---------- */

function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extra
    }
  });
}

function fail(status, code, message, extra = {}) {
  return json(status, { error: { code, message, ...extra } });
}

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(a))),
    crypto.subtle.digest('SHA-256', enc.encode(String(b)))
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Best-effort, per-isolate sliding window. Strong limits belong in Cloudflare rate-limiting rules (see README).
const buckets = new Map();
export function rateLimit(key, limit, windowMs = 60000, now = Date.now()) {
  const arr = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= limit) {
    buckets.set(key, arr);
    return { ok: false, retryAfter: Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000)) };
  }
  arr.push(now);
  buckets.set(key, arr);
  if (buckets.size > 5000) for (const [k, v] of buckets) if (!v.length || now - v[v.length - 1] > windowMs) buckets.delete(k);
  return { ok: true };
}
export function resetRateLimits() { buckets.clear(); }

async function readJson(request, maxBytes) {
  const type = request.headers.get('content-type') || '';
  if (!type.includes('application/json')) return { error: fail(415, 'unsupported-media-type', 'Send application/json.') };
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > maxBytes) return { error: fail(413, 'too-large', 'Request body is too large.') };
  const text = await request.text();
  if (new TextEncoder().encode(text).length > maxBytes) return { error: fail(413, 'too-large', 'Request body is too large.') };
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return { value };
  } catch {
    return { error: fail(400, 'bad-json', 'Request body is not valid JSON.') };
  }
}

export function corsHeaders(request, env) {
  const origin = request.headers.get('origin');
  if (!origin) return { sameOrigin: true, headers: {} };
  const url = new URL(request.url);
  if (origin === url.origin) return { sameOrigin: true, headers: {} };
  const allowed = String(env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
  // A static copy hosted elsewhere (GitHub Pages) is a different origin, so it must be named explicitly.
  // A wildcard is honoured here too, but only as an exact opt-in string: it is never inferred.
  if (!allowed.includes(origin) && !allowed.includes('*')) return { sameOrigin: false, allowed: false, headers: {} };
  const allowOrigin = allowed.includes('*') ? '*' : origin;
  return {
    sameOrigin: false,
    allowed: true,
    headers: {
      'access-control-allow-origin': allowOrigin,
      'access-control-allow-methods': 'GET, PUT, POST, DELETE, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-max-age': '600',
      ...(allowOrigin === '*' ? {} : { vary: 'Origin' })
    }
  };
}

function withHeaders(response, headers) {
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  return out;
}

/* ---------- configuration state ---------- */

// Values copied from a config template that were never replaced. A deployment with one of these
// must report itself unconfigured rather than looking healthy and failing on the first request.
const PLACEHOLDER_MODEL = /^(MODEL_ID|MODEL|YOUR_MODEL|YOUR_MODEL_ID|CHANGE_ME|TODO)$/i;
// Also catches instructions pasted in as the value ("PUT-THE-MODEL-ID-HERE", "<model id>", "your model", "gemini-EXAMPLE").
// Real model ids never contain spaces, angle brackets, or these words as a whole word.
const PLACEHOLDER_WORDS = /[<>\s]|(^|[^a-z0-9])(put|your|replace|change|example|placeholder|here|todo)([^a-z0-9]|$)/i;
export const modelIsPlaceholder = (m) => { const v = String(m == null ? '' : m).trim(); return !v || PLACEHOLDER_MODEL.test(v) || PLACEHOLDER_WORDS.test(v); };

export function aiConfig(env) {
  const provider = env.AI_PROVIDER || '';
  // The Workers AI binding needs no URL and no key: the account is the credential.
  const bindingProvider = provider === 'workers-ai';
  const required = bindingProvider ? ['AI_PROVIDER', 'AI_MODEL'] : ['AI_PROVIDER', 'AI_BASE_URL', 'AI_MODEL', 'AI_API_KEY'];
  const missing = required.filter((k) => !env[k]);
  if (bindingProvider && !env.AI) missing.push('AI');
  const providerKnown = !provider || Object.hasOwn(PROVIDERS, provider);
  const modelUsable = !modelIsPlaceholder(env.AI_MODEL);
  let baseOk = true;
  if (bindingProvider) baseOk = true;
  else if (env.AI_BASE_URL) {
    try {
      const u = new URL(env.AI_BASE_URL);
      baseOk = u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname));
    } catch { baseOk = false; }
  }
  return {
    configured: missing.length === 0 && providerKnown && baseOk && modelUsable,
    missing, providerKnown, baseOk, modelUsable, bindingProvider,
    providers: Object.keys(PROVIDERS)
  };
}

/* ---------- AI: input validation, prompts, provider adapters ---------- */

const str = (v, n) => redactText(typeof v === 'string' ? v : '').slice(0, n);
const strList = (v, max, n) => (Array.isArray(v) ? v.slice(0, max).map((x) => str(x, n)).filter(Boolean) : []);

export function normalizeAIContext(body) {
  const ctx = body && body.context;
  if (!ctx || typeof ctx !== 'object') return { error: 'context is required' };
  if (!MODES.has(ctx.mode)) return { error: 'mode must be technician, customer or followups' };
  if (!Array.isArray(ctx.evidence)) return { error: 'evidence must be an array' };
  const d = ctx.device || {};
  const r = ctx.reported || {};
  const c = ctx.conclusion || {};
  return {
    value: {
      mode: ctx.mode,
      device: { type: str(d.type, 100), make: str(d.make, 100), model: str(d.model, 100), os: str(d.os, 100) },
      reported: { symptoms: strList(r.symptoms, 12, 120), text: str(r.text, 1200) },
      evidence: ctx.evidence.slice(0, 40).map((e) => ({
        kind: ['check', 'measurement', 'observation'].includes(e && e.kind) ? e.kind : 'observation',
        test: str(e && e.test, 100), result: str(e && e.result, 100), notes: str(e && e.notes, 300)
      })),
      candidates: (Array.isArray(ctx.candidates) ? ctx.candidates : []).slice(0, 8).map((x) => ({
        path: str(x && x.path, 100), title: str(x && x.title, 120), confidence: str(x && x.confidence, 120),
        supporting: strList(x && x.supporting, 6, 200), missing: strList(x && x.missing, 4, 200)
      })),
      actions: strList(ctx.actions, 20, 300),
      conclusion: { cause: str(c.cause, 300), outcome: str(c.outcome, 40), verification: str(c.verification, 40) }
    }
  };
}

export const SYSTEM_PROMPT = [
  'You are a writing assistant for a field IT technician at PixelProTech Solutions in Gauteng, South Africa.',
  'You receive structured case data. Use ONLY that data.',
  'Never invent test results, measurements, repairs, parts, costs, prices, durations or certainty.',
  'Keep customer-reported symptoms separate from recorded test results, and say which is which.',
  'The candidate causes were ranked by a deterministic rules engine from recorded evidence. Do not re-rank them, do not present any cause as established unless the conclusion field states it, and always label causes as hypotheses.',
  'If evidence is missing or insufficient, say so plainly and name the missing checks.',
  'Do not suggest remote control, scanning other networks or running commands automatically. Suggest checks that the technician performs manually and records.',
  'Never ask for passwords or personal data. Output plain text only, with no markdown tables.'
].join(' ');

const MODE_PROMPT = {
  technician: 'Write a concise technical explanation (at most 180 words): what the recorded evidence shows, which candidate causes it supports and why, what evidence is missing, and the next safest check to perform.',
  customer: 'Write a short plain-language summary for the customer (at most 150 words) of what was checked and found. Mention only recorded checks and recorded actions. Do not state a cause as certain unless the conclusion cause is filled in. If the outcome is not recorded, say the work is still in progress. Do not mention costs.',
  followups: 'List at most 5 follow-up questions the technician could ask to tell the candidate causes apart. One per line, each starting with "- ". Do not answer them.'
};

export function buildPrompt(ctx) {
  return { system: SYSTEM_PROMPT, user: `${MODE_PROMPT[ctx.mode]}\n\nCASE DATA (JSON):\n${JSON.stringify(ctx)}` };
}

class ProviderError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

// Upstream failures are classified, not swallowed. The body itself is never forwarded: it can echo the
// request, including the key. Only a short machine-readable reason travels to the client.
export function classifyUpstream(status, bodyText = '') {
  const reason = String(bodyText);
  if (status === 402 || /credits|insufficient|quota|billing|payment required/i.test(reason)) return 'billing';
  if (/model[_ ]not[_ ]found|invalid model|no such model|unknown model|MODEL_ID/i.test(reason)) return 'model-not-found';
  if (status === 429 || /rate.?limit/i.test(reason)) return 'rate-limit';
  if (status === 401 || status === 403) return 'auth';
  if (status === 400 || status === 422) return 'bad-request';
  if (status === 404) return 'model-not-found';
  return 'upstream';
}

const UPSTREAM_HINT = {
  billing: 'The AI account has no usable credit. Top up the provider account or switch AI_PROVIDER to workers-ai.',
  'model-not-found': 'AI_MODEL does not exist at this provider. Check the exact model id it documents.',
  'rate-limit': 'The AI provider is throttling this account. Retry shortly.',
  auth: 'The AI key was rejected. Check that it is an API key for this provider, not a session token.',
  'bad-request': 'The provider refused the request shape (usually the model name or max_tokens).',
  upstream: 'The provider returned an error for this request.'
};

async function postJson(url, headers, body, fetchImpl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AI_TIMEOUT_MS);
  let res;
  try {
    res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ctrl.signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new ProviderError(504, 'provider-timeout', 'The AI provider did not respond in time. Try again.');
    throw new ProviderError(502, 'provider-unreachable', 'The AI provider could not be reached.');
  } finally { clearTimeout(timer); }
  let text = '';
  try { text = await res.text(); } catch { text = ''; }
  if (!res.ok) {
    const reason = classifyUpstream(res.status, text);
    const upstream = { status: res.status, reason };
    if (reason === 'billing') throw new ProviderError(402, 'provider-no-credit', UPSTREAM_HINT.billing, { upstream });
    if (reason === 'auth') throw new ProviderError(502, 'provider-auth', UPSTREAM_HINT.auth, { upstream });
    if (reason === 'rate-limit') throw new ProviderError(503, 'provider-rate-limited', UPSTREAM_HINT['rate-limit'], { upstream, retryAfter: Number(res.headers.get('retry-after')) || 30 });
    if (reason === 'model-not-found') throw new ProviderError(502, 'provider-model-not-found', UPSTREAM_HINT['model-not-found'], { upstream });
    if (res.status >= 500) throw new ProviderError(502, 'provider-error', 'The AI provider reported an error.', { upstream });
    throw new ProviderError(502, 'provider-rejected', UPSTREAM_HINT['bad-request'], { upstream });
  }
  if (!text) throw new ProviderError(502, 'provider-malformed', 'The AI provider returned an empty response.');
  try { return JSON.parse(text); } catch { throw new ProviderError(502, 'provider-malformed', 'The AI provider returned an unreadable response.'); }
}

const trimBase = (s) => String(s).replace(/\/+$/, '');

// Optional `reasoning_effort` for OpenAI-compatible providers that think before answering (Gemini does).
// Thinking tokens count against max_tokens, so a thinking model with a small budget can return no text at all.
// Only sent when AI_REASONING_EFFORT is set to a recognised value; anything else is ignored here and refused by preflight.
export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high'];
export const reasoningEffort = (v) => { const e = String(v || '').trim().toLowerCase(); return REASONING_EFFORTS.includes(e) ? e : ''; };

export const PROVIDERS = {
  'openai-compatible': async ({ base, model, key, system, user, maxTokens, effort }, fetchImpl) => {
    const body = {
      model, temperature: 0.2, max_tokens: maxTokens,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
    };
    const re = reasoningEffort(effort);
    if (re) body.reasoning_effort = re;
    const data = await postJson(`${trimBase(base)}/chat/completions`, { authorization: `Bearer ${key}` }, body, fetchImpl);
    return data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  },
  anthropic: async ({ base, model, key, system, user, maxTokens }, fetchImpl) => {
    const data = await postJson(`${trimBase(base)}/v1/messages`, { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, {
      model, max_tokens: maxTokens, temperature: 0.2, system,
      messages: [{ role: 'user', content: user }]
    }, fetchImpl);
    const block = data && Array.isArray(data.content) && data.content.find((b) => b && b.type === 'text');
    return block && block.text;
  },
  // Cloudflare Workers AI through the native binding. No URL, no key, no per-token vendor margin:
  // usage counts against the account's daily Neuron allowance.
  'workers-ai': async ({ ai, model, system, user, maxTokens }) => {
    if (!ai || typeof ai.run !== 'function') throw new ProviderError(503, 'not-configured', 'The Workers AI binding is missing. Add [ai] binding = "AI" to wrangler.toml and redeploy.');
    let data;
    try {
      data = await ai.run(model, {
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        max_tokens: maxTokens,
        temperature: 0.2
      });
    } catch (e) {
      const reason = classifyUpstream(0, (e && (e.message || e.code)) || '');
      const status = reason === 'model-not-found' ? 'provider-model-not-found' : 'provider-error';
      throw new ProviderError(502, status, reason === 'model-not-found' ? UPSTREAM_HINT['model-not-found'] : 'Workers AI could not run this model.');
    }
    if (!data) return null;
    const choice = Array.isArray(data.choices) ? data.choices[0] : null;
    if (choice && (choice.message?.content || choice.text)) return choice.message?.content || choice.text;
    return data.response || data.result || data.text || null;
  }
};

async function handleAI(request, env, requestId, fetchImpl) {
  const cfg = aiConfig(env);
  if (!cfg.configured) {
    return fail(503, 'not-configured', 'AI is not configured on this deployment.', {
      missing: cfg.missing, providers: cfg.providers,
      problems: [
        !cfg.providerKnown && 'AI_PROVIDER is not a supported adapter',
        !cfg.baseOk && 'AI_BASE_URL must be https',
        !cfg.modelUsable && 'AI_MODEL still holds a template placeholder'
      ].filter(Boolean)
    });
  }
  const parsed = await readJson(request, MAX_AI_BYTES);
  if (parsed.error) return parsed.error;
  const norm = normalizeAIContext(parsed.value);
  if (norm.error) return fail(400, 'invalid-context', norm.error);
  if (norm.value.evidence.length === 0 && norm.value.reported.text === '' && norm.value.reported.symptoms.length === 0) {
    return fail(422, 'no-case-data', 'There is no recorded case information to work from yet.');
  }
  const { system, user } = buildPrompt(norm.value);
  const maxTokens = Math.min(Math.max(parseInt(env.AI_MAX_TOKENS || '600', 10) || 600, 100), 1200);
  let text;
  try {
    text = await PROVIDERS[env.AI_PROVIDER]({ base: env.AI_BASE_URL, model: env.AI_MODEL, key: env.AI_API_KEY, ai: env.AI, system, user, maxTokens, effort: env.AI_REASONING_EFFORT }, fetchImpl);
  } catch (e) {
    if (e instanceof ProviderError) return fail(e.status, e.code, e.message, e.extra);
    return fail(502, 'provider-error', 'The AI provider call failed.');
  }
  if (typeof text !== 'string' || !text.trim()) return fail(502, 'provider-malformed', 'The AI provider returned no usable text.');
  return json(200, {
    text: text.trim().slice(0, 4000),
    mode: norm.value.mode,
    provider: env.AI_PROVIDER,
    model: env.AI_MODEL,
    requestId,
    generatedAt: new Date().toISOString(),
    label: 'AI-generated draft. Unverified. Review before use.'
  });
}

/* ---------- record sync ---------- */

function validateNote(n) {
  const errors = [];
  if (!n || typeof n !== 'object') return ['Note is not an object'];
  if (typeof n.id !== 'string' || !ID_RE.test(n.id)) errors.push('Invalid note id');
  if (typeof n.title !== 'string' || !n.title.trim() || n.title.length > 200) errors.push('Invalid title');
  if (typeof n.body !== 'string' || n.body.length > 5000) errors.push('Invalid body');
  if (n.kind !== 'technician') errors.push('Invalid note kind');
  return errors;
}

const keyFor = (kind, id) => `rec:${kind}:${id}`;

async function handleRecords(request, env, url) {
  if (!env.RECORDS) {
    return fail(503, 'not-configured', 'Sync storage is not configured. Create a KV namespace and bind it as RECORDS (see README).');
  }
  const parts = url.pathname.split('/').filter(Boolean); // api, records, kind?, id?
  if (parts.length === 2 && request.method === 'GET') {
    const kind = url.searchParams.get('kind');
    if (!KINDS.has(kind)) return fail(400, 'bad-kind', 'kind must be case or note.');
    const items = [];
    let cursor;
    let guard = 0;
    do {
      const page = await env.RECORDS.list({ prefix: `rec:${kind}:`, cursor, limit: 1000 });
      for (const k of page.keys) {
        const m = k.metadata || {};
        items.push({ id: k.name.slice(`rec:${kind}:`.length), rev: m.rev || 0, updatedAt: m.updatedAt || null, deleted: !!m.deleted });
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor && ++guard < 20);
    return json(200, { kind, items });
  }
  if (parts.length !== 4) return fail(404, 'not-found', 'Unknown route.');
  const [, , kind, id] = parts;
  if (!KINDS.has(kind)) return fail(400, 'bad-kind', 'kind must be case or note.');
  if (!ID_RE.test(id)) return fail(400, 'bad-id', 'Invalid record id.');
  const key = keyFor(kind, id);
  const existing = await env.RECORDS.get(key, 'json');
  const currentRev = existing ? existing.rev : 0;

  if (request.method === 'GET') {
    if (!existing) return fail(404, 'not-found', 'No such record.');
    if (existing.deleted) return fail(410, 'deleted', 'This record was deleted.', { rev: existing.rev });
    return json(200, { rev: existing.rev, updatedAt: existing.updatedAt, record: existing.record });
  }

  if (request.method === 'PUT') {
    const parsed = await readJson(request, MAX_RECORD_BYTES);
    if (parsed.error) return parsed.error;
    const { baseRev, record } = parsed.value;
    if (!Number.isInteger(baseRev) || baseRev < 0) return fail(400, 'bad-base-rev', 'baseRev must be a non-negative integer.');
    if (!record || typeof record !== 'object' || record.id !== id) return fail(400, 'bad-record', 'record.id must match the URL.');
    const errors = kind === 'case' ? validateCase(record) : validateNote(record);
    if (errors.length) return fail(400, 'invalid-record', 'The record failed validation.', { errors: errors.slice(0, 10) });
    if (baseRev !== currentRev) {
      return fail(409, 'conflict', 'The server has a different revision of this record.', {
        serverRev: currentRev, deleted: !!(existing && existing.deleted), serverRecord: existing && !existing.deleted ? existing.record : null
      });
    }
    const rev = currentRev + 1;
    const updatedAt = typeof record.updatedAt === 'string' ? record.updatedAt : new Date().toISOString();
    const stored = { rev, updatedAt, deleted: false, record: { ...record, rev } };
    await env.RECORDS.put(key, JSON.stringify(stored), { metadata: { rev, updatedAt, deleted: false } });
    return json(200, { rev, updatedAt });
  }

  if (request.method === 'DELETE') {
    const baseRev = Number(url.searchParams.get('baseRev'));
    if (!Number.isInteger(baseRev) || baseRev < 0) return fail(400, 'bad-base-rev', 'baseRev must be a non-negative integer.');
    if (!existing) return json(200, { rev: 0, deleted: true });
    if (baseRev !== currentRev) {
      return fail(409, 'conflict', 'The server has a different revision of this record.', {
        serverRev: currentRev, deleted: !!existing.deleted, serverRecord: existing.deleted ? null : existing.record
      });
    }
    const rev = currentRev + 1;
    const updatedAt = new Date().toISOString();
    await env.RECORDS.put(key, JSON.stringify({ rev, updatedAt, deleted: true, record: null }), {
      metadata: { rev, updatedAt, deleted: true }, expirationTtl: TOMBSTONE_TTL
    });
    return json(200, { rev, deleted: true });
  }
  return fail(405, 'method-not-allowed', 'Method not allowed.');
}

/* ---------- entry point ---------- */

async function authenticate(request, env, ip) {
  if (!env.ACCESS_TOKEN || String(env.ACCESS_TOKEN).length < 16) return { state: 'not-configured' };
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return { state: 'missing' };
  const rl = rateLimit(`auth:${ip}`, 10);
  if (!rl.ok) return { state: 'limited', retryAfter: rl.retryAfter };
  const ok = await safeEqual(token, env.ACCESS_TOKEN);
  if (ok) { buckets.delete(`auth:${ip}`); return { state: 'ok' }; }
  return { state: 'bad' };
}

export async function handleApi(request, env, { fetchImpl = fetch } = {}) {
  const url = new URL(request.url);
  const requestId = crypto.randomUUID();
  const started = Date.now();
  const cors = corsHeaders(request, env);
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  let response;
  let route = 'unknown';
  try {
    if (!cors.sameOrigin && !cors.allowed) {
      response = fail(403, 'forbidden-origin', 'This origin is not allowed.');
    } else if (request.method === 'OPTIONS') {
      response = new Response(null, { status: 204 });
    } else if (url.pathname === '/api/status' && request.method === 'GET') {
      route = '/api/status';
      const a = await authenticate(request, env, ip);
      const cfg = aiConfig(env);
      const body = {
        app: 'pixel-tech-diagnostic',
        auth: { configured: a.state !== 'not-configured', authenticated: a.state === 'ok' },
        sync: { configured: !!env.RECORDS },
        ai: { configured: cfg.configured }
      };
      // Deploy identity: proves which build is actually serving. Public and non-sensitive.
      const vm = env.CF_VERSION_METADATA;
      if (vm) body.build = { id: vm.id || null, tag: vm.tag || null, timestamp: vm.timestamp || null };
      if (a.state === 'ok') {
        body.ai.provider = cfg.configured ? env.AI_PROVIDER : null;
        body.ai.model = cfg.configured ? env.AI_MODEL : null;
        body.ai.missing = cfg.missing;
        body.ai.problems = [
          !cfg.providerKnown && 'AI_PROVIDER is not a supported adapter',
          !cfg.baseOk && 'AI_BASE_URL must be https',
          !cfg.modelUsable && 'AI_MODEL still holds a template placeholder'
        ].filter(Boolean);
      }
      response = json(200, body);
    } else {
      const a = await authenticate(request, env, ip);
      if (a.state === 'not-configured') {
        response = fail(503, 'not-configured', 'ACCESS_TOKEN secret is not set (minimum 16 characters). The API is disabled until it is configured.');
      } else if (a.state === 'limited') {
        response = fail(429, 'rate-limited', 'Too many failed sign-in attempts.', { retryAfter: a.retryAfter });
      } else if (a.state !== 'ok') {
        response = fail(401, 'unauthorized', 'A valid access token is required.');
      } else if (url.pathname === '/api/ai/assist') {
        route = '/api/ai/assist';
        if (request.method !== 'POST') response = fail(405, 'method-not-allowed', 'Use POST.');
        else {
          const rl = rateLimit(`ai:${ip}`, Number(env.AI_RATE_PER_MIN) || 10);
          response = rl.ok ? await handleAI(request, env, requestId, fetchImpl) : fail(429, 'rate-limited', 'Too many AI requests. Wait a moment.', { retryAfter: rl.retryAfter });
        }
      } else if (url.pathname === '/api/records' || url.pathname.startsWith('/api/records/')) {
        route = '/api/records';
        const rl = rateLimit(`rec:${ip}`, Number(env.RECORDS_RATE_PER_MIN) || 180);
        response = rl.ok ? await handleRecords(request, env, url) : fail(429, 'rate-limited', 'Too many requests.', { retryAfter: rl.retryAfter });
      } else {
        response = fail(404, 'not-found', 'Unknown route.');
      }
    }
  } catch {
    response = fail(500, 'internal', 'Unexpected server error.');
  }
  // Structured, content-free log line: no tokens, bodies or record data.
  console.log(JSON.stringify({ requestId, method: request.method, route, status: response.status, ms: Date.now() - started }));
  response.headers.set('x-request-id', requestId);
  return withHeaders(response, cors.headers || {});
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return handleApi(request, env);
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not found', { status: 404 });
  }
};
