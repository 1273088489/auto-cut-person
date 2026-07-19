# NXT-009 Renderer 生产可靠性加固

状态：`blocked_by_gate`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/renderer-hardening`
分支：`nxt/009-renderer-hardening`

## 执行指令

确认路径、分支和干净状态；确认 NXT-001 已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `video-streaming-engineer`，辅助 `backend-architect`、`test-automation-engineer`。

读取 `/home/angel/AGENTS.md`、平台指南（如涉及 Web）、架构书、NXT-001 交接、Renderer README/source/tests/toolchain policy。

## 分工

- `video-streaming-engineer`：唯一实现 owner，负责 FFmpeg 执行、媒体探测、资源上限和输出 receipt。
- `backend-architect`：复核 worker/container/cancel/receipt 接口，不改变 Control Plane 状态。
- `test-automation-engineer`：负责大文件、损坏输入、取消、清理和确定性回归。

## 范围

将全文件 hash 改为流式；使用严格 `-xerror` decode；增加 bounded concurrency、磁盘 quota、AbortSignal、临时文件清理、失败/取消不发布 partial output、job receipt、非 root renderer worker/container 和 SBOM/license evidence。保持三画幅、固定 FFmpeg/ffprobe 和既有 manifest 语义。

允许修改：`components/renderer/**`、本组件 Dockerfile/runtime config、必要测试和本任务文件。

禁止：Provider/API、Web、Control Plane、共享状态合同、真实用户媒体或升级 FFmpeg release。

## 验收

- 大文件内存使用有界；损坏媒体在完整解码阶段失败。
- 取消、超时、失败不留下可下载/可发布 partial output。
- 9:16、1:1、16:9 输出仍通过 ffprobe、完整解码、音频和 deterministic hash。
- 工具链 provenance、许可证和 SBOM 证据可重现；镜像非 root。
- `npm test`、`verify:toolchain`、`verify:fixtures`、镜像 health（环境允许时）和 `git diff --check` 通过。

## 交接与 Git

先等待用户审阅；认可后才提交并按 `RUNBOOK.md` 合并。

## 执行记录与交接

由任务智能体追加，保留以上指令。

### 2026-07-18 执行记录

- `gate_check`:
  - 工作目录确认为 `/home/angel/projects/auto-cut2.0-next-worktrees/renderer-hardening`，分支确认为 `nxt/009-renderer-hardening`，开始时工作树无意外修改。
  - `main@8d843ca` 包含 NXT-001 合同统一提交 `220b982` 及合并提交 `c94bf48`，且 `main` 为当前 HEAD 祖先；NXT-001 Gate 已满足。
- `agent_invocations`:
  - 主责 `video-streaming-engineer`：读取 `/home/angel/.codex/agents/video-streaming-engineer.toml` 和全部任务前置材料，作为唯一实现 owner 完成 FFmpeg 执行、媒体探测、资源上限、发布事务、receipt、容器和供应链加固。
  - 辅助 `backend-architect`：读取 `/home/angel/.codex/agents/backend-architect.toml`，全程只读复核 worker/container/cancel/receipt 边界；推动闭环 quota 原因覆盖、commit marker 顺序、rollback recovery 和轻量 health，最终确认无 remaining blocking。
  - 辅助 `test-automation-engineer`：读取 `/home/angel/.codex/agents/test-automation-engineer.toml`，全程只读设计并复核大文件、损坏输入、运行中取消、超时、quota、并发、清理、发布原子性、三画幅确定性和镜像证据；推动入口 deadline、慢环境观察上限和 SPDX 字段闭环。
  - 未调用真实 Provider/API，未读取、写入或使用真实密钥、用户媒体或生产数据。
- `scope_completed`:
  - 将源素材、输出、缩略图、工具链和许可证哈希统一为 64 KiB 分块的流式 SHA-256；256 MiB sparse-file 回归验证最大读取 chunk 有界。
  - 对每个唯一源素材的目标 stream 执行 FFmpeg `-xerror` 完整解码；render、缩略图、最终音视频完整解码和音频分析均继承同一 `AbortSignal` 与绝对 deadline。
  - 新增 Renderer-local `RendererWorker`、有界并发池、同输出路径互斥、aggregate disk reservation 和运行期 staging quota 监控；取消先发 `SIGTERM`，有界 grace 后使用 `SIGKILL`。
  - media、thumbnail、metadata 和 success receipt 全部在 attempt-unique staging 中生成。旧 receipt 最先撤下、rollback 最后恢复，新 receipt 最后发布；失败、取消、超时和 quota 不发布 partial。rollback 不完整时返回 `RENDER_PUBLICATION_ROLLBACK_FAILED` 并保留 recovery directory，避免静默删除旧产物备份。
  - 新增 Renderer-local job receipt：成功 receipt 记录 manifest/toolchain/source/output/hash/probe/decode/audio/publication 证据；失败 receipt 仅附在错误对象上，记录稳定 code/stage，不写 stderr、绝对路径或 Provider payload。既有 metadata 和 `pending_registration` 语义保持不变。
  - `renderFromFiles` 的 manifest/catalog 读取、路径解析、manifest/asset validation、media tool execution 和 publication 纳入同一入口取消/timeout 预算；CLI 将 SIGTERM/SIGINT 转为 AbortSignal。
  - 新增 pinned Node digest 的多阶段 Dockerfile，运行时固定 UID/GID `10001:10001`、exec-form Node PID1、`/work` writable volume、read-only-root 运行预期和轻量 release healthcheck。
  - 新增可重复的 Renderer direct-material SPDX 2.3 SBOM、third-party notice 和 GPL license size/SHA-256 校验；不伪称为完整 Debian/image OS package SBOM。
- `files_changed`:
  - Runtime/source：`components/renderer/src/{renderer,tools,manifest,cli,index,hash,resources}.js`。
  - Tests：`components/renderer/test/{manifest,tools,container,hash,publication,reliability,resources}.test.js`。
  - Tooling/docs：`components/renderer/scripts/{verify-fixtures,container-healthcheck,supply-chain}.js`、`components/renderer/{README.md,package.json,Dockerfile,.dockerignore}`。
  - Evidence：`components/renderer/supply-chain/renderer.spdx.json`、`components/renderer/supply-chain/THIRD_PARTY_NOTICES.md`。
- `contracts_changed`:
  - 未修改 `components/contracts/**`、Control Plane 状态或 Media Worker 合同；规范六态保持不变。
  - Renderer 现有 `render`/`renderFromFiles` 与 Manifest v1 保持兼容，仅增加可选 `signal`、`timeoutMs`、`reservationBytes` 和 Renderer-local worker API。
  - 新增本地 `.receipt.json` publication commit marker；调用参数或无法建立有效 manifest identity 的前置合同错误不承诺 attempt receipt，已在 Renderer README 明确 receipt scope。
- `verification`:
  - 初始当前工作树缺少已忽略的 `.tools`；从本机原 Renderer 工作树复制同一 policy ID 的固定工具链后，重新计算并验证全部哈希和能力，未访问 Provider 或使用凭证。
  - `components/renderer`: `npm test`，26/26 passed、0 failed、0 skipped。
  - `components/renderer`: `npm run verify:toolchain`，固定 release `n8.1.2-22-g94138f6973-20260717`、FFmpeg `8.1.2`、libavformat `62.12.102`、二进制 SHA-256、构建标志、滤镜和编码器全部通过。
  - `components/renderer`: `npm run verify:supply-chain`，SPDX/notice byte-for-byte 可重现，安装许可证 35147 bytes、SHA-256 `8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903` 通过。
  - `components/renderer`: `npm run verify:fixtures`，9:16、1:1、16:9 各重复渲染两次；分别为 360x640、480x480、640x360，均 4.000 秒、30 fps、H.264/yuv420p、AAC/48 kHz/stereo、-16.0 LUFS，严格完整解码、receipt 和 media/thumbnail deterministic hash 全部通过。
  - `components/e2e`: `node --test test/renderer-media.test.js`，1/1 passed、0 skipped。
  - `components/renderer`: `node scripts/container-healthcheck.js` 通过；26 项单测中的 Dockerfile/SBOM 静态合同验证通过。
  - 实际 `sudo -n docker build --tag auto-cut/renderer:nxt-009 components/renderer` 未执行完成：当前用户无 Docker socket 权限，受控提权路径返回 `sudo: a password is required`。未伪称镜像 build、inspect、read-only run 或 runtime health 通过。
  - 敏感字段扫描仅命中拒绝 `apiKey` 的负向测试；`git diff --check` 通过，变更范围仅 Renderer 组件和本任务记录。
- `known_risks`:
  - Docker daemon 权限可用后仍需执行实际 image build、确认 `Config.User=10001:10001`，并以 read-only root、writable `/work` 和 `/tmp` tmpfs 运行 healthcheck。
  - 当前 SBOM 是 Renderer direct-material evidence；NXT-012/发布 owner 必须生成并审阅完整 image/OS-package SBOM，并对每个目标平台重新确认 pinned base digest。
  - 固定 BtbN/x264 工具链为 GPL-3.0-or-later；镜像分发前仍需完成 GPL 源码提供义务和法律审阅。
  - `RENDER_PUBLICATION_ROLLBACK_FAILED` 会有意保留 recovery directory 供人工恢复，不能把该目录视为可下载或已提交产物。
- `next_owner`:
  - 当前先等待用户审阅；认可后才按 `docs/tasks/next-wave/RUNBOOK.md` 提交、同步最新 `main`、重跑门禁并合并。
  - NXT-012 stack/recovery owner 负责实际容器 build/read-only health、完整镜像 SBOM 和 Compose 集成；Worker/Control Plane owner 只消费已提交的 Renderer receipt，不得让 Renderer 直接推进共享任务状态。

### 2026-07-19 复核与修正记录

- `gate_check`:
  - 工作目录确认为 `/home/angel/projects/auto-cut2.0-next-worktrees/renderer-hardening`，分支确认为 `nxt/009-renderer-hardening`，开始时 `git status --short --branch` 无意外修改。
  - `main@a177e0b` 包含 NXT-001 合同统一提交 `220b982` 和合并提交 `c94bf48`；NXT-001 Gate 已满足。
  - 当前分支起点已包含 NXT-009 原实现 `704e6e3`、入口 deadline 稳定化 `539b590` 及其合并历史，因此本次按现行验收复核并仅修正发现的 Renderer-local 缺陷。
- `agent_invocations`:
  - 主责 `video-streaming-engineer`：读取 `/home/angel/.codex/agents/video-streaming-engineer.toml` 和任务前置材料，作为唯一实现 owner 复核 manifest identity 与 receipt 边界并确认最小修复准入条件。
  - 辅助 `backend-architect`：读取 `/home/angel/.codex/agents/backend-architect.toml`，只读复核 worker/container/cancel/receipt 与 Control Plane 边界；本地合成复现无效 manifest identity 被错误附加 receipt，未修改共享状态或合同。
  - 辅助 `test-automation-engineer`：读取 `/home/angel/.codex/agents/test-automation-engineer.toml`，只读复核大文件、损坏输入、取消、超时、quota、并发、清理、发布顺序、三画幅确定性和供应链证据。
  - 未涉及 Web，故无需读取 Web 平台指南；未调用真实 Provider/API，未读取或使用真实密钥、真实用户媒体或生产数据。
- `scope_completed`:
  - `createAttempt` 现在只在 `schemaVersion === "1.0"` 且 `renderId` 匹配 Manifest v1 的 `^[a-z0-9][a-z0-9_-]{2,63}$` 规则时建立 attempt identity。
  - 错误 schema version、空或非法 `renderId` 的前置 manifest 合同错误不再携带 job receipt；合法 identity 建立后的其他 manifest validation 失败仍携带 `manifest_validation` failure receipt，与 Renderer README 和既有交接语义一致。
  - 新增窄回归覆盖上述三类无效 identity，以及合法 identity/无效 manifest body 的 receipt 行为；未修改 Provider/API、Web、Control Plane、共享状态合同或 FFmpeg release。
- `files_changed`:
  - `components/renderer/src/renderer.js`
  - `components/renderer/test/manifest.test.js`
  - `docs/tasks/next-wave/NXT-009-renderer-hardening.md`（本记录）
- `contracts_changed`:
  - 无跨组件或 Manifest v1 schema 变更；仅让 Renderer-local attempt receipt 的创建严格遵守已发布的 identity scope。
- `verification`:
  - `components/renderer`: 初始 `npm test`，26/26 passed、0 failed、0 skipped；覆盖 256 MiB sparse 流式 hash、损坏输入完整解码、取消/超时/quota 清理、并发、发布回滚和 receipt 顺序。
  - `components/renderer`: `npm run verify:toolchain` 通过；固定 release `n8.1.2-22-g94138f6973-20260717`、FFmpeg `8.1.2`、libavformat `62.12.102`、二进制 SHA-256、构建标志、滤镜和编码器均匹配。
  - `components/renderer`: `npm run verify:supply-chain` 通过；SPDX/notice 可重现，GPL license 为 35147 bytes、SHA-256 `8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903`。
  - `components/renderer`: `npm run verify:fixtures` 通过；9:16、1:1、16:9 分别输出 360x640、480x480、640x360，均为 4 秒、30 fps、H.264/yuv420p、AAC/48 kHz/stereo、-16.0 LUFS，完整解码和重复 deterministic hash 通过。
  - `components/renderer`: `node scripts/container-healthcheck.js` 通过，报告固定 release healthy；本次未执行实际 Docker image build/read-only runtime health。
  - 修正后定向 `node --test --test-isolation=none test/manifest.test.js`，5/5 passed；全量 `npm test`，27/27 passed、0 failed、0 skipped。
  - `git diff --check` 通过；最终修改范围仅 Renderer 组件和本任务记录。
- `known_risks`:
  - 实际 Docker image build、`Config.User=10001:10001` inspect 和 read-only root runtime health 仍需 Docker daemon 权限可用时执行；本次不重复或扩大到 NXT-012 的容器集成范围。
  - `renderFromFiles` 的外层 deadline 与内层 worker deadline 在同一事件循环 tick 竞争时，理论上外层 TimeoutError 可能经 external signal 归类为 cancellation；现有入口 deadline 和 worker timeout 回归均通过，未观察到实际失败，后续若出现稳定复现应在 Renderer 范围内补定向回归。
- `next_owner`:
  - 当前等待用户审阅；未提交、未同步、未合并。用户明确认可后才按 `docs/tasks/next-wave/RUNBOOK.md` 执行 Git 流程。
