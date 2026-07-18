# NXT-003 Control Plane HTTP 与身份边界

状态：`blocked_by_gate`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/control-http-auth`
分支：`nxt/003-control-http-auth`

## 执行指令

开始前确认路径、分支和干净状态，并确认 NXT-001、NXT-002 已合并到 `main` 后执行 `git merge main --ff-only`。必须从 `/home/angel/.codex/agents` 调用主责 `backend-architect`，辅助 `application-security-engineer`、`api-platform-engineer`、`devops-automator`。

读取 `/home/angel/AGENTS.md`、`docs/next-wave-architecture.md`、NXT-001/002 交接、Control Plane/Contracts README、版本化 OpenAPI、现有领域代码与测试。

## 分工

- `backend-architect`：唯一实现 owner，负责 HTTP runtime、use-case 接线和关闭语义。
- `application-security-engineer`：复核 principal 来源、workspace 授权、输入边界和 401/403/404 策略。
- `api-platform-engineer`：验证实现符合已发布合同；合同缺口必须回报，不得静默改 Schema。
- `devops-automator`：复核非 root Dockerfile、health/readiness 和信号处理。

## 范围

在现有 Control Plane 领域模型外建立版本化 HTTP 服务入口、请求验证、可信身份主体注入、workspace 授权、统一错误、health/readiness、graceful shutdown 和最小非 root Dockerfile。本任务使用现有内存 repository 验证 HTTP 边界，不实现 PostgreSQL。

允许修改：`components/control-plane/**` 和本任务文件。

禁止：修改 `components/contracts/**`、实现数据库持久化、Worker/Provider/Web/Infra 功能、从 request body 接受 actor 身份、使用真实凭证。若已发布合同不可实现，停止并交回 `api-platform-engineer`。

## 验收

- 合同中的成功、验证失败、未认证、未授权、未找到和冲突均有 API 测试。
- request body 不能冒充 principal；跨 workspace 访问被阻止且不泄露资源存在性。
- readiness 能区分启动/关闭状态，SIGTERM 停止接单并等待有界请求完成。
- 镜像以非 root 用户构建，healthcheck 可执行；无数据库时不伪称 durable ready。
- `npm test`、Node 语法检查、镜像构建/容器 health（环境允许时）和 `git diff --check` 通过。

## 交接与 Git

追加标准交接字段，先等待用户审阅。明确认可后才提交并按 `RUNBOOK.md` 合并。

## 执行记录与交接

由任务智能体追加，保留以上指令。

### 2026-07-18 阻断执行记录

- 执行时间：`2026-07-18 18:35:09 CST`
- 工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/control-http-auth`
- 分支：`nxt/003-control-http-auth`
- Gate：开始前 `pwd`、分支和干净状态均符合任务书；`main@2128f8b` 已包含 NXT-001 merge `c94bf48` 和 NXT-002 merge `2128f8b`；`git merge main --ff-only` 返回 `Already up to date.`。
- 任务结果：`blocked_by_contract`。已发布 Contracts 存在互相矛盾和缺失的 HTTP/错误语义，触发任务书“合同不可实现则停止并交回 `api-platform-engineer`”条件；组件编码未开始，未提交、未同步、未合并，等待用户审阅。
- 安全约束：全程未调用真实 API，未使用或读取真实密钥、真实 Provider 响应或真实用户数据。

#### 统一交接字段

- `agent_invocations`：
  - 主责 `backend-architect`：完整读取 `/home/angel/.codex/agents/backend-architect.toml` 和任务要求的全部前置文档；确认可采用无依赖 Node HTTP runtime、注入式 Bearer authenticator 和内存 repository。收到合同阻断后立即停止，未编辑文件。
  - `application-security-engineer`：完整读取角色定义并只读复核 principal、workspace 授权、输入边界和 401/403/404 策略；确认 sanitizer allowlist 与 Control Plane 错误合同漂移，以及 OpenAPI 缺少 403/权限矩阵均为阻断项。
  - `api-platform-engineer`：完整读取角色定义并只读复核 OpenAPI、Schema、错误注册表和 sanitizer；确认当前合同不能被 NXT-003 严格实现，要求交回 Contracts owner 修复。
  - `devops-automator`：完整读取角色定义并只读复核非 root Docker、health/readiness、SIGTERM 和 Infra compose 边界；确认合同阻断前不应编码，并给出后续容器与有界关闭验收清单。
- `scope_completed`：完成路径、分支、工作树、依赖 Gate、四个指定智能体、全部前置文档和现有领域代码/测试核对；完成合同、安全和运行边界的静态复核；按停止条件中止实现。
- `files_changed`：仅 `docs/tasks/next-wave/NXT-003-control-http-auth.md`（本阻断执行记录）。`components/control-plane/**` 未修改。
- `contracts_changed`：无。NXT-003 禁止修改 `components/contracts/**`；发现的合同缺口已交回 `api-platform-engineer`。
- `verification`：
  - `pwd`：通过，路径与任务书一致。
  - `git branch --show-current`：通过，分支为 `nxt/003-control-http-auth`。
  - `git status --short --branch`：实现前通过，工作树无意外修改。
  - `git log main --oneline --decorate -30`：确认 NXT-001/NXT-002 已合并。
  - `git merge main --ff-only`：通过，`Already up to date.`。
  - 静态合同复核：失败并阻断，详见 `known_risks`。
  - `npm test`、Node 语法检查、Docker build/container health：未运行；组件没有产生实现变更，且任务书要求在合同不可实现时停止，不能把未实现检查伪称通过。
- `known_risks`：
  - `components/contracts/openapi/v1/control-plane.openapi.yaml` 将 export download 的 `DEPENDENCY_UNAVAILABLE` 响应声明为 HTTP `409`，而 `components/contracts/errors/v1/error-codes.yaml` 将同一错误固定为 HTTP `503`，实现无法同时符合两份已发布合同。
  - `components/contracts/security/v1/sanitizer-policy.json` 的 `public_error_codes` 缺少 `AUTHENTICATION_REQUIRED`、`RESOURCE_NOT_FOUND`、`IDEMPOTENCY_CONFLICT`、`INVALID_STATE_TRANSITION`、`APPROVAL_REQUIRED`、`STALE_REVISION`、`TASK_NOT_CANCELLABLE`、`DEPENDENCY_UNAVAILABLE`；共享 `sanitizeErrorContract` 会把这些合法错误降级为 `INTERNAL_ERROR`。
  - 除 `/v1/principal` 外，Bearer 端点未声明 `401`；OpenAPI 没有 `403` response 或角色权限矩阵，无法无歧义实现验收要求的未认证、未授权及 401/403/404 隐藏策略。
  - `createRevision`、`recordApproval`、`createExport` 要求 `Idempotency-Key`，但端点的 `409` 语义未声明 `IDEMPOTENCY_CONFLICT`。
  - 当前内存领域层尚无 revision、approval、export、部分 list/cancel use case；合同 owner 还需明确这些端点是否全部由 NXT-003 补齐，避免 HTTP 层伪造领域语义。
  - Infra application profile 尚未发布 Control Plane 端口、环境/secret、healthcheck 或持久化连接合同；后续只能在组件镜像内验证非 root、内置 healthcheck 和 SIGTERM，不能把现有 compose `depends_on` 当作 durable readiness 证据。
- `next_owner`：
  - `api-platform-engineer` / Contracts owner：统一 `DEPENDENCY_UNAVAILABLE` 为 HTTP `503`；同步 sanitizer error allowlist；为所有 Bearer 操作补充 `401`，发布 `403`/角色授权矩阵与跨 workspace 隐藏规则；为全部幂等写操作发布 `IDEMPOTENCY_CONFLICT`；新增 OpenAPI、错误注册表和 sanitizer allowlist 的一致性测试。
  - 合同修复并合并至 `main` 后，`backend-architect` 重新执行 NXT-003 Gate，再实现 HTTP runtime、可信身份注入、workspace 授权、统一错误、health/readiness、graceful shutdown 和非 root Dockerfile。

### 2026-07-18 恢复执行与最终交接

- 执行时间：`2026-07-18 21:20:09 CST`
- Gate：NXT-003 已快进至 `main@f102d8f`；该提交包含认证合同修复 `8d843ca`，以及 validation/internal error additive follow-up `0106e46`、`fc2d114` 和 merge `f102d8f`。同步过程使用临时 stash 保留本任务实现，恢复时无冲突。
- 任务状态：`ready_for_review`。实现与环境允许的验证已完成；未提交、未合并，等待用户审阅。
- 安全约束：全程仅使用合成 token、principal、workspace、Provider 字段和 `.invalid` URL；未调用真实 API，未使用或读取真实密钥、真实 Provider 响应或真实用户数据。

#### 统一交接字段

- `agent_invocations`：
  - 主责 `backend-architect`：完整读取 `/home/angel/.codex/agents/backend-architect.toml` 和全部前置文档；唯一实现 owner，完成领域 use case、HTTP runtime、关闭语义、Dockerfile 和 API 回归，并根据复核关闭 DTO 泄漏、hostile error、shutdown 竞态等阻断项。
  - `application-security-engineer`：完整读取角色定义并执行实施前/最终只读复核；验证 trusted verifier、immutable principal、repository membership 权威授权、身份防冒充、401/403/等形 404、输入边界、fail-closed error 和敏感 DTO 投影；最终 closure 通过，无 blocking。
  - `api-platform-engineer`：完整读取角色定义并逐 operation 复核状态码和 DTO；发现并交回两个 additive 合同缺口，由独立 Contracts worktree 发布所有 operation 的 `400 INVALID_REQUEST` 和 `500 INTERNAL_ERROR` 后合并至 `main`；最终 closure 通过，无代码/合同 blocking。
  - `devops-automator`：完整读取 `/home/angel/.codex/agents/devops-automator.toml` 并只读复核 Dockerfile、readiness、信号和有界关闭；静态实现无 blocking，实际 Docker daemon 验证受环境权限阻断。
- `scope_completed`：
  - 新增零第三方运行依赖的 Node HTTP 服务，覆盖 `/healthz`、`/readyz` 和全部版本化 Control Plane v1 operations。
  - 扩展内存领域边界，支持 workspace/project/revision/asset/task/cancel/approval/export/list/download use cases、版本前置条件和 workspace 隔离幂等记录；未实现 PostgreSQL。
  - Bearer token 仅由注入式 verifier 验证；principal 规范化、复制并冻结，HTTP actor 只来自 verified subject。Workspace role 以 Control Plane repository membership 为权威，公开接口拒绝 `worker` role。
  - 按合同实现 user-only workspace create、read/write/elevated 角色矩阵、认证优先级、统一 401/403、固定 message/body 的等形 404、复合 409、download 503、全部 operation 的 400/500 和显式 snake_case DTO。
  - 拒绝顶层 body、query 和 `X-Actor-Id`/`X-User-Id`/`X-Subject-Id` 身份冒充；开放 `manifest/input/metadata` 中同名字段仅作为业务数据，不参与授权。
  - 请求边界覆盖 header 数量/大小、Authorization 重复/长度、body 大小、JSON Content-Type/语法、ID/If-Match/Idempotency-Key、JSON depth/nodes/array/object/string 限制和无 body operation。
  - 公开 manifest/metadata/task result 递归删除 sanitizer sensitive keys/suffix、header containers、Provider/storage 私有字段族；task error 独立使用 `sanitizeErrorContract`，保留允许的 `details.provider_status` 并丢弃 raw Provider details。
  - 未知异常和 hostile Proxy 在最外层 fail-closed 为固定脱敏 `500 INTERNAL_ERROR`，服务继续可用。
  - readiness 区分启动、接单和关闭；仅声明 `http_listener` 与 `in_memory_repository`，README 明确不代表 PostgreSQL/durable ready。关闭使用共享 stop promise、`server.close()`、idle connection close、active request drain 和最长 60 秒的强制 close；真实 child process 回归覆盖重复 SIGTERM。
  - 新增从 repo root 构建的最小 Dockerfile：无 dependency/network install step，`USER node`，容器内绑定 `0.0.0.0:3000`，使用 Node 内置 `fetch` 执行 `/healthz` HEALTHCHECK。
- `files_changed`：
  - `components/control-plane/Dockerfile`
  - `components/control-plane/README.md`
  - `components/control-plane/package.json`
  - `components/control-plane/src/index.js`
  - `components/control-plane/src/http.js`
  - `components/control-plane/src/server.js`
  - `components/control-plane/test/http.test.js`
  - `docs/tasks/next-wave/NXT-003-control-http-auth.md`（保留原阻断记录并追加本交接）
- `contracts_changed`：NXT-003 工作树未修改 `components/contracts/**`。实施期间发现的缺口由 `api-platform-engineer` 在独立分支 `fix/control-plane-validation-responses` additive 修复并合并到 `main@f102d8f`：全部 15 个 operation 统一声明 reusable `400 BadRequest/INVALID_REQUEST` 和 `500 InternalError/INTERNAL_ERROR`，未修改 Schema、错误注册表、sanitizer、角色矩阵或 wire version。
- `verification`：
  - `components/control-plane`: `npm run check`，通过。
  - `components/control-plane`: `npm test`，`16/16` 通过；覆盖成功/400/401/403/等形 404/复合 409/500/503、身份冒充、角色矩阵、DTO 私有字段、hostile error、bounded drain 和真实 child process 重复 SIGTERM。
  - `components/e2e`: `npm ci --offline --ignore-scripts`，从 lockfile/本地缓存恢复 10 个依赖，0 vulnerabilities，未访问网络。
  - `components/e2e`: `npm run test:contracts`，`6/6` 通过；所有 15 个 operation 的 400/500、认证授权、幂等、错误 registry 和 sanitizer 一致性通过。
  - `components/e2e`: `npm test`，`15 passed`、`0 failed`、`2 skipped`；skip 为真实 Provider smoke 未显式启用和 Renderer pinned toolchain 在当前 worktree 不可用。
  - Dockerfile 静态复核：固定 Node 20 系列、无 `npm install`/`npm ci`/`apt-get`/`curl`/`wget`，`USER node` 和内置 HEALTHCHECK 均存在。
  - `sudo -n docker build -f components/control-plane/Dockerfile -t auto-cut-control-plane:nxt-003 .`：环境阻断，`sudo: a password is required`。因此未声称 image build、Config.User/Healthcheck inspect、container health 或 capability runtime 已通过。
  - 敏感模式扫描：变更文件无 private key、AWS/GitHub/OpenAI/Slack 高风险秘密前缀命中；测试中的 Provider/private 字段均为合成负向 fixture。
  - `git diff --check`：通过；`components/contracts/**` 在 NXT-003 工作树无 diff。
- `known_risks`：
  - Docker 镜像与容器 health 仍需具备 daemon 权限的本地环境重跑；当前只有 Dockerfile 静态证据，不能替代真实非 root/health/capability 验证。
  - 当前 verifier 集成边界为注入式接口；默认 standalone runtime fail-closed 拒绝所有 token，可选 `CONTROL_PLANE_AUTH_FILE` 仅用于未提交的本地合成测试。正式 issuer/audience/expiry/revocation、调用超时和 subject 全局命名空间由后续身份集成落实。
  - 当前 repository 是进程内内存实现，重启会丢失业务事实，不是 durable ready；PostgreSQL adapter、migration 实测和持久恢复属于 NXT-004。
  - 两个既有 E2E 环境 skip 未改变；未启用真实 Provider smoke，未进行真实网络调用。
- `next_owner`：
  - 用户审阅认可后，当前任务代理按 `docs/tasks/next-wave/RUNBOOK.md` 提交 `nxt/003-control-http-auth`、同步最新 `main`、重跑最窄回归并从主仓库合并。
  - `backend-architect`（NXT-004）消费本任务的 use-case/repository 边界，实现 PostgreSQL persistence 和 durable readiness，不改变已发布 HTTP v1 行为。
  - `application-security-engineer` 在真实身份 adapter 接入时复核 verifier 生命周期、token validation、超时、revocation 和日志边界。
