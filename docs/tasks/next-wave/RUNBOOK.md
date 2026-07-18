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
