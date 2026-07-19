CREATE TABLE IF NOT EXISTS worker_jobs (
  job_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  request JSONB NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('llm', 'image', 'video')),
  state TEXT NOT NULL CHECK (state IN ('queued', 'in_progress', 'succeeded', 'failed', 'cancelled', 'expired')),
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt > 0),
  version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
  deadline_at TIMESTAMPTZ,
  provider_reference JSONB,
  external_job_id TEXT,
  result JSONB,
  error JSONB,
  persisted_output JSONB,
  completed_at TIMESTAMPTZ,
  submission_lease_token TEXT,
  submission_leased_until TIMESTAMPTZ,
  result_lease_token TEXT,
  result_lease_fence BIGINT NOT NULL DEFAULT 0 CHECK (result_lease_fence >= 0),
  result_leased_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, idempotency_key),
  CHECK ((submission_lease_token IS NULL) = (submission_leased_until IS NULL)),
  CHECK ((result_lease_token IS NULL) = (result_leased_until IS NULL))
);

CREATE TABLE IF NOT EXISTS worker_queue_messages (
  id TEXT PRIMARY KEY,
  unique_key TEXT NOT NULL UNIQUE,
  payload JSONB NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('available', 'leased', 'completed', 'dead_letter')),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_owner TEXT,
  lease_token BIGINT NOT NULL DEFAULT 0 CHECK (lease_token >= 0),
  leased_until TIMESTAMPTZ,
  last_error JSONB,
  completed_at TIMESTAMPTZ,
  dead_lettered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (state = 'leased' AND lease_owner IS NOT NULL AND leased_until IS NOT NULL) OR
    (state <> 'leased' AND lease_owner IS NULL AND leased_until IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS worker_webhook_inbox (
  event_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE REFERENCES worker_queue_messages(id),
  state TEXT NOT NULL CHECK (state IN ('accepted', 'processed', 'dead_letter')),
  error JSONB,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS worker_dead_letters (
  message_id TEXT PRIMARY KEY REFERENCES worker_queue_messages(id),
  unique_key TEXT NOT NULL,
  payload JSONB NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  error JSONB,
  dead_lettered_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS worker_object_receipts (
  workspace_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES worker_jobs(job_id),
  asset_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  mime_type TEXT NOT NULL,
  byte_size BIGINT NOT NULL CHECK (byte_size > 0),
  access TEXT NOT NULL CHECK (access = 'private'),
  verified BOOLEAN NOT NULL CHECK (verified),
  committed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, idempotency_key),
  UNIQUE (workspace_id, object_key)
);

CREATE INDEX IF NOT EXISTS worker_queue_available_idx
  ON worker_queue_messages(available_at, id) WHERE state = 'available';
CREATE INDEX IF NOT EXISTS worker_queue_expired_lease_idx
  ON worker_queue_messages(leased_until, id) WHERE state = 'leased';
CREATE INDEX IF NOT EXISTS worker_jobs_deadline_idx
  ON worker_jobs(deadline_at, job_id) WHERE state IN ('queued', 'in_progress');
CREATE UNIQUE INDEX IF NOT EXISTS worker_jobs_provider_external_idx
  ON worker_jobs(provider, external_job_id) WHERE external_job_id IS NOT NULL;
