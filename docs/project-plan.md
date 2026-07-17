# Project Plan

## Delivery waves

### Wave 0: Foundation

Deliver the contracts, architecture records, threat model, local environment
conventions, and Git workflow. No real provider calls are enabled.

### Wave 1: Gateway proof

Deploy New API locally, configure Agnes LLM and image channels with placeholders,
and prove a chat request, image request, and normalized error response through
the gateway. Add the Agnes Video adapter only after its request and polling
fixture is stable.

### Wave 2: Control plane and media worker

Implement project/asset/job persistence, signed upload URLs, queue processing,
provider polling, webhook intake, retry/idempotency, and result persistence.

### Wave 3: Renderer

Implement a versioned render manifest and FFmpeg profiles for 9:16, 1:1, and
16:9. Add captions, voice, music, transitions, loudness checks, thumbnails,
and media probes.

### Wave 4: Web workflow

Implement merchant intake, storyboard review, candidate selection, template
editing, render progress, preview, and export history. Keep the first UI
template-led.

### Wave 5: Verification and hardening

Run contract tests, provider replay tests, queue recovery tests, renderer media
checks, browser E2E, accessibility checks, secret scanning, and an operational
runbook review.

## Small-project dependency graph

```text
contracts
   ├── new-api-gateway
   ├── control-plane
   └── media-worker
          └── renderer
control-plane ───────────────┐
new-api-gateway ─────────────┼── web-app
renderer ────────────────────┘
all components ──────────────── e2e
```

## Acceptance gates

- No implementation starts without a reviewed contract or fixture.
- A provider job is only `succeeded` after its output is persisted locally.
- A renderer result must pass `ffprobe` metadata checks and a playable sample
  check.
- Every failure path has a bounded retry policy and a visible terminal state.
- No real API key appears in Git, test fixtures, logs, screenshots, or docs.
- E2E uses local mocks first; real-provider smoke tests are opt-in and cost-aware.
