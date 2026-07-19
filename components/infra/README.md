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
  `.runtime/secrets`. The registered New API relay token is deliberately not
  generated. Provider keys and private proxy values never belong in `.env`,
  Compose output, logs, fixtures, Git, or task evidence.
- Containers use bounded `json-file` logging. Health checks do not interpolate
  credential values.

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
no host port. `bootstrap.sh` does not generate `new_api_gateway_token`, because
an unregistered relay token would make readiness misleading. A local New API
operator must install a registered relay token as
`SECRETS_DIR/new_api_gateway_token` with mode `0600`. Do not initialize real
Agnes channels or replace the reserved `.invalid` Provider URL for this task.
If `.env` predates NXT-008, move it aside or regenerate it with
`scripts/bootstrap.sh` after reviewing its location; an old `NEW_API_IMAGE`
override can supersede the reviewed digest. Do not print or copy old credential
values while doing so.

The `application` profile selects local control-plane and media-worker images,
orders PostgreSQL/Redis/MinIO/proxy health, and keeps the control plane away from
gateway and egress networks:

```sh
docker compose --env-file .env \
  --profile gateway --profile application config --quiet
```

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

It includes PostgreSQL, Redis, the private bucket, checksums, and optional New
API PostgreSQL. It excludes `.env`, secrets, and the adapter SQLite idempotency
volume. Backup is sequential, not a cross-store point-in-time snapshot.

Restore requires an explicit local confirmation:

```sh
./scripts/restore.sh .runtime/backups/manual --confirm
```

Restore verifies checksums/project/bucket, blocks application writers before
changing any data, and blocks New API/adapter writers before restoring an
optional gateway dump. It never enables shell tracing or prints passwords.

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
local socket connector, so it makes no external connection. The Docker phase
does not start gateway/application profiles or call a Provider.

## Known limits

Official dependency images need initialization-time filesystem/user behavior,
so their capabilities are not blindly dropped. PostgreSQL, Redis, and MinIO
remain release-tag pinned rather than digest pinned. Docker administrators are
inside the local credential trust boundary. Worker proxy-aware download wiring
and an actual container egress HTTPS smoke remain required before claiming full
Gateway/Worker runtime reachability.
