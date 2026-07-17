# Agent Work Matrix

The team should use a hierarchical orchestrator. The orchestrator decomposes
work, assigns one owner per deliverable, and requires structured handoffs. A
peer mesh is prohibited for implementation because it makes shared state,
contradictions, and rollback difficult to control.

## Shared handoff format

Every agent returns:

```text
scope_completed
files_changed
contracts_added_or_changed
verification_commands_and_results
known_risks
next_owner
```

Credentials, raw user media, and full provider responses are excluded from
handoff context unless a task explicitly requires a redacted fixture.

## Project ownership

| Small project | Primary agent | Supporting agents | Responsibility split |
|---|---|---|---|
| `components/contracts` | `api-platform-engineer` | `software-architect`, `ai-engineer` | API/event schemas, versioning, provider capability model; architect owns boundary review; AI engineer owns structured LLM output schemas |
| `components/new-api-gateway` | `backend-architect` | `api-platform-engineer`, `ai-engineer`, `security-architect`, `secrets-credential-hygiene-engineer` | Deploy and configure New API; API engineer maps Agnes LLM/image; AI engineer owns Agnes Video request/status mapping; security agents review key storage, SSRF and license isolation |
| `components/control-plane` | `backend-architect` | `database-optimizer`, `database-reliability-engineer`, `application-security-engineer` | Projects, assets, jobs, authorization, audit and usage references; database agents review indexes, migrations and recovery; AppSec reviews access control |
| `components/media-worker` | `ai-engineer` | `voice-ai-integration-engineer`, `video-streaming-engineer`, `backend-architect` | Provider submission, polling, webhook verification, ASR/TTS integration, temporary URL persistence, retries and idempotency |
| `components/renderer` | `video-streaming-engineer` | `short-video-editing-coach`, `voice-ai-integration-engineer`, `ai-engineer` | Render manifest, FFmpeg profiles, timing, subtitles, audio mix and output validation; editing coach defines merchant templates and pacing; voice agent supplies alignment requirements |
| `components/web-app` | `frontend-developer` | `ux-architect`, `short-video-editing-coach`, `accessibility-auditor` | UI implementation, responsive workflow and state handling; UX owns flow; editing coach owns creator semantics; accessibility agent audits keyboard, captions and contrast |
| `components/infra` | `devops-automator` | `infrastructure-maintainer`, `cloud-security-architect`, `secrets-credential-hygiene-engineer` | Docker Compose, PostgreSQL, Redis, object storage, backups, logs, health checks and secret injection |
| `components/e2e` | `test-automation-engineer` | `api-tester`, `model-qa-specialist`, `test-results-analyzer`, `security-architect` | Contract fixtures, provider replay, queue recovery, browser flows, output media checks and security regression reports |

## Cross-project review agents

- `product-manager` owns the PRD, MVP acceptance criteria, merchant personas and
  the explicit non-goals list.
- `multi-agent-systems-architect` reviews orchestration topology, context
  minimization, failure recovery and agent permissions.
- `software-architect` reviews ADRs, dependency direction and extraction
  decisions before a new service is introduced.
- `project-shepherd` tracks task status, blockers, handoff completeness and
  evidence; it does not modify implementation files.

## Agent sequencing

1. `product-manager` and `software-architect` agree on scope and boundaries.
2. `api-platform-engineer` publishes contracts; `ai-engineer` adds LLM,
   image, and video fixtures.
3. `backend-architect` and `devops-automator` establish the local gateway and
   control-plane foundation.
4. `ai-engineer`, `voice-ai-integration-engineer`, and
   `video-streaming-engineer` implement worker and renderer behavior.
5. `ux-architect` and `frontend-developer` implement the web workflow against
   stable contracts.
6. `test-automation-engineer` runs the E2E gate; security and reality-check
   review must pass before any deployment discussion.

Each implementation task has one primary owner. Supporting agents review or
contribute only within their named responsibility; they do not silently rewrite
another project's contract.
