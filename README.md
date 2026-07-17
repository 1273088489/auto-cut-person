# auto-cut2.0

AUTO-cut 2.0 is planned as a merchant promotional video production platform.
The first release uses the self-hosted New API gateway, Agnes LLM/image/video
models, and an FFmpeg-based renderer.

## Planning status

This repository currently contains the architecture and execution plan. The
implementation is intentionally split into small components with explicit
contracts before dependencies are installed.

Read [docs/architecture.md](docs/architecture.md) for the system design and
[docs/project-plan.md](docs/project-plan.md) for delivery order and acceptance
gates. Agent ownership and handoffs are in
[docs/agent-work-matrix.md](docs/agent-work-matrix.md).

## Planned components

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

No API keys are stored in this repository. Use local environment variables or
a secret manager when implementation begins.
