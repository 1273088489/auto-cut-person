# NXT-007 New API 固定版本、渠道初始化与 Video adapter

状态：`blocked_by_gate`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/gateway-bootstrap`
分支：`nxt/007-gateway-bootstrap`

## 执行指令

确认路径、分支和干净状态；确认 NXT-001、NXT-002 已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `backend-architect`，辅助 `api-platform-engineer`、`ai-engineer`、`secrets-credential-hygiene-engineer`、`software-architect`、`devops-automator`。

读取 `/home/angel/AGENTS.md`、架构书、ADR-001、NXT-001/002 交接、New API README、Docker Compose、Agnes adapter/source、Infra gateway profile 和 AGPL notices。

## 分工

- `backend-architect`：唯一实现 owner，负责 release runtime、幂等 bootstrap 和内部 gateway endpoint。
- `api-platform-engineer`：复核 channel/API 映射与版本合同。
- `ai-engineer`：负责 Agnes Video submit/poll/result adapter 和脱敏 replay fixture。
- `secrets-credential-hygiene-engineer`：复核 secret file、日志、inspect 和 rotation 边界。
- `software-architect`：复核 AGPL 隔离、升级路径和不复制上游源码。
- `devops-automator`：复核可重复启动、health/readiness 和容器生命周期。

## 范围

固定经审阅的 New API release（优先 digest；若受上游限制必须记录理由），验证 release-specific env、schema、health、channel API；实现可重复、可 diff 的 Agnes LLM/Image channel bootstrap，并把 Agnes Video adapter 作为明确运行时组件接入。提供无真实 key 的 mock Provider proof 和 AGPL source/license 记录。

允许修改：`components/new-api-gateway/**`、其 Compose/配置/adapter/fixtures、必要许可证说明和本任务文件。

禁止：真实 key、真实 Provider request、修改 Control Plane/Worker/Web/Renderer、把 Provider 私有错误原样输出、把未审阅 tag 宣称为 immutable digest。

## 验收

- 空环境配置检查、health、channel bootstrap 重复执行和 diff 均通过。
- LLM、Image、Video submit/poll、错误、超时和能力限制由 mock replay 证明；Image response mode 保留在正确字段。
- 不在 compose rendering、logs、fixtures、handoff 中出现 credential；secret 注入可解释且最小化。
- New API 与 Worker 的内部 endpoint、超时、认证和错误 contract 有文档。
- Python 单测、compile、Compose 静态验证、秘密扫描和 `git diff --check` 通过。

## 交接与 Git

先等待用户审阅。获得明确认可后才提交并按 `RUNBOOK.md` 合并；不要因为 mock 通过就初始化真实 Agnes。

## 执行记录与交接

由任务智能体追加，保留以上指令。
