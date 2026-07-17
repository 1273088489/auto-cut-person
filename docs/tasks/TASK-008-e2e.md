# TASK-008 End-to-End Verification

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/e2e

请先读取：
- /home/angel/AGENTS.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- components/e2e/README.md
- components/contracts/README.md

当前任务：
只负责 components/e2e。
由 test-automation-engineer 主责，api-tester、model-qa-specialist、test-results-analyzer 和 security-architect 分工负责 API、模型 fixtures、结果分析和安全回归。
建立不依赖真实 Provider 的契约测试、Provider replay fixtures、任务状态恢复测试、Renderer 媒体检查和 Web 核心流程 E2E。
真实 Provider smoke test 必须显式 opt-in、可关闭、限额并且不记录 key 或完整媒体响应。
所有失败都要给出可定位的组件、输入 fixture、期望状态和实际结果。
不要修改其他组件，不要写入真实 API key。

完成后报告：
- 修改文件
- 合同变化
- 验证命令和结果
- 未解决风险
- 下一步负责人
- 将以上完整报告追加到本文件末尾的“执行记录与交接”章节，不要删除或覆盖原始指令。
- 验证通过后在对应任务分支创建一个清晰的 Git commit。
```

验收重点：能证明成功、失败、重试、取消、超时和重复事件行为，而不是只测成功路径。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。
