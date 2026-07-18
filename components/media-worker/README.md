# Media Worker

Owns asynchronous provider calls, polling, webhook verification, retry and
idempotency, ASR/TTS orchestration, and persistence of temporary provider
outputs into private object storage.

Primary owner: `ai-engineer`.

## Local implementation

`src/provider.js` defines the provider-neutral `submit`, `status`, `result`,
`cancel`, and `verifyWebhook` boundary. `AgnesVideoProvider` keeps both the
provider `task_id` and `video_id`, and status/result polling always uses the
URL-encoded `video_id`. Provider `completed` means output-ready; only the
worker's validated private receipt becomes product `succeeded`. All fixtures
are synthetic; this component does not make a real provider call or contain a
provider key.

The local stores and queue are deterministic in-memory adapters for tests. They
model the required production semantics but are not durable across process
restart. A PostgreSQL/Redis adapter must preserve these invariants:

- Enforce a unique idempotency scope and compare a canonical request
  fingerprint before returning an existing job.
- Persist the absolute job deadline and use versioned compare-and-set updates;
  terminal states never transition again.
- Claim queue messages atomically with an owner, opaque lease token,
  `leased_until`, and incremented attempt. Ack, renew, and release must reject
  an expired or replaced lease token. A lease that expires at the attempt limit
  must atomically dead-letter the message and make the related inbox/job failure
  visible; result-claim contention is deferred without consuming retry attempts.
- Insert the webhook inbox event and its unique queue message in one
  transaction. Mark the inbox processed and ack the queue message in one
  transaction after the idempotent job mutation succeeds.
- Schedule retryable failures with bounded exponential backoff and jitter.
  Move non-retryable messages and messages at `maxAttempts` to a durable DLQ
  with the normalized error and attempt count.
- Use a job-scoped idempotency key for private object writes. Provider success
  is not job success until the bytes and metadata are persisted privately. A
  durable receipt lookup by that key must allow job completion to recover
  after the object write succeeds but the job-state transaction is interrupted.
  The lookup may be asynchronous, must honor the supplied deadline signal, and
  returns only a verified committed private object receipt with asset ID,
  object key, SHA-256, MIME type, and positive byte size.

The current v1 shared contract supports `llm`, `image`, and `video` only, so
this task implements Agnes Video end to end. ASR/TTS must not be represented as
LLM work: the contracts owner must first add versioned speech request/result
schemas (including transcript timestamps, speakers, confidence/review flags,
and audio duration), after which the voice integration owner can add adapters
and fixtures without changing this provider boundary.

Provider result URLs are accepted only as credential-free public HTTPS URLs.
The production downloader must also resolve DNS at connect time, reject private
or reserved addresses after every redirect, enforce the supplied byte limit,
validate media signatures/metadata, and honor the supplied `AbortSignal` tied
to the persisted job deadline. The reference worker rejects empty, oversized,
or MIME-mismatched buffered fixture responses before private storage.

## Verification

```bash
cd components/media-worker
npm test
```
