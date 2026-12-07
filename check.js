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
// .freecode is tooling scaffolding, not delivered source (same class as node_modules/.wrangler).
// .github holds CI, which is metadata rather than shipped source: Cloudflare only uploads the assets folder,
// so a workflow file cannot leak as an asset.
// Generated output lives outside the shipped set: build artifacts, test reports, CI config, VCS metadata.
const GENERATED = new Set(['node_modules', '.wrangler', '.freecode', '.github', '.git', 'artifacts', 'test-results']);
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
check('.assetsignore keeps worker, tests and config out of public assets', ['worker.js', '*.test.js', 'preflight.js', 'wrangler.toml', '.dev.vars', 'AGENTS.md', '.git'].every((x) => ai.includes(x)));
// assets.directory is "./" so the repo root is the public root: anything unlisted becomes a downloadable file.
const publicLeaks = ['AGENTS.md', 'README.md', 'preflight.js', 'preflight.test.js', 'worker.test.js', 'package.json', 'artifacts']
  .filter((f) => existsSync(join(dir, f)) && !ai.split(/\r?\n/).some((line) => line.trim() && (line.trim() === f || (line.includes('*') && new RegExp('^' + line.trim().replace(/[.]/g, '\\.').replace(/\*/g, '.*') + '$').test(f)))));
check('no private or dev file is left downloadable', publicLeaks.length === 0, publicLeaks.join(', '));
check('preflight gate runs before wrangler deploy', /node preflight\.js && wrangler deploy/.test(JSON.parse(read('package.json')).scripts.deploy));

// 8. static hosting on a subpath (GitHub Pages) must not request the API from its own root
const app = read('app.js');
// api.request() is fine (it prefixes the base); a bare fetch('/api/...') bypasses it and 404s on a subpath.
const bareApiFetch = ['app.js', 'sync.js', 'store.js'].filter((f) => /fetch\(\s*'\/api|fetch\(\s*"\/api/.test(read(f)));
check('no bare absolute /api fetch in client code', bareApiFetch.length === 0, bareApiFetch.join(', '));
check('client routes API calls through one base', /const apiUrl = /.test(app) && /fetch\(apiUrl\(path\)/.test(app));
check('index.html declares the API base', /<meta name="px-api-base"/.test(html));

// 9. GitHub Pages: the repo root is published too, and a Jekyll build honours _config.yml `exclude`.
//    That file is the only flat-file mechanism that keeps server code off the public Pages URL.
const jekyll = existsSync(join(dir, '_config.yml')) ? read('_config.yml') : '';
check('Pages config exists and is a flat file', jekyll.length > 0);
const excludes = jekyll.split(/\r?\n/).map((l) => l.replace(/^\s*-\s*/, '').trim()).filter((l) => l && !l.includes(':'));
check('Pages excludes server code, config and tests', ['worker.js', 'wrangler.toml', 'package.json', 'worker.test.js', 'preflight.js', 'AGENTS.md', 'README.md'].every((f) => excludes.includes(f)), ['worker.js', 'wrangler.toml', 'package.json', 'worker.test.js', 'preflight.js', 'AGENTS.md', 'README.md'].filter((f) => !excludes.includes(f)).join(', '));
check('Pages exclusions cover every non-shipped root file', (() => {
  // service-worker.js is served but never precached, so it is not in SHIPPED. _config.yml is Jekyll's own.
  const publicOk = new Set([...SHIPPED, 'service-worker.js', '_config.yml']);
  const leaks = readdirSync(dir).filter((f) => !f.startsWith('.') && !publicOk.has(f) && statSync(join(dir, f)).isFile() && !excludes.includes(f));
  return leaks.length === 0 ? true : leaks.join(', ');
})(), 'a non-shipped file would be downloadable from Pages');

let failed = 0;
for (const r of results) { if (!r.ok) failed++; console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || !r.detail ? '' : '  -> ' + r.detail}`); }
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
