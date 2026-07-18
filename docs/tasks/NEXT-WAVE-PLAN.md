# Next Wave Work Plan

This plan converts the current component prototype into a locally runnable,
durable, testable first-release application. Each task must use a separate
worktree and append a handoff containing changed files, contract changes,
verification, risks, and next owner.

## Priority order

```text
NXT-001 contract reconciliation ─┬─> NXT-003 control runtime ─┐
NXT-002 error sanitization ──────┤                            │
                                 ├─> NXT-004 durable worker ──┤
                                 └─> NXT-005 gateway runtime ─┤
NXT-006 renderer hardening ──────────────────────────────────┤
                                                              ├─> NXT-007 real Web integration
NXT-008 infrastructure runtime <──────────────────────────────┘
NXT-001..008 ───────────────────────────────────────────────────> NXT-009 release gate
```

NXT-001 and NXT-002 are the first merge gate. NXT-003 through NXT-006 may then
run in parallel against the reconciled contracts. NXT-007 and NXT-008 require
the service contracts. NXT-009 is last.

## NXT-001 Contract and migration reconciliation

Primary agent type: `api-platform-engineer`.

Reviewers: `backend-architect`, `database-reliability-engineer`,
`ai-engineer`.

Scope:

- choose and document one task-state vocabulary;
- align JSON Schema, OpenAPI, Control Plane, SQL, Worker, Web, and fixtures;
- add a forward migration for existing rows rather than editing deployed
  migration semantics silently;
- align model IDs, Image response modes, retry/error codes, and Provider
  completion versus product success;
- make every consumer contract test fail on drift.

Acceptance:

- no `contract_drift` evidence is treated as a pass;
- all consumer fixtures validate against the same version;
- migration upgrade and rollback strategy is documented and tested.

## NXT-002 Error sanitization and security regression

Primary agent type: `application-security-engineer`.

Reviewers: `secrets-credential-hygiene-engineer`,
`api-platform-engineer`, `ai-engineer`.

Scope:

- implement one shared sanitizer policy for nested Provider errors;
- redact bearer values, API keys, token/key fields, URL userinfo, signed query
  values, headers, and nested payloads;
- apply the policy at gateway, Worker, logs, audit, and API response boundaries;
- add synthetic canary tests and structured allowlists.

Acceptance:

- canary values never appear in normalized errors, logs, or fixtures;
- raw Provider payloads cannot cross internal contracts;
- secret scanning and regression tests run in the release gate.

## NXT-003 Control Plane service runtime

Primary agent type: `backend-architect`.

Reviewers: `database-optimizer`, `database-reliability-engineer`,
`application-security-engineer`.

Scope:

- publish versioned HTTP contracts, authentication principal handling,
  authorization responses, health/readiness, and graceful shutdown;
- implement PostgreSQL repositories and migration runner;
- add transactional idempotency, task leases/deadlines, audit constraints,
  pagination, and uniform not-found/unauthorized behavior;
- provide a minimal Dockerfile and non-root runtime.

Acceptance:

- process restart preserves projects, tasks, audit, and idempotency;
- concurrent submit tests pass against PostgreSQL;
- no request-body actor can impersonate a principal;
- image builds and health checks pass locally.

## NXT-004 Durable Media Worker and safe downloader

Primary agent type: `ai-engineer`.

Reviewers: `backend-architect`, `video-streaming-engineer`,
`security-architect`, `voice-ai-integration-engineer`.

Scope:

- implement Redis/PostgreSQL queue, inbox, lease, retry, DLQ, and receipt
  adapters;
- implement real HTTP Provider transport and private S3-compatible writes;
- enforce DNS and public-IP checks at every connection/redirect, bounded
  redirects, size, timeout, MIME/signature/ffprobe validation, and AbortSignal;
- add webhook timestamp/nonce freshness and durable event uniqueness;
- provide Dockerfile, worker entry point, health/readiness, and shutdown.

Acceptance:

- restart and lease-expiry tests use real Redis/PostgreSQL/MinIO;
- completed Provider work becomes succeeded only after verified private write;
- SSRF, redirect, oversized output, stale webhook, and poison queue tests pass.

## NXT-005 New API channel bootstrap and controlled egress

Primary agent type: `backend-architect`.

Reviewers: `api-platform-engineer`, `devops-automator`,
`cloud-security-architect`, `secrets-credential-hygiene-engineer`.

Scope:

- pin a reviewed New API release by digest and document AGPL source obligations;
- verify release-specific environment variables, database schema, channel API,
  and health endpoint;
- automate idempotent Agnes LLM/Image channel bootstrap;
- package or deploy the Agnes Video adapter as an explicit runtime component;
- design controlled HTTPS egress or proxy policy without exposing private
  networks;
- use secret files/broker where the upstream image permits.

Acceptance:

- local mock Provider proves chat, image, video submit/poll, errors, DNS, TLS,
  and health without a real key;
- channel bootstrap is repeatable and diffable;
- containers cannot reach RFC1918/link-local/metadata targets.

## NXT-006 Renderer production hardening

Primary agent type: `video-streaming-engineer`.

Reviewers: `backend-architect`, `test-automation-engineer`.

Scope:

- stream source/output hashing rather than whole-file reads;
- use strict decode error handling and regression-corrupt fixtures;
- add bounded concurrency, disk quota, cancellation, cleanup, and job receipts;
- provide a renderer worker/container contract and SBOM/license output.

Acceptance:

- large-file memory use is bounded;
- corrupt media fails strict decode;
- cancelled/failed renders leave no published partial output;
- all three profiles remain deterministic within the pinned toolchain.

## NXT-007 Real Web integration and revision gates

Primary agent type: `frontend-developer`.

Reviewers: `ux-architect`, `accessibility-auditor`,
`short-video-editing-coach`.

Scope:

- replace the hard-coded mock with a configurable HTTP adapter;
- implement signed uploads, polling or SSE, real video preview, signed export
  download, error recovery, and session handling;
- associate candidate, storyboard revision, render, review approval, and export;
- invalidate stale render/export data when an upstream revision changes;
- persist review approval server-side;
- show truthful save/sync state.

Acceptance:

- a newly created project reaches real preview and download;
- candidate changes cannot reuse stale output;
- export is impossible without persisted approval for the exact render;
- key flows pass desktop/mobile keyboard and accessibility checks.

## NXT-008 Integrated infrastructure, recovery, and clean bootstrap

Primary agent type: `devops-automator`.

Reviewers: `infrastructure-maintainer`, `cloud-security-architect`,
`database-reliability-engineer`.

Scope:

- fix Docker daemon registry IPv4/IPv6/proxy routing in the development
  environment without committing private proxy values;
- build and run Control Plane, Worker, Renderer, Web, New API, PostgreSQL,
  Redis, and MinIO;
- create bucket-scoped application credentials;
- add release-specific health/readiness and dependency ordering;
- quiesce all writers for backup, stop New API before DB restore, and restore
  PostgreSQL into a clean target;
- pin images by digest and generate SBOM/vulnerability evidence.

Acceptance:

- a clean WSL environment bootstraps with one documented command;
- runtime verify completes backup, mutation, restore, and post-restore checks;
- no container receives root object-store credentials unnecessarily;
- no credential appears in Compose rendering, logs, or Git.

## NXT-009 True E2E and release gate

Primary agent type: `test-automation-engineer`.

Reviewers: `api-tester`, `model-qa-specialist`,
`test-results-analyzer`, `security-architect`,
`accessibility-auditor`.

Scope:

- add a root verification command and CI workflow;
- run contracts, migrations, API, durable recovery, Worker, Renderer, Web, and
  browser tests against the deployed Compose stack;
- make `contract_drift`, `coverage_gap`, missing toolchain, or skipped
  required checks fail release CI;
- document Playwright browser/system dependency bootstrap;
- implement one explicitly approved, bounded, redacted real-Provider smoke
  request after local mocks pass.

Acceptance:

- one synthetic merchant project completes upload through signed export;
- restart/retry/cancel/timeout/duplicate/stale-revision cases pass;
- no required release test is skipped;
- real-Provider smoke remains opt-in, one-request, cost-bounded, and redacted.

## Credential gate

Do not inject the user's real Agnes or DeepSeek keys until NXT-002, NXT-005,
and the local portion of NXT-009 pass. Key initialization must use local runtime
secrets or a secret manager and must never print values in Compose config,
logs, screenshots, handoffs, or test evidence.
