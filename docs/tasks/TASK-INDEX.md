# Task Prompt Index

执行前先阅读：[RUNBOOK.md](RUNBOOK.md)。它包含每个任务的准备、开启对话、检查、提交、合并和同步步骤。

Each file below is a copy-ready prompt for one bounded implementation task.
Open the matching worktree, start a separate conversation, paste the prompt,
and let the agent read the repository documents before editing.

| ID | Component | Worktree | Primary agent | Prompt |
|---|---|---|---|---|
| TASK-001 | contracts | `auto-cut2.0-worktrees/contracts` | `api-platform-engineer` | [TASK-001-contracts.md](TASK-001-contracts.md) |
| TASK-002 | new-api-gateway | `auto-cut2.0-worktrees/new-api-gateway` | `backend-architect` | [TASK-002-new-api-gateway.md](TASK-002-new-api-gateway.md) |
| TASK-003 | control-plane | `auto-cut2.0-worktrees/control-plane` | `backend-architect` | [TASK-003-control-plane.md](TASK-003-control-plane.md) |
| TASK-004 | media-worker | `auto-cut2.0-worktrees/media-worker` | `ai-engineer` | [TASK-004-media-worker.md](TASK-004-media-worker.md) |
| TASK-005 | renderer | `auto-cut2.0-worktrees/renderer` | `video-streaming-engineer` | [TASK-005-renderer.md](TASK-005-renderer.md) |
| TASK-006 | web-app | `auto-cut2.0-worktrees/web-app` | `frontend-developer` | [TASK-006-web-app.md](TASK-006-web-app.md) |
| TASK-007 | infra | `auto-cut2.0-worktrees/infra` | `devops-automator` | [TASK-007-infra.md](TASK-007-infra.md) |
| TASK-008 | e2e | `auto-cut2.0-worktrees/e2e` | `test-automation-engineer` | [TASK-008-e2e.md](TASK-008-e2e.md) |

All prompts use the same handoff fields:

```text
修改文件
合同变化
验证命令和结果
未解决风险
下一步负责人
```

## Minimal launcher

The full task file is the source of truth. A new conversation can start with
this compact message, provided the worktree path is correct:

```text
请严格按照 docs/tasks/TASK-001-contracts.md 中的指令执行当前任务。
先确认 pwd、当前 Git 分支和工作树状态；工作目录必须是
/home/angel/projects/auto-cut2.0-worktrees/contracts，然后阅读该任务中要求的所有前置文档。
完成后将报告追加到当前 TASK-001-contracts.md 的“执行记录与交接”章节，并在聊天中简要汇报。
```

Replace the task ID, component name, and worktree path for other tasks. If the
agent reports a dirty worktree, wrong branch, or missing baseline, stop and
resolve that before implementation.
