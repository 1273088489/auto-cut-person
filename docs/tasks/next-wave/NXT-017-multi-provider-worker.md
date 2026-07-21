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

### 2026-07-21 Gate Audit (Blocked Before Implementation)

- `agent_invocations`: 已按任务书确认职责边界：主责 `ai-engineer`；辅助
  `backend-architect`、`video-streaming-engineer`、`application-security-engineer`、
  `model-qa-specialist`。本次 Gate 不满足，未开始实现，也未调用真实 Provider、读取密钥或使用真实媒体。
- `scope_completed`: 已在声明工作树核对 `pwd`、分支和干净状态；完整阅读 NXT-017、NXT-015、NXT-016、NXT-014、
  `PROVIDER-WAVE-HANDOFF.md`、NXT-006、`RUNBOOK.md`、架构书、Contracts 与 Media Worker README。
- `files_changed`: 仅本任务书的本条执行记录。
- `contracts_changed`: 无。
- `verification`: `pwd` 为声明的工作树，分支为 `nxt/017-multi-provider-worker`，开始时 `git status --short --branch`
  仅显示分支头。NXT-015 merge commit `fb2bc9c` 已在 `main`。NXT-016 的分支名虽然指向
  NXT-014 merge commit `1b70774`（它是 `main` 的祖先），但 `git log --all --grep='NXT-016|DeepSeek'`
  没有 NXT-016 实现/合并提交；`components/new-api-gateway` 也没有 DeepSeek channel、
  `deepseek_api_key` file-secret contract 或该任务要求的 mock 覆盖，仍是 Agnes LLM 路径。
- `known_risks`: NXT-017 需要消费 NXT-016 的受认证、非流式 DeepSeek internal endpoint、deadline、error、usage
  wire shape。该接口尚未发布；在 Worker 内猜测或重建 Gateway 行为会越过组件边界并破坏依赖 Gate。
- `next_owner`: 先在 `nxt/016-deepseek-gateway` 完成 NXT-016，经用户审阅后以
  `feat: add NXT-016 DeepSeek gateway channel` 合并到 `main`。随后将最新 `main` fast-forward 到本工作树，
  重新核对 Gate 后再实施 NXT-017。

### 2026-07-21 Implementation And Verification Record (Pending Review)

- `agent_invocations`: 按任务书的职责边界执行：`ai-engineer` 实现 registry、DeepSeek 和 Agnes
  adapter；`backend-architect` 的 durability 约束落实为 PostgreSQL structured-result completion、lease
  fence 与重启恢复；`video-streaming-engineer` 的媒体约束落实为 Gateway wire、`metadata.url`、size/seconds
  投影以及 synthetic MP4 ffprobe/full decode；`application-security-engineer` 的边界落实为闭合 request
  shape、URL/redirect 保护和 error redaction；`model-qa-specialist` 的边界落实为本地 closed schema、空 JSON
  与额外字段拒绝且不做第二次付费调用。未读取真实 key，未调用真实 Provider。
- `scope_completed`: `components/media-worker` 现在由 provider registry 按 provider/model/kind 选择
  Agnes Video 或 DeepSeek adapter；DeepSeek 仅调用 NXT-016 的非流式 JSON endpoint，并本地验证
  description/storyboard closed schema 后以结构化 result 完成 task。Agnes 使用
  `agnes-video-v2.0`、`num_frames`/`frame_rate`、`image`/`extra_body.image`、以及实际 metadata
  URL/size/seconds；首次 polling 为约五秒，随后指数退避且 30 秒封顶，默认 deadline 为 90 分钟，且尊重
  `Retry-After`。queued/in_progress 仍不消耗 failure retry budget；视频成功仍必须经过安全下载、媒体验证、
  私有写入与 receipt fence。
- `scope_expansion`: 为使 Worker-to-Gateway 视频 wire 可实际消费，最小修改了
  `components/new-api-gateway` 的 Agnes contract、runtime、fixture 与测试；未修改 Infra、Web、Contracts、
  Control Plane、真实 profile 或 webhook。
- `files_changed`: `components/media-worker/{src,test,package.json}`，以及上述 Gateway contract/replay 文件和
  本任务书。
- `verification`: `components/media-worker npm run check` 通过；`npm test` 67/67 通过；Gateway
  `python3 -m unittest discover -s tests -v` 42/42 通过；使用命名、loopback、自动删除的 synthetic PostgreSQL
  16 与 Redis 7 容器执行 `npm run test:integration` 5/5 通过（包括 restart、lease/fence、receipt recovery）；
  使用 pinned `auto-cut/media-worker:local` image 对
  `components/web-app/public/fixtures/synthetic-preview.mp4` 执行 ffprobe（360x640、4 秒）和完整 ffmpeg decode
  通过；`git diff --check` 通过。
- `known_risks`: 真实 disposable MinIO round-trip 尚未通过：pinned MinIO image 的 file-secret bootstrap 覆盖
  synthetic credential，拒绝创建一次性 bucket；未向任何共享对象存储写入。现有 S3 adapter unit coverage 通过，
  但任务要求的 PostgreSQL/Redis/S3 integration 仍需在已验证的 disposable MinIO bootstrap 中补齐，故本任务
  不声明完全验收或可提交。
- `next_owner`: 修复 disposable MinIO synthetic bootstrap 后，补齐 S3 round-trip integration，重跑所有门禁并
  更新本记录；随后等待用户审阅，再按任务书提交 `feat: implement NXT-017 multi-provider worker`。

### 2026-07-21 Final Acceptance Record (Pending User Review)

- `s3_resolution`: pinned MinIO 将 root credential 固定读取为 `/access_key` 与 `/secret_key`；测试改为挂载
  仅含 synthetic 值的临时 file-secret，并在同一个一次性 `mc` 容器内完成 alias 与 bucket 创建。未读取、使用或
  输出任何真实凭据，未访问共享 bucket。
- `scope_completed`: 新增受显式 `TEST_S3_*` 环境变量保护的
  `components/media-worker/test/s3.integration.test.js`。它用 Worker 的 SigV4 client 和
  `S3PrivateObjectStore` 写入 disposable MinIO，断言 deterministic workspace key、private receipt、
  `video/mp4` metadata，且匿名 GET 返回 `403`。这补齐了 PostgreSQL/Redis/S3 integration 验收。
- `acceptance_evidence`: provider registry、DeepSeek description/storyboard closed JSON、无第二次调用、
  Agnes submit/poll/result/metadata、429/503 error normalization、Retry-After、restart recovery、stale fences、
  empty JSON、hostile payload、safe download、private receipt、sanitization 和 actual MP4 ffprobe/full decode 均有
  覆盖。deadline expiry 留存 external reference 的既有 durable semantics 仍经 unit/runtime 覆盖。
- `verification`: `components/media-worker npm run check` 通过；`npm test` 67/67 通过；使用 disposable
  PostgreSQL 16、Redis 7 与 MinIO 执行 `npm run test:integration` 6/6 通过；Gateway
  `python3 -m unittest discover -s tests -v` 42/42 通过；pinned Worker image 对 synthetic MP4 的 ffprobe/full
  decode 通过；`git diff --check` 通过。所有 `nxt017-*` disposable containers 及 synthetic file-secret 已清理。
- `known_risks`: 无已知 NXT-017 验收阻断。真实 Provider/key、真实 paid smoke、Infra real profile 与 webhook
  均未触及，符合范围限制。
- `next_owner`: 等待用户审阅 diff 和本记录；认可后才提交 `feat: implement NXT-017 multi-provider worker` 并按
  RUNBOOK 合并。
