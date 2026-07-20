# Architecture

## Product scope

The first release serves one product scenario: merchant promotional short
videos. A user supplies business information and media, receives a structured
script and storyboard, generates image/video candidates, reviews the result,
and exports a platform-ready video.

The first release does not attempt to replace Premiere, CapCut, or Resolve. It
uses template-based composition and a constrained timeline. Full free-form NLE
editing, public publishing, team billing, and analytics are later milestones.

## Architecture decision

Use a modular application around an isolated New API gateway:

```text
                         +------------------+
                         |   web-app        |
                         +--------+---------+
                                  |
                         +--------v---------+
                         | control-plane    |
                         | projects/assets  |
                         | jobs/usage/auth  |
                         +---+----------+----+
                             |          |
                 +-----------v--+   +---v----------------+
                 | media-worker |   | new-api-gateway    |
                 | queue/poll   |   | Agnes LLM/Image    |
                 | webhooks     |   | Agnes Video task   |
                 +------+--------+   +---------+----------+
                        |                        |
                 +------v--------+       +-------v--------+
                 | object store  |       | Agnes API      |
                 +------+--------+       +----------------+
                        |
                 +------v--------+
                 | renderer      |
                 | FFmpeg        |
                 +------+--------+
                        |
                 +------v--------+
                 | exported media|
                 +---------------+
```

New API remains a separate container/project because it is AGPLv3 and already
contains gateway, quota, retry, image, and video-task infrastructure. The main
application communicates with it through versioned HTTP contracts and does not
copy its source into the application codebase.

## Runtime proposal

- New API: upstream Docker deployment, pinned to a reviewed release; add an
  Agnes Video task adapter in an isolated fork only when configuration cannot
  express the upstream protocol.
- Control plane and worker: TypeScript on Node.js, with a modular HTTP API and
  a durable queue. This keeps web, API, and media orchestration in one language.
- Web: React and TypeScript, using the control-plane API only.
- Persistence: PostgreSQL for business state and Redis for queue/short-lived
  coordination.
- Media: private S3-compatible object storage with short-lived signed URLs.
- Rendering: FFmpeg invoked by the renderer worker; the renderer owns the
  timeline-to-file transformation and never calls model providers directly.
- Verification: unit tests for contracts and state transitions, API tests,
  provider replay fixtures, renderer media probes, and Playwright E2E tests.

These are proposed implementation choices for the first build wave; they are
not installed yet.

## Domain boundaries

### Contracts

Owns OpenAPI schemas, job/event envelopes, provider capability declarations,
error codes, and compatibility rules. No provider secret belongs here.

### New API gateway

Owns upstream model keys, gateway authentication, model/channel mapping,
provider retries, quota accounting, and the Agnes Video task adapter. It does
not own merchant projects or the product UI.

### Control plane

Owns workspaces, projects, assets, templates, jobs, user authorization, audit
records, and usage references. It stores provider IDs and normalized state, not
provider-specific business logic.

### Media worker

Owns asynchronous execution: submit, poll, webhook intake, retry policy,
provider result normalization, and downloading temporary provider URLs into the
private object store.

### Renderer

Owns deterministic media composition: aspect ratio, clip timing, captions,
voice, music, transitions, loudness, codec and export profiles. It consumes
internal asset IDs and a render manifest.

### Web app

Owns the merchant workflow: intake, storyboard review, candidate selection,
template editing, render progress, preview, and export history. It never holds
upstream model credentials.

## Provider contracts

The internal provider interface normalizes these operations:

```text
submit(request) -> external_job_id
get_status(external_job_id) -> normalized_status
get_result(external_job_id) -> provider_result
cancel(external_job_id)
estimate_cost(request)
verify_webhook(raw_body, headers)
```

Agnes-specific mappings:

- Agnes 2.0 Flash maps to `/v1/chat/completions` and supports text, image URL
  input, streaming, and tool calls.
- Agnes Image 2.0 Flash maps to `/v1/images/generations`. Its
  `response_format` must remain inside `extra_body`; the adapter must preserve
  that field.
- Agnes Video V2.0 maps to `POST /v1/videos`, stores both `task_id` and
  `video_id`, polls `/agnesapi?video_id=...`, and maps `queued`, `in_progress`,
  `completed`, and `failed` to the internal job state.
- Video image inputs are served through short-lived HTTPS URLs. The worker
  downloads the completed result immediately because provider URL retention is
  not assumed.

DeepSeek is a text-only fallback until its exact endpoint, model capability,
and vision/tool support are verified in the local environment.

## Security boundaries

- Provider keys exist only in New API/worker runtime secrets.
- Project API responses never include upstream keys.
- Object storage buckets are private; browser and provider URLs are signed and
  expire.
- Webhooks preserve the raw request body for signature verification, deduplicate
  event IDs, and enqueue work after a fast `2xx` response.
- Every job has an idempotency key, tenant/workspace scope, timeout, retry count,
  and audit record.
- New API is isolated as AGPLv3 software; its license and notices are retained.
- Public resale, billing, and multi-tenant exposure are out of scope for v1.

## Failure and recovery

Provider failures are normalized into retryable, terminal, or human-review
categories. Polling is the fallback when a provider has no webhook. A completed
provider task is not considered complete until its output is persisted in the
object store and metadata has passed validation. Renderer failures leave the
source job intact and create a retryable render attempt.

## Evolution rules

Start with the modular boundaries above. Extract a service only when it needs
independent scaling, ownership, or deployment. New providers must implement the
same contract and fixture tests; they must not add provider-specific branches
to the web application.

## NXT-013 runtime closure

The release-gate runtime extends this topology with an S3-compatible object
store signer, a renderer lease capability, and durable render receipts. Control
Plane-issued upload/download URLs are short-lived SigV4 URLs; upload completion
uses object-store HEAD facts rather than browser declarations. A renderer lease
is fenced by workspace, revision, deadline, owner, and token. Only a verified
output object can create the preview asset and render receipt that unlock the
approval/export gate. See [ADR-013](decisions/ADR-013-release-gate.md).
