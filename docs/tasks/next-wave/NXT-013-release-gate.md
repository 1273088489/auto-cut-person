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

### 2026-07-20 Web 首屏白屏发现与修复

故障事实（在验证真实通过前不得改写为已完成）：

- 2026-07-20 手工浏览器发现 Compose Web 首屏白屏。当前手工测试 project
  `auto-cut-manual-2760024`，Web `http://127.0.0.1:20249`。
- 直接证据：Playwright 捕获 `pageerror = "Failed to construct 'URL': Invalid URL"`，
  `#root` 与 `body` 文本为空，`consoleErrors` 为空。异常发生在 `root.render()`
  之前，因此 React 无法渲染加载或错误页面。
- 根因：runtime 注入 `controlPlaneBaseUrl: "/api"`（same-origin 根相对地址），
  `main.tsx` 以此调用 `createHttpControlPlane`，其 `normalizeBase()` 执行
  `new URL("/api")`；浏览器中不带 origin 的 `new URL("/api")` 同步抛错。
- 门禁漏测：原 `components/e2e/web/workflow.spec.ts` 仅断言 `body` 可见、无
  横向溢出和 runtime config HTTP 200，未检查 React root 内容、语义元素、首屏
  API、`pageerror` 或 console error，导致空应用被 desktop/mobile Playwright 计为
  通过。故第 7/8 次根门禁的 **Web shell 首屏渲染结论失效**；但这不否定同批次的
  Control Plane、PostgreSQL/Media Worker integration、Renderer、Contracts、
  Provider replay、Node E2E 等独立测试结果。

修复（四文件，Web 窄回归 lint + 25 tests + build 全通过）：

- `components/web-app/src/api/httpControlPlane.ts`：`normalizeBase()` 现接受
  `http(s)://` 绝对地址与 `/api`、`/api/` 这类 same-origin 根相对地址（以
  `http://same-origin.invalid` 占位 base 解析后仅返回去尾斜杠的相对值），
  拒绝 `api`、`//host/api`、非 HTTP(S)、credential、query 和 fragment。
  `/api/` 与请求路径 `/v1/...` 拼接为 `/api/v1/...`，无双斜杠。
- `components/web-app/src/api/httpControlPlane.test.ts`：新增 `/api/` 请求路径
  回归与不安全/歧义 URL 拒绝矩阵。
- `components/web-app/src/main.tsx`：将 adapter 同步初始化包入 try/catch，失败时
  渲染脱敏的“运行配置不可用”页面，无效配置不再产生空 `#root`，且不泄露底层错误。
- `components/e2e/web/workflow.spec.ts`：新增非空 React root、首屏 `/api/v1/...`
  状态（>0 条且全部 <400）、`pageerror`/console error 断言；工作流导航断言改为
  视口感知：桌面直接可见，移动端（<1024px）先点击真实汉堡按钮 `打开导航` 再验证
  `aside[aria-label="工作流导航"]` 可见，避免把 CSS 折叠误判为白屏。

手工与部署后验证：

- 修复前对旧 Web 容器捕获：`pageerror=["Failed to construct 'URL': Invalid URL"]`、
  `rootEmpty=true`（脱敏，无 token）。
- 使用修复工作树重建当前 project 的 Web（不删除数据卷）后，容器 `healthy`，宿主
  绕代理 `curl` 的 `/readyz`、TLS `/healthz` 均 200。
- 修复后浏览器验证：无 `pageerror`/console error、`#root` 非空、`aside` 可达，
  6 条 `/api/v1/workspaces/.../{projects,tasks,assets,exports,approvals,revisions}`
  首屏请求全部 200。Playwright desktop 1440x900 与 Pixel 7 均通过（2/2）。
- 真实 Provider 继续保持 `not_run_policy`；完整媒体 UI 旅程仍是单独缺口。

两次完整根门禁结果（本白屏修复后的新一轮连续通过证据）：

- 第 9 次完整根门禁（`/tmp/nxt013-white-screen-gate-1`）退出码 0：
  Control Plane 24/24、PostgreSQL integration 4/4、Media Worker 64/64、
  durability integration 5/5、Renderer 27/27、Web 25/25、Contracts 6/6、
  Provider replay 6/6；Playwright desktop 1440×900 + Pixel 7 2/2；
  analyzer `passed=38 failed=0 skipped=0 retried=0 coverage_gap=0
  contract_drift=0 secret_matches=0 axe_violations=0`，必需产物 15 项。
- 第 10 次完整根门禁（`/tmp/nxt013-white-screen-gate-2`）退出码 0，结果同上：
  `passed=38 failed=0 skipped=0 retried=0`，Playwright 2/2，必需产物 15 项。
- 两次连续通过是本修复在当前 WSL2/Docker 环境下的重复性证据，不等同于长期
  稳定性证明。第 7/8 次旧门禁的 Web shell 断言现已确认失效；本次第 9/10 次
  为本修复的有效首屏渲染证据。

修复提交（等待用户审阅后再按 RUNBOOK 合并，不推送/发布/调用真实 Provider）：
`fix: support same-origin Web runtime base URL`。

### 2026-07-20 上传链路接手与发布门禁

根因与修复：

- S3 SigV4 signing key 派生错误地把中间 HMAC 的 hex 字符串作为下一步 key，
  MinIO/S3 会拒绝由此生成的签名。现改为逐级传递 raw digest，并用 AWS 官方
  derivation vector 固定回归；`deriveSigningKey` 只作为模块级测试接口，不改变
  HTTP 合同。MinIO worker policy 同步覆盖实际使用的 `private/*` 对象边界。
- 对象网关此前透传 MinIO 的 `access-control-*` 响应头，无法保证浏览器只收到
  一个白名单 ACAO。现由网关单独掌管 CORS：剥离全部上游 CORS 头、按精确
  origin allowlist 注入唯一 ACAO、合并 `Vary: Origin`、暴露 `ETag`，并在网关
  本地处理 allowed/disallowed preflight。Compose policy 禁止 wildcard，且手工
  override 的 allowlist 必须精确匹配 loopback Web origin。
- Web 先前在上传成功后乐观追加返回值，abort 后不刷新，导出创建也乐观追加，
  因而不能立即反映服务端最终状态。上传成功和导出创建现使用完整 workspace
  refresh；上传失败在 best-effort abort 后仍尝试 refresh，使 failed asset 可见，
  同时保证 refresh 失败不会覆盖原始上传错误。Web 回归覆盖这四种状态同步路径。
- 根门禁改为加载 manual host-access override，由宿主 Playwright 访问仅绑定
  `127.0.0.1` 的发布端口；八个 gate-owned 网络使用预留 `/24`，并以显式
  project name 清理。门禁还显式导出自己的 project、runtime、env 和所有端口，
  避免调用 shell 继承手工环境变量后让 Compose 的高优先级插值把浏览器和实际
  发布端口指向不同值。清理只删除 disposable gate project 和其 volumes/networks。

证据边界与新浏览器覆盖：

- 第 7 至第 10 次根门禁的 Playwright 没有执行文件上传或签名对象下载，因此
  不能作为 signed PUT/GET 往返证据；第 7/8 次的 Web shell 失效范围仍按上节
  记录。它们的其他独立组件结果不因本次缺口而自动失效。
- 部署后 Playwright 现分别在 desktop 1440x900 和 Pixel 7 通过文件输入上传
  唯一命名的 244551-byte synthetic MP4，断言 asset create 201、跨源 signed
  PUT 200、complete 200，并在不刷新页面的情况下看到“已就绪”。随后浏览器
  fetch 返回的 `preview_url`，验证 GET 200、可读 `ETag`、244551 bytes 和
  SHA-256 `3741c802f80007bc6ab845812c04f004e21ab423fe327f7b365d45c94d74c41f`。
- 手工 project `auto-cut-manual-2760024` 使用当前工作树重建并保持健康；恢复命令
  未执行 `down`、未使用 `-v`，未读取或输出凭证内容。此前手工预检、PUT、GET
  已确认 ACAO 均为唯一且等于 `http://127.0.0.1:20249`；恢复后再次运行宿主
  Playwright，desktop/Pixel 7 signed object 往返 2/2 通过。

两次新根门禁结果：

- `/tmp/nxt013-upload-gate-1` 退出码 0：Control Plane 25/25（含 AWS SigV4
  vector）、PostgreSQL integration 4/4、Media Worker 64/64、durability
  integration 5/5、Renderer 27/27、Web 29/29、Contracts 6/6、Provider replay
  6/6，Playwright desktop/mobile 2/2。
- `/tmp/nxt013-upload-gate-2` 随后同样退出码 0，组件计数和 Playwright 2/2
  与第一轮一致。两轮 analyzer 均为 `passed=38 failed=0 skipped=0 retried=0
  coverage_gap=0 contract_drift=0 secret_matches=0 axe_violations=0`，必需产物
  15 项；两轮均通过 `git diff --check`，且未留下本轮 disposable gate project。
- 真实 Provider 保持 `not_run_policy`，未读取真实密钥。本轮新增证据只覆盖上传
  对象往返、即时素材状态和已有导出创建状态同步；完整 generation -> review ->
  render -> approval -> export 媒体 UI 旅程仍是独立缺口。两次本地通过只证明当前
  工作树与 WSL2/Docker 环境下的重复性，不是长期无 flake 保证。

### 2026-07-20 审阅包与下一波交接

- 历史 `NXT-013-white-screen-claude-handoff.md` 已标记为完成归档；其中故障发生时的
  “待修/阻塞”正文只保留为调查来源，不再覆盖本文件的最终证据。
- 已按现有架构书、执行入口、Git Worktree 手册和智能体矩阵拆出 NXT-014 至 NXT-021：
  项目/Provider 合同、Control Plane 事务、DeepSeek Gateway、多 Provider Worker、
  Web 创作流程、候选媒体/渲染、真实 runtime、最终 Provider 发布门禁。
- 新对话事实入口为 `PROVIDER-WAVE-HANDOFF.md`；首个实现任务为
  `NXT-014-provider-contracts.md`。真实 Provider 技术合同、用户确认的产品决策、
  secret 文件格式和一次受限 smoke 授权已写入交接，但 NXT-014 至 NXT-020 禁止读取
  真实密钥或发出付费请求。
- 本工作树现处于 `ready_for_user_review`：尚未创建最终 NXT-013 commit、尚未合并到
  `main`，也未创建 NXT-014 至 NXT-021 worktree。用户明确审阅通过后，按 RUNBOOK
  提交并以 `--no-ff` 合并；实际 commit/merge 哈希和主仓库回归结果须在该动作后追加，
  不得预填。
- 审阅包窄回归：Control Plane `npm run check && npm test` 通过（25/25）；Web
  `npm run lint && npm test && npm run build` 通过（29/29）；对象网关 CORS 测试、
  Infra 7 项出口策略测试、基础/manual Compose policy 和静态 verify 均通过；
  `git diff --check` 通过。Infra 首次检查复用了历史 `.env`，该文件缺少新增
  `OBJECT_GATEWAY_CORS_ORIGINS`，manual policy 按预期失败；随后使用全新临时目录和
  bootstrap 生成的 env 重跑通过，临时文件已清理。未运行第三次完整根门禁，沿用上节
  两次连续完整门禁证据；未调用真实 Provider、未读取真实密钥。

### 2026-07-20 最终提交与主合并

- 用户已明确审阅通过。NXT-013 白屏、上传对象链路、发布门禁和后续任务规划提交为
  `06548af`（`fix: close NXT-013 browser upload gate`），随后以 `--no-ff` 合并到
  `main`，主合并提交为 `ead066f`（`merge: close NXT-013 browser upload gate`）。
- 主仓库合并后回归：Control Plane check 与 25/25 tests 通过；Web lint、29/29 tests
  和 production build 通过；Infra CORS 3/3、出口策略 7/7、基础/manual Compose
  policy 与 static verify 通过。验证使用全新 `/tmp` 合成 env，结束后已清理。
- 主仓库与任务工作树在回写本记录前均无其他修改；未推送、未发布、未调用真实
  Provider、未读取真实密钥，也未删除手工测试 volume。下一入口是
  `PROVIDER-WAVE-HANDOFF.md` 与 `NXT-014-provider-contracts.md`。
