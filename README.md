# auto-cut2.0

AUTO-cut 2.0 is planned as a merchant promotional video production platform.
The first release uses the self-hosted New API gateway, Agnes LLM/image/video
models, and an FFmpeg-based renderer.

## Current status

The first component implementation wave is merged. Contracts, in-memory domain
models, a fixture-driven media worker, a deterministic renderer, a mock Web
workflow, infrastructure definitions, and local verification are present.
They are not yet connected into a runnable application stack.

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
