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

1. `npx wrangler kv namespace create RECORDS`, paste the returned id into `wrangler.toml` and uncomment the block.
2. Set secrets (never commit them):
   - `npx wrangler secret put ACCESS_TOKEN` (at least 16 random characters)
   - `npx wrangler secret put AI_API_KEY` (optional until you want AI)
3. Fill in `AI_BASE_URL` and `AI_MODEL` in `wrangler.toml`. `AI_PROVIDER` is `openai-compatible` or `anthropic`.
4. `npm run deploy` (stamps the service worker, then deploys).
5. Open the app, go to Settings, enter the access token.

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
