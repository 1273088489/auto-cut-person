# NXT-005 Worker 队列、租约与恢复

状态：`blocked_by_gate`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/worker-durability`
分支：`nxt/005-worker-durability`

## 执行指令

确认路径、分支和干净状态；确认 NXT-004 已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `backend-architect`，辅助 `database-reliability-engineer`、`ai-engineer`、`devops-automator`。

读取 `/home/angel/AGENTS.md`、架构书、NXT-001/004 交接、Media Worker README/源码/测试、Contracts 和 Infra Redis/PostgreSQL 约定。

## 分工

- `backend-architect`：唯一实现 owner，负责 Redis/PostgreSQL queue、inbox、lease、retry、DLQ、receipt 和 worker runtime。
- `database-reliability-engineer`：复核唯一性、fencing、重启、崩溃接管和恢复证明。
- `ai-engineer`：复核 Provider 状态机接缝、重试分类和幂等，不实现通用数据库层。
- `devops-automator`：复核非 root worker 镜像、readiness 和 shutdown。

## 范围

把现有内存 queue/job/inbox/object receipt 替换为 Redis + PostgreSQL durable adapter；实现 lease renew/expiry、退避、DLQ、duplicate event、crash recovery、graceful shutdown 和 worker health/readiness。所有结果以 PostgreSQL receipt 作为事实，不把 Redis ack 当业务成功。

允许修改：`components/media-worker/**`、本组件 Dockerfile/runtime config、本任务文件。

禁止：实现真实 Provider HTTP/download（NXT-006）、修改 Control Plane 表 schema、修改 Contracts、修改 Web/Infra、调用真实 Provider 或使用真实密钥。

## 验收

- 使用真实本地 Redis/PostgreSQL 重启测试验证队列、inbox、lease、DLQ、receipt 保留和接管。
- 过期 lease 的旧 fencing token 不能提交终态；重复消息只执行一次有效业务处理。
- retry/deadline/cancel/poison message 有明确可恢复或终态映射。
- worker 可启动、readiness 可反映依赖状态，SIGTERM 有界停止新任务并完成 ack/defer。
- `npm test`、integration recovery、Node 语法、镜像 health 和 `git diff --check` 通过。

## 交接与 Git

记录真实服务与内存测试的区别、未解决的下载安全风险和下一 owner。先等待用户审阅；认可后才提交并按 `RUNBOOK.md` 合并。

## 执行记录与交接

由任务智能体追加，保留以上指令。
