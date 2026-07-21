# End-to-End Verification

Owns contract tests, provider replay fixtures, queue recovery tests, browser
flows, FFmpeg output probes, security checks, and evidence reports.

Primary owner: `test-automation-engineer`.

## Local verification

This component owns deterministic, local-only verification. Provider replay uses
the redacted fixtures in `components/media-worker/fixtures/agnes`; no test in
this directory calls a real provider. Failure messages include the component,
fixture, expected state, and actual result.

```bash
npm install
npm test
npm run test:web
```

`test:smoke` is a policy gate and is skipped unless
`E2E_REAL_PROVIDER=1`, `E2E_REAL_PROVIDER_BUDGET=1`,
`E2E_REAL_PROVIDER_MAX_REQUESTS=3`, bounded
`E2E_REAL_PROVIDER_MAX_COST_MICROS` and `E2E_REAL_PROVIDER_TIMEOUT_MS` values,
`E2E_REAL_PROVIDER_BASE_URL`, `E2E_REAL_PROVIDER_KEY`, and a non-root absolute
`E2E_REAL_PROVIDER_ARTIFACT_DIR` are present. The request bound reserves two
DeepSeek completions and one Agnes creation; the timeout must not exceed the
90-minute Agnes polling limit. Even when enabled, the current test deliberately
makes no network request; a future smoke implementation must redact keys and
full provider/media responses.

Renderer media checks invoke the existing `verify:toolchain` script. A missing
pinned FFmpeg installation is reported as a locatable skip; it is never treated
as a successful media validation.
