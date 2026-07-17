# ADR-001: Use New API as the Isolated AI Gateway

## Status

Accepted for the first release plan

## Context

The project already has Agnes 2.0 Flash, Agnes Image 2.0 Flash, Agnes Video
V2.0, and DeepSeek credentials. A third-party model aggregator would add an
account, cost, data path, and another availability dependency. Agnes LLM/image
use OpenAI-style interfaces, while Agnes Video is an asynchronous custom task
interface.

## Decision

Use the self-hosted New API project as the gateway and keep it in a separate
AGPLv3 component. Configure Agnes LLM and image through compatible/custom
channels. Add an Agnes Video task adapter only where configuration cannot map
the custom `/v1/videos` and `/agnesapi?video_id=...` protocol.

AUTO-cut's control plane, worker, renderer, and web app communicate with New API
through versioned internal contracts. Provider keys remain inside gateway/worker
runtime secrets.

## Consequences

Positive:

- Reuses existing gateway authentication, channels, quotas, retries, image
  handling, video task lifecycle, and result proxying.
- Avoids fal/Replicate account and per-request aggregation costs.
- Keeps provider-specific logic out of the web application.

Costs and risks:

- New API is AGPLv3; isolation and license notices must be preserved.
- The Agnes Video adapter must be maintained against both projects' changes.
- New API features not needed by the product must be disabled or left outside
  the product's public surface.
- Public resale and multi-tenant exposure are deferred until legal, security,
  and operational review is complete.

## Reconsider when

Replace or supplement New API if its license becomes incompatible, its video
task model cannot safely represent Agnes, or gateway upgrades create a material
maintenance burden. LiteLLM (MIT) plus a small dedicated Agnes Video worker is
the fallback architecture.
