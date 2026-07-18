# Infrastructure

This component owns the local-only Docker Compose environment for AUTO-cut.
It provides PostgreSQL, Redis, private S3-compatible storage, the isolated New
API gateway, and deployment contracts for the control plane and media worker.
No provider request is made by the default stack and no credential value is
committed here.

Primary owner: `devops-automator`.

## Safety model

- PostgreSQL and Redis have no published host ports.
- Every published port is bound to `127.0.0.1`.
- `app-internal`, `gateway-internal`, and `gateway-access` are separate internal
  networks. Only the media worker and New API share `gateway-access`.
- New API has no route to a public provider in this local configuration. Its
  generated provider URL uses the reserved `.invalid` domain as an additional
  guard.
- Runtime credentials are generated under `.runtime/secrets` and are ignored
  by Git. PostgreSQL and MinIO consume compatible credentials through Docker
  secret files. Values required by New API's upstream environment contract are
  kept only in the ignored `.env` file.
- Containers use bounded `json-file` logging. Health checks never print or
  interpolate credential values.

## Bootstrap and default dependencies

Generate local-only random credentials and non-secret image/port settings:

```sh
cd components/infra
./scripts/bootstrap.sh
docker compose --env-file .env config --quiet
docker compose --env-file .env up -d --wait
```

The default command starts only the application PostgreSQL, Redis, MinIO, and
the one-shot private bucket initializer. Inspect state without rendering the
resolved Compose environment:

```sh
docker compose --env-file .env ps
docker compose --env-file .env logs --tail=100 postgres redis minio
```

The object API and console are available only at `127.0.0.1:9000` and
`127.0.0.1:9001` by default. The `autocut` bucket is created with anonymous
access disabled.

## Optional profiles

Start the isolated New API gateway with synthetic, non-working provider
configuration:

```sh
docker compose --env-file .env --profile gateway up -d --wait
```

The gateway is bound to `127.0.0.1:3000`. Its database uses a separate service,
volume, and network from the application database. Do not replace the generated
`.invalid` provider URL or disabled local token with a real provider credential
for this task.

The `application` profile defines the deployment contract for the control
plane and media worker:

```sh
docker compose --env-file .env --profile gateway --profile application config --quiet
```

At the current repository revision those two components contain domain code
only: neither owns a Dockerfile, HTTP entry point, nor runnable service image.
Consequently the `application` profile is intentionally not buildable yet and
is not part of default startup. It defines only image selection, dependency
order, and network placement. It deliberately does not invent ports, commands,
health endpoints, or credential environment names. The component owners must
publish those runtime contracts before this profile can inject least-privilege
database, queue, object-store, and gateway credentials. Application containers
must not receive the MinIO root credential; a bucket-scoped identity is still
required. Both images are local versioned artifacts selected by
`CONTROL_PLANE_IMAGE` and `MEDIA_WORKER_IMAGE`.

New API's upstream image also has no health endpoint documented by repository
files. Compose checks its database dependency but does not guess a gateway
health URL. The gateway owner must document a release-specific probe first.

## Backup and restore

Create a consistent logical backup while the dependency services are healthy:

```sh
./scripts/backup.sh .runtime/backups/manual
```

The backup contains PostgreSQL custom-format dumps, a Redis RDB snapshot, a
mirror of the private `autocut` bucket, and `SHA256SUMS` integrity metadata. It
contains no `.env` file or runtime secret. If the gateway database is running
it is included automatically.

Restore into the local named volumes only after reviewing the target directory:

```sh
./scripts/restore.sh .runtime/backups/manual --confirm
```

Restore is destructive for the local application database, Redis data, and
object bucket, so `--confirm` is mandatory. It verifies every checksum and the
local project/bucket manifest, and refuses to run while an application-profile
writer is active. The script does not enable shell tracing or print passwords.

## Verification

Run repository-safe checks without starting containers:

```sh
./scripts/verify.sh
```

Run the complete local dependency, backup, mutation, and restore smoke test:

```sh
./scripts/verify.sh --runtime
```

The runtime check uses a unique disposable Compose project, random host ports,
synthetic records, and local object bytes. A trap always removes its containers
and volumes. It does not enable the gateway or application profiles and never
calls a provider API.

## Known hardening limits

Official PostgreSQL, Redis, and MinIO images need initialization-time filesystem
or user transitions, so their capabilities are not blindly removed; application
and one-shot services drop all capabilities where compatible. Image references
are pinned to explicit release tags but not immutable digests. New API requires
some synthetic local credentials as container environment variables, which are
visible to local Docker administrators through container inspection. Never put
a real provider key in this stack.
