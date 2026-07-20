# Contracts

Owns versioned OpenAPI, event envelopes, provider capability declarations,
normalized job states, error codes, and redacted fixtures.

Dependencies: none. Downstream: every other component.

Primary owner: `api-platform-engineer`.

## Layout

- `openapi/v1/openapi.yaml` is the versioned HTTP contract. It references the
  schemas in `schemas/v1/` and exposes only normalized provider operations.
- `openapi/v1/control-plane.openapi.yaml` is the versioned workspace HTTP
  contract consumed by Control Plane and Web. It defines the authenticated
  principal, workspace-scoped resources, health/readiness, idempotency, and
  unified errors without exposing storage keys or provider fields.
- `schemas/v1/` contains JSON Schema Draft 2020-12 documents for generation
  requests/responses, jobs, events, provider capabilities, and errors.
- `fixtures/v1/` contains deterministic, redacted examples for contract and
  provider-replay tests. Values are synthetic and must never be replaced with
  provider credentials or live URLs.

## Web runtime projection (v1 additive)

### Revision approval gate (NXT-011)

Approval decisions are human-only (`recordApproval` publishes
`x-authorized-subject-types: [user]`) and carry the opaque
`decided_by_subject_id` when available. The request `decision` defaults to
`approved` for existing clients and also accepts `rejected`; consumers must
handle the published `rejected` and `revoked` states without treating either
as approval. A missing decision for a current succeeded render is the
server-derived pending-review state. Older clients that only understand
`approved`/`revoked` must fail closed when receiving `rejected`.

Creating a new revision expires old render/export records and revokes old
approval decisions. Export creation and download require the current revision,
the exact succeeded render, an approved decision, and an approver who remains a
workspace owner or admin.

The workspace contract exposes the read/write operations needed to reload a
browser session without reconstructing state from task internals:

- `GET /v1/workspaces/{workspaceId}` and list/detail operations for assets,
  approvals, tasks, and exports.
- Asset creation may return an optional Control Plane-issued `upload` intent.
  The browser uploads with its URL/method/headers, then calls the explicit
  `upload/complete` or `upload/abort` operation. These URLs are short-lived
  object-storage URLs; Provider URLs and credentials are never part of the
  response.
- Assets may expose an optional `media` preview projection containing a
  short-lived `preview_url`, MIME type, dimensions, duration, and caption track
  URLs (`url`, expiry, language, kind, and label).
- Tasks may expose typed `progress` and `stages`, retry with a new attempt via
  `POST .../tasks/{taskId}/retry`, retain `parent_task_id`, and identify the
  normalized `media_asset_id` and `preview_asset_id` produced by a render.
- Revisions may expose a normalized `projection` containing storyboard scenes,
  candidates, the selected candidate, and its render task association.

Session lifecycle is intentionally outside this contract. The host injects and
renews the Bearer credential; the Web client stops at the host re-auth boundary
on `401`. Control Plane does not publish login, refresh, or logout endpoints.

## Compatibility

### Provider creative workflow (NXT-014)

`Project.brief` is additive: industry, creative purpose, target audience, and
primary message. The two categories use a controlled value or `custom` with a
required `custom_label`; `Project.description` remains user-editable top-level
source text. A fenced `PATCH .../projects/{projectId}` applies human-confirmed
changes and creates the resulting revision.

Description suggestion, storyboard generation, and selected-direction candidate
generation are separate workspace-idempotent operations. A replay returns the
original task/effect; a changed fingerprint conflicts. Each carries revision
version and fencing token, and a stale token cannot publish a terminal effect.
The project update response exposes `current_revision` (ID/version/fencing) for
the next generation request. Candidate generation also binds a direction index
to the cited succeeded storyboard task; capability discovery is workspace-scoped
and provider-neutral.
Description and storyboard results are suggestions only, never automatic
project/revision mutations. Storyboard output is closed, has exactly four scenes
and three directions, and contains no model-assigned internal IDs.

Candidate success is a single post-validation transaction: private asset,
receipt, revision projection, closed public effect, and `succeeded` commit
together. Public effects expose normalized suggestion text and opaque IDs only,
never provider payloads, external URLs, signed URLs, or credentials. Provider
identifiers are extensible registry values; undeclared capability lookup returns
`UNSUPPORTED_CAPABILITY`. DeepSeek is text-only non-streaming structured JSON
with local validation; Agnes Video is polling-only. Human selection and approval
remain Control Plane boundaries.

The public contract is versioned under `/v1`. Additive fields must be optional
and have a documented default. Removing or changing the meaning of a field
requires a new major API version. Provider-specific payloads stay behind the
gateway; consumers depend on the normalized `Generation*` schemas only.

## Task states

Provider work is represented by one normalized state machine:

```text
queued      -> in_progress | cancelled | failed | expired
in_progress -> succeeded | failed | cancelled | expired
succeeded   -> (terminal)
failed      -> (terminal)
cancelled   -> (terminal)
expired     -> (terminal)
```

`failed`, `cancelled`, and `expired` are terminal. A retry creates a new
attempt while retaining the same idempotency key and recording the original
job in `parent_job_id`; a failed task is never requeued in place. Provider
`completed` is an output-ready signal only. The Worker may publish public
`succeeded` after media validation, private object persistence, and a committed
receipt. Event `data` is a closed normalized object (state, resource IDs,
attempt, result, or error); Provider payloads, credentials, and signed URLs are
not permitted in the event contract.

## Control Plane authorization

Every Bearer operation declares its allowed subject types or workspace roles in
`control-plane.openapi.yaml`. Workspace reads allow `owner`, `admin`, `member`,
and `viewer`; ordinary writes allow `owner`, `admin`, and `member`; approvals
and task cancellation require `owner` or `admin`. The `worker` role is reserved
for internal service interfaces and does not grant access to the public Bearer
operations.

Missing or invalid authentication returns `401 AUTHENTICATION_REQUIRED`. An
authenticated principal whose subject type or workspace role is insufficient receives
`403 PERMISSION_DENIED`. An absent workspace membership, a cross-workspace
resource reference, and an unknown resource all return
`404 RESOURCE_NOT_FOUND` with the same public message and `ErrorResponse` body
shape and without reason-specific details, so the API does not reveal whether a
resource exists outside the caller's visible workspace.

Every Control Plane operation declares `400 INVALID_REQUEST` for malformed
paths, headers, query input, or request bodies. Bearer operations authenticate
before validating untrusted identity inputs, so missing or invalid credentials
remain `401 AUTHENTICATION_REQUIRED`; an authenticated caller receives `400`
for malformed input.

Every operation also declares `500 INTERNAL_ERROR` through one reusable
response. The public body remains the normalized `ErrorResponse`; internal
exceptions, credentials, Provider payloads, and implementation details are not
part of that response.
