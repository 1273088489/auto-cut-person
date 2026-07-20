# auto-cut2.0

AUTO-cut 2.0 is planned as a merchant promotional video production platform.
The first release uses the self-hosted New API gateway, Agnes LLM/image/video
models, and an FFmpeg-based renderer.

## Current status

The local synthetic Compose stack now connects the Control Plane, private
object storage, Media Worker, Renderer, Web runtime, isolated New API gateway,
and synthetic Provider. The NXT-013 release gate passed twice in the reviewed
WSL2/Docker environment, but this is still a local engineering milestone rather
than production readiness: no real Provider smoke was run, and the complete UI
media journey is not yet a required Playwright test.

Use the [NXT-013 local manual test guide](docs/tasks/next-wave/NXT-013-manual-test.md)
to start the stack and exercise the current synthetic workflow without real
keys or customer media.

Read [docs/architecture.md](docs/architecture.md) for the system design and
[docs/project-plan.md](docs/project-plan.md) for delivery order and acceptance
gates. Agent ownership and handoffs are in
[docs/agent-work-matrix.md](docs/agent-work-matrix.md).

Read the [full project audit](docs/audits/2026-07-18-full-project-audit.md) for
verified results and release blockers. The ordered implementation tasks are in
[docs/tasks/NEXT-WAVE-PLAN.md](docs/tasks/NEXT-WAVE-PLAN.md).

## Components

```text
components/
  contracts/          Versioned API and event schemas
  new-api-gateway/    Isolated New API deployment and Agnes Video adapter
  control-plane/      Projects, assets, jobs, usage and authorization
  media-worker/       Provider polling, webhooks and asset persistence
  renderer/           Deterministic FFmpeg composition and export
  web-app/             Merchant creation and review workflow
  infra/               Local orchestration, storage and observability
  e2e/                 Contract, integration and end-to-end verification
```

No API keys are stored in this repository. Do not initialize real Provider
credentials until the audit's credential gate is satisfied.
