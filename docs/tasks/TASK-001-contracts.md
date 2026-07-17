# TASK-001 Contracts

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/contracts

请先读取：
- /home/angel/AGENTS.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- components/contracts/README.md

当前任务：
只负责 components/contracts。
由 api-platform-engineer 主责，software-architect 和 ai-engineer 做边界与结构化输出复核。
建立版本化的 OpenAPI、任务状态、事件信封、Provider 能力声明、错误码和脱敏 fixtures。
先定义 Agnes LLM、Agnes Image、Agnes Video 的统一内部请求/响应模型；不要调用真实 API。
不要修改其他组件，不要写入真实 API key，不要引入未记录的产品范围。

完成后报告：
- 修改文件
- 合同变化
- 验证命令和结果
- 未解决风险
- 下一步负责人
- 将以上完整报告追加到本文件末尾的“执行记录与交接”章节，不要删除或覆盖原始指令。
- 验证通过后在对应任务分支创建一个清晰的 Git commit。
```

验收重点：其他组件可以只依赖合同，不需要读取 Provider 私有响应格式。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。
