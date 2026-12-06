// check.js - repository and PWA checks. Exits non-zero on any failure.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { SHIPPED, compute } from './stamp.js';
import { validateLibrary } from './engine.js';

const dir = dirname(fileURLToPath(import.meta.url));
const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok, detail });
const read = (f) => readFileSync(join(dir, f), 'utf8');

// 1. flat folder: no subfolders (generated node_modules/.wrangler are not delivered)
const GENERATED = new Set(['node_modules', '.wrangler']);
const entries = readdirSync(dir).map((n) => ({ n, d: statSync(join(dir, n)).isDirectory() }));
const subdirs = entries.filter((e) => e.d && !GENERATED.has(e.n)).map((e) => e.n);
check('flat folder (no subfolders)', subdirs.length === 0, subdirs.join(', '));

// 2. every shipped file exists
const missing = SHIPPED.filter((f) => !existsSync(join(dir, f)));
check('all shipped files exist', missing.length === 0, missing.join(', '));

// 3. references use no path separators, and point at real files
const html = read('index.html');
const refs = [...html.matchAll(/(?:href|src)="([^"#]+)"/g)].map((m) => m[1]);
check('index.html references are flat', refs.every((r) => !r.includes('/')), refs.filter((r) => r.includes('/')).join(', '));
check('index.html references exist', refs.every((r) => existsSync(join(dir, r))), refs.filter((r) => !existsSync(join(dir, r))).join(', '));
const imports = ['app.js', 'engine.js', 'caselib.js', 'report.js', 'sync.js', 'store.js', 'worker.js']
  .flatMap((f) => [...read(f).matchAll(/from '(\.\/[^']+)'/g)].map((m) => ({ f, to: m[1].slice(2) })));
check('JS imports are flat and exist', imports.every((i) => !i.to.includes('/') && existsSync(join(dir, i.to))), imports.filter((i) => i.to.includes('/') || !existsSync(join(dir, i.to))).map((i) => `${i.f}->${i.to}`).join(', '));

// 4. manifest
const man = JSON.parse(read('manifest.webmanifest'));
check('manifest has name, start_url, standalone display', !!(man.name && man.start_url && man.display === 'standalone'));
const iconSizes = new Set((man.icons || []).map((i) => i.sizes));
check('manifest has 192 and 512 icons', iconSizes.has('192x192') && iconSizes.has('512x512'));
check('manifest icons exist and are flat', (man.icons || []).every((i) => !i.src.includes('/') && existsSync(join(dir, i.src))));
check('manifest has a maskable icon', (man.icons || []).some((i) => i.purpose === 'maskable'));

// 5. service worker precache + version
const sw = read('service-worker.js');
const ver = (sw.match(/const CACHE_VERSION = '([^']+)'/) || [])[1];
const pre = JSON.parse((sw.match(/const PRECACHE = (\[[\s\S]*?\]);/) || [])[1] || '[]');
check('service worker is stamped with the current content hash', ver === compute(dir), `have ${ver}, expected ${compute(dir)} - run npm run stamp`);
check('service worker precaches every shipped file', SHIPPED.every((f) => pre.includes(f)) && pre.length === SHIPPED.length);
check('service worker never caches /api/', /pathname\.startsWith\('\/api\/'\)\) return/.test(sw));
check('exactly one service worker file', readdirSync(dir).filter((f) => /service-?worker|^sw\.js$/.test(f)).length === 1);
check('app registers the one service worker', /register\('service-worker\.js'\)/.test(read('app.js')));

// 6. library validity
check('diagnostic library validates', validateLibrary(JSON.parse(read('rules.json'))).ok);

// 7. secrets and unsafe patterns in committed files
const scan = readdirSync(dir).filter((f) => !f.startsWith('.') && /\.(js|json|html|css|toml|md|webmanifest)$/.test(f) && f !== 'check.js' && !f.endsWith('.test.js') && f !== 'package-lock.json');
const secretRe = [/sk-[A-Za-z0-9]{16,}/, /AKIA[0-9A-Z]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /(?:api[_-]?key|secret|token)\s*[:=]\s*["'][A-Za-z0-9_\-]{20,}["']/i, /Bearer\s+[A-Za-z0-9._-]{24,}/];
const hits = [];
for (const f of scan) for (const re of secretRe) if (re.test(read(f))) hits.push(`${f} (${re})`);
check('no secrets in shipped or config files', hits.length === 0, hits.join('; '));
check('wrangler.toml has no secret values', !/AI_API_KEY\s*=\s*"[^"]/.test(read('wrangler.toml')) && !/ACCESS_TOKEN\s*=/.test(read('wrangler.toml').replace(/#.*$/gm, '')));
check('no personal data or credentials stored by the client in source', !/localStorage\.setItem\([^)]*(case|customer)/i.test(read('app.js')));
const ignore = read('.gitignore');
check('.gitignore excludes .dev.vars, .env and node_modules', ['.dev.vars', '.env', 'node_modules'].every((x) => ignore.includes(x)));
const ai = read('.assetsignore');
check('.assetsignore keeps worker, tests and config out of public assets', ['worker.js', '*.test.js', 'wrangler.toml', '.dev.vars'].every((x) => ai.includes(x)));
check('no AI key referenced from client code', !/AI_API_KEY|api\.openai\.com|api\.anthropic\.com/.test(['app.js', 'sync.js', 'store.js', 'engine.js', 'caselib.js', 'report.js'].map(read).join('\n')));
check('client builds DOM without innerHTML on data', !/\.innerHTML\s*=/.test(read('app.js')));

let failed = 0;
for (const r of results) { if (!r.ok) failed++; console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || !r.detail ? '' : '  -> ' + r.detail}`); }
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
