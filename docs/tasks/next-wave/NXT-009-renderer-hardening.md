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
