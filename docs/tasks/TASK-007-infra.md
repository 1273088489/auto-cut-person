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

### 2026-07-18 TASK-007 infra implementation

- scope_completed：已在指定 worktree 和 `task/infra` 分支完成本地 Docker 编排。由 `devops-automator` 主责实现，`infrastructure-maintainer` 审查服务编排/备份恢复，`cloud-security-architect` 审查网络隔离/暴露面，`secrets-credential-hygiene-engineer` 审查凭证注入、忽略规则和秘密扫描。默认编排包含 PostgreSQL、Redis、MinIO 和私有 bucket 初始化；`gateway` profile 提供隔离的 New API 及独立数据库；`application` profile 仅声明控制面和 Worker 的本地镜像、依赖顺序及网络位置，不虚构当前组件尚未提供的 Dockerfile、入口、端口、健康端点或凭证环境合同。未调用真实 API，未使用真实 Provider key。
- files_changed：`components/infra/README.md`、`components/infra/compose.yaml`、`components/infra/.env.example`、`components/infra/.gitignore`、`components/infra/scripts/bootstrap.sh`、`components/infra/scripts/backup.sh`、`components/infra/scripts/restore.sh`、`components/infra/scripts/verify.sh`；本任务文档仅追加本执行记录，其他组件无修改。
- contracts_added_or_changed：新增本地 Compose 合同：仅 loopback 发布 MinIO/New API 端口；`app-internal`、`gateway-internal`、`gateway-access` 三个 internal 网络分段，只有 Worker 与 New API 共享 gateway-access；PostgreSQL、Redis、MinIO/网关数据库使用独立命名卷；默认服务和网关数据库均有健康检查、日志轮转和重启策略。运行时 secret 文件由 bootstrap 生成到被忽略的 `.runtime/secrets`（目录 0700、文件 0600），PostgreSQL/MinIO 使用 `_FILE`/Compose secrets，Redis 配置写入临时 tmpfs；应用 profile 不注入 MinIO root 凭证，等待控制面/Worker owner 发布 bucket-scoped 凭证与运行合同。备份包含 PostgreSQL/Redis/对象存储和 `SHA256SUMS`/manifest，恢复要求 `--confirm`、校验项目/bucket/checksum 并阻断活跃应用写入者。
- verification_commands_and_results：初始 `pwd` 为 `/home/angel/projects/auto-cut2.0-worktrees/infra`，分支为 `task/infra`，`git status --short --branch` 仅显示 `## task/infra`。`./components/infra/scripts/verify.sh` 通过；其中默认、`gateway`、`application` 三种 `docker compose ... config --quiet` 均通过，覆盖 tracked/untracked 基础凭证模式扫描无命中，`.env.example` 非空赋值检查通过。`sh -n components/infra/scripts/*.sh` 通过；`git diff --check` 通过。`./scripts/verify.sh --runtime` 已在受控 Docker 权限下尝试，但 Docker Hub registry 的 IPv6 连接超时，未进入容器启动及备份恢复断言；trap 清理复核确认无临时容器、卷或 `/tmp/auto-cut-infra-verify-*` 残留。`gitleaks`、`shellcheck`、`detect-secrets` 未安装，未声称运行这些工具。全程未调用真实 Provider API 或读取/提交真实密钥。
- known_risks：运行烟测仍需在 Docker Hub 网络可用环境重跑；当前镜像为明确 release tag 而非 immutable digest。控制面和 Worker 当前只有领域库/测试，没有可运行镜像、Dockerfile、服务入口或健康合同，因此 `application` profile 暂不可启动。New API 上游合同要求部分 synthetic 本地值进入容器环境，具备 Docker 管理权限者可通过 inspect 读取；真实 Provider key 严禁放入此栈。官方 PostgreSQL/Redis/MinIO 初始化所需 capability 未统一 drop，README 已记录例外。内建正则扫描不是高熵/全 Provider 专用扫描器，后续应接入 CI/pre-commit 的 gitleaks 或等效工具。恢复脚本只允许 `auto-cut-*` 本地项目并严格匹配 manifest，禁止用于生产卷。
- next_owner：`control-plane`/`media-worker` 对应负责人提供正式镜像、入口、健康检查和最小权限凭证合同后，由 `devops-automator` 接入并补运行验证；网络恢复后由 `devops-automator` 重跑 `./scripts/verify.sh --runtime`；`cloud-security-architect` 继续复核未来 egress 和镜像 digest；`secrets-credential-hygiene-engineer` 接入专用秘密扫描和 CI 门禁。

### 2026-07-18 TASK-007 post-install verification

- scope_completed：针对原记录中 `gitleaks`、`shellcheck`、`detect-secrets` 未安装的风险，重新调用 `devops-automator`、`secrets-credential-hygiene-engineer` 和 `infrastructure-maintainer` 完成安装后只读复核。三名智能体均确认工作目录正确、`task/infra` 分支正确且工作区干净；未编辑组件、未调用 API、未读取 `.env`/`.runtime/secrets`。
- files_changed：复核阶段无实现文件修改；本补充记录仅追加本任务文档。
- contracts_added_or_changed：无。
- verification_commands_and_results：`gitleaks detect --source . --log-opts='--all -- components/infra' --redact --no-banner` 退出码 0，组件范围扫描 2 个相关提交且无泄漏。`detect-secrets scan --no-verify components/infra` 退出码 0，`results: {}`。`shellcheck components/infra/scripts/*.sh` 退出码 1，共 23 条已审查诊断：SC1007 9 条、SC1090 3 条、SC2016 9 条、SC2094 2 条，均为现有写法/动态 source/容器内 Shell 展开/checksum 流程提示，无 error；`shellcheck --severity=error components/infra/scripts/*.sh` 退出码 0。`sh -n components/infra/scripts/*.sh` 和 `./components/infra/scripts/verify.sh` 均通过；`git diff --check` 通过。工具版本：ShellCheck 0.9.0、detect-secrets 1.5.0；gitleaks 来自 Ubuntu `8.16.0-1ubuntu0.24.04.3` 软件包，但其 `version` 子命令仅输出 `version is set by build process`，无法由二进制自报语义版本。
- known_risks：ShellCheck 默认模式仍非零，若接入零告警 CI，应单独修正或精确抑制上述 23 条诊断，不能记录为“全量通过”。全仓 gitleaks 若扫描其他组件历史，会将 `components/media-worker/test/reliability.test.js:14` 的 `idempotency_key` 测试标识识别为 `generic-api-key`，已确认是误报且不在本组件范围；接入全仓门禁前应使用精确 allowlist/baseline。当前复核只覆盖 tracked infra 内容，不包含被忽略的本地运行时 secret。
- next_owner：`devops-automator` 后续可单独清理 ShellCheck 诊断；`secrets-credential-hygiene-engineer` 负责将组件范围扫描接入 CI/pre-commit，并为全仓测试误报建立精确 baseline；本补充记录不改变原先 runtime Docker 网络阻塞风险。
