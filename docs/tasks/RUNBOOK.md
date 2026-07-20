# 任务执行手册

> 当前 NXT 工作使用 [next-wave/RUNBOOK.md](next-wave/RUNBOOK.md)。本文件以下 TASK-001 至 TASK-008 内容是首轮历史手册，不应用于 NXT-014 之后的新工作树。

这份手册是 Git Worktree 任务的操作入口。每个任务都使用独立工作树和分支；主仓库只负责检查、合并和同步。

## 先记住一件事

你不需要在每次对话中手动输入下面所有命令。每个任务只需完成四段操作：

1. **准备工作树**：进入该任务目录，确认分支正确并同步主分支。
2. **开启新对话**：把对应 `TASK-xxx-*.md` 中的提示复制到新对话。
3. **检查并提交**：智能体完成后检查报告和验证结果；确认无误后让它在任务分支提交。
4. **合并并同步**：回主仓库合并任务分支；开始依赖它的下一个任务前，把新主分支同步到下一个工作树。

## A. 准备某一个任务

以下示例以 TASK-001 为例。其他任务只替换三处：工作树目录、分支名、任务文件名。

```bash
cd /home/angel/projects/auto-cut2.0-worktrees/contracts
git status
git branch --show-current
git merge main --ff-only
```

预期结果：工作区没有未提交修改，当前分支是 `task/contracts`，同步命令成功。若有未提交修改、分支不对或同步失败，先停止并处理，不要开始编码。

## B. 开启任务对话

新建一个对话，工作目录设为对应工作树，然后只需发送类似下面的内容：

```text
请严格按照 docs/tasks/TASK-001-contracts.md 中的指令执行当前任务。
先确认 pwd、当前 Git 分支和工作树状态；工作目录必须是
/home/angel/projects/auto-cut2.0-worktrees/contracts，然后阅读该任务中要求的所有前置文档。
完成后将完整报告追加到当前 TASK-001-contracts.md 的“执行记录与交接”章节。
验证通过后在对应任务分支创建一个清晰的 Git commit，并在聊天中简要汇报。
```

任务文件是完整指令来源；聊天消息只负责指定任务和工作树，不要把旧对话上下文当作事实来源。

## C. 任务完成后的检查与提交

先阅读智能体在任务文件末尾追加的“执行记录与交接”，确认修改范围没有越界，验证命令确实成功。然后在该工作树执行：

```bash
cd /home/angel/projects/auto-cut2.0-worktrees/contracts
git status
git diff --check
git log --oneline -3
```

如果报告和检查都通过，再让当前任务智能体执行：

```bash
git add <本任务修改的文件>
git commit -m "完成 TASK-001 contracts"
```

不要在验证失败或报告缺失时提交，也不要把其他任务的文件一起提交。

## D. 合并任务并开始下一个任务

任务分支提交后，回到主仓库执行。仍以 TASK-001 为例：

```bash
cd /home/angel/projects/auto-cut2.0
git status
git log --oneline task/contracts -3
git merge --no-ff task/contracts -m "merge: TASK-001 contracts"
```

合并成功后确认：

```bash
git status
git log --oneline --decorate -3
```

开始下一个任务前，先把主分支同步到它的工作树。例如 TASK-002：

```bash
cd /home/angel/projects/auto-cut2.0-worktrees/new-api-gateway
git status
git merge main --ff-only
```

同步成功后，再开启 TASK-002 的新对话。不要在旧工作树中直接切换到别的任务。

如果该工作树已经有未提交代码，**不要执行同步命令**。先让当前任务完成验证并提交；随后在主仓库合并它，再按本手册启动下一个任务。这样不会覆盖正在进行的实现或交接记录。

## 任务映射

| 任务 | 工作树 | 分支 | 任务文件 |
|---|---|---|---|
| TASK-001 | `/home/angel/projects/auto-cut2.0-worktrees/contracts` | `task/contracts` | `docs/tasks/TASK-001-contracts.md` |
| TASK-002 | `/home/angel/projects/auto-cut2.0-worktrees/new-api-gateway` | `task/new-api-gateway` | `docs/tasks/TASK-002-new-api-gateway.md` |
| TASK-003 | `/home/angel/projects/auto-cut2.0-worktrees/control-plane` | `task/control-plane` | `docs/tasks/TASK-003-control-plane.md` |
| TASK-004 | `/home/angel/projects/auto-cut2.0-worktrees/media-worker` | `task/media-worker` | `docs/tasks/TASK-004-media-worker.md` |
| TASK-005 | `/home/angel/projects/auto-cut2.0-worktrees/renderer` | `task/renderer` | `docs/tasks/TASK-005-renderer.md` |
| TASK-006 | `/home/angel/projects/auto-cut2.0-worktrees/web-app` | `task/web-app` | `docs/tasks/TASK-006-web-app.md` |
| TASK-007 | `/home/angel/projects/auto-cut2.0-worktrees/infra` | `task/infra` | `docs/tasks/TASK-007-infra.md` |
| TASK-008 | `/home/angel/projects/auto-cut2.0-worktrees/e2e` | `task/e2e` | `docs/tasks/TASK-008-e2e.md` |

## 八个任务的具体入口

每一项都按 A、B、C、D 四步执行；下面给出该任务唯一需要替换的入口信息。

| 任务 | A 步骤进入目录 | B 步骤读取的任务文件 | D 步骤合并的分支 |
|---|---|---|---|
| TASK-001 | `cd /home/angel/projects/auto-cut2.0-worktrees/contracts` | `docs/tasks/TASK-001-contracts.md` | `task/contracts` |
| TASK-002 | `cd /home/angel/projects/auto-cut2.0-worktrees/new-api-gateway` | `docs/tasks/TASK-002-new-api-gateway.md` | `task/new-api-gateway` |
| TASK-003 | `cd /home/angel/projects/auto-cut2.0-worktrees/control-plane` | `docs/tasks/TASK-003-control-plane.md` | `task/control-plane` |
| TASK-004 | `cd /home/angel/projects/auto-cut2.0-worktrees/media-worker` | `docs/tasks/TASK-004-media-worker.md` | `task/media-worker` |
| TASK-005 | `cd /home/angel/projects/auto-cut2.0-worktrees/renderer` | `docs/tasks/TASK-005-renderer.md` | `task/renderer` |
| TASK-006 | `cd /home/angel/projects/auto-cut2.0-worktrees/web-app` | `docs/tasks/TASK-006-web-app.md` | `task/web-app` |
| TASK-007 | `cd /home/angel/projects/auto-cut2.0-worktrees/infra` | `docs/tasks/TASK-007-infra.md` | `task/infra` |
| TASK-008 | `cd /home/angel/projects/auto-cut2.0-worktrees/e2e` | `docs/tasks/TASK-008-e2e.md` | `task/e2e` |

例如要开始 TASK-004：进入表格中的目录，运行 A 步骤的三条检查命令；新对话中要求严格执行 `TASK-004-media-worker.md`；完成后按 C 步骤检查并提交 `task/media-worker`；最后按 D 步骤合并该分支。

## 推荐顺序

按下面顺序最容易减少接口返工：

1. TASK-001，先完成共享合同。
2. TASK-002 和 TASK-007，可在 TASK-001 合并后并行。
3. TASK-003，依赖合同和网关边界。
4. TASK-004、TASK-005、TASK-006，可在各自依赖合并后并行。
5. TASK-008，最后运行跨组件验证。

并行只表示可以同时在不同工作树开发；合并前仍要逐个检查。若两个分支修改同一文件导致冲突，先暂停后一个任务，合并前一个任务并解决冲突，再继续。

## 失败、暂停和恢复

- 验证失败：不提交、不合并，留在原工作树修复后重新验证。
- 智能体中断：新对话先读取同一任务文件和已有交接记录，再从当前工作树状态继续。
- 已提交但未合并：仍按 C、D 步骤检查后合并；不要重复创建工作树。
- 合并冲突：保留双方有依据的改动，完成测试后再提交合并结果；不使用破坏性重置命令。
