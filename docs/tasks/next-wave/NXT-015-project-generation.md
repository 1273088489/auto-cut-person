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

### 2026-07-21 执行记录（部分完成，等待审阅）

- `agent_invocations`: 已读取并按主责 `backend-architect`、辅助
  `database-reliability-engineer`、`application-security-engineer`、
  `api-platform-engineer` 的职责边界复核；未调用真实 API，未读取或使用真实密钥。
- `scope_completed`: 核对工作树、分支和干净状态通过；NXT-014 提交 `c0d7c33`
  是 `main@1b70774` 的祖先，当前分支从 `main` fast-forward。已在内存 adapter
  增加项目 brief、项目更新版本 fencing、当前 revision fence 和三个生成任务入口；
  HTTP 增加相应的公开合同路由和 DTO 映射；PostgreSQL adapter 增加 brief/current-revision
  映射、fenced update 和 generation task 持久化；新增前向 `007_project_generation` migration
  及 guarded down migration。
- `files_changed`: `components/control-plane/src/index.js`、
  `components/control-plane/src/http.js`、`components/control-plane/src/postgres.js`、
  `components/control-plane/test/{control-plane,postgres.integration}.test.js`、`components/control-plane/migrations/007_project_generation.sql`、
  `components/control-plane/migrations/007_project_generation.down.sql`、本任务书。
- `contracts_changed`: 无。严格消费 NXT-014 已发布的 `/v1` 合同，未修改
  `components/contracts/**`。
- `verification`: 已在用户授权的非 sandbox loopback 环境运行 `npm run check`，通过；
  `npm test`，`26/26` 通过；使用本次启动、自动删除、仅含 synthetic credential 的 PostgreSQL 16
  容器运行 `TEST_DATABASE_URL=... npm run test:integration`，`4/4` 通过；`git diff --check` 通过。
  未调用 Provider，未读取真实 key；测试容器已停止并自动删除。
- `known_risks`: fenced lease success 中验证 storyboard 并创建 revision/scenes/candidates 的完整
  原子事务尚未实现，任务成功 effect 也尚未持久化；因此仍不满足 NXT-015 的并发完成、失败无副作用
  与 success-effect 验收，禁止提交或合并。
- `next_owner`: 在同一工作树完成 task success effect 的结构化验证、旧 lease 拒绝和
  revision/scenes/candidates 原子提交，补齐 memory/HTTP/PostgreSQL 并发与重启回归；全部
  required 门禁通过后才能请求用户审阅提交。

### 2026-07-21 Fenced Completion Follow-up

- 用户确认描述建议和分镜成功均应创建 revision；已实现 description/storyboard success effect
  的结构校验、当前 revision/fence 二次校验、task effect/audit 与 revision/project fence 同事务提交。
  描述建议只进入 revision manifest，不覆盖项目顶层 `description`。
- 内存 adapter 增加 generation lease claim/complete；PostgreSQL adapter 在同一事务中拒绝旧
  owner/token、过期 lease 与旧 revision fence。分镜 projection 固定写入四 scenes 和三 candidates。
- 新增 PostgreSQL integration 覆盖 fenced storyboard completion、effect 持久化、revision 数量和
  old lease 重复完成无副作用。`npm run check`、`npm test`（26/26）和 fresh PostgreSQL integration
  （5/5）通过；测试 PostgreSQL 容器使用 synthetic credential，已停止并自动删除。
- 剩余范围：candidate asset/receipt 成功 effect 尚未实现，因此本任务仍不提交或合并。

### 2026-07-21 Candidate Receipt Follow-up

- 新增 `008_candidate_receipts` 前向 migration 与 guarded down migration。candidate generation 成功时，
  candidate video asset、receipt、revision、project fence、public `candidate_asset` effect 与 audit 在同一
  fenced transaction 内提交；内部 candidate/receipt payload 不进入公开 DTO 或 task effect。
- memory adapter 同步实现 candidate receipt/asset 发布；旧 owner/token、过期 lease、过期 project fence
  均在产生任何新 revision 前被拒绝。
- PostgreSQL integration 扩展为 5/5，通过 candidate receipt、asset/effect、revision 与旧 lease 无副作用
  回归；`npm run check`、`npm test`（26/26）与 `git diff --check` 通过。测试容器只使用 synthetic credential，
  已停止并自动删除。

### 2026-07-21 Final Acceptance Record (Pending User Review)

- `agent_invocations`: `backend-architect` 实现领域、HTTP、migration 与事务；
  `database-reliability-engineer` 边界落实为前向 migration、guarded rollback、fresh PostgreSQL
  restart/concurrency evidence；`application-security-engineer` 边界落实为 workspace hiding、输入
  allowlists 和 public DTO/audit provider-field filtering；`api-platform-engineer` 边界落实为
  NXT-014 `/v1` contracts 的 consumer compatibility、If-Match、Idempotency-Key 与 capability projection。
- `scope_completed`: brief persistence、fenced project update、description/storyboard/candidate task
  creation、provider-neutral capability discovery、description/storyboard/candidate success effect、
  candidate asset/receipt、revision projection、workspace-scoped idempotency/audit 与 restart recovery。
  Description suggestion creates a revision but preserves user-editable project description.
- `files_changed`: `components/control-plane/src/{index,http,postgres}.js`；
  `components/control-plane/migrations/{007_project_generation,008_candidate_receipts}.{sql,down.sql}`；
  `components/control-plane/test/{control-plane,http,postgres.integration}.test.js`；本任务书。
- `contracts_changed`: 无。仅消费 NXT-014 已发布的合同；未修改 `components/contracts/**` 或 Web。
- `acceptance_evidence`: memory/HTTP/PostgreSQL 覆盖 create/update、version conflict、role/hiding、
  idempotency replay、unsupported capability、invalid success no-side-effect、old lease、concurrent
  double completion、restart effect/receipt/projection recovery。公开 DTO/effect 不含 credential、
  Provider raw response、temporary URL 或 object key。
- `verification`: `components/control-plane npm run check` 通过；`npm test` 28/28 通过；使用一次性
  PostgreSQL 16 synthetic container运行 fresh `npm run test:integration` 5/5 通过；
  `components/e2e npm run test:contracts` 7/7 通过；`git diff --check` 通过。依赖以
  `npm ci --offline --ignore-scripts` 从本地缓存恢复，未访问网络；测试容器已停止并自动删除。
- `known_risks`: 没有已知的 NXT-015 验收阻断。真实 Provider、真实 key、Web 和共享合同仍未触及。
- `next_owner`: 用户审阅本记录与 diff；明确认可后，才按任务书提交
  `feat: implement NXT-015 project generation transactions` 并按 RUNBOOK 合并。
