# NXT-008 受控出口与 Docker 网络修复

状态：`ready_for_review`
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

### 2026-07-19 执行记录

#### 前置核对与分工

- `pwd` 为 `/home/angel/projects/auto-cut2.0-next-worktrees/controlled-egress`；分支为 `nxt/008-controlled-egress`；开始时工作树无意外修改。
- Gate 已确认：`git merge-base --is-ancestor acb8940 main` 返回成功；`main` 已包含 `acb8940 merge: NXT-007 gateway bootstrap`，当前分支与 `main` 对齐。
- 已读取 `/home/angel/AGENTS.md`、`docs/architecture.md`、`docs/next-wave-architecture.md`、NXT-007 交接、NXT-006 交接、Infra README/Compose/scripts、New API Compose、Docker daemon value-safe 诊断；未读取私人代理值、真实凭证或用户媒体。
- `devops-automator`：唯一实现 owner，完成 Compose、受控出口代理、诊断、静态门禁和运维文档。
- `cloud-security-architect`：确认 CONNECT-only/443、全量 A/AAAA fail-closed、special-use/RFC1918/metadata 阻断、peer pin、SNI、最小网络段；最终 closure 无阻断。
- `infrastructure-maintainer`：确认健康依赖、NXT-007 分层 readiness、gateway restore writer 顺序和 Docker runtime 阻断；最终无未记录风险。
- `security-architect`：确认 raw New API 与 Worker-access 隔离、仅代理拥有 uplink、control-plane 不接 gateway/egress 网络、无直接公网绕行；最终无阻断。
- `secrets-credential-hygiene-engineer`：确认代理配置模板不含真实值、relay token 不自动生成、secret 文件保持 ignored/0600、诊断不输出代理/credential；最终无阻断。

#### scope_completed

- 将 Infra gateway profile 对齐 NXT-007 固定 New API digest、entrypoint、adapter、独立 gateway DB、Worker-facing loopback adapter port 和分层 health/readiness。
- 新增 `components/infra/egress-proxy`：仅接受 HTTP CONNECT 到 TCP/443；解析所有 A/AAAA 并拒绝 mixed/private/loopback/link-local/metadata/CGNAT/documentation/benchmark/multicast/reserved 地址；按 IPv4 优先、IPv6 fallback 连接并校验 peer IP；限制 CONNECT 请求、空闲时长和 TLS ClientHello/SNI；审计只记录 connection id、决策、原因、主机和固定 443 端口，不记录路径、header、payload、凭证或 signed URL。
- 将唯一非 internal uplink 绑定到 `egress-proxy`；`new-api`、adapter、Worker 仅通过 internal networks/egress-control 访问代理，control-plane 保持 app-internal-only；所有发布端口仅 loopback。
- 新增 Compose policy checker、值安全 Docker DNS/IPv4/IPv6/daemon 诊断、HTTPS proxy systemd shape 模板；修复 gateway DB restore 前 writer 检查；bootstrap 不生成未注册 New API relay token。
- 在获批的窄范围扩展内，为 NXT-006 `SafeHttpDownloader` 增加显式 CONNECT/TLS proxy connector；Worker 只消费 `HTTPS_PROXY`，无直连回退，Provider 地址仍逐跳 DNS 校验。

#### files_changed

- `components/infra/compose.yaml`
- `components/infra/.env.example`、`.gitignore`
- `components/infra/README.md`
- `components/infra/scripts/bootstrap.sh`、`restore.sh`、`verify.sh`
- `components/infra/scripts/check-compose.py`
- `components/infra/scripts/diagnose-docker-network.sh`
- `components/infra/docker/https-proxy.conf.example`
- `components/infra/egress-proxy/Dockerfile`、`proxy.py`、`test_proxy.py`、`runtime_smoke.py`
- `components/media-worker/src/transports.js`
- `components/media-worker/test/transport.test.js`
- 本任务书执行记录

#### contracts_changed

- Infra gateway 使用 NXT-007 reviewed image `calciumion/new-api:v0.8.4.2@sha256:12c9737a7359a6f275b8b1c019bdb1f90f206bb85f8d74004efa4a7effe332ea`，raw New API 不再发布 host port；adapter 是唯一 Worker-facing ingress。
- 新增 Infra controlled egress 合同：代理地址 `http://egress-proxy:3128`、CONNECT-only/443、`NO_PROXY` 仅限明确内部 service names；非 internal `egress-uplink` 只有 proxy 成员。
- 新增 gateway DB alias `new-api-db` 以保持 NXT-007 entrypoint 合同；restore 在可恢复 gateway dump 存在时拒绝运行中的 New API/adapter writer。
- 不修改共享状态枚举、业务代码、Provider adapter 或宿主 Docker daemon；不生成或提交 New API relay/admin token、真实 Provider key 或私人 proxy value。

#### verification

- `PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=components/infra/egress-proxy python3 -m unittest discover -s components/infra/egress-proxy -p 'test*.py' -v`：7/7 通过，覆盖 special-use、端口/authority、mixed DNS、DNS rebinding、IPv4/IPv6 fallback、SNI mismatch、TLS/HTTP/私网 redirect 拒绝和审计脱敏。
- `./components/infra/scripts/verify.sh`：通过；包含 shell syntax、代理单测/compile、`.env.example` 空赋值、credential pattern scan、默认/gateway/application/组合 Compose config、静态网络/暴露面策略。
- `shellcheck --severity=error components/infra/scripts/*.sh`：通过；默认 `shellcheck components/infra/scripts/*.sh` 退出码 1，保留 TASK-007 已记录的 23 条 warning/info（SC1007/SC1090/SC2016/SC2094），未冒充全量零告警。
- `gitleaks detect --source components/infra --no-git --redact --no-banner`：通过，无泄漏；`detect-secrets scan --no-verify components/infra`：退出码 0，`results: {}`。
- `git diff --check`：通过。
- `./components/infra/scripts/diagnose-docker-network.sh`：值安全输出为 `host_dns_ipv4_answers=0`、`host_dns_ipv6_answers=0`、IPv4/IPv6 direct HTTPS `status=unreachable`、`docker_daemon=unavailable`；未打印代理值、解析地址、credential、inspect 或 daemon config。
- `PYTHONDONTWRITEBYTECODE=1 python3 components/infra/egress-proxy/runtime_smoke.py` 已尝试；sandbox 在本地 `socketpair.sendall` 返回 `EPERM`，因此自签名 mock HTTPS tunnel 未运行通过。
- Docker-backed image pull/Compose up/health/runtime backup-restore 未运行：当前会话无法访问 Docker daemon socket，且 host Docker Hub DNS/HTTPS 不可达；诊断不能区分 daemon 停止与 socket 权限不足，也不能用 host curl 代表 daemon pull 路径。没有把静态通过冒充 runtime 通过，也未修改宿主 `/etc/docker`。

#### known_risks

- Worker proxy-aware connector 已实现并由单测覆盖；真实容器内 mock HTTPS 可达性仍需 Docker daemon 恢复后补跑。
- 新增自签名 mock HTTPS runtime smoke 已实现但在当前 socket-restricted sandbox 未通过执行；restore 的 `running/restarting` gateway writer 拒绝逻辑也因 Docker 阻断仅有静态证据。
- 代理不终止 TLS；redirect 换 host 只有在客户端新建 CONNECT 时才能重新执行 DNS/SNI 检查。Gateway Python `urlopen` 的自动 redirect 行为仍由 NXT-007/后续 composition 约束，不能声称代理观察 HTTP redirect。
- PostgreSQL/Redis/MinIO 仍为 release-tag（非 digest）镜像；官方依赖初始化 capability 约束保持既有边界。
- Docker daemon 需要用户明确批准后才能配置宿主 systemd proxy/drop-in、daemon DNS 或 WSL DNS；本任务没有执行这些主机修改。

#### next_owner

- 当前等待用户审阅；Worker controlled HTTPS egress 的代码验收已闭环，Docker-backed runtime 仍待环境恢复后补跑。
- 用户认可后按 `docs/tasks/next-wave/RUNBOOK.md` 提交并合并；NXT-012 继续负责全栈 recovery，而非接管本项已完成的 connector。
- Docker daemon/DNS 属于外部运行环境阻塞；继续保留 value-safe 诊断证据。任何宿主 Docker/WSL 修改仍需用户明确确认，不在当前仓库任务中自动执行。

### 2026-07-19 审阅后严格判定

- 判定：Infra 静态实现、Worker proxy-aware connector 和代理策略已通过；Docker-backed runtime 证据按任务书的不可用环境分支记录，状态更新为 `ready_for_review`。
- 已解决项：Worker `SafeHttpDownloader` 已经由显式 connector 通过 `HTTPS_PROXY` 建立 CONNECT/TLS tunnel，无直连回退，并保留逐跳 DNS/redirect 防护。
- 非阻断但待补证据项：Docker daemon/DNS 不可用导致容器 pull/start/health 未实跑；任务书允许在 Docker Hub 不可用时记录阻塞，因此不通过仓库内修改宿主配置解决。
- 边界决定：不修改宿主 `/etc/docker`/systemd/WSL DNS；Worker 改动仅限本次获批的 transport/composition 接缝，不改变业务状态机、Provider adapter 或共享合同。

### 2026-07-19 Worker connector 授权扩展

- 用户明确授权窄范围扩大 NXT-008，由 Worker composition owner 实现 proxy-aware pinned connector 并补回归。
- `SafeHttpDownloader` 新增显式 `HTTPS_PROXY`/`proxyUrl` 接缝，只接受无凭证 HTTP proxy origin；配置代理后通过 CONNECT 建立 TLS，复用校验后的 TLS socket 发起下载，不回退到直接公网连接。
- Worker 在连接前继续执行全部 DNS answer 公网校验；每次 redirect 重新解析。Infra proxy 再次执行 public-address、peer pin 和 ClientHello/SNI 校验，形成双层 fail-closed 防护。
- CONNECT、TLS handshake、响应总时限、idle 时限和 AbortSignal 均有界；proxy 拒绝、TLS 错误、timeout 和 abort 不暴露目标响应或 credential。
- Compose 为 media-worker 注入 `HTTPS_PROXY=http://egress-proxy:3128`，`NO_PROXY` 仅包含明确内部依赖；静态 policy 拒绝 Worker 直接加入 uplink 或使用无效的 `NODE_USE_ENV_PROXY`。
- `npm ci --ignore-scripts`：首次在 sandbox 因本机代理 socket `EPERM` 失败；经用户批准在扩展权限下按 lockfile 安装 14 个依赖，`0 vulnerabilities`，未修改 lockfile。
- `npm test`：59/59 通过，包含 CONNECT authority、proxy host、TLS SNI/socket复用、无直连回退、proxy URL credential/scheme/path 拒绝，以及既有 DNS rebinding/redirect/SSRF/media/receipt 回归。
- `npm run check`、`./components/infra/scripts/verify.sh`、`git diff --check`：全部通过。
- `gitleaks`：Infra 无命中；Media Worker 的 4 条 `generic-api-key` 结果均位于既有 synthetic test fixture（`provider.test.js`、`reliability.test.js`、`transport.test.js`），经脱敏文件/规则审计为误报；新 connector 与 Compose 变更无命中。
- Docker daemon/DNS 仍不可用，因此容器内 mock HTTPS、Compose up/health 和 image pull 未实跑；该事实保留为环境验证限制，不再是 Worker connector 代码缺口。
