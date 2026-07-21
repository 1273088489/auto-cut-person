# Infrastructure

This component owns the local-only Docker Compose environment for AUTO-cut. It
provides PostgreSQL, Redis, private S3-compatible storage, the isolated NXT-007
New API gateway, and deployment contracts for the control plane and media
worker. No default command makes a Provider request or requires a real key.

Primary owner: `devops-automator`.

## Safety model

- PostgreSQL and Redis have no published host ports. Every published port binds
  to `127.0.0.1`.
- Application, gateway database, gateway upstream, gateway access, and egress
  clients use separate internal networks. The control plane remains only on
  `app-internal`.
- `egress-proxy` is the only service on non-internal `egress-uplink`. New API,
  the adapter, and Worker cannot route directly to public addresses.
- Runtime credentials live in ignored mode-0600 files under
  `.runtime/secrets`. Bootstrap creates a mock-only New API token so the local
  synthetic/CI composition has a file-backed credential, but that token is not
  registered with New API and is not relay-readiness evidence. Provider keys
  and private proxy values never belong in `.env`, Compose output, logs,
  fixtures, Git, or task evidence.
- Containers use bounded `json-file` logging. Health checks do not interpolate
  credential values.
- `minio-init` is the only container that receives the MinIO root identity. It
  creates a Worker identity limited to `workspaces/*/provider-results/*`; no
  root object-store credential is mounted into an application container.

## Bootstrap and dependencies

Generate local-only dependency credentials and non-secret settings:

```sh
cd components/infra
./scripts/bootstrap.sh
docker compose --env-file .env config --quiet
docker compose --env-file .env up -d --wait
```

The default command starts PostgreSQL, Redis, MinIO, and the one-shot private
bucket initializer. PostgreSQL and Redis have no host port. MinIO is available
only on `127.0.0.1:9000` and `127.0.0.1:9001`; anonymous bucket access is off.

Inspect state without rendering the resolved environment:

```sh
docker compose --env-file .env ps
docker compose --env-file .env logs --tail=100 postgres redis minio
```

## Gateway and application profiles

The `gateway` profile composes the NXT-007 reviewed New API digest, its private
database, the Worker-facing adapter, and controlled egress:

```sh
docker compose --env-file .env --profile gateway config --quiet
docker compose --env-file .env --profile gateway up -d --wait
```

Only the adapter is published, on `127.0.0.1:3080` by default. Raw New API has
no host port. `bootstrap.sh` generates `new_api_gateway_token` only as a
mock-only local file; it is not registered with New API and must not be
described as relay readiness. A local New API operator must replace it with a
registered relay token at `SECRETS_DIR/new_api_gateway_token` with mode `0600`
before exercising New API relay operations. The Compose file-backed renderer
token is the sole mode-0644 exception because the renderer runs as fixed UID
10001; its parent temporary secrets directory remains mode 0700. Do not
initialize real Agnes channels or replace the reserved `.invalid` Provider URL
for this task.
If `.env` predates NXT-008, move it aside or regenerate it with
`scripts/bootstrap.sh` after reviewing its location; an old `NEW_API_IMAGE`
override can supersede the reviewed digest. Do not print or copy old credential
values while doing so.

The `application` profile builds Control Plane, Media Worker, Renderer, and Web,
orders PostgreSQL/Redis/MinIO/proxy health, and keeps the Control Plane away from
gateway and egress networks. Web creates only a synthetic local workspace and
uses a local same-origin Control Plane proxy.

```sh
docker compose --env-file .env \
  --profile gateway --profile application config --quiet
docker compose --env-file .env \
  --profile gateway --profile application build
docker compose --env-file .env \
  --profile gateway --profile application up -d --wait
```

For a local host browser on Docker versions that suppress published ports for
containers attached only to an internal network, add `-f compose.manual.yaml`.
This local-only override attaches Web and the TLS object gateway to a separate
host-access bridge so their loopback bindings work; all data stores and worker
services remain internal. Do not use this override in deployment environments.

The Compose build graph makes Renderer a prerequisite for Media Worker, so a
clean daemon builds the pinned Renderer toolchain before copying FFmpeg into the
Worker image. `RENDERER_TOOLCHAIN_DIR` may point at an already verified local
archive directory; the example file leaves it blank and `bootstrap.sh` supplies
the runtime default. Keep `/readyz` as the readiness contract: do not replace
it with a liveness probe. Web's browser token is synthetic local state and must
never be replaced with a real token or copied to a production deployment.

## Opt-in real Provider profile

NXT-020 adds a separate override; the default and `synthetic` profiles never
mount a real Provider key. It is configuration-only and does not make a
Provider request. Prepare the operator-owned directory without generating,
reading, or replacing keys:

```sh
./scripts/bootstrap-real-provider.sh
```

Write the two keys as mode-0600 files at the reported default location (or an
operator-selected `REAL_PROVIDER_SECRETS_DIR`): `deepseek_api_key` and
`agnes_video_api_key`. Set `AGNES_RESULT_ALLOWED_HOSTS` to the reviewed,
comma-separated public hostnames that can serve Agnes result media. This is the
downloader seam: a result URL is still subject to Worker URL/DNS/redirect
validation, and the egress proxy permits only these hosts plus the two API
hosts. Do not include wildcard, private, local, or unreviewed hosts.

After the files are written, this command verifies only their existence and
mode. It never reads or prints key content:

```sh
./scripts/check-real-provider-secrets.sh
```

```sh
REAL_PROVIDER_SECRETS_DIR="$PWD/.runtime/real-provider-secrets" \
AGNES_RESULT_ALLOWED_HOSTS=media.agnes-ai.com \
docker compose --env-file .env -f compose.yaml -f compose.real-provider.yaml \
  --profile gateway --profile application --profile real-provider config --quiet
```

The override fixes DeepSeek at `https://api.deepseek.com` through the Gateway
channel and Agnes at `https://apihub.agnes-ai.com` without adding `/v1` to the
base URL. It removes synthetic DNS and CA wiring, keeps all published ports on
loopback, and mounts the two real keys only in `gateway-adapter`. Do not combine
`real-provider` with `synthetic`. NXT-021 owns any paid, real generation smoke.

After a registered local New API relay token is installed, the isolated
`synthetic` profile proves the complete generation path without a real Provider:

```sh
./scripts/merchant-flow.sh
```

The fixture Provider has no host port or uplink. The check covers New API token
registration, `queued -> in_progress -> succeeded`, TLS proxy download, FFmpeg
validation, bucket-scoped private persistence and receipt evidence, Gateway PID
1 privilege drop, and Worker readiness recovery when Gateway, Control Plane,
or MinIO is stopped and restored.

## Controlled HTTPS egress

The proxy accepts only HTTP `CONNECT` to port 443. For each connection it:

1. Parses a credential-free host and fixed port.
2. Resolves all A/AAAA answers and fails closed if any answer is loopback,
   RFC1918, shared, link-local, metadata, documentation, benchmarking,
   multicast, reserved, or otherwise non-global.
3. Attempts validated IPv4 first, then IPv6 fallback, avoiding an unusable AAAA
   route consuming the gateway timeout without globally disabling IPv6.
4. Connects to the numeric address and verifies the peer matches that pinned
   answer.
5. Requires a bounded TLS ClientHello whose SNI matches the CONNECT hostname
   before forwarding the opaque tunnel.

The proxy does not terminate TLS, so it cannot read paths, headers, payloads,
Provider keys, or signed URLs. Audit records contain only connection ID,
allow/deny decision, reason, hostname, and fixed port 443. Redirects to a new
host require a new CONNECT and are checked again; a same-host redirect remains
on the pinned connection or opens a newly checked one.

New API and the Python adapter consume `HTTPS_PROXY` and wait for the proxy's
live-listener health check. If the proxy stops, they have no non-internal route,
so egress fails closed. Compose health dependencies order startup but do not
replace runtime monitoring or restart policy.

The media worker receives only the proxy service name through `HTTPS_PROXY` and
uses the explicit `SafeHttpDownloader` CONNECT/TLS connector. It resolves and
rejects unsafe Provider addresses before opening the tunnel; the proxy repeats
the public-address, peer-pin and SNI checks. There is no direct-connection
fallback. `NO_PROXY` contains only local dependency names and must not include a
Provider hostname.

## Docker Hub diagnostics

Run the value-safe diagnostic before changing Docker or WSL:

```sh
./scripts/diagnose-docker-network.sh
```

It reports only DNS answer counts, direct IPv4/IPv6 HTTP status, and daemon
socket availability. It removes proxy variables for direct probes and never
prints proxy settings, resolved addresses, credentials, inspect output, or
daemon configuration. Docker Hub `/v2/` returning `401` means the HTTPS path is
reachable.

If both DNS counts are zero, repair WSL DNS first. If IPv4 returns `401` while
IPv6 is unreachable, keep IPv6 enabled: the app proxy already prefers IPv4.
Docker pulls originate in the daemon, so Compose proxy variables do not repair
them, and Docker's `daemon.json` `dns` option controls container DNS rather than
the daemon's registry lookup.

When the daemon needs a private HTTPS proxy, use
[`docker/https-proxy.conf.example`](docker/https-proxy.conf.example) only as a
shape reference and enter the real value in the operator's terminal. Installing
a systemd Docker drop-in, editing `/etc/docker`, daemon reload/restart, or any
WSL DNS change requires explicit user confirmation. This repository performs
none of those host operations. After an approved repair, rerun the diagnostic
and `./scripts/verify.sh --runtime`.

## Backup and restore

Create a logical local backup while dependencies are healthy:

```sh
./scripts/backup.sh .runtime/backups/manual
```

The command first stops Web, Renderer, Control Plane, Worker, New API, and the
Gateway adapter, then verifies that no writer is running, restarting, or paused.
It includes PostgreSQL, Redis, the private bucket, checksums, image references,
quiesce evidence, and optional New API PostgreSQL. It excludes `.env`, secrets,
and the adapter SQLite idempotency volume. The stores are captured sequentially
after the writer fence; this is not an online point-in-time snapshot.

Restore requires an explicit local confirmation:

```sh
./scripts/restore.sh .runtime/backups/manual --confirm
```

Restore verifies checksums/project/bucket/manifest format, quiesces writers, and
recreates PostgreSQL's `public` schema before `pg_restore`. It clears Redis,
restores the RDB into a regenerated AOF, and mirrors MinIO with `--remove` so
mutation-only data cannot survive. An optional New API dump receives the same
clean-schema treatment. Writers remain stopped after restore. Because this is
destructive to the named local target, `--confirm` is mandatory; a failed target
must be discarded and restored again rather than used partially. The script
never enables shell tracing or prints passwords.

## Verification

Run repository-safe policy, syntax, secret-pattern, and Compose checks:

```sh
./scripts/verify.sh
```

Run the disposable dependency and backup/restore smoke test when Docker Hub and
the daemon are available:

```sh
./scripts/verify.sh --runtime
```

The runtime check uses a unique project, synthetic records, random host ports,
and trap cleanup. Before Docker startup it runs a socket-level, self-signed TLS
mock through the proxy; the fixture uses an injected public DNS answer and a
local socket connector, so it makes no external connection. After recovery it
starts the built Control Plane and Web images, verifies durable readiness,
non-root UIDs, and the synthetic workspace/project runtime configuration. It
does not start Gateway, Worker, or Renderer and never calls a Provider.

After all images are locally available, export actual image inspect, digest,
SPDX SBOM, and checksum evidence without inspecting container environments:

```sh
./scripts/image-evidence.sh .runtime/evidence/images
```

This command saves each resolved image to a temporary local archive and scans it
with the pinned Syft container in a networkless, read-only, capability-free
runtime. It does not mount the Docker socket into the scanner and does not
depend on a Docker SBOM plugin. Evidence includes all gateway, application, and
synthetic-profile images and fails if an image or valid SPDX document is missing.

## Known limits

Official dependency images need initialization-time filesystem/user behavior,
so their capabilities are not blindly dropped. PostgreSQL, Redis, and MinIO
remain release-tag pinned rather than digest pinned. Docker administrators are
inside the local credential trust boundary. Adapter SQLite and Renderer work
volumes are outside the business backup and must be discarded/rebuilt after a
gateway/application recovery. The checked-out NXT-012 stack has verified
full-stack readiness, but each new environment still requires a trusted Worker
runtime composition and a locally registered New API relay token; bootstrap does
not generate placeholder credentials. The stack also has verified Renderer
toolchain input, synthetic merchant flow, and plugin-independent SBOM
generation; none may be replaced by a liveness probe, placeholder token,
tag-only image, or unexecuted evidence.
