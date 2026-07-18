# NXT-012 全栈 Compose、备份与恢复

状态：`blocked_by_gate`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/stack-recovery`
分支：`nxt/012-stack-recovery`

## 执行指令

确认路径、分支和干净状态；确认 NXT-003 至 NXT-011 需要的 runtime contracts、Dockerfile、health 和凭证合同均已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `devops-automator`，辅助 `infrastructure-maintainer`、`cloud-security-architect`、`database-reliability-engineer`、`secrets-credential-hygiene-engineer`。

读取 `/home/angel/AGENTS.md`、架构书、NXT-003..011 交接、Infra README/Compose/scripts、各服务 Dockerfile/README、ADR-001 和 Web 平台指南（若编排 Web）。

## 分工

- `devops-automator`：唯一 owner，整合 Compose profiles、health/readiness、日志、依赖顺序和运行验证。
- `infrastructure-maintainer`：复核容器生命周期、卷、清理和可操作 runbook。
- `cloud-security-architect`：复核网络、非 root、capability、digest 和最小暴露。
- `database-reliability-engineer`：设计 quiesce、干净 restore、PostgreSQL/Redis/MinIO 一致性证据。
- `secrets-credential-hygiene-engineer`：复核 bucket-scoped secret、Compose rendering、logs 和扫描。

## 范围

让 Control Plane、Worker、Renderer、Web、New API、PostgreSQL、Redis、MinIO 在本地 Compose application/gateway profiles 可构建并按 health 顺序启动；补 bucket-scoped credentials、备份 manifest/checksum、停止 writer 后恢复到 clean target、恢复后业务校验、日志轮转和 image digest/SBOM 证据。

允许修改：`components/infra/**`、各服务 Dockerfile/启动脚本中仅为编排所需的运行契约、本任务文件。

禁止：生产部署、公网发布、真实 Provider key、私人代理值、未审阅的业务代码重构、把静态 `config` 当 runtime 通过。

## 验收

- 干净环境按一个文档命令 bootstrap；所有服务 health/readiness 通过且应用 profile 不再引用不存在镜像。
- 合成 merchant flow 可在 Compose 中运行；backup -> mutation -> quiesce -> restore clean target -> post-restore checks 通过。
- New API writer 在恢复前停止；遗留数据库对象、卷和临时文件按策略处理。
- 无 root object-store credential 给不需要的容器；Compose、logs、Git、SBOM evidence 无凭证。
- `./components/infra/scripts/verify.sh`、`--runtime`（环境允许时）、shell checks、镜像构建和 `git diff --check` 通过。

## 交接与 Git

记录 Docker Hub/DNS 阻断等环境问题，不以未运行验证冒充通过。先等待用户审阅，认可后才提交并按 `RUNBOOK.md` 合并。

## 执行记录与交接

由任务智能体追加，保留以上指令。
