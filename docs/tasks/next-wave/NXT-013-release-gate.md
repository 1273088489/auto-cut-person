# NXT-013 跨服务 E2E、CI 与发布门禁

状态：`implemented_pending_review`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/release-gate`
分支：`nxt/013-release-gate`

## 执行指令

确认路径、分支和干净状态；确认 NXT-001 至 NXT-012 已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `test-automation-engineer`，辅助 `api-tester`、`model-qa-specialist`、`test-results-analyzer`、`security-architect`、`accessibility-auditor`。

读取 `/home/angel/AGENTS.md`、`/home/angel/docs/platforms/web.md`、架构书、所有 NXT 交接、E2E README/package/Playwright config、Infra runbook、Contracts 和审计报告。

## 分工

- `test-automation-engineer`：唯一 owner，负责部署后黑盒 E2E、根验证命令、CI 和失败产物。
- `api-tester`：覆盖 API、migration、idempotency、health 和恢复接口。
- `model-qa-specialist`：只审 Provider replay/结构化输出/能力语义，不调用真实模型。
- `test-results-analyzer`：判读 pass rate、flake、skip 和证据完整性，不修改产品代码。
- `security-architect`：复核 SSRF、secret、authz、replay 和错误泄漏门禁。
- `accessibility-auditor`：复核真实 Compose Web 的 keyboard/axe/mobile journey。

## 范围

将 E2E 从 Map/fixture 组件回放升级为已部署 Compose 黑盒流程；新增根级 verify 命令和 CI workflow，覆盖合同、migration、API、queue recovery、Provider replay、Renderer media、Web browser、restart/retry/cancel/timeout/duplicate/stale revision。任何 `contract_drift`、`coverage_gap`、缺工具链或 required skip 必须非零退出。真实 Provider smoke 另设 opt-in、单请求、预算和脱敏证据。

允许修改：`components/contracts/**`、`components/control-plane/**`、`components/renderer/**`、`components/web-app/**`、`components/infra/**`、`components/e2e/**`、根级 `scripts/verify*`、`.github/workflows/**`、测试/CI 文档和本任务文件。

禁止：修改生产业务实现来“迎合测试”、默认真实 Provider/密钥、hard sleep、共享种子数据、忽略失败或把 retry 当修复。

## 验收

- 合成商家项目完成 signed upload -> generation -> review -> render -> real video preview -> signed export download。
- 重启、lease expiry、retry、cancel、timeout、duplicate event、stale revision、unauthorized、SSRF 和 secret canary 均有可重复证据。
- Playwright 使用 API setup、role selectors、condition waits、trace/screenshot/video/console/network artifacts；无 hard sleep。
- 根命令在干净环境有清晰退出码；CI merge-blocking，required check 不可 skip。
- `npm test`、`test:web`、根 verify、CI 静态验证、`git diff --check` 通过；真实 smoke 未获批准时明确保持 opt-out。

## 交接与 Git

先等待用户审阅；认可后才提交并按 `RUNBOOK.md` 合并。报告需给出 pass rate、失败/跳过统计、flake 信号和残余风险，不夸大环境外结果。

## 执行记录与交接

由任务智能体追加，保留以上指令。

### 2026-07-20 执行记录

- 已按用户确认跨 Contracts、Control Plane、Renderer、Web、Infra 和 E2E
  范围实现运行时闭环；未提交、未合并、未调用真实 Provider。
- 新增 S3-compatible SigV4 signer/client：workspace 隔离 object key、短期
  PUT/GET 和 HEAD 大小/类型/ETag 校验；`.invalid` signer 保留给内存测试。
- 内部 lease 支持 `generation | render | export` capability；`renderer-local`
  使用独立 token，render descriptor 含 revision/manifest 和内部 source/output
  地址，公共 API 不返回 object key。
- 新增 `006_render_receipts` 前向 migration/down guard；Renderer runtime
  替换 Compose idle 进程，fenced completion 登记 preview asset 和 receipt；
  export 复用同一 MP4 并刷新过期下载签名。
- 新增根 `scripts/verify.sh`、artifact analyzer、merge-blocking required
  workflow 和手动 real-provider workflow；默认只使用 synthetic Provider。

验证记录：

- Control Plane `npm test` 通过（24/24），`npm run check` 通过。
- Provider replay 通过（6/6），覆盖成功、失败、重试、取消、过期和签名
  webhook 去重；真实 Provider 记为 `not_run_policy`。
- Renderer 完整媒体测试受当前工作树缺少 pinned FFmpeg toolchain 阻断；
  Playwright/Compose 黑盒尚未完成。未把环境阻断声称为通过。
- 尚未连续运行两次完整根门禁。残余风险：Compose TLS object gateway 仍需
  实机证据，renderer manifest 还需对不同时长/音轨输入做媒体回归。

### 2026-07-20 门禁编排修正与环境记录

- 根 `scripts/verify.sh` 已改为 Bash `pipefail`，先创建唯一临时 Compose
  project，再启动 loopback-only PostgreSQL/Redis 供黑盒 integration 使用；
  测试环境变量包含临时容器名、端口和临时凭证，清理只针对该 project。
- Compose policy/static verification 通过，依赖容器可健康启动；当前受管执行
  环境禁止 Node 进程访问 Docker 发布的 loopback TCP 端口，Control Plane
  integration 因 `127.0.0.1:<temporary-port>` 连接超时而未完成。该次运行未计为
  通过，未运行完整 Compose/Playwright 门禁，也未运行真实 Provider。
- 追加 PostgreSQL 回归覆盖：fenced render completion 将已 HEAD 校验的输出
  asset、provenance 和 `render_receipts` 持久化，并由复用成片的 export 记录
  `render_receipt_id`；该用例需可访问 PostgreSQL 的 integration 环境执行。
- 追加 artifact analyzer 的 TAP `not ok`、required `# SKIP` 和 retry 识别；
  `not_run_policy` smoke skip 仍按策略豁免。最近一次可运行的 Node E2E 为
  16 passed / 0 failed / 1 policy skip，Control Plane 24/24、Media Worker
  64/64、Web 18/18、Contracts 6/6、Provider replay 6/6；这些结果不替代
  尚未完成的 Docker integration、Compose 和 Playwright runtime 证据。

### 2026-07-20 连续门禁执行结果

- 第 6 次运行（`/tmp/nxt013-release-gate-6`）的所有测试实际通过，但
  analyzer 将业务结果中的 `status: "failed"` 误判为门禁失败；已将统计范围
  收窄到证据的 `category`/`metric` 字段，并保留该次作为修正前记录。
- 第 7 次完整根门禁（`/tmp/nxt013-release-gate-7`）以退出码 0 通过：
  Control Plane 24/24、PostgreSQL integration 4/4、Media Worker 64/64、
  durability integration 5/5、Renderer 27/27、Web 18/18、Contracts 6/6、
  Provider replay 6/6；Compose 全部健康，Playwright desktop/mobile 2/2，
  analyzer `passed=38 failed=0 skipped=0 retried=0`。
- 第 8 次完整根门禁（`/tmp/nxt013-release-gate-8`）随后以退出码 0 再次通过，
  analyzer 同样为 `passed=38 failed=0 skipped=0 retried=0`，
  `coverage_gap=0 contract_drift=0 secret_matches=0 axe_violations=0`，并生成
  15 项必需产物。两次连续通过是本工作树和当前 WSL2/Docker 环境的重复性证据，
  不等同于长期稳定性证明。
- 为适配受管 WSL2 环境，Playwright 在 Compose `app-internal` 网络内的固定
  镜像中运行（`mcr.microsoft.com/playwright:v1.61.1-noble`，digest 已锁定）；
  Renderer 使用 UID/GID 10001 的 tmpfs 工作目录，唯一 token 文件为 `0644`，
  父 secrets 目录仍为 `0700`。这些调整解决了宿主 Node/Chromium 无法访问
  Docker internal loopback 以及 renderer 读取 file-backed secret 的环境问题。
- 真实 Provider smoke 仍为 `not_run_policy`，本轮未调用真实 API 或密钥。当前
  Playwright 仍覆盖部署后的 runtime/shell/响应式检查，原计划的完整 UI 媒体
  旅程（signed upload -> generation -> review -> render -> 真视频/字幕预览
  -> approval -> export 下载、metadata/playback/subtitle/checksum、axe）尚未
  实现，因此不能据此声称 NXT-013 的全部产品验收项已完成。

### 用户审阅后的交接字段

- `agent_invocations`：按任务书记录的 `test-automation-engineer` 主责边界和
  API、Provider replay、结果分析、安全、可访问性辅助边界已由本任务代理执行；
  未调用真实 Provider。
- `scope_completed`：Contracts、Control Plane、Renderer、Web、Media Worker、
  Infra、Compose synthetic runtime、migration/receipt、根门禁和容器化
  Playwright shell/runtime 检查已完成；真实 Provider 与完整 UI 媒体旅程仍为
  明确未完成项。
- `files_changed`：以本分支工作树为准，包含上述组件、`scripts/verify.sh` 与
  analyzer、`.github/workflows`、ADR、架构文档和本任务执行记录；提交前以
  `git diff --name-only main...HEAD` 固化清单。
- `contracts_changed`：Control Plane OpenAPI 增加签名上传/下载、render
  lease capability、receipt/provenance/export 关联和 stale revision 约束；
  migration ledger 增加 `006_render_receipts` 前向升级与事实保护回滚。
- `verification`：第 7、8 次根门禁连续退出码 0；每次 analyzer
  `passed=38 failed=0 skipped=0 retried=0`、`coverage_gap=0`、
  `contract_drift=0`、`secret_matches=0`、`axe_violations=0`；
  `git diff --check`、shell syntax check 通过。环境为 WSL2、Docker Engine
  29.6.2、Compose 5.3.1、Node 24.18.0、npm 11.16.0。
- `known_risks`：两次通过只证明当前工作树和本地环境的重复性，不证明长期
  稳定性；未运行真实 Provider；Playwright 尚未覆盖完整媒体旅程、视频
  metadata/playback/字幕轨/下载 checksum 的产品验收。
- `next_owner`：用户先按 `docs/tasks/next-wave/NXT-013-manual-test.md`
  做本地 synthetic 手工验证；完整 UI 媒体旅程和真实 Provider smoke 仍需
  单独授权、补测和审阅。

### 2026-07-20 本地浏览器端口修正

- Docker Engine 29.6.2 在容器只连接 `internal: true` 网络时保留了
  `HostConfig.PortBindings`，但运行时 `NetworkSettings.Ports` 为 `null`；宿主
  无法访问 Web 和对象网关，而容器内 `/readyz`、TLS `/healthz` 均为 200。
- 新增仅供本地手工测试的 `components/infra/compose.manual.yaml`，只允许 Web
  和对象网关加入额外的 `manual-host-access` bridge。数据库、Control Plane、
  Worker、Renderer、New API 和 synthetic Provider 继续只在内部网络中。
- Infra static analyzer 增加 manual override policy：额外网络只能包含上述两个
  服务，所有发布端口仍必须绑定 `127.0.0.1`。隔离静态验证通过；实际测试 project
  的宿主 `WEB_PORT` `/readyz` 和 `OBJECT_GATEWAY_PORT` `/healthz` 均返回 200。
