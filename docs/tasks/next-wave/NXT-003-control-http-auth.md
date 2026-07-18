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
