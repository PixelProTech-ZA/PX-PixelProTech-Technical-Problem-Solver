// preflight.js - refuses to deploy a misconfigured Worker.
//
// The failure this exists for: a template placeholder left in AI_MODEL (or an unsupported provider, or a
// non-https base URL) deploys cleanly, reports itself healthy in /api/status, then fails on the first
// real request. Configuration errors must stop at the keyboard, not at runtime.
//
// Runs offline. No network, no secrets, no account access.

import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { aiConfig, PROVIDERS, REASONING_EFFORTS, reasoningEffort } from './worker.js';

const QUOTED = /^"(.*)"$|^'(.*)'$/;

/** Minimal TOML reader for the shape wrangler.toml actually uses here: tables, arrays of tables, scalars. */
export function parseToml(text) {
  const root = {};
  let cursor = root;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    const arrayTable = line.match(/^\[\[([^\]]+)\]\]$/);
    const table = line.match(/^\[([^\]]+)\]$/);
    if (arrayTable) {
      const path = arrayTable[1].trim().split('.');
      const parent = path.slice(0, -1).reduce((o, k) => (o[k] ??= {}), root);
      const key = path[path.length - 1];
      parent[key] ??= [];
      const entry = {};
      parent[key].push(entry);
      cursor = entry;
      continue;
    }
    if (table) {
      cursor = table[1].trim().split('.').reduce((o, k) => (o[k] ??= {}), root);
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const [, key, rawValue] = kv;
    const value = rawValue.trim();
    if (QUOTED.test(value)) cursor[key] = value.match(QUOTED)[1] ?? value.match(QUOTED)[2];
    else if (value === 'true' || value === 'false') cursor[key] = value === 'true';
    else if (/^-?\d+$/.test(value)) cursor[key] = Number(value);
    else if (value.startsWith('[')) {
      try { cursor[key] = JSON.parse(value.replace(/'/g, '"')); } catch { cursor[key] = value; }
    } else cursor[key] = value;
  }
  return root;
}

const PLACEHOLDER_KV = /^(|id|your[-_ ]?id|replace[-_ ]?me|todo|change[-_ ]?me|<.*>)$/i;

/**
 * Validates a parsed wrangler config against the runtime it will actually get.
 * `env` mirrors what Cloudflare will inject: [vars] plus which bindings exist.
 */
export function validateConfig(cfg, { dir = '.', haveKey = false, offline = false } = {}) {
  const errors = [];
  const warnings = [];
  const vars = cfg.vars || {};

  if (!cfg.name) errors.push('name is missing');
  if (!cfg.main) errors.push('main is missing');
  else if (!existsSync(join(dir, cfg.main))) errors.push(`main file not found: ${cfg.main}`);

  // wrangler v4 keeps bindings at the top level; [vars] no longer holds resource ids.
  const kv = Array.isArray(cfg.kv_namespaces) ? cfg.kv_namespaces : [];
  if (!kv.length) warnings.push('no KV namespace bound: record sync will report as not configured');

  const assetsDir = cfg.assets?.directory;
  if (assetsDir && !existsSync(resolve(dir, assetsDir))) errors.push(`assets directory not found: ${assetsDir}`);

  const aiBindings = Array.isArray(cfg.ai) ? cfg.ai : cfg.ai ? [cfg.ai] : [];
  const bindingName = aiBindings.map((b) => b?.binding).find(Boolean);

  // Simulate the deploy-time environment so the same rules that gate requests also gate the deploy.
  const env = { ...vars };
  if (bindingName) env.AI = { present: true };
  // Secrets never live in wrangler.toml, so an offline run cannot see AI_API_KEY. `offline` assumes it will be set
  // (the warning below still tells the owner to confirm it); without this, every non-Workers-AI provider was refused.
  if (haveKey || offline) env.AI_API_KEY = 'present';

  const provider = vars.AI_PROVIDER;
  if (provider && !Object.hasOwn(PROVIDERS, provider)) {
    errors.push(`AI_PROVIDER "${provider}" is not supported (use: ${Object.keys(PROVIDERS).join(', ')})`);
  }
  if (provider === 'workers-ai' && !bindingName) {
    errors.push('AI_PROVIDER is "workers-ai" but wrangler.toml has no [ai] binding block');
  }
  if (provider && provider !== 'workers-ai' && bindingName) {
    warnings.push(`[ai] binding "${bindingName}" is declared but AI_PROVIDER is "${provider}"; the binding goes unused`);
  }
  if (provider && provider !== 'workers-ai' && !haveKey) {
    warnings.push('AI_API_KEY is a secret and cannot be verified offline; confirm it with: npx wrangler secret list');
  }

  // The placeholder that shipped to production last time.
  const cfgState = aiConfig(env);
  if (provider && !cfgState.modelUsable) {
    errors.push(`AI_MODEL "${vars.AI_MODEL ?? ''}" is a template placeholder, not a real model id`);
  }
  // Same class of silent failure: a valid-looking id taken from the wrong provider's catalogue.
  if (provider === 'workers-ai' && vars.AI_MODEL && !String(vars.AI_MODEL).startsWith('@cf/')) {
    errors.push(`AI_MODEL "${vars.AI_MODEL}" is not a Workers AI model id; they start with @cf/ (list: wrangler ai models)`);
  }
  if (provider && provider !== 'workers-ai' && String(vars.AI_MODEL ?? '').startsWith('@cf/')) {
    errors.push(`AI_MODEL "${vars.AI_MODEL}" is a Workers AI id but AI_PROVIDER is "${provider}"`);
  }
  if (vars.AI_REASONING_EFFORT && !reasoningEffort(vars.AI_REASONING_EFFORT)) {
    errors.push(`AI_REASONING_EFFORT "${vars.AI_REASONING_EFFORT}" is not recognised (use: ${REASONING_EFFORTS.join(', ')})`);
  }
  if (/generativelanguage\.googleapis\.com/i.test(String(vars.AI_BASE_URL || '')) && !vars.AI_REASONING_EFFORT) {
    warnings.push('Gemini detected with no AI_REASONING_EFFORT: Gemini thinking tokens count against AI_MAX_TOKENS and can leave the reply empty. Set AI_REASONING_EFFORT = "low" (or "minimal").');
  }
  if (provider && !cfgState.baseOk) errors.push(`AI_BASE_URL must be https: "${vars.AI_BASE_URL ?? ''}"`);
  if (provider && cfgState.missing.length) {
    errors.push(`AI is declared but incomplete; missing: ${cfgState.missing.join(', ')}`);
  }

  for (const ns of kv) {
    if (!ns?.binding) errors.push('kv_namespaces entry has no binding');
    if (PLACEHOLDER_KV.test(String(ns?.id ?? '').trim())) {
      errors.push(`kv namespace "${ns?.binding}" has no real id; create it with: npx wrangler kv namespace create ${ns?.binding}`);
    }
  }

  // The binding that tells you which build is live. Without it, "did my deploy land" is guesswork.
  if (!cfg.version_metadata) {
    warnings.push('no [version_metadata] binding: /api/status cannot report the live build id');
  }

  return { ok: errors.length === 0, errors, warnings };
}

function main() {
  const dir = dirname(fileURLToPath(import.meta.url));
  const file = join(dir, 'wrangler.toml');
  if (!existsSync(file)) { console.error('preflight: wrangler.toml not found'); process.exit(1); }
  const { ok, errors, warnings } = validateConfig(parseToml(readFileSync(file, 'utf8')), { dir, offline: true });
  for (const w of warnings) console.warn(`WARN  ${w}`);
  for (const e of errors) console.error(`FAIL  ${e}`);
  if (!ok) {
    console.error(`\npreflight: ${errors.length} error${errors.length === 1 ? '' : 's'}. Deploy refused.`);
    process.exit(1);
  }
  console.log('preflight: configuration is deployable');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
