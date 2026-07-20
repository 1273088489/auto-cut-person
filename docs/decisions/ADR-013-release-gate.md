# ADR-013: Release-Gate Runtime Closure

Status: implemented on `nxt/013-release-gate` for review

## Decision

The release gate closes the runtime loop across Contracts, Control Plane,
Renderer, Web, and Infrastructure. The Control Plane owns S3-compatible
SigV4 URL issuance and HEAD verification; object keys remain internal. Render
workers claim only their declared `render` capability and receive a trusted,
revision-fenced descriptor. Renderer publication is accepted only after the
output object is verified and a receipt/preview asset is registered in the
same fenced completion transaction. Export reuses that verified MP4 and
refreshes its short-lived download signature when needed.

## Boundaries

- PostgreSQL remains the durable source of leases, revisions, approvals,
  receipts, assets, and exports; Redis is only a signal path.
- MinIO credentials are bucket-scoped service secrets. Browser responses expose
  signed HTTPS URLs and never object keys or provider payloads.
- Renderer uses the existing fixed FFmpeg toolchain and does not call model
  providers. The local synthetic Provider/Gateway remains the only default
  replay path.
- Migration `006_render_receipts.sql` is additive, checksum-tracked, and its
  down migration refuses to remove factual receipts or export associations.

## Verification

The root `scripts/verify.sh` runs component checks, synthetic replay, Compose
static/runtime checks, Playwright, artifact analysis, and `git diff --check`.
The GitHub workflow has one required aggregate job and always uploads sanitized
evidence. Real Provider smoke is manual, single-request, budget-limited, and
not part of the default gate.
