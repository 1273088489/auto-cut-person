# TASK-005 Renderer

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/renderer

请先读取：
- /home/angel/AGENTS.md
- docs/platforms/web.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- components/renderer/README.md
- components/contracts/README.md

当前任务：
只负责 components/renderer。
由 video-streaming-engineer 主责，short-video-editing-coach 定义商家短视频模板语义，voice-ai-integration-engineer 定义字幕/音频对齐要求，ai-engineer 复核生成素材元数据。
建立版本化 render manifest，并实现或设计 FFmpeg 渲染流程：9:16、1:1、16:9，图片/视频片段、字幕、配音、音乐、转场、缩略图和输出元数据检查。
Renderer 不直接调用 Provider；输入必须是内部 asset_id 或已持久化文件。
先使用本地 fixture，不使用真实 API key 或用户媒体。
不要修改其他组件。

完成后报告：
- 修改文件
- 合同变化
- 验证命令和结果
- 未解决风险
- 下一步负责人
- 将以上完整报告追加到本文件末尾的“执行记录与交接”章节，不要删除或覆盖原始指令。
- 验证通过后在对应任务分支创建一个清晰的 Git commit。
```

验收重点：输出通过 ffprobe，时长、分辨率、帧率、音频轨道和可播放性与 manifest 一致。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。

### 2026-07-18 TASK-005 执行记录

- 执行门禁：工作目录确认为 `/home/angel/projects/auto-cut2.0-worktrees/renderer`，分支确认为 `task/renderer`，开始时工作树干净。已调用 `/home/angel/.codex/agents` 下的 `video-streaming-engineer`（主责）、`short-video-editing-coach`、`voice-ai-integration-engineer` 和 `ai-engineer`。仓库相对路径 `docs/platforms/web.md` 不存在，已读取工作区级 `/home/angel/docs/platforms/web.md`；任务列出的其余前置文档均已读取。
- 修改文件：仅修改 `components/renderer`，新增 `package.json`、`package-lock.json`、组件 `.gitignore`、Render Manifest v1 schema、三画幅 manifest fixtures、fixture 生成/验证脚本、manifest/asset/FFmpeg/ASS/CLI 实现和测试，并扩充 `components/renderer/README.md`。除本执行记录外未修改其他组件或共享 `components/contracts`。
- 实现结果：建立 `schemaVersion: 1.0` 的严格 render manifest；采用整数毫秒和 `[startMs, endMs)` 绝对时间线；支持 9:16、1:1、16:9、图片/视频、cover/contain、cut/crossfade、烧录 ASS 字幕、配音、音乐、显式立体声求和、限幅/响度归一、缩略图、MP4 输出和元数据收据。输入只接受内部 `assetId`，资产目录强制 `persisted: true`、受控本地根、相对文件、realpath 防越界和禁 URL；渲染前以实际 probe 校验 MIME、媒体类型、时长和 trim 边界。全程未调用 Provider、真实 API、真实密钥或用户媒体。
- 合同变化：新增 Renderer-local Render Manifest v1、Asset Catalog v1 和 Output Metadata v1，未改变共享 Contracts。输出及缩略图元数据使用 `pending_registration`，包含建议内部 asset ID、持久化路径、MIME、字节数、SHA-256 及实际 probe 字段；source receipt 区分 declared MIME 与 actual format/codec。
- 验证命令与结果：`npm test` 通过（5/5）；`npm run verify:fixtures` 通过，三输出均为 4.000 秒、30/1 fps、单 H.264 High/yuv420p 视频轨和单 AAC LC/48 kHz/stereo 音频轨，分辨率分别为 360x640、480x480、640x360，完整 FFmpeg 解码、缩略图、源素材 probe/trim、MP4 容器和响度检查均通过，集成响度均为 -16.0 LUFS；重复渲染哈希一致；`npm audit --omit=dev` 为 0 vulnerabilities；`git diff --check` 通过；人工查看三个缩略图，画幅、字幕安全区和图像内容正常。敏感字段扫描仅命中 schema URI 与拒绝 Provider URL/伪 key 的负向测试。
- 未解决风险：npm Linux 平台包捆绑的是 FFmpeg 4.1/2018，本地 fixture 已通过兼容滤镜验证，但生产前应替换为受维护的固定 FFmpeg 镜像/二进制并增加 filter capability preflight；当前 SHA-256 会将整个媒体读入内存，长视频应改为流式哈希；同一环境已验证字节级确定性，但不保证跨 FFmpeg 版本一致；烧录字幕已人工查看，尚无像素级自动可见性断言。
- 下一步负责人：`media-worker`/`control-plane` 负责人对接 `pending_registration` 输出收据并完成内部资产登记；`components/e2e` 负责人扩展跨组件导出与字幕像素回归。Renderer 的生产 FFmpeg 固定版本与流式哈希仍由 `video-streaming-engineer` 跟进。

### 2026-07-18 FFmpeg 工具链风险闭环

- 风险处理：已移除 2018 年 FFmpeg/独立 ffprobe npm 二进制依赖，改为同一 BtbN 时间戳归档中的配套 FFmpeg/ffprobe `n8.1.2-22-g94138f6973-20260717`。固定清单位于 `components/renderer/toolchain/linux-x64.json`，记录精确 release URL、125611124 字节归档大小、归档 SHA-256、两个二进制 SHA-256、许可证大小/SHA-256 和 GPL-3.0-or-later 标识。工具链安装到已忽略的 `.tools/`，本次未使用或要求 sudo。
- 安装与供应链门禁：新增 `npm run toolchain:install`。安装器只允许 HTTPS、限制下载大小/超时/输出，先验证归档大小与 SHA-256，只提取固定成员，再验证 ffmpeg、ffprobe 和 LICENSE 的类型、大小/哈希与执行权限后原子安装。重复安装会重新校验现有文件。
- 运行时能力门禁：每次 fixture 生成、render 和独立 output validation 都强制预检。ffmpeg/ffprobe 必须为同一完整 release、同一 libavformat 62+、FFmpeg 8.1+，并具有 GPL/libass/libx264 构建标志、Renderer 全部滤镜（含 subtitles、xfade、loudnorm、ebur128）及 libx264/AAC 编码器；固定二进制每次预检重新计算 SHA-256。无 PATH fallback。外部覆盖必须成对提供绝对路径、完整 release 和两份 SHA-256，并通过相同门禁；缺失/部分哈希、版本错配、能力缺失、伪造 pinned policy 均拒绝。
- 元数据变化：render metadata 的 `toolchain` 现在记录实际 release、FFmpeg/libavformat 版本、能力集合、来源、policy ID、`hashesMatched` 和两个实际二进制 SHA-256，便于复现和审计。未修改共享 `components/contracts`。
- 修改文件：更新 Renderer `.gitignore`、README、package/lock、fixture 验证、公共导出、渲染/工具解析；新增固定工具链清单、安装/验证脚本和工具链回归测试。除本记录外未修改其他组件。
- 验证结果：`npm run toolchain:install` 首次安装和幂等复验通过；`npm run verify:toolchain` 识别 release `n8.1.2-22-g94138f6973-20260717`、FFmpeg `8.1.2`、libavformat `62.12.102`，固定哈希与全部能力通过；`npm test` 9/9 通过，覆盖旧版本、缺滤镜/编码器/构建标志、版本/libavformat 错配、部分覆盖、相对路径、伪造 policy 和二进制哈希错误；`npm run verify:fixtures` 三画幅再次通过，均为 4.000 秒、30 fps、H.264/yuv420p、AAC/48 kHz/stereo、-16 LUFS，并通过完整解码、缩略图和 hash-verified pinned provenance 检查；`npm audit --omit=dev` 为 0 vulnerabilities；`git diff --check` 通过。
- 剩余约束：固定归档约 120 MiB，解包后约 277 MiB；当前策略只支持 glibc Linux x64（含 Ubuntu/WSL2），不支持 Alpine/musl 或其他平台；BtbN/x264 GPL 工具链的生产分发必须保留许可证并由发布负责人完成 GPL 源码提供义务与法律审阅。后续升级必须新增经审查的固定 policy、更新全部哈希并重跑本任务全部验证，不允许使用 `latest` URL。
