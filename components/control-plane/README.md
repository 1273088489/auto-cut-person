# Control Plane

Owns workspaces, projects, revisions, assets, tasks, approvals, exports, usage
references, authorization, and audit records. It calls internal contracts and
never calls Agnes or another Provider directly.

Primary owner: `backend-architect`.

## HTTP runtime

`src/http.js` exposes a dependency-free Node HTTP service for the versioned
Control Plane contract. The service requires an injected `verifyBearer(token)`
function. A successful verifier result has the published principal shape:

```json
{
  "subject_id": "synthetic-user",
  "subject_type": "user",
  "memberships": [
    { "workspace_id": "ws_synthetic", "role": "owner" }
  ]
}
```

The runtime freezes the normalized principal before routing. Request bodies,
query parameters, and `X-Actor-Id`, `X-User-Id`, or `X-Subject-Id` headers are
never identity sources. Missing workspace membership, cross-workspace
references, and unknown resources return the same public 404 response.

The internal generation lease API binds `workerId` exclusively to an
authenticated `service` principal. Global claim queries are constrained in SQL
to `type = generation` and to workspaces where that subject currently has the
`worker` role; renew and complete recheck that membership and the existing
lease owner/token/deadline fence. Owner/admin users may idempotently register a
worker subject through the internal workspace worker endpoint. A token claim
alone is not workspace authorization.

`src/server.js` is the standalone entry point. With no auth configuration it
securely rejects every Bearer token while keeping health endpoints available.
For local synthetic testing only, `CONTROL_PLANE_AUTH_FILE` may point to a
non-committed JSON file containing a `tokens` array of `{ "token", "principal" }`
entries. Do not put real credentials or that file in Git.

```sh
npm start
```

Runtime settings are `HOST` (default `127.0.0.1`), `PORT` (default `3000`),
`SHUTDOWN_TIMEOUT_MS` (default `10000`), and optional
`CONTROL_PLANE_AUTH_FILE`. SIGTERM and SIGINT first mark readiness not-ready,
stop accepting connections, drain active requests, and then force-close at the
configured bound. Repeated signals are idempotent.

## PostgreSQL persistence

The standalone runtime now uses PostgreSQL by default. Configure either
`DATABASE_URL` or the standard `PGHOST`, `PGPORT`, `PGDATABASE`, and `PGUSER`
settings. A password can come from `PGPASSWORD` or, preferably,
`PGPASSWORD_FILE`; values are never logged. Pool and migration bounds are:

- `PGPOOL_MAX` (default `10`)
- `PGCONNECT_TIMEOUT_MS` (default `5000`)
- `PGIDLE_TIMEOUT_MS` (default `30000`)
- `MIGRATION_LOCK_TIMEOUT_MS` (default `10000`)
- `MIGRATION_STATEMENT_TIMEOUT_MS` (default `60000`)

Startup takes a PostgreSQL advisory lock, verifies the SHA-256 checksum of each
previously applied migration, and applies pending migrations in filename order.
The listener does not start until migration and connection checks pass.
`/healthz` remains process liveness; `/readyz` reports `http_listener` and
`postgresql_repository`. Shutdown marks readiness not-ready, drains HTTP, and
then closes the pool. Idle pool errors fail readiness closed without logging
the connection string or database error.

`CONTROL_PLANE_REPOSITORY=memory` is restricted to unit/local synthetic tests.
It is not durable readiness and must not be used for an application deployment.

The in-memory synthetic adapter implements the additive NXT-010 Web contract:
asset upload intent/complete/abort and media projections, task get/retry and
progress projections, plus workspace, approval, and export reload operations.
Its upload, preview, caption, and download fixtures use deterministic HTTPS
URLs under `.invalid`; they do not call an object store or accept credentials.

Migration `004_web_runtime_contract.sql` and the PostgreSQL adapter persist the
additive upload lifecycle, media projection inputs, task progress/stages and
retry lineage, while approval/export reload operations use the existing durable
tables. Signed upload, preview, caption and export URLs remain deterministic
synthetic HTTPS URLs under `.invalid`; no object store or Provider is called.

Migration `005_revision_approval_gate.sql` persists the human decision subject,
adds rejected decisions, and enforces one active decision for each exact
revision/render pair. Creating a revision serializes on the project row and, in
the same transaction, expires older renders and exports, revokes older approval
decisions, removes stale preview/download projections, and appends audit
records. Approval, export creation, export completion, and export download all
recheck the current project revision, exact succeeded render, approved decision,
and the approver's current owner/admin membership. Idempotency replay cannot
resurrect an invalidated approval or export.

The PostgreSQL adapter stores workspace/project/revision/asset/task/approval,
export, idempotency pointer, usage, and audit facts. Business writes, their
audit entry, and the idempotency pointer commit in one transaction. Internal
workers claim tasks with a monotonically increasing `lease_token`; renew and
terminal updates require the current owner/token before both lease expiry and
task deadline. Generation claims additionally enforce the current workspace
worker membership inside the candidate query, so the service cannot receive
render/export work or cross a revoked tenant boundary.

Repository list methods use stable keyset ordering and indexed unique
tie-breakers. The public v1 contract does not yet publish `cursor` or `limit`
query parameters, so HTTP list operations retain their existing full-list and
`next_cursor: null` behavior until the Contracts owner adds those parameters.

Migration rollback is conditional. `003_control_persistence.down.sql` refuses
to run after durable NXT-004 data, a worker membership, or a null object key has
been written and wraps its schema/ledger changes in one transaction.
`002_contract_reconciliation.down.sql` refuses canonical
`in_progress`/`expired` state. Once those conditions exist, restore a verified
backup using the Infra runbook instead of attempting lossy SQL rollback.
Audit mutation triggers reject application-role `UPDATE`, `DELETE`, and
`TRUNCATE`; database owners/superusers remain an operational trust boundary, so
this is not a cryptographic WORM or external hash-chain guarantee.

Migration 003 uses validating constraints, a legacy deadline backfill, and
ordinary index builds. It is verified for the local first release and for a
bounded maintenance window, not as a zero-downtime production rolling
migration. A production rollout must split expand/validate/index phases and
measure lock duration against real table sizes before deployment.

## Local verification

The runtime's only third-party dependency is the lockfile-pinned PostgreSQL
client:

```sh
npm run check
npm test
TEST_DATABASE_URL=postgres://... npm run test:integration
```

Build the non-root image from the repository root so the shared sanitizer can
be copied without duplicating contract code:

```sh
docker build -f components/control-plane/Dockerfile -t auto-cut-control-plane:nxt-004 .
```

The image installs the lockfile-pinned `pg` client, runs as the upstream `node`
user, binds `0.0.0.0:3000`, and checks
`http://127.0.0.1:3000/healthz` with Node's built-in `fetch`. No `npm install`
is performed at container startup.
