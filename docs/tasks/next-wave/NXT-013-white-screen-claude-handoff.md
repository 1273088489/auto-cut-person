# NXT-013 Web 白屏 + 上传链路历史交接（已完成归档）

> 归档状态（2026-07-20）：本文保留故障发现时的历史现场，正文中的“待修”“阻塞”与建议步骤均已由后续实现关闭，不再是当前执行指令。最终事实、根因、两次新根门禁和残余风险以 [NXT-013 正式执行记录](NXT-013-release-gate.md) 的“上传链路接手与发布门禁”为准。新工作从 [真实生成链路交接](PROVIDER-WAVE-HANDOFF.md) 和 NXT-014 开始。

## 交接状态摘要

本文件由 Claude Code 更新，移交给 Codex 继续。任务分两段：

1. **白屏修复：已完成并连续两次通过完整根门禁。**（详见下方“第一段”）
2. **手工浏览器测试暴露的素材上传链路问题：根因已定位并修复了核心 SigV4 缺陷，
   但端到端浏览器上传尚未在运行环境中验证通过，存在一个待查阻塞项。**（详见
   下方“第二段”，这是 Codex 需要接手的主要工作）

以上是交接创建时的历史状态。后续已完成 CORS 单一 owner、真实浏览器 signed PUT/GET、即时状态刷新和连续两次新根门禁；不要按本段旧状态重复排障。

## 任务边界（不变）

修复本地 synthetic Compose Web，并补上能阻止回归再次通过发布门禁的自动化检查。
不得调用真实 Provider、读取或输出真实密钥、删除 Docker volume、发布或推送远端。

## Git 与运行现场

- 主仓库：`/home/angel/projects/auto-cut2.0`
- 修复工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/release-gate`
- 分支：`nxt/013-release-gate`
- 手工测试 project：`auto-cut-manual-2760024`
- 临时 env：`/tmp/auto-cut-manual-2760024/.env`
- 临时 secrets：`/tmp/auto-cut-manual-2760024/secrets/`
- Web：`http://127.0.0.1:20249`；对象网关：`https://127.0.0.1:20245`
- Compose 服务当前均 healthy；`minio-init` 为 `Exited (0)`。

### 当前未提交改动（`git status`）

```
 M components/control-plane/src/object-store.js          # 第二段：SigV4 签名密钥修复 + 导出 deriveSigningKey
 M components/control-plane/test/object-store.test.js    # 第二段：新增 AWS SigV4 vector 回归
 M components/e2e/web/workflow.spec.ts                   # 第一段：强化白屏断言（已门禁验证）
 M components/infra/compose.yaml                          # 第二段：object-gateway 增加 OBJECT_GATEWAY_CORS_ORIGINS
 M components/infra/minio/worker-policy.json              # 第二段：IAM 路径 workspaces/*/provider-results/* -> private/*
 M components/infra/object-gateway/server.mjs             # 第二段：增加 CORS 处理（有待修问题，见下）
 M components/infra/scripts/bootstrap.sh                  # 第二段：写入 OBJECT_GATEWAY_CORS_ORIGINS
 M components/web-app/src/App.tsx                          # 第二段：upload/export 后做全量 refreshWorkspace
 M components/web-app/src/api/httpControlPlane.test.ts    # 第一段：same-origin base URL 回归（已门禁验证）
 M components/web-app/src/api/httpControlPlane.ts         # 第一段：normalizeBase same-origin（已门禁验证）
 M components/web-app/src/main.tsx                         # 第一段：adapter 初始化兜底（已门禁验证）
 M docs/tasks/next-wave/NXT-013-release-gate.md           # 第一段执行记录已追加
?? docs/tasks/next-wave/NXT-013-white-screen-claude-handoff.md  # 本文件
```

调试用临时脚本已清理，无遗留 `.mjs`（`components/infra/object-gateway/server.mjs`
是正式文件）。

---

## 第一段：白屏修复（已完成，勿重做）

### 根因

`components/web-app/src/api/httpControlPlane.ts` 的 `normalizeBase()` 对 runtime
注入的 `controlPlaneBaseUrl: "/api"` 调用 `new URL("/api")`（无 origin），浏览器同步
抛 `TypeError: Failed to construct 'URL': Invalid URL`，发生在 `root.render()` 之前，
`#root` 永远为空。原 Playwright 只断言 `body` 可见，空应用被误判为通过。

### 已落地修复

- `httpControlPlane.ts`：`normalizeBase` 接受 `/api`、`/api/` 等 same-origin 根相对
  地址（用 dummy origin 解析），拒绝 `api`、`//host`、非 HTTP(S)、credential、query、
  fragment；`/api/` 生成 `/api/v1/...` 无双斜杠。
- `main.tsx`：adapter 同步初始化包 try/catch，失败渲染脱敏“运行配置不可用”页，
  不产生空 `#root`。
- `httpControlPlane.test.ts`：新增 same-origin 请求路径回归 + 不安全 URL 拒绝矩阵。
- `workflow.spec.ts`：新增非空 `#root`、React shell 可达（移动端先点汉堡再验
  `aside[aria-label="工作流导航"]`）、首屏 `/api/v1/...` 全部 <400、`pageerror` 和
  console error 断言。

### 验证证据（第一段）

- Web 窄回归：`npm run lint` 通过、`npm test` 25/25、`npm run build` 通过。
- 修复前浏览器证据：`pageerror = "Failed to construct 'URL': Invalid URL"`、`#root` 空。
- 修复后浏览器证据：无 page/console error、`#root` 非空、nav 可达、6 条 `/api/v1/...`
  首屏请求全部 200 且无双斜杠。
- Playwright desktop 1440x900 + Pixel 7：2/2 通过。
- 完整根门禁连续两次通过：
  - `/tmp/nxt013-white-screen-gate-1`：`passed=38 failed=0 skipped=0 retried=0`、
    `coverage_gap=0 contract_drift=0 secret_matches=0 axe_violations=0`、
    Playwright 2/2、`required_artifacts=15`。
  - `/tmp/nxt013-white-screen-gate-2`：同上，`gate=passed`。

第一段结论：白屏已修复、已门禁验证。`NXT-013-release-gate.md` 已追加对应执行记录。

---

## 第二段：素材上传链路（Codex 需接手）

用户在浏览器手工测试时报告两个现象：
1. 素材一直“卡在上传中”，换其他文件提示“上传失败”，拖拽也失败。
2. 操作成功/失败的状态不即时更新，必须手动刷新页面才显示。

### 已定位的四个缺陷与状态

**缺陷 A（核心根因，已修已单测验证）— SigV4 签名密钥推导错误**

`components/control-plane/src/object-store.js` 的 `signingKey()`：

```js
// 修复前（错误）：中间步骤用 hex 字符串当 key
return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), "aws4_request", true);
// 修复后（正确）：每步都用上一步的原始二进制 digest 当 key
return hmac(hmac(hmac(hmac(`AWS4${secret}`, date, true), region, true), service, true), "aws4_request", true);
```

AWS SigV4 要求每步 HMAC 以上一步的**原始二进制** digest 为 key；原代码只有最后一步
传 `raw=true`，中间三步用 hex 字符串，导致签名密钥错误，MinIO 对所有签名 URL 返回
`403 SignatureDoesNotMatch`。这是上传失败的真正根因。

- 该 bug 从未被测试发现：原 `object-store.test.js` 只断言签名**格式**
  (`/^[0-9a-f]{64}$/`)，且没有任何 integration/门禁测试对 MinIO 做过真实签名
  PUT/GET。
- **已用运行中的 MinIO 二分验证**：同一 key/secret，旧签名器 PUT → 403；
  新签名器（中间步骤 raw）PUT → 200。
- **已加回归**：`object-store.test.js` 新增 “SigV4 signing key matches the AWS
  documented derivation vector”，断言 `deriveSigningKey("wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY","20150830","us-east-1","iam")`
  == `c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9`（AWS 官方
  vector，已独立计算核对），并反向断言 hex-chaining 会得到不同（错误）结果。
- `object-store.js` 新增 `export function deriveSigningKey(...)` 仅用于测试。
- control-plane 已重建并 recreate，`npm run check && npm test` 25/25 通过（含新
  vector 测试）。

**缺陷 B（已修已核对）— MinIO worker IAM 策略路径不匹配**

`components/infra/minio/worker-policy.json` 原 resource 为
`arn:aws:s3:::__BUCKET__/workspaces/*/provider-results/*`（旧设计遗留），但实际
object key 是 `private/{workspaceId}/{purpose}/{assetId}`（purpose = source / render）。
即使签名正确，路径也不在策略允许范围内。已改为
`arn:aws:s3:::__BUCKET__/private/*`，动作保持
`s3:AbortMultipartUpload, s3:GetObject, s3:ListMultipartUploadParts, s3:PutObject`。
注意：MinIO 不支持 `s3:HeadObject`（HEAD 用 `s3:GetObject`），不要加。
已在运行 project 重跑 minio-init（`--profile application run --rm minio-init`）应用；
`mc admin policy info local autocut-worker` 确认新策略生效。修复缺陷 A 后，签名 403
变为签名 200，证明 A+B 组合已让 PUT 通过（node 侧 `ignoreHTTPSErrors` 环境）。

**缺陷 C（已修，但有一个待修子问题）— 对象网关缺 CORS**

浏览器从 `http://127.0.0.1:20249` PUT 到 `https://127.0.0.1:20245` 是跨 origin，
PUT 带 `Content-Type` 会触发 CORS 预检；`object-gateway/server.mjs` 原本零 CORS
处理。已改为：
- 读 `OBJECT_GATEWAY_CORS_ORIGINS`（逗号分隔白名单，不使用 `*`，因签名 URL 在 query
  带凭证语义）。
- `OPTIONS` 预检直接在网关回 204 + CORS 头（不转发给 MinIO）。
- `compose.yaml` 的 object-gateway 增加 `OBJECT_GATEWAY_CORS_ORIGINS`，
  `bootstrap.sh` 写入该值，运行 project 的 `.env` 已手工补
  `OBJECT_GATEWAY_CORS_ORIGINS=http://127.0.0.1:20249`。
- 预检已验证：`curl -X OPTIONS` 返回 204，头含
  `Access-Control-Allow-Origin: http://127.0.0.1:20249` 等。

> **待修子问题 C1（重要）**：代理**响应**（非预检）目前用
> `{ ...response.headers, ...corsHeaders(origin) }` 注入 CORS 头，而 MinIO 自身也会
> 回 `Access-Control-Allow-Origin`，导致响应出现**重复的 ACAO 头**
> （实测 `http://127.0.0.1:20249, http://127.0.0.1:20249`）。浏览器对重复 ACAO 会
> 判为 CORS 失败（"Failed to fetch"）。**Codex 需修正 server.mjs 的代理响应分支**：
> 先剥离上游的 CORS 相关头再注入自己的（或仅当上游没有时才注入）。建议做法：
> 从 `response.headers` 删除 `access-control-*` 后再展开，或统一由网关掌管 CORS。

**缺陷 D（已修，待端到端确认）— 前端状态不刷新**

`components/web-app/src/App.tsx` 原 upload 成功只做乐观 `setData` 拼接，失败则不更新；
`hasActiveTasks` 轮询只覆盖 render/export 任务，不覆盖资产上传状态，且 abort 失败时
资产永久停留 `uploading`。已改为 upload（及 export 创建）完成/失败后调用
`setData(await api.refreshWorkspace())`，与 storyboard/candidate 操作一致，确保服务端
真实状态（含失败资产）即时同步。web 已重建，窄回归通过（lint + 25 test + build）。

### 当前阻塞项（Codex 首要任务）

用浏览器脚本（Playwright，`ignoreHTTPSErrors: true`）跑完整
create→PUT→complete 时，稳定在**第一步 create asset 的 `fetch` 报
`TypeError: Failed to fetch`**（同源 `/api/v1/workspaces/{ws}/assets` POST）。但：
- 同源 GET（readyz、projects）经 `/api` 代理返回 200；
- 用 curl 直接对 `/api` 代理 POST 空 body，返回 control-plane 的
  `400 "Request body is required"`——**说明 `/api` 代理本身是通的，请求确实到达
  control-plane**。

因此 create 的 "Failed to fetch" 更可能是浏览器侧的运行期问题，怀疑方向（未证实）：
1. 我在流程中途多次 recreate 了 control-plane / object-gateway 容器，web 容器内的
   反向代理可能缓存了旧 upstream IP（需确认 web 如何反代 `/api`：Nginx？Node？
   我尚未定位到 web 容器的代理配置文件，`grep proxy_pass` 未命中，需进一步查
   `components/web-app` 的运行时反代实现或 compose 里 web 的启动方式）。
2. 或 CORS 子问题 C1 影响到某些请求（但 create 是同源，理论上不该受 CORS 影响，
   除非 preflight 逻辑误伤同源——需核对 server.mjs 是否只对跨 origin 生效）。
3. 也可能是我反复 recreate 后该 project 处于中间态，建议 Codex **先整体
   `down`（不加 -v，保数据卷）再按 manual runbook 重新 `up -d --build --wait`**，
   拿到干净现场再判断，而不是在我留下的半重建状态上继续。

### 建议给 Codex 的实施顺序

1. 先修 **C1 重复 ACAO**：改 `server.mjs` 代理响应分支，剥离上游 `access-control-*`
   再注入网关自己的 CORS 头；对同源请求不应强加/误伤。
2. 用 manual runbook（`docs/tasks/next-wave/NXT-013-manual-test.md`）**干净重启**整个
   `auto-cut-manual-*` project（`down` 不带 -v，再 `up -d --build --wait`），确保所有
   容器用最新镜像且 upstream IP 一致。注意 `.env` 需含
   `OBJECT_GATEWAY_CORS_ORIGINS=http://127.0.0.1:${WEB_PORT}`（bootstrap.sh 已会写，
   但复用旧 `.env` 时要确认）。
3. 复现浏览器 create→PUT→complete：确认 create 200、PUT 200（签名+策略+CORS）、
   complete 返回 `status: "ready"`。可用临时 Playwright 脚本（放在
   `components/e2e/` 下才能 resolve `@playwright/test`；`page.goto` 用
   `domcontentloaded` 而非 `networkidle`，因应用 2s 轮询导致网络永不 idle）。
4. 真机浏览器手工验证一遍完整旅程：上传
   `components/web-app/public/fixtures/synthetic-preview.mp4` → 生成 → 渲染 → 预览 →
   批准 → 导出下载；确认状态无需手动刷新即更新（缺陷 D）。首访需先接受
   `https://127.0.0.1:20245/healthz` 的自签名证书例外。
5. **补自动化门禁覆盖**（关键，当前最大缺口）：现有 Playwright 完全不测上传/媒体
   旅程，所以缺陷 A（SigV4）这种致命 bug 能一路通过门禁。Codex 应在
   `components/e2e/web/workflow.spec.ts` 或新 spec 增加真实签名对象往返
   （create→PUT→complete→下载）的断言，使缺陷 A/B/C 在修复前稳定失败、修复后稳定
   通过。当前只加了 control-plane 层的 AWS vector 单测（能抓 A），但 B/C 属于 infra/
   网关层，需要部署后 e2e 才能覆盖。
6. 重跑组件窄回归 + 完整根门禁两次：
   ```
   cd components/web-app && npm run lint && npm test && npm run build
   cd components/control-plane && npm run check && npm test
   cd components/infra && ./scripts/verify.sh        # 含 compose/policy static
   cd <repo> && RELEASE_GATE_ARTIFACT_DIR=/tmp/nxt013-upload-gate-1 scripts/verify.sh
   RELEASE_GATE_ARTIFACT_DIR=/tmp/nxt013-upload-gate-2 scripts/verify.sh
   git diff --check
   ```
   注意：`worker-policy.json`、`compose.yaml`、`bootstrap.sh`、`server.mjs` 的改动会
   被 infra static analyzer 检查（`components/infra/scripts/check-compose.py`
   有 manual override policy：额外网络只能含 web + object-gateway，发布端口须绑
   `127.0.0.1`）。新增的 `OBJECT_GATEWAY_CORS_ORIGINS` 若被 analyzer 视为未知字段，
   需相应放行。

### 验证命令（沿用）

重建单个服务（不删卷）：
```bash
cd /home/angel/projects/auto-cut2.0-next-worktrees/release-gate/components/infra
compose=(docker compose --project-name auto-cut-manual-2760024 \
  --env-file /tmp/auto-cut-manual-2760024/.env \
  -f compose.yaml -f compose.manual.yaml \
  --profile gateway --profile application --profile synthetic)
"${compose[@]}" build web object-gateway control-plane
"${compose[@]}" up -d --no-deps --force-recreate web object-gateway control-plane
# 重新应用 IAM 策略：
"${compose[@]}" run --rm minio-init
```

宿主健康检查（绕代理）：
```bash
curl --noproxy '*' -fsS  http://127.0.0.1:20249/readyz
curl --noproxy '*' -kfsS https://127.0.0.1:20245/healthz
```

MinIO 策略核对：
```bash
"${compose[@]}" run --rm --no-deps --entrypoint /bin/sh minio-init -ec '
  mc alias set local http://minio:9000 "$(cat /run/secrets/minio_root_user)" "$(cat /run/secrets/minio_root_password)" >/dev/null
  mc admin policy info local autocut-worker'
```

## 历史记录要求

NXT-013 执行记录（`NXT-013-release-gate.md`）已追加第一段白屏事实与两次门禁结果。
第二段（上传链路）**尚未**写入该执行记录——请 Codex 在缺陷 A–D 全部端到端验证通过、
且新门禁连续两次通过后，再把以下事实追加进去，不得提前声称完成：

- 手工浏览器发现素材上传卡死/失败。
- 根因：control-plane SigV4 `signingKey` 中间 HMAC 用 hex 而非 raw digest，MinIO 全部
  `403 SignatureDoesNotMatch`；叠加 worker IAM 策略路径错配与对象网关缺 CORS。
- 旧证据失效范围：无任何测试对 MinIO 做真实签名对象往返，故上传链路从未被门禁覆盖；
  但这不否定后端、migration、Renderer、Provider replay 等独立测试结果，也不否定第一段
  白屏修复的门禁结论。
- 最终修复 commit、control-plane test 数、新增 e2e 上传断言、两次新 gate artifact 与
  analyzer counts。
- 真实 Provider 继续 `not_run_policy`。

按 `docs/tasks/next-wave/RUNBOOK.md` 等待用户审阅后再提交合并；不要推送、发布或调用
真实 Provider。建议修复提交信息（第二段）：

```text
fix: correct SigV4 signing key derivation and object upload path
```
