# TASK-003 Control Plane

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/control-plane

请先读取：
- /home/angel/AGENTS.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- components/control-plane/README.md
- components/contracts/README.md

当前任务：
只负责 components/control-plane。
由 backend-architect 主责，database-optimizer、database-reliability-engineer 和 application-security-engineer 分工负责数据模型、恢复和授权审查。
实现或设计项目、素材、模板、任务、工作区、审计和用量引用的控制面边界；所有任务必须有 workspace scope、幂等键、超时、重试和状态引用。
控制面只能调用内部合同，不能直接调用 Agnes 或其他 Provider。
先建立最小可运行骨架和迁移/测试策略，不添加计费和公开多租户功能。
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

验收重点：未经授权的 workspace 无法读取项目、素材或任务；迁移可重复执行。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。
