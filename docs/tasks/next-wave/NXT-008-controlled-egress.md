# NXT-008 受控出口与 Docker 网络修复

状态：`blocked_by_gate`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/controlled-egress`
分支：`nxt/008-controlled-egress`

## 执行指令

确认路径、分支和干净状态；确认 NXT-007 已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `devops-automator`，辅助 `cloud-security-architect`、`infrastructure-maintainer`、`security-architect`、`secrets-credential-hygiene-engineer`。

读取 `/home/angel/AGENTS.md`、架构书、NXT-007 交接、Infra README/Compose/scripts、New API Compose、Docker daemon 当前诊断（不读取私人代理值）。

## 分工

- `devops-automator`：唯一实现 owner，负责 Compose 网络、出口配置文档和可运维验证。
- `cloud-security-architect`：定义只允许 HTTPS 的 egress、RFC1918/metadata 阻断和最小网络段。
- `infrastructure-maintainer`：复核 Docker DNS/IPv4/IPv6 诊断、健康依赖和故障恢复。
- `security-architect`：复核网络信任边界、容器暴露面和代理绕行风险。
- `secrets-credential-hygiene-engineer`：复核 proxy/Provider secret 不进 Git、logs 或 Compose 输出。

## 范围

修复开发环境 Docker Hub IPv6/DNS 路径问题的诊断与可重复配置；实现 Gateway/Worker controlled HTTPS egress、网络隔离、服务发现、健康顺序和出口审计。任何宿主 `/etc/docker` 修改必须先取得用户明确确认，私有 proxy value 只能在用户终端配置，不能写入仓库。

允许修改：`components/infra/**`、必要的本地开发诊断脚本和文档、本任务文件。

禁止：生产发布、开放公网、提交私人代理、放宽 RFC1918/metadata 检查、业务代码/状态机/Provider adapter 修改、真实 Provider key。

## 验收

- `docker compose config --quiet`、静态网络规则、secret 扫描和最小暴露面检查通过。
- 受控出口可到达 mock/测试 HTTPS endpoint；私网、loopback、link-local、metadata、DNS rebinding 和 redirect 换址被拒绝。
- Docker Hub 可用时运行时镜像拉取/启动，否则清楚记录网络阻塞，不伪称 runtime 通过。
- 诊断输出不含代理值、credential 或用户媒体；backup/restore writer 顺序不被削弱。
- shell syntax、infra verify 和 `git diff --check` 通过。

## 交接与 Git

先等待用户审阅；认可后才按 `RUNBOOK.md` 提交并合并。若需系统管理员权限，停止并请求用户在自己的 WSL 终端执行。

## 执行记录与交接

由任务智能体追加，保留以上指令。
