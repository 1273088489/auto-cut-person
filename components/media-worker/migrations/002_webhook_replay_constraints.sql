ALTER TABLE worker_webhook_inbox ADD COLUMN IF NOT EXISTS provider TEXT;
ALTER TABLE worker_webhook_inbox ADD COLUMN IF NOT EXISTS nonce TEXT;
ALTER TABLE worker_webhook_inbox ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE UNIQUE INDEX IF NOT EXISTS worker_webhook_provider_event_idx
  ON worker_webhook_inbox(provider, event_id) WHERE provider IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS worker_webhook_provider_nonce_idx
  ON worker_webhook_inbox(provider, nonce) WHERE provider IS NOT NULL AND nonce IS NOT NULL;
ALTER TABLE worker_object_receipts ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
