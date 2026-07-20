# Media Worker

Owns asynchronous provider calls, polling, webhook verification, retry and
idempotency, ASR/TTS orchestration, and persistence of temporary provider
outputs into private object storage.

Primary provider owner: `ai-engineer`. Durable runtime owner: `backend-architect`.

## Local implementation

`src/provider.js` defines the provider-neutral `submit`, `status`, `result`,
`cancel`, and `verifyWebhook` boundary. `AgnesVideoProvider` keeps both the
provider `task_id` and `video_id`, and status/result polling always uses the
URL-encoded `video_id`. Provider `completed` means output-ready; only the
worker's validated private receipt becomes product `succeeded`. All fixtures
are synthetic; this component does not make a real provider call or contain a
provider key.

The deterministic in-memory stores remain unit-test adapters. The production
adapter is `DurableWorkerStore`: PostgreSQL owns internal Provider executions,
Provider request idempotency, inbox, queue rows, leases, DLQ rows, and verified
object receipts. `worker_jobs` is not a copy of Control Plane tasks and is not
product task authority. The injected generation-scoped
`ControlPlaneTaskLeasePort` is the only boundary that may claim, renew, or
complete those product task facts; this component never imports the Control
Plane repository or writes its tables. The generic NXT-004 repository port is
not safe to inject directly because its current `claimTask` can return render,
export, or other task types. A trusted server-side service adapter must declare
the `generation` capability, honor `taskType: generation`, bind the worker
service principal, and fail rather than return another task type.

Redis contains only a sorted set of due message IDs. Startup rebuilds that set
from PostgreSQL, so Redis loss or acknowledgement cannot create business
success. PostgreSQL queue payloads are closed envelopes: `provider.job` carries
only `jobId`, and `provider.webhook` carries the normalized allowlisted event.

The Redis signal adapter uses the small RESP command subset in Node's standard
library; the only runtime package dependency is lockfile-pinned `pg@8.16.3`.

The durable adapter preserves these invariants:

- Enforce a unique idempotency scope and compare a canonical request
  fingerprint before returning an existing job.
- Persist the absolute job deadline and use versioned compare-and-set updates;
  terminal states never transition again. Job reads (`get`, public projection,
  external-reference lookup, and Control Plane observation) are pure reads and
  never expire work. Deadline expiry is a business terminal mutation performed
  only by a live durable queue holder and commits together with queue
  acknowledgement under the same fencing token. An execution without a durable
  work message remains non-terminal until a fenced recovery owner processes it.
- Pass the persisted `request_id` and workspace-scoped `idempotency_key` through
  the Provider submission transport. A submission lease is renewed while that
  call is in flight. If the Provider accepts but reference attachment is
  interrupted, the execution stays non-terminal and takeover repeats the same
  idempotent handoff. Reference attachment and the unique `provider.job` queue
  row commit in one PostgreSQL transaction.
- Claim queue messages atomically with an owner, opaque lease token,
  `leased_until`, and incremented attempt. Ack, renew, and release must reject
  an expired or replaced lease token. A lease that expires at the attempt limit
  must atomically dead-letter the message and make the related inbox/job failure
  visible; result-claim contention is deferred without consuming retry attempts.
- Insert the webhook inbox event and its unique queue message in one
  transaction. Mark the inbox processed and ack the queue message in one
  transaction after the idempotent job mutation succeeds. Failed, cancelled,
  expired, and receipt-backed successful mutations validate the same live queue
  lease token in that transaction; a stale holder cannot mutate a terminal fact
  or acknowledge the message.
- Schedule retryable failures with bounded exponential backoff and jitter.
  Move non-retryable messages and messages at `maxAttempts` to a durable DLQ
  with the normalized error and attempt count.
- Use a job-scoped idempotency key for private object writes. Provider success
  is not job success until the bytes and metadata are persisted privately. A
  durable receipt lookup by that key must allow job completion to recover
  after the object write succeeds but the job-state transaction is interrupted.
  The lookup may be asynchronous, must honor the supplied deadline signal, and
  returns only a verified committed private object receipt with asset ID,
  object key, SHA-256, MIME type, and positive byte size.

`MediaWorker` accepts synchronous in-memory ports and asynchronous durable
ports. Concurrent first submission is protected by a renewable PostgreSQL
submission lease; queue and result leases use database time and monotonically
increasing fencing tokens. Inbox acceptance plus its queue row, fenced business
mutation plus queue completion, and DLQ plus inbox visibility are database
transactions. Result completion additionally locks and verifies the PostgreSQL
receipt in the same transaction. Redis updates happen only after the
corresponding fact commits and can always be rebuilt.

## Runtime

The standalone process runs migrations, connects to PostgreSQL and Redis, and
publishes `/healthz` and `/readyz` on `127.0.0.1:3001` by default. `/healthz` is
liveness and may return 200 while the process is deliberately not ready.
The default standalone mode remains fail-closed and returns 503 from `/readyz`.
`WORKER_RUNTIME_MODE=production` enables the reviewed composition: the Gateway
Provider transport, trusted Control Plane HTTP lease client, safe downloader,
FFmpeg validator, bucket-scoped S3-compatible object store, durable receipts,
and both runtime loops. Continuous probes cover Gateway, Control Plane, and
object storage; a failed probe makes readiness 503 and pauses new Control Plane
claims until dependencies recover. Explicitly transient Control Plane network,
timeout, 408, 429, and 5xx lease errors are retried with bounded polling; auth,
scope, fencing, and response-contract failures remain fail-closed. The NXT-012
synthetic flow verifies `200 -> 503 -> 200` recovery for Gateway, Control Plane,
and object-storage outages.

The production image copies the reviewed, pinned Renderer toolchain into
`/opt/media-tools`; it does not accept a system `PATH` FFmpeg fallback.
Missing or non-executable `ffmpeg`/`ffprobe` is a readiness failure.

The reusable `DurableMediaRuntime` requires a ready Provider handler and the
trusted generation-scoped service port described above, with the NXT-004-shaped
methods `claimTask`, `renewTaskLease`, and `completeTaskLease`. The Control Plane
lease owner is the injected trusted worker principal. A reclaimed task derives
the stable `control-task:<taskId>` Provider idempotency key and persists the
absolute deadline derived from the claimed task's `createdAt + timeoutSeconds`.
Only the current Control Plane lease token can advance the product task terminal
fact.

Execution has one owner: the Control Plane loop submits the internal Provider
execution once and observes it through `MediaWorker.get`; it never calls
`MediaWorker.run`. Only `DurableQueueRuntime`, while holding the corresponding
PostgreSQL queue lease, may run Provider status/result work. This prevents one
Control Plane task from being polled or persisted concurrently by two runtime
loops. Stop or failed Control Plane renewal aborts observation and prevents CP
completion; the durable queue remains responsible for execution recovery.
The internal queue independently resumes Provider polling and receipt
persistence after an adapter or service restart.

`DurableQueueRuntime` renews active queue leases and fails readiness closed if
its loop exits. Shutdown stops leasing new messages, aborts current Provider
work, and defers an unfinished message without consuming an attempt. Queue
defer, HTTP drain, PostgreSQL pool close, Redis connect/command/close, and the
outer signal path have configured time bounds. Dependency close failures are
reported rather than swallowed.

Required configuration:

- PostgreSQL: `DATABASE_URL`, or `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`
  and `PGPASSWORD`/`PGPASSWORD_FILE`.
- Redis: `REDIS_URL`, or `REDIS_HOST`, `REDIS_PORT` and
  `REDIS_PASSWORD`/`REDIS_PASSWORD_FILE`.
- Runtime: optional `HOST`, `PORT`, `WORKER_MAX_ATTEMPTS`, `REDIS_QUEUE_KEY`,
  `SHUTDOWN_TIMEOUT_MS`, `REDIS_TIMEOUT_MS`, `PGCONNECT_TIMEOUT_MS`,
  `PGQUERY_TIMEOUT_MS`, and `PGSTATEMENT_TIMEOUT_MS`.
- Production composition: `WORKER_RUNTIME_MODE=production`, `WORKER_ID`,
  `GATEWAY_BASE_URL`, `CONTROL_PLANE_BASE_URL`, `OBJECT_STORE_ENDPOINT`,
  `OBJECT_BUCKET`, and the purpose-specific secret files
  `WORKER_GATEWAY_TOKEN_FILE`, `CONTROL_PLANE_SERVICE_TOKEN_FILE`,
  `AGNES_WEBHOOK_SECRET_FILE`, `OBJECT_STORE_ACCESS_KEY_FILE`, and
  `OBJECT_STORE_SECRET_KEY_FILE`. `ALLOW_INTERNAL_HTTP=true` is limited to
  credential-free loopback or single-label container origins.

The current v1 shared contract supports `llm`, `image`, and `video` only, so
this task implements Agnes Video end to end. ASR/TTS must not be represented as
LLM work: the contracts owner must first add versioned speech request/result
schemas (including transcript timestamps, speakers, confidence/review flags,
and audio duration), after which the voice integration owner can add adapters
and fixtures without changing this provider boundary.

Provider result URLs are accepted only as credential-free public HTTPS URLs.
The production downloader must also resolve DNS at connect time, reject private
or reserved addresses after every redirect, enforce the supplied byte limit,
validate media signatures/metadata, and honor the supplied `AbortSignal` tied
to the persisted job deadline. The reference worker rejects empty, oversized,
or MIME-mismatched buffered fixture responses before private storage.

## NXT-006 runtime input contract

The production composition injects `GatewayHttpTransport` with the reviewed
NXT-007 Worker endpoint origin and a purpose-specific Bearer token. Video submit
is `POST /internal/v1/videos` with `Idempotency-Key`; status is
`GET /internal/v1/videos/{video_id}`; output is
`GET /internal/v1/videos/{video_id}/result`. The adapter rejects redirects and
the transport never forwards the token to another origin. Cancellation uses
`POST /internal/v1/videos/{video_id}/cancel`; this route is a required future
Gateway extension and the Worker fails closed when it is unavailable.

The production downloader is `SafeHttpDownloader` with `FfmpegMediaValidator`,
`requireMediaValidation: true` (the `MediaWorker` default is fail-closed), a bounded total/idle deadline, and a resolver
that rejects every private, reserved, metadata, documentation, multicast,
loopback, link-local, or CGNAT address on every connection and redirect. The
object-store port is an S3-compatible bucket-scoped adapter; writes are always
`private` and are followed by a durable receipt transaction. A receipt does not
make a result successful unless its media probe/decode metadata has been
verified in the same persistence path.
Object storage and PostgreSQL cannot commit atomically: the adapter therefore
uses a deterministic object key and asset ID so a crash-before-receipt retry
rewrites the same private object. An orphan object is never business success
and is eligible for lifecycle cleanup; PostgreSQL remains the completion fact.
Deterministic in-memory fixture tests may explicitly set
`requireMediaValidation: false`; production composition must never do so.

Webhook verification is over the original request bytes plus an independent
timestamp window and nonce. Production uses the durable inbox unique indexes
for `(provider, event_id)` and `(provider, nonce)`; the in-memory nonce set is
only a deterministic unit-test adapter. No Provider payload, signed URL,
credential, or synthetic canary is logged or returned in normalized errors.

## Verification

```bash
cd components/media-worker
npm ci
npm run check
npm test

# Requires disposable local services. Never point this at production.
TEST_DATABASE_URL=postgres://... \
TEST_REDIS_HOST=127.0.0.1 TEST_REDIS_PORT=6379 \
TEST_POSTGRES_CONTAINER=disposable-postgres \
TEST_REDIS_CONTAINER=disposable-redis \
npm run test:integration
```

The integration suite requires explicitly named disposable containers with
fixed host ports and restarts both services; Docker ephemeral host-port
bindings may change on restart and must not be used. It must never target a
shared or production service. It uses synthetic records, synthetic credentials,
fixture bytes, and a random Redis key. It proves adapter/service restart,
durable Provider polling resume, stable submission handoff after an interrupted
reference attach, submission renewal, queue signal rebuild, inbox
deduplication, expired lease takeover, stale queue/result/Control Plane fencing
rejection, actual handler drain/defer, DLQ retention, receipt-backed terminal
completion, and migration serialization/checksum/missing-file/rollback checks.
It does not call a Provider, download a URL, or use a Provider key.
