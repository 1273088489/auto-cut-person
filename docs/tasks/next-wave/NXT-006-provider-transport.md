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
