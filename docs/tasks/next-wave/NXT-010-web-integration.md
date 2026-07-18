# NXT-010 Web 真实运行时接入

状态：`blocked_by_gate`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/web-integration`
分支：`nxt/010-web-integration`

## 执行指令

确认路径、分支和干净状态；确认 NXT-004、NXT-006、NXT-007 已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `frontend-developer`，辅助 `ux-architect`、`accessibility-auditor`、`api-platform-engineer`。

必须读取 `/home/angel/AGENTS.md`、`/home/angel/docs/platforms/web.md`、架构书、NXT-003/004/006/007 交接、Web README、package/lockfile、Vite/Playwright 配置和既有 components。

## 分工

- `frontend-developer`：唯一实现 owner，负责 HTTP adapter、UI 状态和真实媒体控件。
- `ux-architect`：复核上传、进度、保存/同步、空/错/重试和网络恢复流。
- `accessibility-auditor`：实测键盘、焦点、读屏名称、字幕/控件、响应式和对比度。
- `api-platform-engineer`：只复核已发布 API 使用，不在 Web 中补造服务端语义。

## 范围

替换 `createMockControlPlane()` 为可配置 HTTP adapter；实现 signed upload、任务 polling/SSE、真实 `<video>` preview、signed export download、session/401、重试和 truthful save/sync state。Web 只调用 Control Plane，不持有 Provider、数据库、MinIO root 或 New API secret。

允许修改：`components/web-app/**`、必要的 Web e2e fixtures 和本任务文件。

禁止：修改 Control Plane API/合同、在浏览器侧绕过授权/approval、直接访问 Provider/MinIO 管理面、提交真实 endpoint/key、引入新 UI framework/router/state manager。

## 验收

- synthetic Control Plane 上新项目能签名上传、提交生成、看到真实状态、播放真实媒体并下载签名导出。
- loading/empty/error/unauthorized/offline/retry 状态可操作，旧 mock 不再是默认路径。
- desktop/mobile、键盘、焦点、字幕和 axe 测试通过；无 hard sleep。
- `npm run lint`、`npm test`、`npm run build`、目标 Playwright 和 `git diff --check` 通过。

## 交接与 Git

先等待用户审阅；认可后才提交并按 `RUNBOOK.md` 合并，列出服务端尚未提供的字段而不是在前端猜测。

## 执行记录与交接

由任务智能体追加，保留以上指令。
