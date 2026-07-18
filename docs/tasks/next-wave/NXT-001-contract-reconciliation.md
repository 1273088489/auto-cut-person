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

### 2026-07-18 执行记录

- `agent_invocations`:
  - 主责 `api-platform-engineer`：读取 `/home/angel/.codex/agents/api-platform-engineer.toml`，复核版本化合同、状态终态、错误/事件边界；建议新增独立 Control Plane OpenAPI、禁止 failed 原地重试、让 E2E 对 contract drift 硬失败。
  - `software-architect`：读取 `/home/angel/.codex/agents/software-architect.toml`，复核依赖方向、ADR、HTTP 合同缺口和 migration 兼容；确认 NXT-003 必须消费本任务发布的 Control Plane v1。
  - `ai-engineer`：读取 `/home/angel/.codex/agents/ai-engineer.toml`，复核 Agnes 模型别名、Video 双 ID、Image response mode 漂移和 `completed` 语义；确认 Provider completed 不能直接成为产品 succeeded，真实上游 ID 尚无本地证据。
  - `database-reliability-engineer`：读取 `/home/angel/.codex/agents/database-reliability-engineer.toml`，设计锁表前向迁移、幂等 upgrade、条件 rollback 和 PostgreSQL 证据边界；未启动数据库、未声称运行 migration。
  - `backend-architect`：读取 `/home/angel/.codex/agents/backend-architect.toml`，复核 Control Plane/Worker/Web 可消费性、service principal 边界、revision/approval/export 精确关联和 signed URL 不暴露原则。
  - 所有角色均为只读复核，未调用真实 API、未读取或写入真实密钥，未修改其职责之外的组件。
- `scope_completed`:
  - 统一 Control Plane、Web API DTO 和 E2E recovery 使用 `queued/in_progress/succeeded/failed/cancelled/expired`；`failed`、`cancelled`、`expired` 为终态，移除 Control Plane failed 原地 requeue。
  - 新增 `components/contracts/openapi/v1/control-plane.openapi.yaml`，覆盖 principal、workspace/project/revision/asset/task/approval/export、health/readiness、Idempotency-Key、If-Match 和统一错误；保留 Provider generation OpenAPI v1。
  - 新增 Control Plane 资源 JSON Schema；扩充错误码和事件资源 ID；Provider Video `completed` 仅作为 output-ready 信号，Worker 持久化验证 receipt 后才发布产品 `succeeded`。
  - 新增 002 前向 migration 与条件 rollback policy；保留 001 历史语义不变。
  - E2E 合同测试现在解析两个 OpenAPI 的本地 `$ref`，拒绝 legacy `running` fixture，静态验证 migration upgrade/rollback 证据，并将漂移转为失败断言。
- `files_changed`:
  - `components/contracts/README.md`
  - `components/contracts/errors/v1/error-codes.yaml`
  - `components/contracts/openapi/v1/openapi.yaml`
  - `components/contracts/openapi/v1/control-plane.openapi.yaml`
  - `components/contracts/schemas/v1/error.schema.json`
  - `components/contracts/schemas/v1/event.schema.json`
  - `components/contracts/schemas/v1/control-plane.schema.json`
  - `components/control-plane/src/contracts.js`
  - `components/control-plane/src/index.js`
  - `components/control-plane/test/control-plane.test.js`
  - `components/control-plane/migrations/002_contract_reconciliation.sql`
  - `components/control-plane/migrations/002_contract_reconciliation.down.sql`
  - `components/media-worker/README.md`
  - `components/media-worker/src/agnes-video-provider.js`
  - `components/media-worker/src/provider.js`
  - `components/media-worker/src/worker.js`
  - `components/media-worker/test/provider.test.js`
  - `components/web-app/src/api/types.ts`
  - `components/web-app/src/api/mockControlPlane.ts`
  - `components/web-app/src/App.tsx`（仅为合同消费状态标签/图标对齐）
  - `components/e2e/test/contracts.test.js`
  - `components/e2e/test/control-plane-recovery.test.js`
- `contracts_changed`:
  - HTTP wire version 固定为 v1，Control Plane 所有 workspace 资源使用 snake_case；主体来自 bearer 认证上下文，body 不接受 actor/user 身份；私有 object key 和 Provider 原始字段不进入公开资源。
  - 任务状态六态和状态机统一；Provider `completed` 与产品 `succeeded` 明确分层；事件信封支持 task/revision/approval/export 资源 ID。
  - 错误合同补齐 `AUTHENTICATION_REQUIRED`、`RESOURCE_NOT_FOUND`、`IDEMPOTENCY_CONFLICT`、`INVALID_STATE_TRANSITION`、`APPROVAL_REQUIRED`、`STALE_REVISION`、`TASK_NOT_CANCELLABLE`、`DEPENDENCY_UNAVAILABLE`。
  - Export 合同精确携带 `revision_id + render_task_id + approval_id`，下载 URL 带过期时间。
- `verification`:
  - `components/control-plane`: `npm test`，5/5 通过。
  - `components/media-worker`: `npm test`，21/21 通过；Provider webhook/replay 断言 `completed` 不直接等于产品 `succeeded`。
  - `components/web-app`: `npm install --ignore-scripts`、`npm run lint`、`npm test`（6/6）、`npm run build`，全部通过。
  - `components/e2e`: `npm install --ignore-scripts`、`npm run test:contracts`（3/3）、`npm test`（14 项：12 passed，2 项按既有环境策略 skipped）；skip 为真实 Provider smoke 未显式启用及 Renderer pinned toolchain 不可用，未伪称成功。
  - E2E 合同测试实际解析 OpenAPI 本地 JSON Schema `$ref`；legacy `running` 负向校验和 Provider payload 泄漏负向校验通过。
  - migration 仅执行静态 SQL 证据检查（LOCK、running 映射、六态约束、幂等 DO、条件 rollback）；未连接 PostgreSQL，未声称 upgrade/rollback 已在数据库执行。
  - `git diff --check`：通过。
- `known_risks`:
  - `components/new-api-gateway/**` 禁止在本任务修改；其上游模型大小写/`.0` 映射及 Image `url`/`b64_json` 漂移交 NXT-007 处理，本任务只固定内部合同别名和交接约束。
  - Worker 现有输出校验已保证大小、MIME、私有写入和 receipt 后才成功；完整 ffprobe/magic-byte/decode 生产链路仍属后续 Provider/Renderer 任务，不能用本次本地回放替代。
  - migration rollback 对存在 `in_progress`/`expired` 的数据主动拒绝，生产回滚需备份恢复；本次无运行中的 PostgreSQL 证据。
  - `components/web-app/src/App.tsx` 是合同消费所需的最小范围外对齐，未实现 HTTP adapter；NXT-010 仍需按本 OpenAPI 接入真实 Control Plane。
- `next_owner`:
  - `backend-architect`（NXT-003）：实现 Control Plane HTTP/身份边界，仅允许 service principal 或事件接缝推进终态。
  - `backend-architect`（NXT-004）：按 002 migration 实现 PostgreSQL adapter、upgrade/rollback 实测和 status_reference 一致性约束。
  - `ai-engineer`（NXT-006）与 `backend-architect`（NXT-007）：消费 `completed`/receipt 语义，完成上游模型映射及 Image response mode 的本地 mock 回放。
  - `frontend-developer`（NXT-010）：只通过 `control-plane.openapi.yaml` 实现 Web HTTP adapter，不复刻 Provider 字段。
