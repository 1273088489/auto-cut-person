# 下一轮任务索引

执行前阅读 [RUNBOOK.md](RUNBOOK.md) 和 [项目架构书](../../next-wave-architecture.md)。每个任务文件都是独立对话的唯一指令来源。

| ID | Worktree | Branch | 主责 | 任务书 |
|---|---|---|---|---|
| NXT-001 | `contract-reconciliation` | `nxt/001-contract-reconciliation` | `api-platform-engineer` | [NXT-001-contract-reconciliation.md](NXT-001-contract-reconciliation.md) |
| NXT-002 | `error-sanitization` | `nxt/002-error-sanitization` | `application-security-engineer` | [NXT-002-error-sanitization.md](NXT-002-error-sanitization.md) |
| NXT-003 | `control-http-auth` | `nxt/003-control-http-auth` | `backend-architect` | [NXT-003-control-http-auth.md](NXT-003-control-http-auth.md) |
| NXT-004 | `control-persistence` | `nxt/004-control-persistence` | `backend-architect` | [NXT-004-control-persistence.md](NXT-004-control-persistence.md) |
| NXT-005 | `worker-durability` | `nxt/005-worker-durability` | `backend-architect` | [NXT-005-worker-durability.md](NXT-005-worker-durability.md) |
| NXT-006 | `provider-transport` | `nxt/006-provider-transport` | `ai-engineer` | [NXT-006-provider-transport.md](NXT-006-provider-transport.md) |
| NXT-007 | `gateway-bootstrap` | `nxt/007-gateway-bootstrap` | `backend-architect` | [NXT-007-gateway-bootstrap.md](NXT-007-gateway-bootstrap.md) |
| NXT-008 | `controlled-egress` | `nxt/008-controlled-egress` | `devops-automator` | [NXT-008-controlled-egress.md](NXT-008-controlled-egress.md) |
| NXT-009 | `renderer-hardening` | `nxt/009-renderer-hardening` | `video-streaming-engineer` | [NXT-009-renderer-hardening.md](NXT-009-renderer-hardening.md) |
| NXT-010 | `web-integration` | `nxt/010-web-integration` | `frontend-developer` | [NXT-010-web-integration.md](NXT-010-web-integration.md) |
| NXT-011 | `revision-approval` | `nxt/011-revision-approval` | `backend-architect` | [NXT-011-revision-approval.md](NXT-011-revision-approval.md) |
| NXT-012 | `stack-recovery` | `nxt/012-stack-recovery` | `devops-automator` | [NXT-012-stack-recovery.md](NXT-012-stack-recovery.md) |
| NXT-013 | `release-gate` | `nxt/013-release-gate` | `test-automation-engineer` | [NXT-013-release-gate.md](NXT-013-release-gate.md) |
| NXT-014 | `provider-contracts` | `nxt/014-provider-contracts` | `api-platform-engineer` | [NXT-014-provider-contracts.md](NXT-014-provider-contracts.md) |
| NXT-015 | `project-generation` | `nxt/015-project-generation` | `backend-architect` | [NXT-015-project-generation.md](NXT-015-project-generation.md) |
| NXT-016 | `deepseek-gateway` | `nxt/016-deepseek-gateway` | `backend-architect` | [NXT-016-deepseek-gateway.md](NXT-016-deepseek-gateway.md) |
| NXT-017 | `multi-provider-worker` | `nxt/017-multi-provider-worker` | `ai-engineer` | [NXT-017-multi-provider-worker.md](NXT-017-multi-provider-worker.md) |
| NXT-018 | `creative-workflow-web` | `nxt/018-creative-workflow-web` | `frontend-developer` | [NXT-018-creative-workflow-web.md](NXT-018-creative-workflow-web.md) |
| NXT-019 | `candidate-render` | `nxt/019-candidate-render` | `backend-architect` | [NXT-019-candidate-render.md](NXT-019-candidate-render.md) |
| NXT-020 | `real-provider-runtime` | `nxt/020-real-provider-runtime` | `devops-automator` | [NXT-020-real-provider-runtime.md](NXT-020-real-provider-runtime.md) |
| NXT-021 | `provider-release-gate` | `nxt/021-provider-release-gate` | `test-automation-engineer` | [NXT-021-provider-release-gate.md](NXT-021-provider-release-gate.md) |

所有 worktree 的绝对根目录为：

```text
/home/angel/projects/auto-cut2.0-next-worktrees/<Worktree>
```

NXT-014 是新对话入口。开始前还要阅读 [真实链路交接](PROVIDER-WAVE-HANDOFF.md)。NXT-014 至 NXT-021 的工作树只在 NXT-013 合并后按 [RUNBOOK](RUNBOOK.md) 创建。

## 最小启动消息

```text
请严格按照当前工作树中的 docs/tasks/next-wave/NXT-xxx-*.md 执行任务。
先核对 pwd、分支、git status、依赖 Gate 和任务指定智能体；读取全部前置文档后再修改。
完成后把报告追加到任务书“执行记录与交接”，先等待我审阅；得到明确认可后再提交并按 RUNBOOK 合并。
```
