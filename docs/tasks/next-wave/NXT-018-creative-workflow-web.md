# NXT-018 项目、描述优化与分镜 Web 流程

状态：`blocked_by_nxt017`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/creative-workflow-web`
分支：`nxt/018-creative-workflow-web`

## 执行入口与智能体

确认 NXT-017 已合并。主责 `frontend-developer`；辅助 `ux-architect` 复核工作流，`accessibility-auditor` 复核 WCAG/键盘/状态播报，`api-platform-engineer` 复核 DTO 消费，`short-video-editing-coach` 复核分镜与候选语义。

## 范围

- 项目表单增加行业分类与创作目的两级选择、自定义输入、项目描述、受众和主推信息；保存后刷新仍完整恢复。
- 项目页提供编辑与“AI 优化描述”；展示原文和建议稿，用户确认后才 PATCH，取消不修改项目。
- 上传成功后进入脚本与分镜；生成按钮创建真实 Control Plane task，不再发送 `input: {}`。
- 轮询并显示 queued/in_progress/failed/expired；成功 refresh 后显示四段可编辑分镜和三个方向。
- 保存修改产生新 revision；候选选择保持服务端真相。错误、离线、401 和 retry 不伪造成功状态。
- Web 只使用 Control Plane 合同，不出现 DeepSeek/Agnes URL、key 或 wire payload。

允许修改：`components/web-app/**` 和本任务书。禁止共享合同、Control Plane、Provider 和真实 API。

## 验收与交接

- 组件测试覆盖自定义类型、刷新恢复、优化预览/应用/取消、生成轮询、失败与原错误保留、revision 刷新。
- Playwright desktop/Pixel 7 覆盖创建项目至选择候选；无 hard sleep、无横向溢出、axe 0、键盘可用。
- lint、test、build、synthetic browser tests 和 `git diff --check` 通过。
- 用户审阅后提交 `feat: implement NXT-018 creative workflow UI` 并合并。

## 执行记录与交接

由任务智能体追加。

### 2026-07-21 实施记录（等待用户审阅）

- `gate`: 已核对工作树为声明路径、分支为 `nxt/018-creative-workflow-web`，实施前工作树干净。NXT-015 `07497d5` 和 NXT-017 `c039957` 都是 `main` 的祖先。
- `agent_invocations`: 主责 `frontend-developer` 完成实现；`ux-architect` 复核创建、优化、分镜和候选流程；`accessibility-auditor` 复核键盘和状态播报；`api-platform-engineer` 复核已发布 DTO；`short-video-editing-coach` 复核四镜与三方向的服务端语义。辅助复核均为只读，未调用真实 API 或处理凭据。
- `scope_completed`: 项目表单现在收集行业分类、创作目的、自定义值、项目描述、受众与主推信息，并通过项目 brief 在刷新后恢复。项目页可编辑完整 brief 和描述、请求 AI 描述建议、对照原文与建议稿；取消只隐藏建议，确认才发送 fenced 项目更新。上传成功会自动进入脚本与分镜。描述和分镜生成改为 capabilities 驱动的专用 Control Plane 端点，不再发送 `input: {}`，并展示 `queued`、`in_progress`、`failed`、`expired` 的真实任务状态。分镜/方向和候选选择在服务端刷新后同步，未把合同允许的文本收窄为固定中文枚举。离线/同步状态另有移动端可访问的 live region。
- `files_changed`: `components/web-app/{README.md,e2e/workflow.spec.ts,playwright.config.ts}`、`components/web-app/src/{App,App.test}.tsx`、`components/web-app/src/api/{types,httpControlPlane,httpControlPlane.test,mockControlPlane}.ts`、本任务书。
- `contracts_changed`: 无。Web 只消费 Control Plane `/v1` 合同、签名上传和下载地址；未出现 Provider URL、key、模型 wire payload 或凭据。项目更新优先使用 OpenAPI 声明的 `PATCH`；仅当当前 Control Plane runtime 明确返回 `404/405` 时回退到其已验证的 `PUT` 路由，兼容路径已有 adapter 测试。
- `verification`: 在 `components/web-app` 执行 `npm ci --offline --ignore-scripts`（仅本地缓存，0 vulnerabilities）；`npm run lint` 通过；`npm test` 36/36 通过；`npm run build` 通过；经授权手动启动的 loopback Vite server 上执行 `npx playwright test --reporter=list`，6/6 通过（desktop/Pixel 7；既有流程、媒体、axe、键盘、无横向溢出、空项目创建、分镜生成和候选选择）；`git diff --check` 通过。浏览器测试使用 synthetic runtime、Control Plane 路由与本地 synthetic 媒体，不访问真实服务；测试 server 已停止。
- `known_risks`: 已发布 OpenAPI 与当前 Control Plane runtime 的项目更新 method 不一致仍应由合同/Control Plane owner 统一；Web 已以 `PATCH` 优先、`404/405` 的 `PUT` 回退兼容两端，因此没有 NXT-018 Web 范围验收阻断。用户审阅前不提交、不合并。
