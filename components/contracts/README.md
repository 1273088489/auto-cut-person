# Contracts

Owns versioned OpenAPI, event envelopes, provider capability declarations,
normalized job states, error codes, and redacted fixtures.

Dependencies: none. Downstream: every other component.

Primary owner: `api-platform-engineer`.

## Layout

- `openapi/v1/openapi.yaml` is the versioned HTTP contract. It references the
  schemas in `schemas/v1/` and exposes only normalized provider operations.
- `schemas/v1/` contains JSON Schema Draft 2020-12 documents for generation
  requests/responses, jobs, events, provider capabilities, and errors.
- `fixtures/v1/` contains deterministic, redacted examples for contract and
  provider-replay tests. Values are synthetic and must never be replaced with
  provider credentials or live URLs.

## Compatibility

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
job in `parent_job_id`. Event `data` is a closed normalized object (state,
attempt, result, or error); Provider payloads, credentials, and signed URLs
are not permitted in the event contract.
