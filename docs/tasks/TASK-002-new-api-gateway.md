# TASK-002 New API Gateway

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/new-api-gateway

请先读取：
- /home/angel/AGENTS.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- docs/decisions/ADR-001-new-api-gateway.md
- components/new-api-gateway/README.md
- components/contracts/README.md

当前任务：
只负责 components/new-api-gateway。
由 backend-architect 主责，api-platform-engineer、ai-engineer、security-architect 和 secrets-credential-hygiene-engineer 分工复核。
基于 New API 的已发布版本设计本地隔离部署；验证 Agnes LLM 和 Agnes Image 的兼容/自定义渠道；设计 Agnes Video 的任务适配边界：POST /v1/videos、保存 task_id/video_id、轮询 /agnesapi?video_id=、状态和结果 URL 映射。
优先复用 New API，不要复制其源码到主应用；若必须改源码，只创建最小隔离补丁并保留 AGPLv3 说明。
只使用占位符或本地环境变量，不读取、打印或提交真实 API key。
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

验收重点：能用脱敏 fixtures 证明三类请求、错误和视频轮询映射，不要求真实付费调用。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。
