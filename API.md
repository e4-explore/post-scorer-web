# Post-scorer API — contract (v1)

Base URL: `https://post-scorer-api.e4-post-scorer-api.workers.dev`
All routes are under `/api/v1/`. All error responses are `{ "error": string, "code": string }`.
CORS is restricted to the origins in the Worker's `ALLOWED_ORIGINS` var
(`https://post-scorer-web.pages.dev` and `http://localhost:8788`).

This file tracks the contract published by the API in `e4-efficiency`
(`apps/api/API.md`). The UI in this repo only calls `POST /api/v1/score`.

## GET /api/v1/health
`200 → { "ok": true, "version": "0.1.0" }`

## POST /api/v1/score  (free)
Request:
```json
{ "text": "your draft", "hasMedia": false, "mediaType": null, "hasLinkInReply": false }
```
- `text` (string, required, trimmed, non-empty)
- `hasMedia` (bool), `mediaType` (`null` | `"image"` | `"video"`), `hasLinkInReply` (bool)
- Body capped at 8192 bytes.

The grade is identical on every plan: an LLM-informed score run server-side with
the operator's `GEMINI_API_KEY`. Without that secret (or if the model call
fails) it degrades to the deterministic heuristic grade
(`predictionSource: "features"`, `critique: null`).

`predictionSource`:
- `"hybrid"` — the model ran; `critique` is usually a one-line semantic read
- `"features"` — basic rules only; `critique` is `null`

Drafts over 280 characters are still scored. The live Worker sets `overLimit`.
This UI also checks length client-side.

The Worker is being updated to score bookmarks/saves separately from likes, to
reward a concrete line-1 artifact, to let short text-only humor pass without a
missing-media penalty, and to reward tension or a specific reply prompt while
penalizing "comment X and I'll DM you" bait. Those fields are additive. This UI
renders them when present and keeps the current readout when they are absent.

Optional fields the UI already understands:
- action odds or scores: `probabilities` / `actions` / `breakdown` with
  `like`/`likes`, `reply`/`replies`, `retweet`/`repost`/`reposts`,
  `bookmark`/`bookmarks`/`save`/`saves`
- signals: `line1Artifact`, `textOnlyHumor`, `mediaOptional`, `replyPrompt`,
  `tension`, `dmBait`, plus `notes` / `signals` / `feedback` / `rewards`
- issue levers such as `dm-bait`, `line1-artifact`, `no-line1-artifact`,
  `text-only-humor`, `reply-prompt`, `tension`

Response `200` (current live shape):
```json
{
  "score": 68,
  "subscores": { "engagement": 70, "safety": 90, "reach": 96, "hook": 78, "clarity": 100 },
  "issues": [],
  "critique": "one-line semantic read, or null on the deterministic path",
  "fixesAvailable": 0,
  "tier": "free",
  "predictionSource": "hybrid",
  "version": "0.3.0",
  "overLimit": false,
  "charCount": 77,
  "charLimit": 280,
  "fallbackReason": null,
  "predictionError": null
}
```
Errors: `400 BAD_REQUEST`, `405 METHOD_NOT_ALLOWED`, `413 PAYLOAD_TOO_LARGE`, `429 RATE_LIMITED` (with `Retry-After`).

## POST /api/v1/pro/*  (paid — the tools that CHANGE the post)
The grade is free (above); what's gated here is turning it into written fixes and
auto-rewriting. Auth: `Authorization: Bearer <license-key>` — Ed25519, verified
offline via WebCrypto. Missing → `401 UNAUTHENTICATED`; invalid → `401 UNLICENSED`.
Rate-limited like `/score`. Uses the operator's `GEMINI_API_KEY`; without it,
`/fixes` still returns deterministic guidance and `/optimize` reports `no-llm`.
Do not ship pro algorithm code to any public surface — these run server-side only.
This client never calls them.

- **POST /api/v1/pro/fixes** → `{ score, subscores, issues, critique, suggestions[], tier, predictionSource }`
- **POST /api/v1/pro/optimize** → `{ best: { text, evaluation }, iterations[], improved, reason, targetReached, tier }`
  - optional body knobs: `targetScore` (1–100, default 85), `maxIterations` (1–5, default 3), `constraints` (string).

(When accounts + Stripe land, mint the bearer license on subscribe — nothing in
these routes changes.)
