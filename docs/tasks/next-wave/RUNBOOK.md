# 下一轮 Git Worktree 执行手册

## 1. 开始任务前

以 NXT-001 为例：

```bash
cd /home/angel/projects/auto-cut2.0-next-worktrees/contract-reconciliation
pwd
git branch --show-current
git status --short --branch
git log --oneline --decorate -5
```

必须满足任务书声明的绝对路径和分支，且没有意外修改。检查任务依赖是否已进入 `/home/angel/projects/auto-cut2.0` 的 `main`。依赖已合并而当前分支落后时，只有在工作树干净的情况下才可执行：

```bash
git merge main --ff-only
```

若不是 fast-forward、工作树不干净或依赖提交缺失，停止并汇报；不得 reset、checkout 丢弃修改或强行解决。

### 创建 NXT-014 至 NXT-021 工作树

这些工作树在 NXT-013 合并前不存在。用户明确认可 NXT-013 后，先在任务分支提交并以 `--no-ff` 合并到干净的 `main`；确认主仓库回归通过后，才从最新 `main` 创建下表工作树。每条命令只执行一次，目标目录或分支已存在时先检查，不覆盖。

```bash
cd /home/angel/projects/auto-cut2.0
git status --short --branch
git worktree add -b nxt/014-provider-contracts /home/angel/projects/auto-cut2.0-next-worktrees/provider-contracts main
git worktree add -b nxt/015-project-generation /home/angel/projects/auto-cut2.0-next-worktrees/project-generation main
git worktree add -b nxt/016-deepseek-gateway /home/angel/projects/auto-cut2.0-next-worktrees/deepseek-gateway main
git worktree add -b nxt/017-multi-provider-worker /home/angel/projects/auto-cut2.0-next-worktrees/multi-provider-worker main
git worktree add -b nxt/018-creative-workflow-web /home/angel/projects/auto-cut2.0-next-worktrees/creative-workflow-web main
git worktree add -b nxt/019-candidate-render /home/angel/projects/auto-cut2.0-next-worktrees/candidate-render main
git worktree add -b nxt/020-real-provider-runtime /home/angel/projects/auto-cut2.0-next-worktrees/real-provider-runtime main
git worktree add -b nxt/021-provider-release-gate /home/angel/projects/auto-cut2.0-next-worktrees/provider-release-gate main
```

只准备即将开始的任务也可以；后续工作树必须从包含其全部依赖 merge commit 的最新 `main` 创建或 fast-forward。

## 2. 智能体调用

任务书列出的主责和辅助智能体均为强制角色，定义目录：

```text
/home/angel/.codex/agents
```

主责拥有任务交付物；辅助角色只在任务书规定的边界贡献或复核。开始编码前记录已读取的智能体文件，交接中记录每个角色的实际结论。智能体不可替代任务代理对 `/home/angel/AGENTS.md` 和前置文档的直接阅读。

## 3. 实现与验证

- 只修改任务书“允许修改”中的路径。
- 不调用真实 Provider，不读取或写入真实密钥，不使用真实用户素材。
- 先运行最窄检查，再运行任务书要求的回归。
- 将完整报告追加到任务书末尾，字段必须包括：`agent_invocations`、`scope_completed`、`files_changed`、`contracts_changed`、`verification`、`known_risks`、`next_owner`。
- 报告和代码准备好后在聊天中简要汇报，等待用户审阅；此时不得提交或合并。

## 4. 用户认可后提交

获得明确“审阅通过/可以提交合并”后：

```bash
git diff --check
git status --short
git add <仅本任务文件>
git commit -m "<type>: complete NXT-xxx <scope>"
```

然后确认主仓库工作区干净，将最新 `main` 合入任务分支并重跑必要验证：

```bash
git -C /home/angel/projects/auto-cut2.0 status --short --branch
git merge main
```

若产生冲突，停止自动合并并汇报冲突文件；不得自行覆盖另一已合并任务的合同或行为。

## 5. 合并到 main

分支同步和验证通过后：

```bash
git -C /home/angel/projects/auto-cut2.0 merge --no-ff <branch> -m "merge: NXT-xxx <scope>"
git -C /home/angel/projects/auto-cut2.0 status --short --branch
git -C /home/angel/projects/auto-cut2.0 log --oneline --decorate -5
```

在主仓库重跑任务最窄回归。合并失败、主仓库不干净或回归失败时，不开始下一个依赖任务。

## 6. 停止条件

出现以下任一情况立即停止并请求用户处理：

- 需要生产/真实 Provider 凭证、付费调用、真实用户数据或私人代理配置；
- 需要删除数据库、卷、对象、源文件或执行不可逆迁移；
- 需要公网发布、生产配置、账号权限或账单变更；
- 任务要求之外的重大依赖、框架、服务边界或广泛重构；
- 工作树、分支、依赖 Gate 或 Git 状态不符合任务书；
- required 测试被跳过、合同漂移被当作成功，或交接证据不完整。

## 7. NXT-014 至 NXT-021 映射与 Gate

| ID | 工作树 | 分支 | 开始条件 |
|---|---|---|---|
| NXT-014 | `provider-contracts` | `nxt/014-provider-contracts` | NXT-013 已合并 |
| NXT-015 | `project-generation` | `nxt/015-project-generation` | NXT-014 已合并 |
| NXT-016 | `deepseek-gateway` | `nxt/016-deepseek-gateway` | NXT-014 已合并 |
| NXT-017 | `multi-provider-worker` | `nxt/017-multi-provider-worker` | NXT-015、016 已合并 |
| NXT-018 | `creative-workflow-web` | `nxt/018-creative-workflow-web` | NXT-017 已合并 |
| NXT-019 | `candidate-render` | `nxt/019-candidate-render` | NXT-018 已合并 |
| NXT-020 | `real-provider-runtime` | `nxt/020-real-provider-runtime` | NXT-016、017、019 已合并 |
| NXT-021 | `provider-release-gate` | `nxt/021-provider-release-gate` | NXT-018、019、020 已合并 |

NXT-015 与 NXT-016 可在不同工作树并行。其余按依赖顺序执行。任何任务需要修改 `components/contracts/**` 时停止实现，先由 NXT-014 owner 发布合同增量并合并。

## 8. 真实 Provider 操作

- NXT-014 至 NXT-020 默认只使用 fixture、mock 和 synthetic profile，不读取真实密钥、不发送付费请求。
- 用户自行将 DeepSeek Key 写入 `components/infra/.runtime/secrets/deepseek_api_key`，Agnes Key 写入 `components/infra/.runtime/secrets/agnes_video_api_key`；内容均为一行原文、权限 `0600`，不得加 `Bearer ` 或变量名。
- 只有 NXT-021 在 synthetic 全链路通过后可以启动一次显式 real smoke。运行前先检查 secret 文件存在和权限，只检查元数据，不输出内容。
- 一次 smoke run 最多两次 DeepSeek completion 和一个 Agnes create。轮询不计为新的生成；90 分钟仍未完成时记录可续查状态，不自动重建付费任务。
- 真实 smoke artifact 只保存脱敏 request ID、规范化状态、计数、耗时、usage 和私有媒体校验摘要；禁止保存 Authorization、原始 Provider payload、临时结果 URL 或用户素材。

## 9. 新对话启动消息

完成 NXT-013 提交合并并创建 NXT-014 工作树后，在新对话发送：

```text
请严格执行 docs/tasks/next-wave/NXT-014-provider-contracts.md。
先核对 pwd、分支、git status 和 main 中的 NXT-013 merge commit；完整阅读
docs/tasks/next-wave/PROVIDER-WAVE-HANDOFF.md、docs/next-wave-architecture.md、
docs/tasks/next-wave/RUNBOOK.md 与 docs/next-wave-agent-matrix.md。
按任务书调用指定智能体并完成验证，把执行记录追加到任务书；先交给我审阅，
未经明确认可不要提交、合并、使用真实密钥或调用真实 Provider。
```
