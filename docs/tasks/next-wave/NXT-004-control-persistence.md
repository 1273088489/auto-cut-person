# NXT-004 Control Plane PostgreSQL 持久化

状态：`ready_for_review`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/control-persistence`
分支：`nxt/004-control-persistence`

## 执行指令

开始前确认路径、分支、干净状态，确认 NXT-003 已合并到 `main` 并快进当前分支。调用 `/home/angel/.codex/agents` 中主责 `backend-architect`，辅助 `database-optimizer`、`database-reliability-engineer`、`application-security-engineer`。

读取 `/home/angel/AGENTS.md`、架构书、NXT-001/003 交接、Control Plane README/源码/migrations、Contracts 和 Infra 数据库约定。

## 分工

- `backend-architect`：唯一实现 owner，负责 repository port、事务和 HTTP 接线。
- `database-optimizer`：复核 schema、索引、查询计划和分页，不签署恢复策略。
- `database-reliability-engineer`：复核前向 migration、启动竞争、升级、重启和恢复。
- `application-security-engineer`：复核 workspace 约束、审计不可抵赖性和注入防护。

## 范围

实现 PostgreSQL repository、migration runner、事务幂等、任务 deadline/lease、审计约束、稳定分页及连接健康。PostgreSQL 是项目、修订、任务、批准、导出、幂等和审计的事实源；内存实现只保留为单元测试 adapter。

允许修改：`components/control-plane/**`、必要的本组件 Dockerfile/runtime config、本任务文件。

禁止：Worker 跨表写入、Redis 队列实现、Web/Provider/Infra 修改、原地改写旧 migration、生产数据库或真实数据操作。

## 验收

- 真实本地 PostgreSQL 上 migration 从空库及上一版本升级均通过，并有回滚策略。
- 进程重启后项目、任务、修订、approval、export、audit 和 idempotency 保留。
- 并发相同幂等键只产生一个业务结果；跨 workspace 键互不冲突。
- lease fencing、deadline 和并发终态更新通过事务测试。
- 参数化查询、稳定分页、必要索引和连接池关闭有证据。
- `npm test`、数据库集成测试、镜像/health 回归及 `git diff --check` 通过。

## 交接与 Git

报告必须区分实际连接 PostgreSQL 的结果与静态检查。先等待用户审阅，认可后才提交并按 `RUNBOOK.md` 合并。

## 执行记录与交接

由任务智能体追加，保留以上指令。

### 2026-07-18 执行记录

- 执行时间：`2026-07-18 23:40:14 CST`
- 任务状态：`ready_for_review`。实现、真实本地 PostgreSQL、镜像和最窄跨组件回归已完成；未提交、未合并，等待用户审阅。
- Gate：
  - `pwd` 为 `/home/angel/projects/auto-cut2.0-next-worktrees/control-persistence`；分支为 `nxt/004-control-persistence`；初始 `git status --short --branch` 干净。
  - `main@510b004` 包含 NXT-001 merge `c94bf48` 与 NXT-003 merge `635b99b`；当前分支开始时与 `main` 同指 `510b004`。
  - `git merge main --ff-only` 返回 `Already up to date.`。
  - 全程仅使用合成主体、workspace、任务、对象引用、`.invalid` URL 和一次性本地数据库密码；未调用真实 API，未使用或读取真实密钥、真实 Provider 响应或真实用户数据。
- `agent_invocations`：
  - 主责 `backend-architect`：完整读取 `/home/angel/.codex/agents/backend-architect.toml` 与任务要求的全部前置文档；唯一实现 owner，完成 repository port、migration runner、PostgreSQL adapter、事务幂等、lease/deadline、HTTP/runtime 接线、Dockerfile、测试和交接。
  - `database-optimizer`：完整读取角色规范并执行初始/closure 只读复核；要求 revision 版本锁、通用幂等指针、keyset tie-breaker、按查询拆分 partial index、连接池边界和查询计划证据。旧 `in_progress` 无 lease 回收缺口已增加 `lease_expires_at IS NULL` 并在真实库重跑通过；项目分页与 deadline 查询已用 `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` 证明命中目标索引。该角色未签署恢复策略。
  - `database-reliability-engineer`：完整读取角色规范并只读复核 advisory lock、ledger/checksum、空库/上一版升级、并发启动、down、重启、关闭和恢复边界；发现 003 down 未删除 ledger 及事务边界位置错误，均已修复并以 committed down -> restart/reapply 实测关闭。在本地首版/维护窗口范围无剩余 blocking。
  - `application-security-engineer`：完整读取角色规范并执行持续只读复核；发现通用终态更新绕过 fencing、deadline sweep 回滚、Provider/raw 字段持久化、audit TRUNCATE 绕过和 pool idle error 未处理，均已修复。其独立合成 PostgreSQL 回归也为 integration `3/3`、单元 `16/16`；最终无 AppSec blocking。
- `scope_completed`：
  - 新增 003 前向 migration，补齐 project version、revision、asset upload intent、task revision/deadline/lease/fencing/result、approval、export、通用幂等指针、复合 workspace 外键、稳定分页/claim/deadline 索引和 application-role append-only audit trigger。
  - 003 conditional down 自带事务，存在持久事实、worker membership 或 null object key 时拒绝降级；成功降级会同事务删除自身 ledger，使下一次启动可重新应用 003。
  - 新增 migration runner：固定 migration 文件名规则与 `public` schema，session advisory lock 串行化启动；按文件顺序、单 migration 事务、SHA-256 checksum 和缺失文件检查 fail closed；migration 后恢复连接原 session settings。
  - 新增 lockfile-pinned `pg@8.16.3` PostgreSQL adapter；内存 `ControlPlane` 只保留为显式单元测试 adapter。Standalone runtime 默认要求 PostgreSQL，只有 `CONTROL_PLANE_REPOSITORY=memory` 才启用测试模式。
  - workspace/project/revision/asset/task/approval/export/usage/audit 与 idempotency 使用参数化 SQL；业务事实、audit 和幂等 resource pointer 在同一事务提交，receipt 不复制 manifest/input/private response。
  - 同 key 并发依赖唯一约束使 loser 回滚并读取 winner；tenant/operation scope 防止跨 workspace 冲突。Revision 版本通过 project row lock 分配，不使用 `COUNT(*)`。
  - task claim 使用 `FOR UPDATE SKIP LOCKED` 并递增 bigint fencing token；renew/terminal update 同时检查 workspace、owner、token、lease expiry 和 deadline。Deadline 失败先提交 `expired + audit`，再在事务外返回 stale conflict；通用 PostgreSQL `updateTaskStatus` 不再提供终态旁路。
  - 持久 JSON 先经 sanitizer 和 Provider/storage 字段 deny projection；task detail 只保留既有 allowlist。Audit 在数据库层拒绝 `UPDATE`、`DELETE` 和 `TRUNCATE`。
  - Repository 提供绑定 collection/workspace 的稳定 keyset page；HTTP v1 因公开合同尚无 `cursor/limit` 参数，继续返回完整列表与 `next_cursor: null`，未越权修改 Contracts。
  - HTTP boundary 兼容同步内存/异步 PostgreSQL port；启动先 migration/health 后监听，`/readyz` 每次实际查询 PostgreSQL，shutdown 先 not-ready/排空 HTTP 再关闭 pool；idle pool error fail closed 且不输出数据库错误或 DSN。
  - Docker 镜像使用 lockfile `npm ci`、包含 migrations、以 `node` 用户运行，并保留内置 `/healthz` healthcheck。
- `files_changed`：
  - `components/control-plane/.gitignore`
  - `components/control-plane/Dockerfile`
  - `components/control-plane/README.md`
  - `components/control-plane/package.json`
  - `components/control-plane/package-lock.json`
  - `components/control-plane/migrations/003_control_persistence.sql`
  - `components/control-plane/migrations/003_control_persistence.down.sql`
  - `components/control-plane/src/http.js`
  - `components/control-plane/src/migrations.js`
  - `components/control-plane/src/postgres.js`
  - `components/control-plane/src/server.js`
  - `components/control-plane/test/http.test.js`
  - `components/control-plane/test/postgres.integration.test.js`
  - `docs/tasks/next-wave/NXT-004-control-persistence.md`（本执行记录）
- `contracts_changed`：无。未修改 `components/contracts/**`，HTTP v1 operation、DTO、授权和错误语义保持 NXT-003 已发布合同。
- `verification`：
  - `components/control-plane`: `npm run check`，通过。
  - `components/control-plane`: `npm test`，`16/16` 通过，`0` skip。
  - 真实 `postgres:16.4-alpine3.20` 一次性本地容器：`npm run test:integration`，最终 `3/3` 通过，`0` skip；每次使用随机 disposable database，测试后容器/数据库自动或显式清理。
  - Migration 实测：空库 001 -> 002 -> 003；仅 001 + 合成 legacy `running/status_reference.running` 升级并回收无 lease 的 canonical `in_progress`；两个 adapter 并发启动；ledger 缺文件/checksum 篡改启动拒绝；003 committed down 后 revision 表与 ledger entry 消失，新 adapter 启动自动重施 003；条件 down 脚本执行通过。
  - 持久化实测：关闭首个 pool/service 后以新 adapter/service 读取 project、revision、task、approval、export、audit 和既有 idempotency result；`/readyz` 返回 `postgresql_repository: ready`。
  - 并发/事务实测：相同幂等 key 并发仅一个 workspace 结果；同 key 跨 workspace 产生独立 project；不同 fingerprint 返回 conflict；stale fence、lease reclaim、deadline、并发单终态、exact approval/export、pool 重复关闭通过。
  - 安全实测：outsider/cross-workspace reference 拒绝；SQL 元字符按普通 project name 保存；Provider/raw/signed URL 字段未持久化；audit `UPDATE`/`DELETE`/`TRUNCATE` 均返回 SQLSTATE `55000`；终态 audit 只有一条。
  - 分页/计划实测：插入干扰下 keyset page 无重复且不吸入 cursor 后新数据；`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` 分别命中 `projects_workspace_page_idx` 和 `tasks_deadline_idx`。
  - `components/e2e`: `npm run test:control-plane`，`2/2` 通过。`npm run test:contracts` 初次因当前 worktree 缺 `ajv` 无法加载；执行 `npm ci --offline --ignore-scripts`（10 packages，0 vulnerabilities）后重跑 `6/6` 通过。
  - `docker build -f components/control-plane/Dockerfile -t auto-cut-control-plane:nxt-004 .`：通过；构建中 lockfile `npm ci` audit 为 0 vulnerabilities。
  - 最终镜像连接一次性内部 PostgreSQL：`Config.User=node`、container health `healthy`、`/healthz` 200、`/readyz` 200 且 `postgresql_repository: ready`、ledger 为 001/002/003；SIGTERM 后 `Exited (0)`。测试容器和 internal network 已清理，本地 review image 保留。
  - 高风险凭证模式扫描无命中；`git diff --check` 通过。
- `known_risks`：
  - 003 使用 validating constraints、legacy deadline backfill 和普通 index build，只验证了空库/小型合成数据及维护窗口，不是零停机生产 rolling migration。生产化需拆 expand/validate/concurrent index 并按真实数据量测锁等待。
  - Repository 已有稳定 keyset，但公开 OpenAPI 尚未发布 `cursor/limit`；HTTP 全量列表的规模上限需 Contracts owner additive 发布参数后接线。
  - Deadline sweep 当前无 batch 上限且逐行写 audit；部分只影响未来父记录 DELETE/UPDATE 的 referencing FK 尚无完整前缀索引。已有合成查询计划证据，但没有生产规模/并发负载证据。
  - Worker lease API 的 `workerId` 是受信内部调用输入，尚未绑定认证 service principal；DB owner/superuser 可 disable/drop audit trigger，因此当前是 application-role 防篡改，不是密码学 WORM/外部 hash chain。
  - HTTP drain 有界且直接查询有 statement/query timeout；`pool.end()` 对未释放的内部 borrowed client 仍可能等待。当前实测覆盖正常/空闲池关闭，不是进程强杀恢复证明。
  - 本任务只引用 Infra 已有 local logical dump/restore smoke；未对 NXT-004 业务事实执行 backup/restore drill，未定义或测量 RPO/RTO、PITR/WAL、HA、failover 或跨区 DR。该恢复门禁属于 NXT-012。
- `next_owner`：
  - 用户审阅认可后，主责按 `docs/tasks/next-wave/RUNBOOK.md` 提交 `nxt/004-control-persistence`、同步最新 `main`、重跑最窄回归并从主仓库合并；当前不自行提交或合并。
  - `backend-architect` / NXT-005：消费 `claimTask`、`renewTaskLease`、`completeTaskLease`，将 workerId 绑定可信 service principal，并为 deadline backlog 增加批处理/恢复策略。
  - `api-platform-engineer` / Contracts owner：additive 发布 list `cursor/limit` 后，Control Plane 再把 repository keyset 接到 HTTP v1。
  - `database-reliability-engineer` / NXT-012：使用 NXT-004 业务事实执行 backup/mutation/restore drill，定义本地 RPO/RTO，并明确生产 PITR/HA 边界。
