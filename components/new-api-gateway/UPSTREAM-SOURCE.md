# Upstream source and image record

Verified on 2026-07-18 without calling a model Provider:

| Artifact | Verified value |
|---|---|
| Repository | `https://github.com/QuantumNous/new-api` |
| Source tag | `v0.8.4.2` |
| Source commit | `2a1ed607380b34bd9a95572fd3aa3ccda9596d10` |
| Source license | Apache-2.0 |
| License SHA-256 | `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4` |
| OCI index digest | `sha256:12c9737a7359a6f275b8b1c019bdb1f90f206bb85f8d74004efa4a7effe332ea` |
| Linux amd64 manifest | `sha256:0dc44f4b1996dd90a9ef87c168e56e0212eb89229aa967b22d33b91142305477` |
| Linux arm64 manifest | `sha256:dbde136ed4d93711223ced49c41193f521956f1c41b4ecb3bb69bb7e4a7245c4` |

Source review confirmed these release-specific facts:

- the container entrypoint is `/one-api`, listens on port 3000, and defaults to
  working directory `/data`;
- PostgreSQL is selected by `SQL_DSN`; multi-node session consistency uses
  `SESSION_SECRET`;
- `GET /api/status` is unauthenticated liveness and does not prove database or
  channel readiness;
- channel CRUD is under `/api/channel/` and requires admin access-token auth
  plus `New-Api-User`;
- channel type 1 is OpenAI-compatible, and the v0.8.4.2 channel record fields
  used by bootstrap match `model.Channel` in that source;
- this release has no Agnes-specific environment variables, `/v1/videos`
  route, or `/agnesapi` route.

The local `/home/angel/new-api` checkout was used only as a read-only source
reference. No upstream source file is copied into AUTO-cut.
