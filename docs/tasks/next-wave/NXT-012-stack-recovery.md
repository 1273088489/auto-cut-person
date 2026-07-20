# NXT-012 全栈 Compose、备份与恢复

状态：`completed`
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

### 2026-07-19 执行记录

- `agent_invocations`：已调用主责 `devops-automator`，以及辅助
  `infrastructure-maintainer`、`cloud-security-architect`、
  `database-reliability-engineer`、`secrets-credential-hygiene-engineer`。
  各辅助角色在远端 502/503/429 中断前完成了只读审阅并返回有效发现；
  主责智能体多次因远端 502/503 中断，最终整合由当前主智能体在其审阅结论约束下完成。
- `scope_completed`：Compose 已纳入可构建的 Control Plane、Media Worker、
  Renderer 和 Web，并补齐依赖顺序、真实 readiness、只读文件系统、非 root、
  capability 收敛、loopback 端口和有界日志；Web 使用真实 Vite 产物、合成本地
  workspace/project 和同源 Control Plane 代理。MinIO 初始化会创建仅允许
  `workspaces/*/provider-results/*` 的 Worker 身份，root 身份只进入 MinIO 与
  `minio-init`。备份会先 quiesce 全部 writer，manifest v2 记录 quiesce、镜像和
  artifact，恢复会清理 PostgreSQL schema、Redis/AOF 和 MinIO 目标，并验证
  mutation-only 数据未残留。镜像证据脚本要求真实 image inspect 和 SPDX SBOM。
- `files_changed`：`components/infra/.env.example`、`components/infra/README.md`、
  `components/infra/compose.yaml`、`components/infra/egress-proxy/runtime_smoke.py`、
  `components/infra/minio/worker-policy.json`、`components/infra/renderer/idle.mjs`、
  `components/infra/scripts/{backup,bootstrap,check-compose,image-evidence,quiesce,restore,verify}.sh`、
  `components/infra/web/{Dockerfile,Dockerfile.dockerignore,server.mjs}`、
  `components/control-plane/Dockerfile.dockerignore` 和本任务文件。
- `contracts_changed`：新增 Compose application profile 的 Control Plane、Worker、
  Renderer、Web build/runtime/health 合同；新增 bucket-scoped MinIO policy；新增
  backup manifest v2、writer quiesce、clean-target restore 和 image/SBOM evidence
  运维合同。未修改业务 API、Provider 合同或生产配置。
- `verification`：`./components/infra/scripts/verify.sh` 通过；
  `./components/infra/scripts/verify.sh --runtime` 通过，包括 7 个 proxy 单元测试、
  无外网合成 TLS tunnel、PostgreSQL/Redis/MinIO health、backup -> mutation ->
  quiesce -> clean restore、三类 mutation-only 数据清除、Control Plane migration/
  readiness、Web 合成 bootstrap/runtime config/同源路由及 Control Plane/Web 非 root；
  disposable project/volumes 已清理。四种 Compose profile render、shell/Node/Python
  语法和 `git diff --check` 通过。Control Plane、Media Worker、Gateway Adapter、
  egress proxy、Web 本地镜像构建通过。全程未调用 Provider 或真实 API，未使用真实
  密钥，未部署、提交或合并。
- `known_risks`：可信 generation Worker runtime contract 已实现，但 Worker 镜像现在
  依赖已审阅的 Renderer FFmpeg toolchain；固定 GitHub archive 下载即使提高到 600 秒仍
  超时。gateway profile 仍需要操作员安装已在 New API 注册的 relay token，bootstrap 不
  生成无效占位 token。固定 Syft fallback 已替代缺失的 Docker SBOM plugin，但所有 Compose
  镜像的真实 evidence 仍要等完整 build。PostgreSQL、Redis、MinIO 等依赖镜像仍为 release
  tag；Web token 仅限合成本地环境，禁止用于生产。
- `next_owner`：先取得经过现有 hash/size 校验的 Renderer archive 或稳定下载环境，并由
  本地 New API 管理员登记 relay token；随后交回 `devops-automator` 重跑 Renderer/Worker
  build、完整 gateway/application `up -d --wait`、合成 merchant flow 和 Syft evidence。
  当前状态不得提升为 `ready_for_review`，等待用户先审阅本工作树，且未经认可不得提交或合并。

### 2026-07-20 Worker runtime 阻塞处理

- Control Plane 新增受服务主体约束的 generation lease API；claim 在 SQL 候选查询中
  同时强制 task type 和当前 `worker` workspace membership，renew/complete 保留 owner、
  token、expiry 和 deadline fencing。owner/admin 可幂等登记 workspace Worker subject。
- Media Worker 新增固定 generation capability 的 HTTP lease client、SigV4 MinIO/S3
  私有写入客户端和显式 production runtime composition。Gateway、Control Plane、MinIO
  连续探测失败时 readiness 为 503，并暂停领取新产品任务。
- 单元验证：Control Plane 22/22、Media Worker 63/63；PostgreSQL integration 3/3。
  本地 Compose 使用无 Provider 调用的 disposable Gateway readiness fixture，证明 Worker
  503 -> 200 -> 503 恢复/降级；fixture、Compose 容器、网络和卷均已清理。
- 仍未完成：本地 New API relay token、Renderer 完整 toolchain build、SBOM plugin/evidence
  和完整 gateway/application merchant flow。因此任务状态继续保持
  `blocked_by_runtime_contract`，不得提交、合并或提升为 `ready_for_review`。

### 2026-07-20 剩余阻塞闭环与审阅交接

- `gate_recheck`：工作目录和分支仍分别为
  `/home/angel/projects/auto-cut2.0-next-worktrees/stack-recovery` 与
  `nxt/012-stack-recovery`；`HEAD == main == b7c4b5f`。Git 历史包含 NXT-003 至
  NXT-011 的 merge commit。工作树修改均为本任务以及 generation lease、Worker
  runtime 两组待单独审阅的前置合同，未提交、未合并、未清理用户卷。
- `blockers_resolved`：已安装并使用本地 New API 注册 relay token；Renderer 通过已
  校验 archive 完成 clean Renderer -> Worker 构建；镜像证据改为
  `docker image save` 加固定 Syft `docker-archive:` 扫描，不依赖 Docker SBOM
  plugin、不向扫描器挂载 Docker socket。12 个 gateway/application/synthetic 镜像
  的 inspect、digest、SPDX 2.3 和 checksum evidence 已原子生成到 ignored 目录
  `components/infra/.runtime/evidence/images`。
- `merchant_flow`：新增无 host port、无 uplink 的本地 TLS synthetic Provider，固定
  CA/服务器私钥只存在 ignored runtime。完整 flow 已通过本地 New API `/v1/models`
  token 校验、workspace/project/revision/Worker 登记、generation
  `queued -> in_progress -> succeeded`、代理 CONNECT/TLS 下载、FFprobe 与完整 FFmpeg
  decode、bucket-scoped MinIO 私有写入、PostgreSQL verified receipt 和对象存在性。
  Gateway PID 1 为 `65532:65532`、无附加组、`CapEff=0`；依次停止 Gateway、Control
  Plane、MinIO 时 Worker 均从 200 降为 503，并在恢复后回到 200。
- `runtime_fixes`：修复了代理响应在异步迭代开始前进入 flowing mode 导致首 chunk
  丢失、媒体工具提前关闭 stdin 时未处理 EPIPE、synthetic Provider 固定 external ID
  跨运行冲突、receipt 证据误用 Control Plane 幂等键、Gateway 权限误查 exec 进程，
  以及 Control Plane 短暂网络错误使 Worker lease loop 永久退出。网络/超时和
  408/429/5xx 仅按显式 retryable 路径恢复；鉴权、scope、fencing 与响应合同错误仍
  fail-closed。真实容器下载结果为 244551 字节，SHA-256
  `3741c802f80007bc6ab845812c04f004e21ab423fe327f7b365d45c94d74c41f`，
  H.264 360x640，并通过完整 decode。
- `verification`：Control Plane check 与单元测试 22/22；PostgreSQL integration 3/3；
  Media Worker check 与单元测试 64/64；Gateway 34/34；Renderer 27/27、固定 toolchain
  hash/capability 与 committed supply-chain evidence；`merchant-flow.sh`；
  `verify.sh`；`verify.sh --runtime`；五类 Compose render/policy、shell/Node/Python
  语法、全栈 `up -d --wait`、12 镜像 SPDX/checksum、`git diff --check` 全部通过。
  runtime verify 的独立 project/容器/网络/卷已由 trap 清理。调试期仅通过正式 cancel
  API 取消一条由本次脚本创建且受旧 fixture ID 阻塞的 synthetic task；未修改真实业务
  数据、未调用真实 API、未使用或输出真实密钥。
- `known_limits`：PostgreSQL、Redis、MinIO 等官方依赖镜像仍为 release tag；每个新环境
  仍须由本地 New API 管理员安装已注册 relay token，bootstrap 不生成占位凭证。当前
  全栈保留运行供审阅。`fix/nxt-012-generation-lease` 与
  `fix/nxt-012-worker-runtime` 临时 worktree 保持未提交，必须先单独审阅其补丁，再决定
  NXT-012 的提交与合并顺序。
- `handoff`：运行阻塞已经闭环，状态提升为 `ready_for_review`。按任务约束等待用户审阅；
  未经明确认可不得提交、合并前置分支或 NXT-012，也不得提升为 `completed`。
- `final_sanity`：恢复会话后再次执行 `verify.sh`、全部 Infra shell 语法检查、
  `git diff --check`、Compose 服务状态和 SBOM checksum/count 核验，均通过；12 组
  digest/inspect/SPDX evidence 完整，长期运行服务均 healthy，`minio-init` 按预期
  exited 0。Infra README 已移除过时的“全栈 readiness 仍被阻塞”表述，改为明确当前
  工作树已验证、但每个新环境仍须配置可信 Worker runtime composition 与本地已注册
  relay token。完整栈继续保留运行供用户审阅。
- `submission_and_merge`：用户已完成审阅并授权提交合并。generation lease 先提交为
  `61d11d3`，Worker runtime 随后提交为 `26ffcc5`；两者依次以 no-ff 合并至 `main`，
  合并提交分别为 `171b46a` 与 `ff028c6`。Control Plane 22/22、Media Worker
  64/64、两组件 check 均在主仓库重跑通过。剩余 NXT-012 编排与恢复改动随后提交并
  合并；不调用真实 API、不使用真实密钥，运行时证据目录保持 ignored。

### 2026-07-20 最终提交与合并闭环

- `commits`：NXT-012 编排、恢复和证据改动提交为 `ade177c`，以 no-ff 合并至
  `main`，合并提交为 `ef26447`。最终顺序为 generation lease、Worker runtime、
  NXT-012 stack recovery；主仓库与任务工作树在合并后均保持干净。
- `post_merge_verification`：主仓库重跑 Control Plane 22/22、Media Worker 64/64、
  Gateway 34/34、Renderer 27/27、组件 check、Infra shell/diff 和静态 Compose policy，
  均通过。12 组 image digest/inspect/SPDX evidence 的 checksum 再次通过；完整 Compose
  栈长期服务仍 healthy，`minio-init` 按预期 exited 0。
- `local_environment_note`：主仓库现有 ignored `components/infra/.env` 使用旧 New API
  镜像设置，直接作为默认 env 会被 digest policy 拒绝；未读取、覆盖或提交该私有文件。
  使用 bootstrap 在 `/tmp` 生成的一次性合成 env 后，同一 `verify.sh` 静态门禁通过，
  临时目录已删除。后续在主仓库运行栈前应按 Infra README 重新生成本地 `.env`。
- `cleanup_and_handoff`：同步用临时 stash 在逐文件对象哈希确认并完成提交合并后已删除；
  两个前置 worktree 保留，仅存在原有未跟踪 `node_modules`。未清理业务卷、未停止审阅栈、
  未执行远程 push，未调用真实 API，未读取、使用或输出真实密钥。NXT-012 保持
  `completed`，交付 NXT-013 release gate。
