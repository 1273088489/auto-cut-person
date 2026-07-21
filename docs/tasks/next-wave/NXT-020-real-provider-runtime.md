# NXT-020 真实 Provider Runtime 与受控出口

状态：`ready_for_review`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/real-provider-runtime`
分支：`nxt/020-real-provider-runtime`

## 执行入口与智能体

确认 NXT-016、017、019 已合并。主责 `devops-automator`；辅助 `cloud-security-architect` 复核出口，`secrets-credential-hygiene-engineer` 复核 secret，`infrastructure-maintainer` 复核生命周期，`security-architect` 复核信任边界。

## 范围

- 新增独立 opt-in real-provider Compose override/profile；默认 synthetic 栈行为不变。
- real profile 分别挂载 `deepseek_api_key`、`agnes_video_api_key`，仅挂到需要它们的 Gateway/adapter；synthetic provider 容器零挂载。
- Provider base URL 使用 `https://api.deepseek.com` 和 `https://apihub.agnes-ai.com`，不把 `/v1` 重复写入 Agnes base。
- 配置最小 HTTPS egress、DNS/代理行为和 Agnes result downloader 接缝；不得开放入站公网端口。
- bootstrap 只创建目录和示例说明，不生成、覆盖或读取真实 Key；检查权限和存在性时不输出内容。
- 对齐 `E2E_REAL_PROVIDER_*` 环境名、请求/时长上限和 artifact 目录；真实调用仍留给 NXT-021。

允许修改：`components/infra/**`、必要 runtime docs/static policy 和本任务书。禁止真实 Provider 请求、生产部署、删除手工 volume 或降低 synthetic 隔离。

## 验收与交接

- Compose config/policy 证明 synthetic 无 real secret、real profile 最小挂载、端口 loopback、egress allowlist 和无 wildcard CORS。
- mock Provider runtime 全栈启动、secret canary 扫描、容器 inspect allowlist、日志脱敏和清理边界通过。
- infra verify、runtime mock、shell/static checks 和 `git diff --check` 通过。
- 用户审阅后提交 `feat: add NXT-020 real provider runtime` 并合并。

## 执行记录与交接

### 2026-07-21 实施与验收记录（待用户审阅，未提交）

- `preflight`：工作树为声明路径，分支为 `nxt/020-real-provider-runtime`；开始实施前
  `git status --short --branch` 仅显示分支头。`main` 包含 NXT-016 merge `1ffb94c`、
  NXT-017 merge `a5365e5`、NXT-019 merge `731cdba`，依赖 Gate 通过。已阅读本任务书、
  NXT-016/017/019、Provider handoff、架构书、Infra/E2E/Gateway/Worker runtime 文档和现有
  Compose、proxy、secret、测试实现。
- `responsibility_review`：主责 `devops-automator` 落实独立 profile 与生命周期；
  `cloud-security-architect` 约束落实为 HTTPS CONNECT host allowlist、DNS/public-address/SNI
  重检和无直接 uplink；`secrets-credential-hygiene-engineer` 约束落实为 file-secret 最小挂载、
  canary 和不读内容的权限检查；`infrastructure-maintainer` 约束落实为 isolated disposable
  stack、health、cleanup 与 non-root PID 1 检查；`security-architect` 约束落实为 loopback
  exposure、no wildcard CORS 和 synthetic/real trust boundary。未读取真实凭据或调用 Provider。
- `scope_completed`：新增 `compose.real-provider.yaml` opt-in override。real profile 将
  `deepseek_api_key` 与 `agnes_video_api_key` 仅挂载到 Gateway adapter，使用
  `https://api.deepseek.com` 和不含 `/v1` 的 `https://apihub.agnes-ai.com`；synthetic profile
  改用独立 synthetic Provider token/DeepSeek placeholder，synthetic Provider 不挂载真实 key。
  代理以明确 host allowlist 限制 HTTPS CONNECT，Agnes result downloader 只能经显式
  `AGNES_RESULT_ALLOWED_HOSTS` 接缝及既有 Worker URL/DNS/redirect 验证。新增只创建目录/说明的
  real secret bootstrap 和仅检查存在性/0600 的 checker，均不读取、生成或覆盖真实 key。
- `e2e_contract`：真实 smoke 统一为 `E2E_REAL_PROVIDER_*` 名称，限制三次请求、正值且最多
  90 分钟 timeout、非 root absolute artifact directory 和有界成本；测试仍是 NXT-021 前的
  policy gate，不产生网络请求。
- `scope_expansion`：Docker daemon 的 BuildKit 已在当前版本支持既有 `RUN --mount` 语法，但
  renderer 的 remote `# syntax=docker/dockerfile:1.7` directive 会在每次 build 强制访问
  Docker Hub frontend，阻断本任务 mock runtime。删除这一行后，以临时 Dockerfile 验证内置
  frontend 可解析，再以实际 `docker compose ... build --quiet renderer` 成功构建；其余
  renderer Dockerfile 指令和运行语义未改变。
- `verification`：`components/infra/scripts/verify.sh` 通过（8 个 proxy policy tests、3 个
  CORS tests、synthetic/manual/real Compose policy、real-secret canary scan、shell/static checks）；
  real smoke policy 在 disabled 与显式 bounded synthetic-env 两种模式均通过；
  `git diff --check` 通过。以命名、随机端口、唯一 subnet、临时 credential 的 disposable
  Compose 实际构建全部 local image 并启动 gateway/application/synthetic 全栈：PostgreSQL、Redis、
  MinIO、Object Gateway、New API、Gateway adapter、Control Plane、Media Worker、Renderer、Web、
  synthetic Provider 和 egress proxy 均 `healthy`，`minio-init` 为 `Exited (0)`；synthetic
  Provider inspect 仅有 `synthetic_provider_{cert,key,token,ca}` mounts，Gateway adapter PID 1
  UID 为 `65532`。全部 named containers、volumes、networks 与 temporary credentials 已清理。
- `known_limits`：未运行真实 Provider、未读取真实 key，符合 NXT-020 范围；真实生成 smoke、90
  分钟 polling、artifact 内容分析仍由 NXT-021 负责。`components/e2e npm test` 的整套既有失败
  （缺少 `ajv` 与旧 Agnes fixture model）未作为本组件改动处理；本任务新增/修改的 smoke policy
  test 独立通过。
- `next_owner`：等待用户审阅 diff；认可后才提交 `feat: add NXT-020 real provider runtime` 并按
  RUNBOOK 合并。NXT-021 前，用户如需准备 key，应写入
  `components/infra/.runtime/real-provider-secrets/{deepseek_api_key,agnes_video_api_key}`（每文件
  一行原文、mode `0600`），但 NXT-020 不读取它们。
