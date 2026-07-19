# NXT-010 Web 真实运行时接入

状态：`completed`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/web-integration`
分支：`nxt/010-web-integration`

## 执行指令

确认路径、分支和干净状态；确认 NXT-004、NXT-006、NXT-007 已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `frontend-developer`，辅助 `ux-architect`、`accessibility-auditor`、`api-platform-engineer`。

必须读取 `/home/angel/AGENTS.md`、`/home/angel/docs/platforms/web.md`、架构书、NXT-003/004/006/007 交接、Web README、package/lockfile、Vite/Playwright 配置和既有 components。

## 分工

- `frontend-developer`：唯一实现 owner，负责 HTTP adapter、UI 状态和真实媒体控件。
- `ux-architect`：复核上传、进度、保存/同步、空/错/重试和网络恢复流。
- `accessibility-auditor`：实测键盘、焦点、读屏名称、字幕/控件、响应式和对比度。
- `api-platform-engineer`：只复核已发布 API 使用，不在 Web 中补造服务端语义。

## 范围

替换 `createMockControlPlane()` 为可配置 HTTP adapter；实现 signed upload、任务 polling/SSE、真实 `<video>` preview、signed export download、session/401、重试和 truthful save/sync state。Web 只调用 Control Plane，不持有 Provider、数据库、MinIO root 或 New API secret。

允许修改：`components/web-app/**`、必要的 Web e2e fixtures 和本任务文件。

禁止：修改 Control Plane API/合同、在浏览器侧绕过授权/approval、直接访问 Provider/MinIO 管理面、提交真实 endpoint/key、引入新 UI framework/router/state manager。

## 验收

- synthetic Control Plane 上新项目能签名上传、提交生成、看到真实状态、播放真实媒体并下载签名导出。
- loading/empty/error/unauthorized/offline/retry 状态可操作，旧 mock 不再是默认路径。
- desktop/mobile、键盘、焦点、字幕和 axe 测试通过；无 hard sleep。
- `npm run lint`、`npm test`、`npm run build`、目标 Playwright 和 `git diff --check` 通过。

## 交接与 Git

先等待用户审阅；认可后才提交并按 `RUNBOOK.md` 合并，列出服务端尚未提供的字段而不是在前端猜测。

## 执行记录与交接

由任务智能体追加，保留以上指令。

### 2026-07-19 合同阻断执行记录

- 执行时间：`2026-07-19 16:35:00 CST`。
- Gate：`pwd` 为 `/home/angel/projects/auto-cut2.0-next-worktrees/web-integration`，分支为 `nxt/010-web-integration`，开始前工作树干净；当前分支与 `main@b39e2cd` 对齐。`main` 已包含 NXT-003 `635b99b`、NXT-004 `d444b14`、NXT-005 `7107661`、NXT-006 `1272cb8`、NXT-007 `acb8940`、NXT-008 `a177e0b`、NXT-009 `b39e2cd`。
- 任务结果：`blocked_by_contract`。当前已发布 Control Plane v1 无法支持 NXT-010 的 signed upload、可恢复工作区、真实媒体预览和导出历史验收；按任务书“列出服务端尚未提供的字段而不是在前端猜测”以及 RUNBOOK 合同停止条件，组件实现未开始，等待用户审阅。
- 安全约束：全程仅做仓库内只读合同/源码复核；未调用真实或合成 API，未读取或使用真实密钥、Provider 响应或用户媒体。

#### 统一交接字段

- `agent_invocations`：
  - 主责 `frontend-developer`：完整读取角色定义、`/home/angel/AGENTS.md`、Web 平台指南、架构书、NXT-003/004/006/007 交接、Web README、package/lockfile、Vite/Playwright/TypeScript/ESLint 配置、全部既有组件和测试，并逐项对照 Control Plane OpenAPI、Schema、HTTP DTO 与 README；确认不能用 Web-local JSON、`metadata` 或 `Task.result` 补造缺失合同。
  - `ux-architect`：只读复核上传、加载/刷新、进度、保存/同步、空/错/401/离线/重试和导出流程；确认完整验收被合同阻断。可独立落地的 HTTP 基础适配、集合 polling 和离线提示不足以构成 NXT-010 完成态。
  - `accessibility-auditor`：只读复核键盘、焦点、读屏名称、响应式、对比度、字幕和 axe 边界；确认当前 CSS 演示预览不是 `<video>`，且合同没有 preview/caption 来源，因此真实媒体、字幕与对应 WCAG 验收不可执行。
  - `api-platform-engineer`：逐 operation 复核已发布 v1 与实现，确认二者一致且没有可供 Web 使用的隐藏 endpoint；结论为必须由 Contracts/Control Plane owner additive 发布缺失能力，Web 不得猜测。
- `scope_completed`：完成路径、分支、工作树、全部依赖 Gate、四个指定角色、全部强制前置文档、Web 现状和公开 API 可实现性核对；完成阻断证据与恢复执行边界交接。`components/web-app/**` 未修改。
- `files_changed`：仅 `docs/tasks/next-wave/NXT-010-web-integration.md`（本执行记录）。
- `contracts_changed`：无；未修改 `components/contracts/**` 或 Control Plane。当前已发布能力仅足以支持 Bearer principal/401、workspace ID/role、project list/create、revision list/create、task list/create/cancel、approval create、export create，以及已知 export ID 的 signed download。
- `verification`：
  - `pwd`、分支、初始 `git status --short --branch`：通过。
  - 依赖 Gate：逐提交执行 `git merge-base --is-ancestor <commit> main`，NXT-003 至 NXT-009 全部通过；`main...HEAD` 为 `0/0`。
  - OpenAPI/实现一致性静态复核：确认 Control Plane HTTP runtime 仅发布 OpenAPI 所列路由，没有可复用的隐藏 Web endpoint。
  - `components/web-app` 的 `npm run lint`、`npm test`、`npm run build` 和 Playwright 未运行：组件未产生实现变更，且现有测试只验证 mock/CSS 演示；运行并通过也不能证明被阻断的真实上传、媒体或下载验收，按“不做多余测试”未执行。
  - 未启动开发服务器、Control Plane、数据库、对象存储或 Provider mock；未进行任何网络请求。
- `known_risks`：
  - Signed upload 完全缺失：`POST /assets` 仅接受 `upload_intent`，Asset 响应没有 `upload_url`、method、headers、expiry 或 upload token；没有上传完成/中止接口、asset list/get、上传/扫描状态，也不公开 name/content type/byte size。
  - 工作区无法真实重建：项目和 revision/task 可列表，但没有 asset、approval 或 export list/get；刷新后无法恢复素材、审批 ID/状态和导出历史。Principal membership 也没有 workspace name。
  - Web 所需项目 brief、Storyboard、Candidate、选中项、render stages/detail 等没有结构化公开 Schema。Project 只有 name/description；将这些值私自编码进开放的 manifest/input/result/metadata 会形成未发布服务端语义。
  - 任务可用 `GET /tasks` 做集合 polling，但没有单任务 GET 或 SSE，也没有 typed progress/stages。失败任务合同要求新 attempt + parent task，而 createTask 不接受 parent、无 retry operation，不能 truthful 实现重试链。
  - 没有 preview/media endpoint 或 `preview_url`、expiry、MIME、尺寸、时长、caption track URL/language/kind。Task 公开投影还明确剔除 `object_key`、`result_url` 和 `signed_url`，不能为 `<video>` 猜来源。
  - Export 只有 create 和已知 ID 的 download；没有 list/get/status。虽然 download 成功可返回 `download_url` 和 expiry，但无法可靠轮询 queued export 或刷新恢复历史。
  - Session 只有 Bearer principal 校验，没有 login/refresh/logout operation；操作期 401 的重新认证必须由尚未发布的宿主会话边界提供。
  - 当前 UI 顶部“已保存”是硬编码，预览是 CSS 画面/自制按钮，approval checklist 是本地状态；在合同补齐前不得把它们作为真实同步、媒体或服务端审核证据。
- `next_owner`：
  - `api-platform-engineer` / Contracts owner：additive 发布 signed upload intent 响应与 complete/abort、asset list/status；发布可恢复的 approval/export read/list/status；定义 Web 业务 projection、任务 retry/parent attempt、preview media/caption 合同和宿主 session 边界。
  - `backend-architect` / Control Plane owner：在合同发布后实现上述 operation/DTO、短期对象 URL 和上传/预览授权，不把对象管理面或 Provider 字段暴露给浏览器。
  - `frontend-developer`：合同与 Control Plane 实现合并后重新执行 NXT-010 Gate，再实现可配置 HTTP adapter、signed upload、集合或已发布事件 polling、真实 `<video>`/字幕、signed export download、401/offline/retry 和 truthful save/sync；随后运行任务书规定的最窄 Web 验证。

当前未提交、未同步、未合并，等待用户审阅。

### 2026-07-19 Web 实现、审阅与合并交接

- 用户已明确审阅通过并授权提交、合并；NXT-010 Web 实现已从合同阻断恢复并完成。
- `agent_invocations`：`frontend-developer` 完成 HTTP adapter、宿主运行时配置、真实媒体控件、轮询、离线/401/重试和导出下载；本任务代理完成合成 Control Plane/媒体 Playwright fixture、回归测试、文档和最终门禁。UX/accessibility/API 边界沿用前置复核结论，未新增服务端语义。
- `scope_completed`：生产入口不再默认实例化 mock；仅通过 `window.__AUTO_CUT_CONFIG__`、宿主 `getAccessToken()` 和已发布 Control Plane v1 DTO 工作。实现 signed upload intent/PUT/complete/abort、revision projection、task polling/retry、approval/export/signed download、真实 `<video>`/字幕轨道、同步状态和网络/401 错误边界。Playwright 使用 `.invalid` 合成 Control Plane 与仓库内合成 MP4/VTT，不访问真实服务。
- `files_changed`：`components/web-app/**`（HTTP adapter、类型/mock、入口、页面/CSS、单测、E2E、README、合成媒体 fixture）以及本任务书。
- `contracts_changed`：无。`Project.description` 持久化主推信息；表单中的 `category`、`audience` 仅保留在当前浏览器会话，刷新后不声称可恢复，待未来 additive 合同支持后再持久化。
- `verification`：`npm run lint` 通过；`npm test` 通过（2 files、12/12）；`npm run build` 通过；`npm run test:e2e` 通过（desktop/mobile 各 workflow 与 axe，共 4/4）；`git diff --check` 通过。E2E 验证键盘导航、响应式无横向溢出、字幕轨道、视频 `readyState`/尺寸和实际播放；所有网络均为 synthetic route。
- `known_risks`：session 生命周期仍由宿主负责续期；签名地址和媒体 URL 由 Control Plane 提供并在 adapter 中要求 HTTPS；`.invalid` fixture 不能替代生产对象存储/Provider runtime。当前 branch 合并后需在主仓库重跑 Web 最窄门禁。
- `next_owner`：后续由宿主集成提供真实 runtime config/session，由部署环境提供 Control Plane 与对象存储；Contracts/Control Plane owner 若发布项目 category/audience 的 additive projection，Web 可在不猜测语义的前提下接入。

### 2026-07-19 Control Plane 合同前置恢复记录

- 执行时间：`2026-07-19`。
- `agent_invocations`：`api-platform-engineer` 完成 additive v1 合同；`backend-architect` 完成 synthetic Control Plane memory/HTTP 与 PostgreSQL adapter/migration；`frontend-developer`、`ux-architect`、`accessibility-auditor` 保持 NXT-010 组件边界复核，未修改 Web 组件。
- `scope_completed`：补齐 workspace reload、asset list/get、signed upload intent、upload complete/abort、asset status/media/caption projection、task get/retry/parent attempt、typed progress/stages、approval/export list/get/status、workflow projection；session 生命周期在合同 README 中明确仍由宿主注入/续期 Bearer。
- `files_changed`：前置分支 `/tmp/auto-cut2.0-web-runtime-prereq` 修改 `components/contracts/README.md`、`components/contracts/openapi/v1/control-plane.openapi.yaml`、`components/contracts/schemas/v1/control-plane.schema.json`、`components/e2e/test/contracts.test.js`、`components/control-plane/README.md`、`components/control-plane/src/http.js`、`components/control-plane/src/index.js`、`components/control-plane/src/postgres.js`、`components/control-plane/test/http.test.js`、`components/control-plane/test/postgres.integration.test.js`，新增 `components/control-plane/migrations/004_web_runtime_contract.sql` 与对应 guarded down script。
- `contracts_changed`：仅 additive v1；signed URL 使用 synthetic HTTPS `.invalid` signer，媒体/字幕/导出投影不暴露 object key、Provider URL、原始响应或私密 headers；未调用真实 API/Provider、未使用真实密钥或真实用户素材。
- `verification`：Control Plane `npm run check` 通过；`npm test` 18/18 通过；`components/e2e` `npm run test:contracts` 6/6 通过；PostgreSQL `npm run test:integration` 3/3 通过；`git diff --check` 通过。PostgreSQL 集成覆盖迁移并发/校验和、004/003/002 条件回滚、上传与媒体投影持久化、任务投影/重试、重启恢复、授权、幂等、fencing、deadline、审计和分页。
- `known_risks`：前置分支尚未提交/合并；synthetic signed URLs 指向 `.invalid`，Web e2e 需由 fixture/route interception 提供合成对象响应，不得把它们当作真实对象存储；Control Plane 仍不调用 Provider；session 生命周期仍由宿主负责 Bearer 注入与续期。
- `next_owner`：用户审阅前置合同与 Control Plane 变更；审阅通过后提交并按 RUNBOOK 合并前置分支至 `main`，在本工作树重新核对 NXT-003 至 NXT-009 Gate；随后由 `frontend-developer` 恢复 NXT-010，实现 HTTP adapter、真实 `<video>`/字幕、轮询、离线/401/重试和 signed download。NXT-010 Web 组件当前仍未修改。

#### PostgreSQL 集成环境补充

- 用户已启动一次性 `postgres:16.4-alpine3.20` 容器并确认 `healthy`，使用本地 `127.0.0.1:37917` 和合成凭证。
- 首次人工执行因连接字符串中的密码被空格拆开而返回 PostgreSQL `28P01`；改用连续的合成密码后用户确认原始版本 3/3 通过。该失败不是代码、迁移或网络错误。
- 最终审计修复了 004 回滚残留复合唯一约束、复合外键 `SET NULL` 误清空非空 workspace、内存适配器过期签名 URL 不刷新，以及 projection/caption 输出边界；并新增签名 URL 过期刷新与 004 独立回滚断言。
- 修复后普通沙箱复跑仍按预期在本地端口返回 `EPERM`；获得受控本地网络权限后由任务代理执行同一命令，最终 3/3 通过（总耗时约 2.34 秒）。仅连接 `127.0.0.1:37917`，未连接外网、真实数据库、Provider 或对象存储。
