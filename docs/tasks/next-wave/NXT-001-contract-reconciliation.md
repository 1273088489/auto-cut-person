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

### 2026-07-18 Control Plane 认证合同 follow-up

- 执行时间：`2026-07-18 19:11:40 CST`
- 工作树：`/tmp/auto-cut2.0-control-contract-fix`
- 分支：`fix/control-plane-contract-auth`
- 任务状态：修复实现与本地验证完成，等待用户审阅；未提交、未同步、未合并。
- 安全约束：仅使用合成合同与本地测试数据；未调用真实 API，未使用或读取真实密钥、真实 Provider 响应或真实用户数据。
- `agent_invocations`:
  - `api-platform-engineer`：唯一实现 owner；完整读取角色规范、NXT-001/002/003 任务与交接、Contracts/Control Plane 合同和 E2E tests，完成 v1 additive 合同修复与自动一致性回归。
  - `application-security-engineer`：只读复核 Bearer principal、401/403/404、防枚举和角色矩阵；要求并确认 task cancellation 保持 `owner/admin`，不可见资源返回相同公共 message/body 且无原因型 details，principal 必须由可信认证层验证后注入；最终复核无剩余 blocking。
- `scope_completed`:
  - 统一 `DEPENDENCY_UNAVAILABLE` 为 registry 已发布的 HTTP `503`，移除 export download 的错误 `409` 映射。
  - 将 sanitizer `public_error_codes` 补齐为与 error schema enum 和 error registry codes 精确相同的集合，不改变公开 error fields/details 脱敏 allowlist。
  - 所有 Bearer operation 显式声明 `401`；发布 `Forbidden` `403`、operation 级 subject type/role 矩阵和统一隐藏策略。
  - `createRevision`、`recordApproval`、`createExport` 的复合 `409` response 明确同时允许 `IDEMPOTENCY_CONFLICT` 与各自业务冲突码；其余强制 `Idempotency-Key` 写操作继续声明幂等冲突。
  - E2E contracts tests 新增 error schema/registry/sanitizer 精确集合一致性，以及 OpenAPI auth、error status、role/hiding 和 idempotency 语义回归。
- `files_changed`:
  - `components/contracts/README.md`
  - `components/contracts/openapi/v1/control-plane.openapi.yaml`
  - `components/contracts/security/v1/sanitizer-policy.json`
  - `components/e2e/test/contracts.test.js`
  - `docs/tasks/next-wave/NXT-001-contract-reconciliation.md`（本 follow-up 记录）
- `contracts_changed`:
  - Principal 只能来自 handler 执行前由可信认证 verifier 验证 Bearer token 后注入的不可变 subject/claims；body、query 和 `X-*` identity 字段必须忽略或拒绝。
  - Workspace 读操作允许 `owner/admin/member/viewer`，普通写操作允许 `owner/admin/member`，approval 和 task cancellation 仅允许 `owner/admin`；`worker` 仅保留给内部服务接口，不授权公开 Bearer operation。
  - 未认证返回 `401 AUTHENTICATION_REQUIRED`；已认证但 subject type/role 不足返回 `403 PERMISSION_DENIED`；无 membership、跨 workspace 引用和未知资源统一返回相同 `404 RESOURCE_NOT_FOUND` 公共 message/body，禁止原因型 details。
  - OpenAPI reusable responses 使用 `x-error-codes` 发布同一 HTTP status 下的稳定 machine-readable 语义，并由测试核对 registry status。
- `verification`:
  - `components/e2e`: `npm ci --offline --ignore-scripts`，使用 lockfile 和本地缓存恢复依赖，未访问网络，0 vulnerabilities。
  - `components/e2e`: `npm run test:contracts`，6/6 通过；新增两项一致性/auth 回归通过。
  - `components/e2e`: `npm test`，15 passed、0 failed、2 个既有环境 skip；skip 为 real Provider smoke 未显式启用和 Renderer pinned toolchain 不可用。
  - `components/control-plane`: `npm test`，8/8 通过，确认既有 workspace 授权、task transition 和 sanitizer 边界未回归。
  - AppSec 定向 sanitizer 回归：1/1 通过；20 个公开 error code 均保持稳定，合成 canary 被清洗且 raw details 被丢弃。
  - `node --check test/contracts.test.js`：通过。
  - `git diff --check`：通过。
- `known_risks`:
  - 本 follow-up 只修复 Contracts 与静态/本地合同回归，未实现或启动 Control Plane HTTP runtime；401/403/404 和可信 principal 注入仍需 NXT-003 API tests 证明实际行为。
  - `worker` 的内部 service interface 不属于公开 v1 Bearer surface，本次没有新增内部 endpoint；后续实现不得借 `worker` role 绕过公开角色矩阵。
  - 复合 `409` 共享同一 ErrorResponse schema，调用方必须依据稳定 `error.code` 区分幂等冲突和业务冲突，服务实现不得依赖 message 匹配。
  - 两个既有 E2E 环境 skip 未改变；本次未启用真实 Provider smoke，也未进行真实网络调用。
- `next_owner`:
  - 用户审阅并将本修复合并到 `main` 后，`backend-architect` 重新执行 NXT-003 Gate，按 role/hidden/error/idempotency 合同实现 HTTP runtime 和 API 回归。
  - `application-security-engineer` 在 NXT-003 复核 token verifier、immutable principal、跨 workspace 等形 404 和 public error sanitizer 的运行时证据。

### 2026-07-18 Control Plane 验证响应合同 follow-up

- 工作树：`/tmp/auto-cut2.0-control-validation-contract-fix`
- 分支：`fix/control-plane-validation-responses`
- 任务状态：additive 合同修复与本地验证完成，等待用户审阅；未提交、未同步、未合并。
- 安全约束：仅使用本地合同和合成测试数据；未调用真实 API，未使用或读取真实密钥、真实 Provider 响应或真实用户数据。
- `agent_invocations`：`api-platform-engineer` 作为唯一合同 owner，复核 NXT-003 HTTP runtime 可产生的验证错误与已发布 operation responses，确认 10 个 operation 缺少 `400 INVALID_REQUEST` 声明。
- `scope_completed`：为 `health`、`readiness`、`getPrincipal`、`listProjects`、`listRevisions`、`listTasks`、`cancelTask`、`recordApproval`、`createExport`、`getExportDownload` additive 补齐 reusable `BadRequest`；现有 5 个已声明 400 的写操作保持不变。
- `files_changed`：`components/contracts/openapi/v1/control-plane.openapi.yaml`、`components/contracts/README.md`、`components/e2e/test/contracts.test.js`、本任务文件。
- `contracts_changed`：Control Plane v1 的每个 operation 现在都显式声明 `400 INVALID_REQUEST`。Bearer operation 仍先认证，缺失或无效凭证保持 401；只有认证后的非法 path/header/query/body 输入返回 400。
- `verification`：`components/e2e npm ci --offline --ignore-scripts` 使用 lockfile 和本地缓存恢复 10 个依赖，0 vulnerabilities；`npm run test:contracts` 6/6 通过；`node --check test/contracts.test.js` 通过；`git diff --check` 通过。
- `known_risks`：本 follow-up 仅发布 additive error response，不修改请求/响应 Schema、错误注册表、sanitizer、角色矩阵或运行时实现；NXT-003 仍需用 API tests 证明各 operation 的实际 400 与 401 precedence。
- `next_owner`：用户审阅并将本 follow-up 合并至 `main` 后，`backend-architect` 将 NXT-003 快进到最新 main，重跑全部 Control Plane HTTP 与合同回归。

#### InternalError additive extension

- `scope_completed`：新增 reusable `InternalError` response，并为全部 Control Plane operation additive 声明 `500 INTERNAL_ERROR`，覆盖运行时未知异常的统一脱敏回退。
- `files_changed`：继续仅修改本 follow-up 的 `components/contracts/openapi/v1/control-plane.openapi.yaml`、`components/contracts/README.md`、`components/e2e/test/contracts.test.js` 和本任务文件。
- `contracts_changed`：所有 operation 的 500 response 统一引用 `InternalError`；错误 body 继续使用既有 `ErrorResponse`，未新增或修改 error code。
- `verification`：`components/e2e npm run test:contracts` 6/6 通过；`node --check test/contracts.test.js` 通过；OpenAPI 静态计数确认 15 个 operation 均声明 500；`git diff --check` 通过。
- `known_risks`：本扩展只发布 additive 500 response，不改变正常成功、400/401/403/404/409/503、角色或敏感数据语义。
