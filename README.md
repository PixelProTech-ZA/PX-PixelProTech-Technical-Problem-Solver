# PixelProTech Technical Problem Solver

A structured diagnostic workbench for field technicians, built on the Pixel Diagnostic Engine(TM) workflow
(Symptom, Environment, Test, Fault, Action, Verification). It is an offline-first PWA with an optional Cloudflare Worker for
device sync and AI wording assistance.

PixelProTech Solutions (Pty) Ltd, Reg 2026/622131/07, Gauteng. pixelprotechsolutions.co.za

## What it does and does not do

- Guides a technician through 7 diagnostic paths: no power, slow computer, boot failure, Wi-Fi without internet,
  intermittent connectivity, printer connection, Windows Update.
- Ranks possible causes from the evidence the technician records, using fixed, versioned rules (`rules.json`).
  Rankings are hypotheses with the supporting, contradicting and missing evidence shown. No machine learning.
- Records every result with a timestamp, and builds a printable service report only from what was recorded.
- Never runs commands, scans networks, or controls a device. Commands in the knowledge base are for the technician to run.
- AI is optional. It drafts wording from recorded evidence, is labelled unverified, and the technician must accept it
  before it appears in a report. It cannot add evidence.
- No pricing, labour, parts or repair claims are ever generated.

## Files (flat folder, no subfolders)

| File | Purpose |
|---|---|
| `index.html`, `styles.css`, `app.js` | Interface |
| `engine.js`, `rules.json` | Rule validation, guided flow, cause ranking, versioned diagnostic library |
| `caselib.js`, `report.js`, `kb.json` | Case model, privacy helpers, report builder, knowledge base |
| `store.js`, `sync.js` | IndexedDB storage, offline queue, revision-checked sync with conflict resolution |
| `worker.js`, `wrangler.toml` | Cloudflare Worker: auth, AI adapter, record sync, static assets |
| `service-worker.js`, `manifest.webmanifest`, `icon-*.png` | PWA |
| `stamp.js`, `check.js`, `*.test.js` | Build stamp, repo checks, tests |

## Run and test

```
npm install          # only needed for wrangler
npm run verify       # stamp, run all tests, run repo checks
npm run dev          # local Worker + app (needs wrangler)
```

The app also works as plain static files: serve the folder with any static server and it runs fully offline-first
with local storage only (sync and AI show as not configured).

## Deploy to Cloudflare

Deploy **from the repository folder**, never from an export or a `Downloads/…` copy. Two divergent copies of this
project have already existed; the copy you deploy from is the only one that reaches production.

1. `npx wrangler kv namespace create RECORDS`, paste the returned id into `wrangler.toml`.
2. `npx wrangler secret put ACCESS_TOKEN` (at least 16 random characters). This is the only required secret. Don't paste
   it into chat, a shell here-string, or a file — `npx wrangler secret put` reads it from the prompt.
3. Choose the AI path in `wrangler.toml`:
   - Default: `AI_PROVIDER = "workers-ai"` with `[ai] binding = "AI"`. No key, no vendor bill; usage draws on the
     account's daily free Neuron allowance (10,000/day; beyond that needs Workers Paid).
   - Paid vendor: `AI_PROVIDER` is `openai-compatible` or `anthropic`, plus `AI_BASE_URL`, a model id in `AI_MODEL`,
     and `npx wrangler secret put AI_API_KEY`. An Anthropic key starts `sk-ant-`; a 53-character `AQ.…` value is a
     session token, not an API key, and will always be rejected.
4. `npm run deploy` — stamps the service worker, runs `node preflight.js`, and **refuses to deploy** if the config is
   broken (placeholder model, unsupported provider, non-https base URL, placeholder KV id, missing `[ai]` binding).
5. Open the app, go to Settings, enter the access token.
6. Confirm the deploy actually landed: `curl -s <worker>/api/status | jq .build`. The `build.id` comes from the
   `[version_metadata]` binding and matches the Version ID wrangler printed. If it doesn't, you deployed a different copy.

Provider failures surface as specific codes instead of one opaque message: `provider-no-credit` (402),
`provider-auth`, `provider-model-not-found`, `provider-rate-limited`, `provider-timeout`. A `402` from OpenRouter
("can only afford 8 tokens") means the balance is below the requested `max_tokens`; switching to the Workers AI
binding removes that class of failure.

`assets.directory = "./"`, so the repository root is the public web root. `.assetsignore` is a strict allowlist
pattern list: every file not shipped to the browser must be named there, or it becomes downloadable.

For local development put secrets in `.dev.vars` (git-ignored).

### Security notes

- One shared access token protects sync and AI. It is a single-team gate, not per-user accounts. Rotate it with
  `wrangler secret put ACCESS_TOKEN`. Add Cloudflare Access or WAF rate-limiting rules in front for stronger control.
- The built-in rate limit is per Worker isolate and best-effort. Use Cloudflare rate-limiting rules for hard limits.
- The AI key lives only in the Worker. The client never sees it. Requests are redacted and size-limited server-side.
- Logs contain request id, route, status and timing only. No tokens, bodies or case data.
- KV is eventually consistent. Revision checks catch normal concurrent edits, but two writes at the same instant can
  race. For heavy multi-user use, move records to a Durable Object or D1.

## Changing diagnostic content

Edit `rules.json`. Every path needs a version, source and review date. `npm test` validates the structure (unreachable
checks, cycles, unknown references, missing confirmations for risky steps). Bump `library.version` and path versions,
then `npm run stamp` so installed apps update.

## Honest limits

- Diagnostic rules and knowledge-base entries were authored by PixelProTech from standard practice and have not been
  independently certified. Vendor entries should be verified against current vendor documentation.
- The Pixel Diagnostic Engine(TM) is a documented internal workflow, not a certified or independently validated system.
- Attachments are stored as name, type and size only. File contents are not saved or uploaded.
- Not yet tested on real devices beyond headless Chromium. Test on your technicians' phones before rollout.

## Static hosting on GitHub Pages

The repository root is the Cloudflare asset root (`assets.directory = "./"`), where `.assetsignore` filters what
is published. GitHub Pages has no such filter, so `_config.yml` is its flat-file equivalent: it names every path
that must not become a public URL. Keep the two lists in step; `npm run check` enforces that no non-shipped root
file is left out of `_config.yml`.

A Pages copy is a different origin from the Worker, so two things are needed for sync and AI to work there:

1. `index.html` declares the Worker origin in `<meta name="px-api-base" content="https://<worker>.workers.dev">`.
   Empty means same origin, correct only when the Worker serves the app itself. With it empty on a subpath,
   requests go to the hosting domain and 404; the app shows a banner saying so.
2. `wrangler.toml` allows the origin: `ALLOWED_ORIGIN = "https://pixelprotech-za.github.io"`.

Cases work offline from Pages without either. Sync and AI do not.

Everything lives in this one folder: no subfolders, no CI workflow. Deploying the Worker is `npm run deploy`;
publishing Pages is a push of the same files.

### Security notes

- One shared access token protects sync and AI. It is a single-team gate, not per-user accounts. Rotate it with
  `wrangler secret put ACCESS_TOKEN`. Add Cloudflare Access or WAF rate-limiting rules in front for stronger control.
- The built-in rate limit is per Worker isolate and best-effort. Use Cloudflare rate-limiting rules for hard limits.
- The AI key lives only in the Worker. The client never sees it. Requests are redacted and size-limited server-side.
- Logs contain request id, route, status and timing only. No tokens, bodies or case data.
- KV is eventually consistent. Revision checks catch normal concurrent edits, but two writes at the same instant can
  race. For heavy multi-user use, move records to a Durable Object or D1.

## Changing diagnostic content

Edit `rules.json`. Every path needs a version, source and review date. `npm test` validates the structure (unreachable
checks, cycles, unknown references, missing confirmations for risky steps). Bump `library.version` and path versions,
then `npm run stamp` so installed apps update.

## Honest limits

- Diagnostic rules and knowledge-base entries were authored by PixelProTech from standard practice and have not been
  independently certified. Vendor entries should be verified against current vendor documentation.
- The Pixel Diagnostic Engine(TM) is a documented internal workflow, not a certified or independently validated system.
- Attachments are stored as name, type and size only. File contents are not saved or uploaded.
- Not yet tested on real devices beyond headless Chromium. Test on your technicians' phones before rollout.

## Static hosting on GitHub Pages

Pages serves the files it is given; it has no equivalent of `.assetsignore`, and a whole-repo upload publishes
`worker.js`, `wrangler.toml`, `package.json` and every test file. `.github/workflows/pages.yml` therefore copies an
explicit list of the 15 browser files and runs `npm run verify` first. Add any new shipped file to that list.

A Pages copy is a different origin from the Worker, so two things are required for sync and AI to work there:

1. In `index.html`, set the Worker origin: `<meta name="px-api-base" content="https://<worker>.workers.dev">`.
   Empty means same origin, which is correct only when the Worker serves the app itself. With it empty on a
   subpath, requests go to the hosting domain and 404; the app shows a banner saying so instead of failing silently.
2. In `wrangler.toml`, allow that origin: `ALLOWED_ORIGIN = "https://pixelprotech-za.github.io"`.

Cases work offline from Pages without either. Sync and AI do not.
