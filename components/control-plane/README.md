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

## Readiness and persistence

`/healthz` reports only process liveness. `/readyz` reports `http_listener` and
`in_memory_repository`. The latter means this non-persistent NXT-003 mode can
accept requests; it does not claim durable storage or PostgreSQL readiness.
NXT-004 will replace this repository boundary with PostgreSQL and update the
dependency evidence.

## Local verification

The repository and runtime have no third-party dependencies:

```sh
npm run check
npm test
```

Build the non-root image from the repository root so the shared sanitizer can
be copied without duplicating contract code:

```sh
docker build -f components/control-plane/Dockerfile -t auto-cut-control-plane:nxt-003 .
```

The image runs as the upstream `node` user, binds `0.0.0.0:3000`, and checks
`http://127.0.0.1:3000/healthz` with Node's built-in `fetch`. No `npm install`
or network access is needed for the build.
