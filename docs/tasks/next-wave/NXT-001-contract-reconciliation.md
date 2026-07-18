# NXT-001 合同、状态和迁移统一

状态：`planned`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/contract-reconciliation`
分支：`nxt/001-contract-reconciliation`

## 执行指令

请严格执行本文件。开始前必须确认：

1. `pwd` 与上方工作树绝对路径一致；
2. 当前分支为 `nxt/001-contract-reconciliation`；
3. `git status --short --branch` 无意外修改；
4. 已从 `/home/angel/.codex/agents` 调用主责 `api-platform-engineer`；
5. 已调用辅助 `software-architect`、`ai-engineer`、`database-reliability-engineer`、`backend-architect`。

前置依赖：无。开始前读取：

- `/home/angel/AGENTS.md`
- `docs/next-wave-architecture.md`
- `docs/audits/2026-07-18-full-project-audit.md`
- `docs/architecture.md`
- `docs/decisions/ADR-001-new-api-gateway.md`
- 所有 `components/*/README.md`
- 当前合同、SQL migration、Web API types 和 E2E contract tests

## 分工

- `api-platform-engineer`：唯一合同 owner，发布状态、模型、错误、事件和 Control Plane HTTP 合同。
- `software-architect`：复核依赖方向、版本兼容和 ADR，不写消费者实现。
- `ai-engineer`：复核 Agnes LLM/Image/Video 模型 ID、响应模式和 Provider 完成语义。
- `database-reliability-engineer`：设计 `running -> in_progress` 前向迁移、升级测试和回滚策略。
- `backend-architect`：复核合同能被 Control Plane、Worker 和 Web 实现，不改 Provider 语义。

## 范围

统一 `queued/in_progress/succeeded/failed/cancelled/expired`，对齐 JSON Schema、OpenAPI、SQL、Control Plane、Worker、Web 和 fixtures。发布 NXT-003 所需的版本化 Control Plane HTTP 合同，包括身份主体、项目/修订/资产、任务、审核、导出、health/readiness 和统一错误。明确 Provider `completed` 只有在验证并私有持久化后才可映射 `succeeded`。

允许修改：`components/contracts/**`，仅为合同消费对齐所需的 `components/control-plane/**`、`components/media-worker/**`、`components/web-app/src/api/**`、`components/e2e/test/contracts.test.js`，新增 migration，以及本任务文件和必要 ADR。

禁止：实现 HTTP server、数据库 repository、真实 Provider transport、Web 页面、基础设施；修改已部署 migration 的历史语义；调用真实 API；使用真实密钥。

## 验收

- 不再存在 `running` 与规范状态并存，历史数据使用新 migration 转换。
- `contract_drift` 必须导致失败；所有消费者 fixture 验证同一版本。
- OpenAPI 和 JSON Schema 引用可解析，正负向 fixture 均覆盖。
- migration upgrade 测试及回滚策略有证据，不伪称连接未启动的数据库。
- 运行 Contracts、Control Plane、Worker、Web 类型/单测和 E2E contract 最窄回归；`git diff --check` 通过。

## 交接与 Git

将 `agent_invocations`、`scope_completed`、`files_changed`、`contracts_changed`、`verification`、`known_risks`、`next_owner` 追加到“执行记录与交接”。先在聊天汇报并等待用户审阅；得到明确认可后才按 `RUNBOOK.md` 提交、同步并合并。

## 执行记录与交接

由任务智能体追加，保留以上指令。
