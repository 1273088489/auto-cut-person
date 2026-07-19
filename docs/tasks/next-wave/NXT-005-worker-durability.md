# NXT-005 Worker 队列、租约与恢复

状态：`blocked_by_gate`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/worker-durability`
分支：`nxt/005-worker-durability`

## 执行指令

确认路径、分支和干净状态；确认 NXT-004 已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `backend-architect`，辅助 `database-reliability-engineer`、`ai-engineer`、`devops-automator`。

读取 `/home/angel/AGENTS.md`、架构书、NXT-001/004 交接、Media Worker README/源码/测试、Contracts 和 Infra Redis/PostgreSQL 约定。

## 分工

- `backend-architect`：唯一实现 owner，负责 Redis/PostgreSQL queue、inbox、lease、retry、DLQ、receipt 和 worker runtime。
- `database-reliability-engineer`：复核唯一性、fencing、重启、崩溃接管和恢复证明。
- `ai-engineer`：复核 Provider 状态机接缝、重试分类和幂等，不实现通用数据库层。
- `devops-automator`：复核非 root worker 镜像、readiness 和 shutdown。

## 范围

把现有内存 queue/job/inbox/object receipt 替换为 Redis + PostgreSQL durable adapter；实现 lease renew/expiry、退避、DLQ、duplicate event、crash recovery、graceful shutdown 和 worker health/readiness。所有结果以 PostgreSQL receipt 作为事实，不把 Redis ack 当业务成功。

允许修改：`components/media-worker/**`、本组件 Dockerfile/runtime config、本任务文件。

禁止：实现真实 Provider HTTP/download（NXT-006）、修改 Control Plane 表 schema、修改 Contracts、修改 Web/Infra、调用真实 Provider 或使用真实密钥。

## 验收

- 使用真实本地 Redis/PostgreSQL 重启测试验证队列、inbox、lease、DLQ、receipt 保留和接管。
- 过期 lease 的旧 fencing token 不能提交终态；重复消息只执行一次有效业务处理。
- retry/deadline/cancel/poison message 有明确可恢复或终态映射。
- worker 可启动、readiness 可反映依赖状态，SIGTERM 有界停止新任务并完成 ack/defer。
- `npm test`、integration recovery、Node 语法、镜像 health 和 `git diff --check` 通过。

## 交接与 Git

记录真实服务与内存测试的区别、未解决的下载安全风险和下一 owner。先等待用户审阅；认可后才提交并按 `RUNBOOK.md` 合并。

## 执行记录与交接

由任务智能体追加，保留以上指令。

### 2026-07-19 NXT-005 执行记录

#### 前置核对与分工

- `pwd` 核对为 `/home/angel/projects/auto-cut2.0-next-worktrees/worker-durability`，当前分支核对为 `nxt/005-worker-durability`；开始实施前工作树无意外修改。
- 依赖 Gate 已核对合并至 `main`：NXT-001 `c94bf48`、NXT-003 `635b99b`、NXT-004 `d444b14`。
- 已读取 `/home/angel/AGENTS.md`、架构书、NXT-001/NXT-004 交接、Media Worker README/源码/测试、Contracts，以及 Infra Redis/PostgreSQL 约定。
- `backend-architect` 作为唯一实现 owner；`database-reliability-engineer` 复核数据库唯一性、fencing、重启和崩溃接管；`ai-engineer` 复核 Provider 状态机、重试和幂等接缝；`devops-automator` 复核镜像、readiness 和 shutdown。

#### 实施摘要

- PostgreSQL 是内部 Provider execution、请求幂等、durable queue、webhook inbox、lease/fencing、DLQ 和 verified private-object receipt 的事实源；`worker_jobs` 不复制或冒充 Control Plane 产品任务事实。成功终态必须由已验证 receipt 驱动，Redis ack 不代表业务成功。
- Redis 仅保存可重建的 due-message sorted-set signal；启动从 PostgreSQL 重建信号，Redis 丢失或重建不会制造业务终态。
- 实现 queue lease claim/renew/expiry、单调 fencing token、退避重试、attempt 上限、poison-message DLQ、duplicate webhook event、原子 inbox+enqueue、原子 fenced mutation+ack，以及 receipt-backed result completion。普通 `get`、public projection、external-reference lookup 和 Control Plane observation 均为纯读；deadline expiry 只能由持有 live queue lease 的 handler 在同一事务中写入并 ack，旧 token 不能通过读取或过期触发终态。
- Provider submission 透传持久化的 `request_id`/`idempotency_key`，长调用续租 submission lease；Provider 接受后 reference attach 前崩溃或 retryable response loss 会保持 queued，由接管者用同一幂等键恢复。reference attach 与唯一 `provider.job` 消息在一个 PostgreSQL 事务内提交。
- durable runtime 只有一个 Provider 执行 owner：Control Plane loop 仅 submit 并通过 `MediaWorker.get` 观察，绝不调用 `worker.run`；只有 `DurableQueueRuntime` 在持有 queue lease 时执行 status/result。stop 或 Control Plane renew 失败会 abort observation，不提交无效产品终态。
- Control Plane 只接受显式 `capability: generation` 的可信 server-side service adapter，并在 claim 时传 `taskType: generation`；误返回 render/export 等类型时 fail closed。当前 NXT-004 generic repository 不能直接注入。默认 standalone 未包含 NXT-006 Provider/downloader 和可信 generation adapter，因此 `/readyz` 故意 fail closed。
- migration 使用 advisory lock、checksum ledger、missing-file/checksum 拒绝和单 migration 事务回滚；runtime/health 覆盖依赖探测、loop fail-closed、bounded HTTP drain、Redis connect/command/close、PostgreSQL pool close、active queue 先 defer 后等待，以及 SIGTERM 有界退出。
- 保留 deterministic in-memory adapter 供窄单测；真实恢复证明使用本地 disposable PostgreSQL/Redis。未调用真实 Provider API、未下载真实 URL、未使用真实密钥，所有凭证、事件、字节和 Provider 行为均为合成 fixture。

#### 验证结果

- `components/media-worker`: `npm run check`，通过。
- `components/media-worker`: `npm test`，`46/46` 通过，`0` skip。
- fresh disposable `postgres:16.4-alpine3.20` + `redis:7.4-alpine`：`npm run test:integration`，`5/5` 通过，`0` skip；使用固定 host port 和明确容器名，测试中真实重启 PostgreSQL/Redis。
- integration 覆盖 queue/inbox/receipt/DLQ 保留、Redis signal rebuild、lease takeover、stale queue/result/deadline fence、旧 token 不能终态、新 token 原子 expire+ack、Provider handoff crash/response ambiguity、adapter/service restart 后 durable resume、Control Plane generation claim/renew/complete/stale fence、实际 MediaWorker shutdown defer，以及 migration concurrent start/checksum/missing-file/failure rollback。
- 重复在已运行过 suite 的同一数据库复用容器会因残留 available queue rows 干扰按时间顺序的租约断言；这不是生产 queue 隔离机制，验证命令要求 fresh、明确命名、固定端口的 disposable 服务。最终报告数据来自清空并重建后的 fresh suite。
- `git diff --check`，通过。
- 当前 Media Worker 镜像重新构建通过；构建使用 lockfile `npm ci`，镜像以非 root `node` 用户运行，实测 uid `1000`。
- 镜像连接 disposable PostgreSQL/Redis：container health healthy，`/healthz` 返回 `200`；默认未注入 Provider/generation handler 时 `/readyz` 返回 `503`，依赖状态仍显示 PostgreSQL/Redis ready；这是预期 fail-closed 行为。
- SIGTERM smoke：约 `0.11s` 退出，exit code `0`，`OOMKilled=false`。

#### 三方复核结论

- `database-reliability-engineer`：closure 通过；确认 PostgreSQL 事实源、queue/inbox/DLQ/receipt 事务边界、stale fence、deadline 纯读与 fenced terminal、migration/restart 证据满足本任务要求。
- `ai-engineer`：closure 通过；确认单一 Provider execution owner、submission 幂等 handoff/response-loss takeover、closed event projection、状态 fail-closed 和结果 receipt 门禁满足本任务要求。
- `devops-automator`：closure 通过；确认非 root 镜像、默认 not-ready、runtime composability、loop fail-closed、bounded shutdown/defer、配置错误脱敏和 SIGTERM smoke 满足本任务要求。

#### 非阻断遗留与下一 Owner

- NXT-006 / `ai-engineer`：实现真实 Provider transport、真实 downloader，以及 connect-time DNS/private-range 校验、redirect 逐跳校验、大小上限、media signature/metadata probe；本任务只使用 fixture，不能作为真实下载安全证明。
- NXT-006 / Control Plane 与部署组合 owner：提供绑定可信 service principal、严格 honor `taskType: generation` 的 server-side scoped adapter；禁止直接注入当前 generic NXT-004 repository claim API。
- 低风险实现项：`MediaWorker.#withinDeadline` 的外部 AbortSignal 使用匿名 abort listener，完成路径未显式移除该匿名 listener；后续可用具名 listener 收敛长生命周期 signal 的 listener 保留。
- DevOps P2：standalone IPC startup message 当前固定携带 `ready: false`，即使未来通过 runtimeFactory 注入完整 runtime；未来 composition owner 应将 IPC ready 与实际 readiness 状态对齐。
- DB 后续：migration ledger 已校验文件 checksum/缺失和事务回滚，但尚未做完整 schema-shape drift 校验；数据库演进 owner 可增加列、约束和索引形状断言。
- 本任务修改范围为 `components/media-worker/**`、组件 Dockerfile/runtime config，以及本执行记录；未修改 Contracts、Control Plane、Web 或 Infra，未提交、未合并。下一步等待用户审阅；认可后再按 `docs/tasks/next-wave/RUNBOOK.md` 提交并合并。

#### RUNBOOK 字段摘要

- `agent_invocations`：主责 `backend-architect` 唯一实施；辅助 `database-reliability-engineer`、`ai-engineer`、`devops-automator` 分别完成数据库可靠性、Provider 状态机与 DevOps closure 复核，三方结论均通过。
- `scope_completed`：完成 Media Worker PostgreSQL/Redis durable adapter、queue/inbox/lease/fence/retry/DLQ/receipt/migration、单一 Provider execution owner、generation-scoped Control Plane port、runtime health/readiness 和 bounded shutdown；未实现真实 Provider HTTP/download。
- `files_changed`：`components/media-worker/**`（README、package/lockfile、Dockerfile、migration、source、unit/integration tests）及本任务执行记录；未修改其他组件。
- `contracts_changed`：无；未修改 `components/contracts/**`，未修改 Control Plane schema/API、Web 或 Infra。
- `verification`：`npm run check` 通过；`npm test` 为 `46/46`；fresh PostgreSQL 16.4 + Redis 7.4 integration 为 `5/5`；`git diff --check`、当前镜像构建、非 root uid 1000、`/healthz` 200、默认 `/readyz` 503 fail-closed、SIGTERM 约 0.11s exit 0 且非 OOM 均通过。
- `known_risks`：NXT-006 尚需真实 Provider transport/downloader、DNS/redirect/media probe 和可信 generation-scoped adapter；另有 AbortSignal 匿名 listener 低风险、IPC `ready:false` P2、migration schema-shape strengthening 后续项；integration 必须使用 fresh disposable 服务以免残留 queue rows 干扰测试租约顺序。
- `next_owner`：用户审阅认可后由 NXT-005 主责按 RUNBOOK 提交/合并；随后由 NXT-006 `ai-engineer` 与 Control Plane/部署组合 owner 完成真实 transport、下载安全和可信 generation adapter，数据库演进 owner后续加强 schema-shape drift 校验。
