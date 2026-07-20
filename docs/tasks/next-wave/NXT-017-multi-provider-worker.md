# NXT-017 Worker 多 Provider 与 Agnes 轮询

状态：`blocked_by_nxt015_nxt016`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/multi-provider-worker`
分支：`nxt/017-multi-provider-worker`

## 执行入口与智能体

确认 NXT-015、016 已合并。主责 `ai-engineer`；辅助 `backend-architect` 复核 runtime/lease，`video-streaming-engineer` 复核 Agnes 媒体结果，`application-security-engineer` 复核脱敏和下载边界，`model-qa-specialist` 复核结构化输出质量门禁。

## 范围

- 建立 provider registry/factory，按 provider、model、kind/capability 选择 adapter；production composition 不直接实例化唯一 Agnes provider。
- 实现 DeepSeek 描述优化与分镜 operation，通过 NXT-016 endpoint 调用，验证 closed schema 后提交 normalized result；不自动进行第二次付费修复调用。
- 修正 Agnes wire contract：`agnes-video-v2.0`、`num_frames/frame_rate`、`image`、`extra_body.image`、`metadata.url` 和实际 size/seconds。
- Agnes polling 首次约 5 秒，随后退避并在 30 秒封顶，尊重 `Retry-After`；queued/in_progress 不消耗错误尝试。deadline 可配置，真实 smoke 使用 90 分钟。
- deadline 结束保留 external reference 和可续查状态，不自动创建新 Provider 任务。
- 保持安全下载、ffprobe/full decode、私有写入和 receipt 成功门禁。

允许修改：`components/media-worker/**`、脱敏 fixtures 和本任务书。禁止 Infra、Web、真实 key/API 和 Webhook 实现。

## 验收与交接

- provider registry、DeepSeek 两种 operation、Agnes 创建/轮询/结果、重启续查、429/503、空 JSON、恶意 payload、媒体回存和错误脱敏全覆盖。
- unit/check、PostgreSQL/Redis/S3 integration、实际 synthetic MP4 probe 和 `git diff --check` 通过。
- 用户审阅后提交 `feat: implement NXT-017 multi-provider worker` 并合并。

## 执行记录与交接

由任务智能体追加。
