# NXT-016 DeepSeek Gateway 与密钥边界

状态：`blocked_by_nxt014`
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
