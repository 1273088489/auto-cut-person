# TASK-006 Web App

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/web-app

请先读取：
- /home/angel/AGENTS.md
- docs/platforms/web.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- components/web-app/README.md
- components/contracts/README.md

当前任务：
只负责 components/web-app。
由 frontend-developer 主责，ux-architect 负责工作流，short-video-editing-coach 负责商家内容语义，accessibility-auditor 负责键盘、焦点、字幕和对比度。
实现模板导向的商家工作流：项目创建、素材上传入口、脚本/分镜审核、候选选择、渲染进度、预览和导出历史。
只调用 control-plane 的内部 API；不能暴露 New API 或任何 Provider key。
必须实现 loading、empty、error、unauthorized 状态，并遵循现有 Web 平台指南。
先使用 mock API，不调用真实模型，不扩展专业 NLE 时间线。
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

验收重点：核心流程可用键盘完成，移动和桌面视口无明显重叠，所有异步状态可见。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。

### 2026-07-18 TASK-006 执行记录

#### scope_completed

- 已由 `frontend-developer` 主责实现，并由 `ux-architect`、
  `short-video-editing-coach`、`accessibility-auditor` 按矩阵职责审查和交接。
- 在 `components/web-app` 建立 React + TypeScript 商家工作台，覆盖项目创建、
  素材上传入口、脚本/分镜审核、候选选择、渲染进度、9:16 预览检查和导出历史。
- 数据访问统一经过前端 `ControlPlaneApi` 边界及确定性 mock adapter；未调用真实
  API、模型或媒体服务，未加入 Provider 字段、真实端点或密钥。
- 显式实现 workspace loading、empty、error、unauthorized，以及上传、保存、
  候选确认、渲染、导出等异步忙碌/成功/失败反馈。
- 完成桌面侧栏和移动抽屉布局、键盘步骤导航、焦点移动/返回、Escape 关闭、
  原生 radio/checkbox 语义、字幕安全区、reduced-motion、forced-colors 和移动
  导出表格横向滚动语义。
- 增加 Vitest/Testing Library 回归测试及 Playwright 桌面/移动、键盘、无溢出、
  9:16 比例和 axe WCAG 自动检查；本地截图已人工复核且测试产物未纳入 Git。

#### files_changed

- 应用与样式：`components/web-app/src/App.tsx`、`src/styles.css`、`src/main.tsx`、
  `src/vite-env.d.ts`、`index.html`。
- mock 边界：`components/web-app/src/api/types.ts`、
  `src/api/mockControlPlane.ts`。
- 测试：`components/web-app/src/App.test.tsx`、`src/test/setup.ts`、
  `e2e/workflow.spec.ts`、`playwright.config.ts`。
- 工具链：`components/web-app/package.json`、`package-lock.json`、
  `vite.config.ts`、`eslint.config.js`、`tsconfig.json`、`tsconfig.app.json`、
  `tsconfig.node.json`、`.gitignore`。
- 文档：`components/web-app/README.md`、`docs/tasks/TASK-006-web-app.md`（仅追加本记录）。

#### contracts_added_or_changed

- 未修改 `components/contracts` 或任何共享/对外合同。
- 新增的 `ControlPlaneApi`/领域类型是 `components/web-app` 内部临时前端合同，
  用于隔离 mock 与 UI；正式 control-plane 项目/素材/审核/导出 HTTP 合同发布后，
  只替换 adapter 和字段映射，不允许浏览器直连 `/v1/generations`。

#### verification_commands_and_results

- `npm install --package-lock-only --offline --no-audit --no-fund`：通过，锁文件与
  已验证版本范围一致。
- `npm run lint`：通过，0 errors / 0 warnings。
- `npm test`：通过，1 个测试文件、6/6 用例通过；覆盖 loading、empty、error、
  unauthorized、项目创建、候选选择和导出权限状态。
- `npm run build`：通过；Vite 生产构建完成，JS 约 228.50 kB（gzip 72.04 kB）。
- `env LD_LIBRARY_PATH=/tmp/playwright-libs/root/usr/lib/x86_64-linux-gnu npm run test:e2e`：
  通过，desktop/mobile 共 4/4 用例通过；七步骤无文档级横向溢出，候选可键盘
  操作，预览为 9:16，桌面和移动关键页 axe 自动检测均为 0 violations。
- `git diff --check`：通过。
- 组件源码敏感词扫描：未发现 API key、Provider key、Bearer token、Agnes/New API
  地址或密钥；唯一 HTTP 地址是 Playwright 本地 `127.0.0.1` 测试服务器。

#### known_risks

- control-plane 尚无稳定的浏览器 HTTP 项目合同；当前功能验证的是 mock 工作流，
  后续接入可能需要 adapter 字段映射，但不得改为浏览器直连 Provider。
- 上传、播放、下载和渲染均为前端 mock；预览是可操作的演示画面，不代表真实
  媒体链路、字幕文件、对象存储签名 URL 或 FFmpeg 输出已通过。
- 已完成源码人工审查、键盘 Playwright 和 axe 自动检查，但当前 WSL 未执行真实
  NVDA/JAWS/VoiceOver、语音控制及 400% 缩放的人工辅助技术会话。
- 本机 Playwright Chromium 缺少系统级 `libnspr4`/`libnss3`/`libasound2`；本次
  从 Ubuntu 包仅解压到 `/tmp` 后验证通过。CI/新环境应安装 Playwright 官方系统依赖。

#### next_owner

- `api-platform-engineer` / `backend-architect`：发布稳定的 control-plane Web HTTP
  合同和 redacted fixtures。
- 随后由 `frontend-developer` 替换 mock adapter；`test-automation-engineer`
  在 TASK-008 中接入跨组件 E2E，并由 `accessibility-auditor` 在真实屏幕阅读器环境复审。
