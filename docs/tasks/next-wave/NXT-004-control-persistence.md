# NXT-004 Control Plane PostgreSQL 持久化

状态：`blocked_by_gate`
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
