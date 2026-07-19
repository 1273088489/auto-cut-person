# NXT-006 Provider 传输、安全下载与私有写入

状态：`blocked_by_gate`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/provider-transport`
分支：`nxt/006-provider-transport`

## 执行指令

确认路径、分支和干净状态；确认 NXT-002 与 NXT-005 已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `ai-engineer`，辅助 `security-architect`、`application-security-engineer`、`video-streaming-engineer`、`backend-architect`。

读取 `/home/angel/AGENTS.md`、架构书、NXT-002/005 交接、Media Worker/Contracts/Gateway README、Provider fixtures、现有 local mocks 和 Infra 网络约定。

## 分工

- `ai-engineer`：唯一实现 owner，负责规范化 Gateway/Provider submit/status/result/cancel/verify_webhook 传输和 Provider 语义。
- `security-architect`：复核 DNS rebinding、redirect、RFC1918/link-local/metadata 和出口信任边界。
- `application-security-engineer`：复核输入限制、错误脱敏、签名和安全回归实现。
- `video-streaming-engineer`：复核 MIME、魔数、大小、ffprobe、完整解码和对象收据。
- `backend-architect`：复核 AbortSignal、deadline、对象存储 adapter 和持久化接缝。

## 范围

实现连接到内部 Gateway endpoint 的真实 HTTP transport；对 Agnes Video 保留 `task_id`/`video_id` 语义并实现 polling/webhook。下载器每次 DNS/连接/redirect 重新校验，限制时间、重定向、字节、MIME、魔数和媒体解码，成功后写入私有 S3-compatible store 并提交 receipt。Webhook 具原始 body 验签、时间窗口、nonce 和唯一事件。

允许修改：`components/media-worker/**`、脱敏 transport fixtures、必要的 Worker README 和本任务文件。

禁止：真实 API/key、直接让 Web 调 Provider、绕过 Gateway、修改共享状态 enum、修改宿主 Docker daemon、把未验证 Provider URL 暴露给浏览器。

## 验收

- 本地 mock Gateway 覆盖 submit/status/result/cancel、超时、TLS/HTTP 错误、webhook replay 和错误分类。
- SSRF、DNS rebinding、redirect 换址、私网/metadata、空体/超限/错误 MIME/伪媒体和 AbortSignal 测试全部失败闭环。
- Provider completed 只有在私有写入、receipt 和 metadata 验证后才成为内部 succeeded。
- 任何 synthetic canary 不出现在 normalized error、日志或 receipt。
- `npm test`、网络安全回归、媒体 probe、Node 语法和 `git diff --check` 通过；不声称真实 Provider smoke。

## 交接与 Git

先等待用户审阅；认可后才提交并按 `RUNBOOK.md` 合并，明确 NXT-007 Gateway endpoint 的运行时输入合同。

## 执行记录与交接

由任务智能体追加，保留以上指令。

### 2026-07-19 NXT-006 执行记录

#### 前置核对与分工

- 执行时间：`2026-07-19 12:26:43 CST`。
- `pwd` 为 `/home/angel/projects/auto-cut2.0-next-worktrees/provider-transport`，分支为 `nxt/006-provider-transport`；开始实施前工作树无意外修改。
- 依赖 Gate 已合并至 `main`：NXT-001 `c94bf48`、NXT-002 `2128f8b`、NXT-005 `7107661`；当前分支开始时与 `main@7107661` 对齐。
- 已读取 `/home/angel/AGENTS.md`、`docs/architecture.md`、`docs/next-wave-architecture.md`、NXT-002/005 交接、Media Worker/Contracts/New API Gateway/Infra README、Provider fixtures、现有 local mocks、NXT-007 Gateway endpoint 交接和相关源码/测试。
- `ai-engineer` 为唯一实现 owner；`security-architect`、`application-security-engineer`、`video-streaming-engineer`、`backend-architect` 均按任务书执行只读专项复核和最终 closure。
- 全程只使用合成 fixture、保留域和本地工具；未调用真实 Provider/Gateway API，未读取或使用真实密钥，未把 Provider URL 暴露给 Web。

#### 实施摘要

- 新增 NXT-007 Worker-facing `GatewayHttpTransport`：固定版本化 Video submit/status/result/cancel 路径、Bearer 和 `Idempotency-Key`、请求/响应大小限制、deadline/AbortSignal、禁重定向及脱敏错误分类。NXT-007 当前未发布 cancel 路由，Worker 对缺失路由 fail closed，README 已明确运行时输入合同。
- 新增安全下载器：只接受无凭据 HTTPS；每次 DNS、连接和 redirect 重新校验并 pin 已验证地址；mixed DNS fail closed；拒绝 loopback、RFC1918、link-local/metadata、CGNAT、documentation、benchmark、multicast、reserved IPv4/IPv6；限制 redirect、Content-Length、实际字节、总时限、idle 时限并完整传播 AbortSignal。
- 新增 MIME/魔数和 `FfmpegMediaValidator`：ffprobe 验证视频流、尺寸、容器和声明 MIME，一致后由 FFmpeg `-xerror` 完整解码。生产默认 `requireMediaValidation: true`；只有 deterministic fixture 可显式关闭。
- 新增 S3-compatible 私有写入 adapter：确定性对象 key/asset ID、private ACL、SHA-256、严格脱敏 metadata 和 durable receipt。对象存储与 PostgreSQL 不能原子提交，重试覆盖同一私有对象；无 receipt 的 orphan 不构成成功并由生命周期清理。
- 新增前向 migration `002_webhook_replay_constraints.sql`：Webhook provider/event、provider/nonce 唯一约束，以及 receipt metadata。原始 body HMAC 后再检查时间窗口、nonce 和事件字段；nonce 在完整验证后占用且内存 adapter 有界，生产去重由 PostgreSQL 事务保证。
- Durable completion 在同一 fenced 事务内要求 private verified receipt、对象 key/hash 匹配，以及 Video `ffprobe+decode` metadata；Provider `completed` 不能绕过下载、验证、私有写入和 receipt 门禁成为内部 `succeeded`。

#### 指定智能体实际结论

- `ai-engineer`：完成全部实现与回归，保持 Agnes `task_id`/`video_id` 语义，修复 submit/status/result/cancel AbortSignal 传递并发布运行时输入合同。
- `security-architect`：最终 closure 通过；确认共享公网地址策略关闭 IPv4/IPv6 special-use 漏网，逐跳 DNS/IP pin/redirect 复检、Gateway 禁 redirect 和 Bearer 不跨源均满足信任边界。
- `application-security-engineer`：最终 closure 通过；确认 Gateway/Webhook 输入有界、raw body 签名/时间/nonce、错误 allowlist/sanitizer 及 canary 负向路径无剩余阻断。
- `video-streaming-engineer`：最终 closure 通过；确认 Content-Length 与实际字节一致、MIME/魔数/ffprobe 容器匹配、FFmpeg `-xerror` 完整解码、默认媒体门禁和 receipt metadata 均闭环。
- `backend-architect`：最终 closure 通过；确认 pre-abort 无外部副作用、cancel/deadline signal、S3 job/receipt 接缝、deterministic recovery，以及 fenced durable completion 事务闭环。非阻断遗留为 mid-flight DB receipt lookup 尚不能取消底层 PostgreSQL 查询。

#### 验证结果

- `npm ci --ignore-scripts`：按 lockfile 恢复 14 个依赖，`0 vulnerabilities`；未修改 lockfile。
- `npm test`：`57/57` 通过、`0` skip，覆盖 Gateway submit/status/result/cancel、HTTP/错误脱敏、请求/响应限制、DNS rebinding、逐跳 redirect、reserved/metadata 地址、空体/超限/截断 Content-Length/MIME/伪媒体、Webhook stale/replay、pre-abort 无副作用、S3 private receipt 和 canary metadata 拒绝。
- `npm run check`：全部 `src/*.js`、`test/*.js` Node 语法通过。
- 媒体 probe：使用本机已安装且固定的 Renderer FFmpeg/ffprobe 工具链，对 `/tmp` 合成 `64x64` H.264 MP4 执行实际 ffprobe、MIME/container 校验和 `-xerror` 完整解码，通过；结果为 `64x64`、`h264`、`0.2s`。
- synthetic canary/私钥模式扫描：`components/media-worker` 无命中；normalized error/receipt 回归无 canary。
- `git diff --check`：通过；最终变更仅为 `components/media-worker/**` 和本执行记录。
- PostgreSQL/Redis `npm run test:integration` 未运行：当前用户无 `/var/run/docker.sock` 权限，无法启动任务要求的 fresh disposable 服务；未修改宿主 Docker daemon，也未把 NXT-005 的既有结果冒充为本次验证。

#### RUNBOOK 字段摘要

- `agent_invocations`：`ai-engineer` 唯一实施；`security-architect`、`application-security-engineer`、`video-streaming-engineer`、`backend-architect` 完成专项初审、阻断修复复核和最终 closure，最终均通过。
- `scope_completed`：完成内部 Gateway HTTP transport、Agnes Video 双 ID polling/result/cancel 接缝、严格 Webhook、逐跳 SSRF 安全下载、媒体 probe/完整解码、S3 private write 和 durable receipt/metadata 成功门禁。
- `files_changed`：`components/media-worker/README.md`、`package.json`、`migrations/002_webhook_replay_constraints.sql`、`src/{agnes-video-provider,durable-store,index,stores,transports,worker}.js`、`test/{durable.integration,provider,reliability,transport}.test.js`，以及本任务执行记录。
- `contracts_changed`：未修改共享 `components/contracts/**` 或状态 enum；新增 Worker-local NXT-007 runtime input contract 和前向 Worker migration。cancel endpoint 是需 NXT-007 后续发布的明确扩展。
- `verification`：依赖恢复通过；Worker `57/57`、Node syntax、实际合成媒体 probe/full decode、canary/secret 模式扫描和 `git diff --check` 通过；Docker-backed integration 因 socket 权限未执行。
- `known_risks`：NXT-007 尚未发布 cancel endpoint；对象写入与 PostgreSQL receipt 非原子但以确定性 key/asset 重试且 DB receipt 为唯一完成事实；mid-flight receipt DB 查询不能取消底层查询；容器内 ffmpeg/ffprobe 和 S3/PostgreSQL/Redis 真实组合留给 NXT-012 stack recovery 验证。
- `next_owner`：先等待用户审阅；明确认可后由当前任务 owner 按 `docs/tasks/next-wave/RUNBOOK.md` 提交、同步 `main`、重跑门禁并合并。NXT-007 owner 补齐 cancel endpoint；NXT-012 owner 组合 Gateway token/origin、FFmpeg/ffprobe、S3 bucket-scoped client、PostgreSQL/Redis 并运行真实本地恢复验证。

当前未提交、未同步、未合并，等待用户审阅。

### 2026-07-19 integration 补跑记录

- 用户授权当前会话访问 Docker socket；未提供 sudo 密码，未修改 Docker daemon 配置。
- 使用 fresh disposable 容器：`autocut-nxt006-provider-pg`（`postgres:16.4-alpine3.20`，host `37915`）和 `autocut-nxt006-provider-redis`（`redis:7.4-alpine`，host `37916`），仅使用合成凭证/数据；测试后已删除两个容器。
- `TEST_DATABASE_URL=postgres://worker:synthetic-worker-password@127.0.0.1:37915/worker TEST_REDIS_HOST=127.0.0.1 TEST_REDIS_PORT=37916 TEST_POSTGRES_CONTAINER=autocut-nxt006-provider-pg TEST_REDIS_CONTAINER=autocut-nxt006-provider-redis npm run test:integration`：`5/5` 通过、`0` 失败、`0` skip，耗时约 `7.5s`。
- 本次实际覆盖 PostgreSQL/Redis 重启恢复、NXT-006 migration 002、Webhook inbox 唯一性、Redis signal rebuild、lease/fence、Provider handoff、receipt metadata/视频 probe 门禁、DurableMediaRuntime 恢复和 migration checksum/missing/rollback 回归。
- 首次 fresh run 暴露并修复了三处真实接缝：PostgreSQL `jsonb` metadata key 顺序导致 receipt 幂等比较误判；内存对象 adapter 未回传 probe metadata；migration fixture 未携带新增 002 文件。修复后重新 fresh 重建并通过 `5/5`。
- 补跑后的窄回归：`npm test` `57/57`、`npm run check` 通过，`git diff --check` 通过。当前仍未提交、未同步、未合并，等待用户审阅。
