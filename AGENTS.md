# Project notes

freecode reads this file before every change. Add anything it should always remember about this project.

## PX-PixelProTech Technical Problem Solver
- Flat folder, no subfolders: every shipped file sits at the root. `check.js` enforces this.
- Cloudflare Worker (worker.js) + static PWA. `wrangler.toml` runs `npm run deploy` (stamp.js then wrangler deploy).
- AI: default path is the Workers AI binding (`AI_PROVIDER="workers-ai"`, `[ai] binding="AI"`, no key).
  HTTP adapters remain: `openai-compatible`, `anthropic` (needs AI_BASE_URL + AI_API_KEY secret).
- Never let `AI_MODEL` ship as a template placeholder; `aiConfig` reports it as unconfigured.
- Run `npm run verify` (stamp + node tests + check.js) before deploying.
- ONE FLAT FOLDER, no subfolders and no CI workflow directories. Porting to GitHub Pages is done with the
  flat `_config.yml` exclude list, not `.github/workflows`.
- `npm run deploy` runs `preflight.js` before wrangler and refuses broken config (placeholder model,
  wrong-provider model id, non-https base, placeholder KV id, missing [ai] binding).
- Two publish filters must stay in step: `.assetsignore` (Cloudflare) and `_config.yml` (GitHub Pages Jekyll).
  Add any new non-shipped file to both; `npm run check` enforces the Pages side.
- `[version_metadata]` binding exposes build.id at /api/status; README step 6 tells the user to compare it.
