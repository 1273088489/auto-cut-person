# NXT-015 Control Plane 项目与生成事务

状态：`blocked_by_nxt014`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/project-generation`
分支：`nxt/015-project-generation`

## 执行入口与智能体

确认 NXT-014 已合并并 fast-forward。主责 `backend-architect`；辅助 `database-reliability-engineer` 复核前向迁移/恢复，`application-security-engineer` 复核 workspace 授权与输入，`api-platform-engineer` 复核合同一致性。

## 范围

- 新增前向 migration，持久化项目 brief；不得修改已部署迁移。内存与 PostgreSQL adapter 行为一致。
- 实现版本化项目更新，防止并发编辑覆盖 description/brief。
- 实现描述优化和分镜生成任务入口；Web 不传 Provider credential、wire model 或任意 system prompt。
- 描述建议只进入 task result，用户确认前不修改项目。
- 分镜任务成功时，在 fenced transaction 中校验结构化结果并创建新 revision，写入 scenes/candidates；失败或旧 lease 不产生 revision。
- 发布可恢复的任务/result/revision 投影、审计和幂等行为；重启后可继续读取。

允许修改：`components/control-plane/**`、必要的 Control Plane 消费测试和本任务书。共享合同变化停止并交回 NXT-014 owner。禁止 Provider HTTP、真实 key、Web 修改和跨 workspace 泄漏。

## 验收与交接

- memory/HTTP/PostgreSQL 测试覆盖 create/update、version conflict、权限、幂等、失败无副作用、旧 lease、重启恢复和并发完成。
- Provider 字段、prompt、credential、原始结果和临时 URL 不进入公开 DTO/审计。
- check、单测、fresh PostgreSQL integration、合同 consumer 与 `git diff --check` 通过。
- 用户审阅后提交 `feat: implement NXT-015 project generation transactions` 并合并。

## 执行记录与交接

由任务智能体追加。
