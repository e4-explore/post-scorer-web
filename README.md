# post-scorer-web

Public thin-client UI for the **post-scorer** — a terminal-styled tool that
scores an X (Twitter) draft before you post it. This repo is **presentation
only**: it sends your draft to the hosted API and renders the result. There is
**no scoring algorithm in this repo**.

- Live: [https://post-scorer-web.pages.dev](https://post-scorer-web.pages.dev)
- API: [https://post-scorer-api.e4-post-scorer-api.workers.dev](https://post-scorer-api.e4-post-scorer-api.workers.dev)
- API contract: [API.md](./API.md)

The grade comes from the API. When `predictionSource` is `"hybrid"` the UI
labels it a **model grade** and shows `critique` when present. When the API
falls back to `"features"`, the UI labels it **basic rules** and does not claim
a model ran.

When the API sends action odds, likes, replies, reposts, and bookmarks/saves
are drawn on separate rows. Line-1 artifact, text-only humor, reply-prompt, and
DM-bait notes appear in a compact **signals** block. Older Worker responses
without those fields still render the original subscores, weak spots, and
critique.

Drafts over 280 characters are still sent to the API. The counter and result
warn that the draft is over the X limit. If the API later returns an over-limit
flag, the UI honors that too.

## Local dev
Run the API in the sibling `e4-efficiency` repo (`apps/api`, `npm run dev`, :8787),
then here:
```bash
npx wrangler pages dev .   # serves on http://localhost:8788
```
The UI auto-detects localhost and points at `http://localhost:8787`.

## Tests
```bash
node --test
```
Includes a guard test asserting no scorer algorithm code ever lands here, plus
a UI smoke test that mocks `/api/v1/score` and checks scoring and the 390px
layout. The smoke test uses system Chrome (`google-chrome`).

## Deploy
Cloudflare Pages is connected to this GitHub repo. Merging to `main` deploys
production at https://post-scorer-web.pages.dev automatically. Pull requests
get preview deployments.

## Auto-post workflow
`.github/workflows/auto-post.yml` is **manual only** (`workflow_dispatch`).
This repo has never had the Gemini / X secrets the poster needs, so merges to
`main` were failing the live poster. Trigger it from Actions if those secrets
are added later. Do not expect a merge to publish to X.
