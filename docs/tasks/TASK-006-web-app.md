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
