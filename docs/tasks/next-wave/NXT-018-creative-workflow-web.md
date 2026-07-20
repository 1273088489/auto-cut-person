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
