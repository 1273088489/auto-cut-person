# Full Project Audit - 2026-07-18

## Decision

The repository is a tested component prototype, not a runnable first-release
product. The contracts, in-memory domain models, local media worker, renderer,
mock Web workflow, infrastructure definitions, and deterministic tests are
useful foundations. The browser, control plane, worker, object store, renderer,
and New API gateway are not connected into one application.

Release status: **not ready for user data, real Provider credentials, or paid
Provider calls**.

## Scope and safety

The audit covered the merged `main` branch at `a7d8a36`, all eight component
handoffs, source code, manifests, local tests, browser flows, the pinned media
toolchain, Docker Compose configuration, and a disposable infrastructure
runtime attempt.

No real Provider key, user media, or paid API was used. No Provider request was
made. Runtime files remain below ignored component directories.

## Verified baseline

| Area | Result |
|---|---|
| Control Plane | 5/5 Node tests passed |
| Media Worker | 21/21 Node tests passed |
| New API adapter | 8/8 Python tests passed |
| Renderer | 9/9 tests passed after installing the pinned toolchain |
| Renderer media | 9:16, 1:1, and 16:9 synthetic MP4 outputs passed hash, ffprobe, full decode, audio, and thumbnail checks |
| Web | lint, 6/6 unit tests, and production build passed |
| Web Playwright | 4/4 desktop/mobile keyboard and accessibility checks passed |
| npm audit | Web and E2E lockfiles reported 0 known vulnerabilities |
| E2E package | 12/13 passed; the real-Provider policy-only test was skipped |
| E2E Web | 1/1 passed against the local mock |
| Infrastructure static | Compose and script verification passed |
| Infrastructure runtime | blocked before startup by Docker Hub IPv6/DNS connectivity |

## Blocking findings

### B-01: There is no runnable application stack

The Control Plane and Media Worker have no Dockerfile, HTTP/service entry
point, health endpoint, or production configuration contract. The
`application` Compose profile references images that the repository cannot
build. The renderer and Web app are not part of the application profile.

Evidence:

- `components/infra/README.md:72`
- `components/infra/compose.yaml:158`
- `components/control-plane/README.md:9`
- `components/media-worker/README.md:17`

Impact: the project cannot be started as a merchant video platform.

### B-02: The Web application is a mock demonstration

`main.tsx` always injects `createMockControlPlane()`. Upload, render,
preview, export, and download are simulated. There is no browser HTTP adapter
or Control Plane HTTP API to replace it.

Evidence:

- `components/web-app/src/main.tsx:4`
- `components/web-app/src/api/mockControlPlane.ts:100`
- `components/web-app/src/App.tsx:481`

Impact: passing browser tests do not prove a real upload-to-export workflow.

### B-03: Provider errors can expose secret-looking text

Two independent paths copy upstream error messages into normalized errors
without a token/key/query-secret sanitizer:

- `components/new-api-gateway/src/agnes_contract.py:199`
- `components/media-worker/src/agnes-video-provider.js:128`
- `components/media-worker/src/errors.js:75`

Synthetic canary reproduction:

```text
gateway -> "{'message': 'token=SENSITIVE_CANARY'}"
worker  -> { message: "token=SENSITIVE_CANARY", retryable: false }
```

Impact: a Provider error could place credentials or signed query values into
job state, logs, API responses, or audit records.

### B-04: Shared task-state contracts disagree

Contracts define `queued/in_progress/succeeded/failed/cancelled/expired`.
Control Plane and SQL use `running` and omit `expired`. The E2E test asserts
that the mismatch remains and still exits successfully.

Evidence:

- `components/contracts/schemas/v1/task-state.schema.json:6`
- `components/control-plane/src/contracts.js:5`
- `components/control-plane/migrations/001_control_plane.sql:55`
- `components/e2e/test/control-plane-recovery.test.js:36`

Impact: Worker events cannot be consumed reliably by the Control Plane, and
the test suite does not fail the release gate.

### B-05: Real New API and Agnes wiring is absent

The channel YAML is a review artifact requiring manual administration. The
Python video adapter is neither mounted into nor invoked by the New API
container. Media Worker has fixture transports only. LLM/Image channel
bootstrap and Video submit/poll wiring have no executable deployment path.

Evidence:

- `components/new-api-gateway/README.md:20`
- `components/new-api-gateway/config/agnes-channels.yaml`
- `components/new-api-gateway/src/agnes_contract.py`
- `components/media-worker/src/local-mocks.js`

Impact: supplying an API key would not produce a working model workflow.

### B-06: Provider egress and result download are blocked

The New API and Worker networks are all `internal: true`. This is safe for the
default synthetic environment but cannot reach Agnes HTTPS or download a
temporary Provider result.

Evidence:

- `components/infra/compose.yaml:152`
- `components/infra/compose.yaml:185`
- `components/infra/compose.yaml:191`
- `components/new-api-gateway/docker-compose.yml:27`

Impact: real generation cannot complete until a controlled egress design and
connect-time SSRF enforcement exist.

### B-07: Durable adapters do not exist

Control Plane state, Worker queue, inbox, jobs, and object receipts are
in-memory reference implementations. PostgreSQL, Redis, and MinIO are defined
but no business component connects to them. The current recovery E2E copies
JavaScript Maps into another instance rather than restarting durable services.

Impact: process restart loses state and current recovery claims are not
production evidence.

## High-priority product defects

- Candidate changes do not invalidate or associate existing render/export
  records. A newly selected candidate can display an old completed video.
  See `components/web-app/src/api/mockControlPlane.ts:117` and
  `components/web-app/src/api/types.ts:43`.
- A newly started mock render remains `running` forever; there is no polling,
  SSE, WebSocket, or refresh loop. See
  `components/web-app/src/api/mockControlPlane.ts:125`.
- Preview is a CSS composition rather than an actual media element, and
  download does not return a URL or Blob. See
  `components/web-app/src/App.tsx:494` and
  `components/web-app/src/api/mockControlPlane.ts:161`.
- Preview checklist approval is local component state and is not required by
  `createExport`; navigation can bypass the review gate. See
  `components/web-app/src/App.tsx:481` and
  `components/web-app/src/App.tsx:689`.
- Webhook verification has no timestamp/nonce freshness window. A valid signed
  body can be replayed until the event ID store rejects it.
- The production downloader still needs per-connection and per-redirect DNS
  checks, public-address enforcement, redirect/size/time limits, signature
  checks, and deadline cancellation.

## Infrastructure and media findings

- Docker Engine 29.6.2 and Compose v5.3.1 are installed and the daemon is
  reachable through the user's `docker` group.
- Runtime verification could not pull PostgreSQL, Redis, or MinIO. WSL resolves
  Docker Hub to an unusable IPv6 route; direct IPv4 HTTPS returns the expected
  registry `401`, while IPv6 fails. Docker daemon DNS/proxy routing must be
  corrected before repeating `verify.sh --runtime`.
- No host PostgreSQL, Redis, MinIO, FFmpeg, or ffprobe package is required.
  PostgreSQL/Redis/MinIO belong in containers. Renderer intentionally uses its
  verified project-local toolchain below ignored `.tools/`.
- Backup is sequential across PostgreSQL, Redis, MinIO, and optional New API
  PostgreSQL, so it is not a cross-store point-in-time snapshot.
- Restore does not stop the New API writer before restoring its database.
  `pg_restore --clean` can also leave post-backup objects that are absent from
  the dump.
- Renderer hashes full source/output files with whole-file reads and should
  stream hashes for real media. Strict decode should use `-xerror` before
  recording `fullDecodePassed: true`.

## Test and delivery gaps

- E2E is component replay, not a deployed cross-service test.
- Known `contract_drift`, `coverage_gap`, and missing renderer toolchain can
  produce a successful E2E exit code.
- The real-Provider smoke test intentionally never makes a request even after
  all gates pass. Its README also documents `MAX_REQUESTS`, while code expects
  `E2E_REAL_PROVIDER_MAX_REQUESTS`.
- There is no root verification command or committed CI workflow.
- Clean-machine Playwright browser/system dependency installation is not
  documented.
- Root README still described the repository as planning-only before this
  audit and did not state the runtime limitations.

## Current dependency state

Installed during this audit:

- component-local npm dependencies for Renderer, Web, and E2E;
- the manifest-pinned FFmpeg/ffprobe pair below
  `components/renderer/.tools/`.

Already available:

- Node.js, npm, Python 3, Docker Engine, Docker Compose, Buildx, Playwright
  Chromium runtime libraries, curl, tar, and xz.

Blocked:

- PostgreSQL, Redis, MinIO, and New API container images, due to Docker daemon
  registry networking;
- application images, because Dockerfiles and service entry points do not
  exist.

## Recommendation

Do not initialize real Agnes credentials yet. Complete the tasks in
`docs/tasks/NEXT-WAVE-PLAN.md`, re-run a clean-machine installation and the
full local Compose chain, then enable one budget-limited Provider smoke test
with redacted evidence.
