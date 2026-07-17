# TASK-007 Infrastructure

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/infra

请先读取：
- /home/angel/AGENTS.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- docs/decisions/ADR-001-new-api-gateway.md
- components/infra/README.md
- components/new-api-gateway/README.md

当前任务：
只负责 components/infra。
由 devops-automator 主责，infrastructure-maintainer、cloud-security-architect 和 secrets-credential-hygiene-engineer 分工负责服务编排、恢复、网络和凭证注入。
建立本地 Docker 编排方案：New API、控制面、Worker、PostgreSQL、Redis、S3-compatible object storage、健康检查、日志和数据卷。
所有凭证使用环境变量或 secret 文件模板；提交 .env.example 时只能包含变量名和说明。
默认只绑定本机开发地址，不开放公网，不修改生产设置。
不要修改其他组件，不要启动需要真实 Provider key 的服务。

完成后报告：
- 修改文件
- 合同变化
- 验证命令和结果
- 未解决风险
- 下一步负责人
- 将以上完整报告追加到本文件末尾的“执行记录与交接”章节，不要删除或覆盖原始指令。
- 验证通过后在对应任务分支创建一个清晰的 Git commit。
```

验收重点：空环境可以启动本地依赖，数据卷可备份恢复，秘密扫描不出现凭证值。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。
