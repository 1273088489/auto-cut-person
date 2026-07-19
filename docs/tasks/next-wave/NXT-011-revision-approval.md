# NXT-011 Revision、审核与导出服务端门禁

状态：`blocked_by_gate`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/revision-approval`
分支：`nxt/011-revision-approval`

## 执行指令

确认路径、分支和干净状态；确认 NXT-004、NXT-010 已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `backend-architect`，辅助 `frontend-developer`、`short-video-editing-coach`、`application-security-engineer`、`accessibility-auditor`。

读取 `/home/angel/AGENTS.md`、架构书、NXT-001/004/010 交接、Control Plane/Web README、OpenAPI、现有 candidate/render/approval/export 类型和测试。

## 分工

- `backend-architect`：唯一 owner，定义并实现 revision、render、approval、export 的服务端不变量和事务门禁。
- `frontend-developer`：只接入已发布 API 并补 UI 状态，不在客户端决定授权/审核真相。
- `short-video-editing-coach`：复核候选、分镜、模板和导出语义，避免技术状态误作创作语义。
- `application-security-engineer`：复核 tenant、审批主体、重放和越权。
- `accessibility-auditor`：复核审核控件的键盘/读屏状态。

## 范围

每次候选/分镜/模板变化创建新 revision，并使旧 render/export/approval 失效；approval 持久化且精确指向 revision + render；`createExport` 服务端拒绝未批准或过期 render；提供状态迁移、审计、重复请求和并发测试。前端只呈现服务端结果。

允许修改：Control Plane revision/approval/export 实现与测试、Web 对应调用/状态测试、必要的已发布合同变更（须由 `api-platform-engineer` 审阅）和本任务文件。

禁止：浏览器本地 approval 作为唯一门禁、复用旧 render、绕过 workspace authorization、真实媒体/Provider、修改基础设施。

## 验收

- 候选或 revision 变化后旧 render 不可用于预览/导出。
- 无服务端 approval、approval 主体不匹配、render 版本不匹配、重复/过期审批均被拒绝。
- 并发 revision、approval、export 请求具幂等和审计证据。
- Web 真实 UI 显示保存、待审、拒绝、重试和导出失败状态；可访问性回归通过。
- Control Plane/Web 最窄测试、API 合同验证和 `git diff --check` 通过。

## 交接与 Git

先等待用户审阅；认可后才提交并按 `RUNBOOK.md` 合并。

## 执行记录与交接

由任务智能体追加，保留以上指令。

### 2026-07-19 21:21 CST

- `preflight`：工作目录为 `/home/angel/projects/auto-cut2.0-next-worktrees/revision-approval`，分支为 `nxt/011-revision-approval`；初始工作树干净；当前 `HEAD` 与 `main` 均为 `c14323e merge: NXT-010 web integration`，依赖 Gate 已满足。
- `agent_invocations`：主责 `backend-architect`；辅助 `frontend-developer`、`short-video-editing-coach`、`application-security-engineer`、`accessibility-auditor`；合同变更由 `api-platform-engineer` 审阅。
- `scope_completed`：新 revision 在事务内使旧 render、approval、export 及媒体 projection 失效；approval 持久化审批主体和 `approved`/`rejected`/`revoked` 决策，并精确绑定 revision 与 render；HTTP approval 仅接受用户主体；export 服务端校验当前 revision、render 版本、approval 状态和 approver 权限；补齐幂等、并发与审计覆盖。Web 改为显式提交审批，不再在导出时隐式审批，并呈现待审、通过、拒绝、撤销、同步失败、导出失败及过期导出重建状态；候选/分镜 no-op 不创建 revision，连续 revision 正确更新 `If-Match`。
- `files_changed`：`components/control-plane/{migrations,src,test,README.md}`、`components/web-app/{src,e2e}`、`components/contracts/{README.md,openapi/v1/control-plane.openapi.yaml,schemas/v1/control-plane.schema.json,fixtures/v1/approval-rejected.json}`、`components/e2e/test/contracts.test.js`，以及本任务文件。未修改基础设施。
- `contracts_changed`：approval decision schema 扩展为 `approved`、`rejected`、`revoked`；OpenAPI 和 JSON Schema 同步更新，并新增 synthetic rejected-approval fixture 与合同校验。
- `verification`：`components/control-plane: npm run check` 通过；`components/control-plane: npm test` 20/20 通过；`components/web-app: npm run lint`、`npm run build` 通过；`components/web-app: npm test` 18/18 通过；`components/e2e: npm run test:contracts` 6/6 通过；Web Playwright 4/4 通过，覆盖 desktop/mobile workflow 与 axe；`git diff --check` 通过。
- `known_risks`：PostgreSQL integration 未运行，因为环境未提供 `TEST_DATABASE_URL`，且 Docker socket 无访问权限；相关 integration 用例已更新，但需在具备隔离测试数据库的环境补跑。未调用真实 API/Provider，未使用真实密钥或真实媒体。
- `git_handoff`：当前仅保留预期未提交修改，未提交、未合并。等待用户审阅；认可后再按 `RUNBOOK.md` 提交并合并。
- `next_owner`：用户审阅通过后由任务代理按 `RUNBOOK.md` 提交并合并；合并验证通过后交由 NXT-012 stack recovery 消费 revision/approval/export 门禁。

### PostgreSQL 集成补充（2026-07-19）

- 用户启动一次性 `postgres:16.4-alpine3.20` 容器 `autocut-nxt011-pg`，映射 `127.0.0.1:37918`，仅使用合成凭证；首次普通沙箱连接按预期返回 `EPERM`，未进入数据库测试。
- 受控本地权限下执行 `TEST_DATABASE_URL=postgres://autocut_test:<synthetic>@127.0.0.1:37918/postgres npm run test:integration`：首次实际运行通过迁移/回滚 2/3，并暴露相同幂等键并发审批的竞态；随后通过 PostgreSQL transaction advisory lock 修复 `_idempotent` 串行化，并将审计断言限定到本次 render 的过期记录。
- 修复后 PostgreSQL 集成测试最终 `3/3` 通过（迁移并发/校验和、条件回滚、持久化重启、幂等、fencing、deadline、审计及 revision approval/export 失效均覆盖）。
- 用户已确认清理一次性容器；未保留清理命令输出。未调用真实 API/Provider，未使用真实密钥或真实媒体。
