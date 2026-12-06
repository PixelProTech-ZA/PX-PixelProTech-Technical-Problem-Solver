// stamp.js - rewrites the precache list and cache version in service-worker.js from the files actually shipped.
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const SHIPPED = [
  'index.html', 'styles.css', 'app.js', 'engine.js', 'caselib.js', 'report.js', 'sync.js', 'store.js',
  'rules.json', 'kb.json', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png'
];

export function compute(dir) {
  const hash = createHash('sha256');
  for (const f of [...SHIPPED].sort()) {
    hash.update(f); hash.update('\0'); hash.update(readFileSync(join(dir, f))); hash.update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}

export function stampBlock(version) {
  return `/* STAMP:BEGIN */\nconst CACHE_VERSION = '${version}';\nconst PRECACHE = ${JSON.stringify(SHIPPED, null, 2)};\n/* STAMP:END */`;
}

const dir = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const f of SHIPPED) {
    if (!statSync(join(dir, f), { throwIfNoEntry: false })) { console.error(`Missing shipped file: ${f}`); process.exit(1); }
  }
  const swPath = join(dir, 'service-worker.js');
  const sw = readFileSync(swPath, 'utf8');
  const version = compute(dir);
  const next = sw.replace(/\/\* STAMP:BEGIN \*\/[\s\S]*?\/\* STAMP:END \*\//, stampBlock(version));
  if (next !== sw) writeFileSync(swPath, next);
  console.log(`service-worker.js stamped: version ${version}, ${SHIPPED.length} files precached`);
  void readdirSync;
}
