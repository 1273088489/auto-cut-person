# TASK-004 Media Worker

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/media-worker

请先读取：
- /home/angel/AGENTS.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- components/media-worker/README.md
- components/contracts/README.md

当前任务：
只负责 components/media-worker。
由 ai-engineer 主责，voice-ai-integration-engineer 负责音频/字幕接口，video-streaming-engineer 负责媒体 URL 和持久化，backend-architect 负责队列边界。
实现 Provider submit/status/result/cancel/verify_webhook 抽象；实现轮询、webhook 去重、指数退避、超时、幂等和失败分类。
对 Agnes Video 使用 video_id 查询并把结果下载到私有对象存储；对临时 URL 不能依赖长期有效性。
使用脱敏 Provider fixtures 和本地 mock，不调用真实模型。
不要修改其他组件，不要写入真实 API key。

完成后报告：
- 修改文件
- 合同变化
- 验证命令和结果
- 未解决风险
- 下一步负责人
- 将以上完整报告追加到本文件末尾的“执行记录与交接”章节，不要删除或覆盖原始指令。
- 验证通过后在对应任务分支创建一个清晰的 Git commit。
```

验收重点：重复 webhook、轮询超时、Provider 失败和下载失败都能得到可恢复或终态结果。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。

### 2026-07-18 TASK-004 media-worker implementation

- scope_completed：已按指定分工调用 `ai-engineer` 主责，以及 `voice-ai-integration-engineer`、`video-streaming-engineer`、`backend-architect` 辅助审查。实现 provider-neutral `submit/status/result/cancel/verifyWebhook` 五方法边界、Agnes Video adapter、按 `video_id` 的状态/结果查询、raw-body HMAC webhook 验签与持久去重模型、绝对 deadline、指数退避与 jitter、workspace 级幂等、版本 CAS 终态保护、queue lease/renew/ack/defer/DLQ、失败分类、结果 claim、临时 URL 下载后私有对象持久化及 job-scoped receipt 恢复。Provider `completed` 仅在输出验证和私有写入成功后变为内部 `succeeded`；全部 transport、下载和对象存储均为脱敏 fixture/local mock，未调用真实 API，未使用真实密钥。
- files_changed：`components/media-worker/package.json`、`components/media-worker/README.md`、`components/media-worker/src/agnes-video-provider.js`、`src/backoff.js`、`src/errors.js`、`src/index.js`、`src/local-mocks.js`、`src/provider.js`、`src/stores.js`、`src/worker.js`、`components/media-worker/fixtures/agnes/*.json`、`components/media-worker/test/provider.test.js`、`test/reliability.test.js`；本任务文档仅追加本执行记录。
- contracts_added_or_changed：未修改 `components/contracts` 或其他组件的公开合同。新增 media-worker 内部 Provider、queue、job store、webhook inbox、private object store/receipt 接口；状态保持 `queued/in_progress/succeeded/failed/cancelled/expired`，错误映射沿用 v1 标准错误码。v1 共享合同尚无 ASR/TTS kind/result，本任务未擅自扩展或将语音任务伪装为 LLM。
- verification_commands_and_results：在 `components/media-worker` 执行 `npm test`，21 tests passed、0 failed，覆盖 Agnes `video_id`、raw webhook 验签、重复 webhook、轮询绝对超时、Provider/下载失败、退避重试、DLQ、过期 lease token、并发终态 CAS、workspace 幂等、临时 URL 私有持久化、空体/超限/MIME 校验、异步 receipt、receipt 恢复及结果 claim 崩溃接管；对全部 `src/*.js`、`test/*.js` 执行 `node --check` 通过；`git diff --check` 通过；真实网络调用/密钥模式扫描无命中；`git diff -- components/contracts` 为空。最终由四个指定角色完成复核，主责和队列/媒体专项门禁均明确可提交。
- known_risks：当前 queue/job/inbox/object store 是确定性内存参考适配器，不跨进程持久；生产 PostgreSQL/Redis/S3-compatible adapter 必须实现 README 记录的唯一约束、事务、lease fencing、DLQ 和 committed receipt 语义。真实 HTTP downloader 仍需在每次 DNS 连接和 redirect 后校验 remote address、流式执行 byte limit、实际响应 AbortSignal，并做媒体魔数/ffprobe 元数据与可解码性验证。共享 v1 尚不能表达 ASR transcript 时间戳/说话人/置信度或 TTS 音频字段，因此当前仅 Agnes Video 端到端可用。
- next_owner：`backend-architect`/`database-reliability-engineer` 负责 durable queue、事务 inbox 和任务恢复 adapter；`video-streaming-engineer` 负责真实安全 downloader、对象存储 receipt 与媒体 probe；`api-platform-engineer` 先版本化 ASR/TTS 共享合同，再由 `voice-ai-integration-engineer` 实现语音/字幕 adapter 和 fixtures；`test-automation-engineer` 在 TASK-008 纳入跨组件 queue recovery/provider replay 验证。
