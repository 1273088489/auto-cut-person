# New API Gateway

This component runs the reviewed New API release behind a separate,
authenticated Agnes adapter. New API source is not vendored. Its raw web/admin
surface stays on the component-private network; the only host-published runtime
port is the Worker-facing adapter on `127.0.0.1:3080` by default.

## Reviewed release

- Image: `calciumion/new-api:v0.8.4.2@sha256:12c9737a7359a6f275b8b1c019bdb1f90f206bb85f8d74004efa4a7effe332ea`
- Linux amd64 manifest: `sha256:0dc44f4b1996dd90a9ef87c168e56e0212eb89229aa967b22d33b91142305477`
- Source tag: `v0.8.4.2`
- Source commit: `2a1ed607380b34bd9a95572fd3aa3ccda9596d10`
- Release liveness path: `GET /api/status`
- Release channel API: `GET/POST/PUT /api/channel/`
- Channel admin auth: `Authorization: Bearer <access-token>` plus
  `New-Api-User: <numeric-user-id>`

The source tag's root `LICENSE` is Apache-2.0, with SHA-256
`c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`.
This corrects the earlier architecture assumption that the selected release was
AGPLv3. The component remains isolated so a later upstream license or runtime
change does not silently expand the application boundary. See
[`UPSTREAM-SOURCE.md`](UPSTREAM-SOURCE.md).

## Runtime boundary

Compose separates the database, raw-upstream, and Worker-access networks. New
API is present only on `gateway-db` and `gateway-upstream`; the adapter alone
bridges `gateway-upstream` to `gateway-access`. All three are `internal: true`,
so the NXT-007 default has no public Provider route and a later Worker cannot
bypass the adapter to reach raw New API. Controlled egress belongs to NXT-008.
New API runs as the configured local non-root UID/GID so it can read Compose's
owner-restricted file secrets, with a read-only root filesystem, all
capabilities dropped, a bounded `/tmp`, and logs directed to `/tmp/new-api-logs`.

The New API release does not support `AGNES_API_BASE_URL`, `AGNES_API_KEY`,
`POST /v1/videos`, or `/agnesapi`. LLM and Image use reviewed New API type-1
channels. Video is therefore an explicit AUTO-cut adapter runtime, not an
unverified New API custom channel.

The adapter publishes:

| Method and path | Semantics |
|---|---|
| `GET /health/live` | Process liveness; no dependency claim |
| `GET /health/ready` | Adapter secret files, URL configuration, and SQLite store are usable |
| `POST /internal/v1/llm/chat` | Non-streaming Agnes LLM request through New API |
| `POST /internal/v1/deepseek/chat` | Non-streaming, text-only DeepSeek JSON request |
| `POST /internal/v1/images/generations` | Agnes Image request through New API |
| `POST /internal/v1/videos` | Agnes Video submit; returns both `task_id` and `video_id` |
| `GET /internal/v1/videos/{video_id}` | Poll by URL-encoded `video_id` |
| `GET /internal/v1/videos/{video_id}/result` | Require Provider `completed` and return output-ready URL |

Every internal operation except health requires
`Authorization: Bearer <worker-gateway-token>`. Async Video submit also requires
an `Idempotency-Key` of 8 to 256 characters. The key and a canonical request
fingerprint are persisted in the adapter SQLite volume. Reuse with the same
request replays the response; reuse with a different request returns
`409 IDEMPOTENCY_CONFLICT`. A reservation is committed before the Provider
submit. If the process loses the outcome before it can store both returned IDs,
the reservation remains pending and the same key returns `409` instead of
risking a duplicate Provider task; operators must reconcile that unknown
outcome before choosing a new key. Synchronous LLM/Image responses are not
persisted, so temporary Image URLs cannot become long-lived idempotency records.
A definitive Provider `429` releases the pending reservation, allowing the same
key to retry after `Retry-After`; timeout, network, and uncertain 5xx outcomes
remain pending to prevent duplicate tasks.
The named SQLite volume contains idempotency keys and Provider task/video IDs,
not prompts or result URLs. Treat it as Docker-administrator-only operational
state: do not include it in logs, task handoff, or general backups. This local
SQLite design supports one adapter process; horizontal replicas require a
shared transactional idempotency store and retention policy in a later task.

DeepSeek uses the independently configured `deepseek-v4-flash` text channel in
[`config/deepseek-channel.json`](config/deepseek-channel.json). The endpoint
accepts text messages and bounded generation options only; it fixes the model,
origin, `/chat/completions` path, non-streaming mode, and JSON-object response
format. It exposes parsed JSON plus only `input_tokens` and `output_tokens`.
Provider payloads, caller-selected model/provider URLs, media inputs, and
redirects are rejected. A Worker `AbortSignal` closes the internal HTTP request;
the adapter detects that disconnect, cancels its request context, stops waiting
for the upstream result, and does not write a response. The underlying provider
operation remains bounded by the smaller supplied deadline and gateway timeout.

The upstream timeout defaults to 15 seconds and is bounded to 0.1-120 seconds.
Errors expose only the shared `code`, `message`, `retryable`, and `request_id`
allowlist. Provider payloads, headers, credentials, and private error details
are discarded. Rate limits include a bounded `Retry-After` header and
`retry_after_seconds`; an invalid or absent upstream value uses a conservative
60-second fallback. `completed` means output-ready only; the Worker may publish
product `succeeded` after validation, private persistence, and a committed
receipt.

## Model and request mapping

[`config/agnes-channels.json`](config/agnes-channels.json) is the executable,
credential-free source of truth:

| Internal alias | Upstream model ID | Path |
|---|---|---|
| `agnes-2.0-flash` | `Agnes-2.0-Flash` | `/v1/chat/completions` |
| `agnes-image-2.0-flash` | `Agnes-Image-2.0-Flash` | `/v1/images/generations` |
| `agnes-video-v2` | `Agnes-Video-V2.0` | `/v1/videos`, then `/agnesapi?video_id=...` |

The Image internal request keeps `response_format: url` only inside
`extra_body`. The HTTP adapter flattens that SDK compatibility field only at
the New API wire boundary. No alternate `b64_json` default or case-variant model
name is accepted.

## Local configuration

Generate random local-only files used for static and mock runtime work:

```sh
cd components/new-api-gateway
./scripts/bootstrap-local.sh
docker compose --env-file .env.example config --quiet
```

`bootstrap-local.sh` does not create a New API root/admin identity and does not
initialize Agnes. It deliberately does not create `new_api_gateway_token` or
`new_api_admin_token`, because random values would not be registered New API
credentials and would make readiness misleading. Install a relay token issued
by the local New API instance and a local admin access token with mode `0600`
before live LLM/Image or channel operations. Do not put either token in `.env`,
command arguments, Compose rendering, or Git.

New API requires `SQL_DSN` and `SESSION_SECRET` environment variables. The
wrapper reads their secret files after container start, so values are absent
from Compose rendering and Docker `Config.Env`. They remain visible to a local
Docker administrator through process inspection; Docker administrators are
therefore inside the credential trust boundary. Because the password is placed
in a PostgreSQL URI without an external encoding dependency, the wrapper fails
closed unless database and session secrets use URL-safe unreserved characters;
the provided generators emit hexadecimal values that satisfy this constraint.

## Health and readiness

Adapter readiness is deliberately layered: `/health/ready` proves only adapter
configuration, token-file presence, and local SQLite access. New API liveness is
its release-specific `/api/status`; database availability is the PostgreSQL
health check; channel readiness is a successful bootstrap `diff` whose plan is
all `noop`. None of these checks calls Agnes.

## Credential ownership and rotation

| Secret file | Owner and use | Trigger/cadence | Cutover and revocation |
|---|---|---|---|
| `new_api_db_password` | New API database only | Compromise, access change, or scheduled database maintenance | Create a new DB credential, update the file, restart New API, then revoke the old credential |
| `new_api_session_secret` | New API session signing | Compromise or scheduled session-key maintenance | Replace the file and restart all New API nodes together; old sessions are invalidated |
| `worker_gateway_token` | Worker to adapter ingress | Compromise, Worker identity change, or scheduled service-token policy | Stage one unique replacement on both services, restart and verify, then delete the old file; never reuse it upstream |
| `new_api_gateway_token` | Adapter to New API relay | Compromise, scope/quota change, or scheduled service-token policy | Issue a unique New API relay token, replace the file, restart and verify adapter, then revoke the old token |
| `new_api_admin_token` | Bootstrap channel admin only | Each maintenance window or suspected exposure | Mount only for diff/apply, then unmount and revoke/delete when the local workflow permits |
| `agnes_channel_key` | New API LLM/Image channels | Provider notice, compromise, or scheduled Provider-key policy | Place a unique replacement, run explicit `apply --rotate-key`, verify all-noop diff, then revoke the old key |
| `agnes_video_api_key` | Video adapter upstream | Provider notice, compromise, or scheduled Provider-key policy | Replace with a distinct Video key, restart and verify adapter, then revoke the old key; NXT-008 owns egress |
| `deepseek_api_key` | DeepSeek text channel only | Provider notice, compromise, or scheduled Provider-key policy | Replace the file, restart the adapter, verify synthetic replay, then revoke the old key; real runtime profile is owned by NXT-020 |

Generated local files use `umask 077` and are forced to mode `0600`; the secret
directory is mode `0700`. Runtime services receive only the files required by
their role. Routine rotation issues, installs, and verifies the replacement
before revoking the old value. A confirmed leak is different: revoke the
exposed value immediately at its owner, audit its exposure window, and never
reuse it. Logs and handoff records must contain only secret file names, never
values. Tokens are purpose-specific and must not be reused between Worker
ingress, New API relay/admin, or Provider roles. `.dockerignore` excludes
`.runtime` and all local env files from the Docker build context and cache.

The adapter image includes `config/sanitizer-policy.json` as an exact runtime
snapshot of `components/contracts/security/v1/sanitizer-policy.json` because
the minimal Docker build context cannot reach sibling components. `verify.sh`
uses `cmp` and a staged container-layout import check, so the snapshot cannot
drift from the shared contract unnoticed.

## Channel bootstrap

The bootstrap consumes the release-specific channel schema (`type`, `name`,
`base_url`, comma-delimited `models`, `group`, JSON `model_mapping`, `status`,
`weight`, `priority`, `auto_ban`, and `tag`). It never reads channel keys from
the list API and never rotates a stored key during ordinary reconciliation.

```sh
# Validate manifest and non-secret base URL without contacting New API.
AGNES_LLM_IMAGE_BASE_URL=https://provider.invalid \
  python3 src/bootstrap_channels.py check

# Read-only plan. Output contains field names, never secret values.
docker compose --env-file .env.example --profile bootstrap run --rm \
  channel-bootstrap -m bootstrap_channels diff

# Create missing channels or reconcile managed-field drift.
docker compose --env-file .env.example --profile bootstrap run --rm \
  channel-bootstrap -m bootstrap_channels apply

# Rotation is a separate explicit operation.
docker compose --env-file .env.example --profile bootstrap run --rm \
  channel-bootstrap -m bootstrap_channels apply --rotate-key
```

The reconciliation states are `create`, `noop`, and `update`. Duplicate managed
name/tag identities fail closed. Repeating `apply` after convergence is a no-op.

## Synthetic replay proof

All fixtures use reserved `.invalid` URLs and synthetic local values. The unit
suite replays LLM, Image, Video submit/poll/result, rate limit, timeout,
capability rejection, correlation mismatch, idempotency conflict, and sanitizer
paths without an outbound request. `mock-provider` is an optional internal-only
Compose profile; it has no published port. Its explicit env file points both
LLM/Image and Video upstream URLs to `mock-provider`, so it cannot silently fall
back to `.invalid` or a real Provider.

```sh
./scripts/verify.sh

# Optional container replay setup. The second script creates only the
# unregistered token accepted by mock-provider.
./scripts/bootstrap-local.sh
./scripts/bootstrap-mock.sh
docker compose --env-file .env.mock.example --profile mock config --quiet
```

No passing replay authorizes a real Agnes credential or paid request.
