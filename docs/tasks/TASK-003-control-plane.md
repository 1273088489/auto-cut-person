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

### 2026-07-18 backend-architect

- scope_completed：建立 control-plane 最小可运行骨架，覆盖 workspace、project、asset、template、task、audit record 和 usage reference 边界；所有资源读取通过 workspace membership 授权；任务包含 workspace scope、幂等键、超时、重试计数/上限和标准化状态引用；仅提供内部合同，不包含 Agnes/Provider 调用或真实密钥。
- files_changed：`components/control-plane/package.json`、`components/control-plane/src/index.js`、`components/control-plane/src/contracts.js`、`components/control-plane/migrations/001_control_plane.sql`、`components/control-plane/test/control-plane.test.js`、`components/control-plane/README.md`；本任务文档仅追加本执行记录。
- contracts_added_or_changed：新增 provider-neutral `ControlPlane` 方法边界和 `TASK_STATES`/状态转换合同；迁移新增各控制面表、workspace/idempotency 唯一约束和 workspace 查询索引。未修改 `components/contracts`。
- verification_commands_and_results：在 `/home/angel/projects/auto-cut2.0-worktrees/control-plane/components/control-plane` 执行 `npm test`，4 个测试全部通过（授权隔离、幂等键冲突、重试上限、审计/用量 workspace 隔离）。迁移使用 `CREATE TABLE IF NOT EXISTS`、`CREATE INDEX IF NOT EXISTS`，可重复执行设计已静态核验；未连接真实 PostgreSQL 或 Provider。
- known_risks：当前实现为无依赖内存适配器，尚未接入 PostgreSQL/Redis/HTTP；SQL 无法单独约束跨 workspace 的 project/template 外键一致性，生产适配器需在事务层补充；成员撤销、分页和任务租约不在本任务范围。
- next_owner：`database-optimizer`/`database-reliability-engineer` 审查索引、事务、备份恢复和迁移执行器；`application-security-engineer` 审查授权、审计完整性和输入边界；后续由 `backend-architect` 接入 PostgreSQL 适配器。

### 2026-07-18 implementation hardening and specialist reviews

- scope_completed：根据三个辅助智能体的只读审查收紧 control-plane 骨架：任务状态转换仅允许 workspace owner/admin；可选 project/template ID 对空白值严格校验；迁移补充 `(workspace_id, id)` 复合唯一约束、跨 workspace 复合外键、幂等键非空检查、`retry_count <= max_retries` 检查及关联查询索引。四个指定智能体均已调用：`backend-architect` 主责实现，`database-optimizer`、`database-reliability-engineer`、`application-security-engineer` 完成审查。
- files_changed：`components/control-plane/src/index.js`、`components/control-plane/test/control-plane.test.js`、`components/control-plane/migrations/001_control_plane.sql`、`components/control-plane/README.md`、`docs/tasks/TASK-003-control-plane.md`；未修改其他组件。
- contracts_added_or_changed：内部 `ControlPlane` 合同新增管理员状态变更门禁；任务/资源仍只暴露 provider-neutral 状态与引用，不包含 Agnes/Provider 调用或密钥。
- verification_commands_and_results：在 `/home/angel/projects/auto-cut2.0-worktrees/control-plane/components/control-plane` 执行 `npm test`，5/5 通过；执行 `node --check src/index.js && node --check src/contracts.js` 通过；`git diff --check` 通过；迁移静态检查通过（8 张表、8 个索引均为 `IF NOT EXISTS`，无非幂等 `ALTER TABLE`）；`psql` 不在环境中，未执行真实 PostgreSQL 双次迁移。越权、Provider/密钥扫描由 AppSec 完成，未发现真实调用或密钥。
- known_risks：认证 principal 仍由上层注入，不能把请求体 actor 当作身份；尚未接入 PostgreSQL/Redis/HTTP、事务迁移执行器、RLS、任务 deadline/租约和并发幂等存储；审计 detail/input 仍需生产边界做 schema、长度限制与脱敏；成员管理仍缺少 owner 转移/撤销策略；跨 workspace 资源对已知 ID 返回授权错误、未知 ID 返回 null 的侧信道需由 HTTP 层统一响应。
- next_owner：`backend-architect` 接入已验证认证主体和内部 worker capability，并实现 PostgreSQL 事务适配器；`database-reliability-engineer` 负责迁移版本/回滚、租约超时与恢复演练；`database-optimizer` 复核真实查询计划和 RLS 索引；`application-security-engineer` 补充伪造 actor、owner 降级和敏感审计字段回归测试。
