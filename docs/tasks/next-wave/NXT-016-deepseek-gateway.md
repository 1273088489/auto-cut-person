# NXT-016 DeepSeek Gateway 与密钥边界

状态：`ready_for_review`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/deepseek-gateway`
分支：`nxt/016-deepseek-gateway`

## 执行入口与智能体

确认 NXT-014 已合并。主责 `backend-architect`；辅助 `ai-engineer` 复核 DeepSeek wire contract，`secrets-credential-hygiene-engineer` 复核 secret 注入，`security-architect` 复核 egress/redirect，`api-platform-engineer` 复核内部 Gateway API。

## 范围

- 在独立 New API/Gateway 边界新增 DeepSeek text channel 和内部非流式 chat endpoint。
- Base URL 固定为 `https://api.deepseek.com`，路径 `/chat/completions`，默认 model `deepseek-v4-flash`；模型由服务配置/registry 选择，不由 Web 任意透传。
- 支持 JSON Output、请求/响应上限、deadline、AbortSignal、usage 投影和脱敏错误；禁止 redirect 携带 Bearer。
- 新增独立 `deepseek_api_key` file secret 合同；不复用 Agnes key，不将 Provider key 放入 `.env`、channel fixture 或容器 inspect 可见环境变量。
- mock provider/fixture 覆盖成功、空 JSON、429、5xx、超时和敏感错误；不调用真实 DeepSeek。

允许修改：`components/new-api-gateway/**` 和本任务书。Infra 真实 profile 留给 NXT-020；共享合同变化交回 NXT-014。

## 验收与交接

- Gateway unit/contract/mock replay、secret/config 静态扫描、容器配置检查和 `git diff --check` 通过。
- 明确 NXT-017 使用的 internal endpoint、认证、timeout、error 和 usage wire shape。
- 用户审阅后提交 `feat: add NXT-016 DeepSeek gateway channel` 并合并。

## 执行记录与交接

由任务智能体追加。

### 执行记录（待用户审阅，未提交）

- `preflight`: `pwd` 为指定工作树；分支为 `nxt/016-deepseek-gateway`；开始时工作树干净。`main` 包含 NXT-014 合并提交 `c0d7c33`（`git branch --contains c0d7c33` 显示 `main`），因此依赖 Gate 通过；NXT-015 未作为阻塞依赖。
- `prerequisites_read`: 本任务书、`NXT-014-provider-contracts.md`、`PROVIDER-WAVE-HANDOFF.md`、架构书、下一轮架构书、Contracts README/DeepSeek capability fixture、Control Plane/Generation/Provider schema、Gateway README、ADR、Compose、runtime、secret entrypoint、mock/fixtures 与现有测试。
- `agent_reviews`: 主责 `backend-architect` 实现；`ai-engineer` 复核 DeepSeek wire、JSON output、usage 和 fixture；`secrets-credential-hygiene-engineer` 复核 file-secret/Compose/static scan；`security-architect` 复核 no-redirect/deadline/egress；`api-platform-engineer` 复核内部 auth/error/usage wire。辅助智能体均只读，未读取真实凭据或调用真实 API。
- `scope_completed`: 新增 credential-free `config/deepseek-channel.json` registry，固定 `https://api.deepseek.com/chat/completions`、`deepseek-v4-flash`、text-only/non-streaming/JSON output；新增认证的 `POST /internal/v1/deepseek/chat`。请求拒绝 caller provider/model/URL、媒体/tool content、stream 和未允许字段；上游请求强制 `response_format: {"type":"json_object"}`，有请求/响应上限、bounded `deadline_ms`，公共 transport 禁止 redirect 携带 Bearer。Worker 断开时 Gateway 监测连接关闭、取消请求上下文、停止等待上游并丢弃结果；上游操作继续受 deadline 约束。成功只投影 parsed non-empty JSON object、`model`、`finish_reason` 和 allowlisted usage；错误沿用脱敏 Gateway envelope。新增 `deepseek_api_key` Compose file-secret，未写入 `.env`、fixture 或 mock service；adapter 只接收其文件路径并通过 hardened secret entrypoint 复制后降权读取。
- `NXT-017_input`: 调用 `POST /internal/v1/deepseek/chat`，头部为 `Authorization: Bearer <worker_gateway_token>` 与可选 `X-Request-ID`；body 为 `{ "messages": [{"role":"system|user|assistant","content":"text"}], "max_output_tokens"?: 1..32768, "temperature"?: 0..2, "top_p"?: 0..2, "deadline_ms"?: 1..120000 }`。NXT-017 的 HTTP client AbortSignal 取消该内部请求，且应传递其剩余 deadline；Gateway 将 deadline 与本地 upstream timeout 取较小值。200 shape 是 `{model:"deepseek-v4-flash",json:object,finish_reason:string,usage?:{input_tokens:int,output_tokens:int}}`。错误 shape 是 `{error:{code,message,retryable,request_id,retry_after_seconds?}}`；常见映射为 401 `AUTHENTICATION_REQUIRED`、400 `INVALID_REQUEST`、422 `UNSUPPORTED_CAPABILITY`、429 `RATE_LIMITED`、502 `OUTPUT_VALIDATION_FAILED`/`PROVIDER_REJECTED`、503 `PROVIDER_UNAVAILABLE`、504 `PROVIDER_TIMEOUT`。NXT-017 必须继续按 NXT-014 对 description/storyboard closed schema 做业务验证，且不得发起自动付费修复调用。
- `verification`: `components/new-api-gateway/scripts/verify.sh` 通过（41 个 unit/replay tests、`compileall`、channel manifest check、Compose config、secret/config static scan、container-layout import 和 `git diff --check`）；所有 replay 使用 `.invalid` 或 in-memory synthetic transport，未调用真实 DeepSeek/API，未读取真实密钥。
- `known_limits`: 真正的受控 egress/real-provider profile、真实 file provision 和付费 smoke 均保留给 NXT-020/NXT-021；本任务没有创建 `.runtime/secrets/deepseek_api_key`。
