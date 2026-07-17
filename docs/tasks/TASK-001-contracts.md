# TASK-001 Contracts

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/contracts

请先读取：
- /home/angel/AGENTS.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- components/contracts/README.md

当前任务：
只负责 components/contracts。
由 api-platform-engineer 主责，software-architect 和 ai-engineer 做边界与结构化输出复核。
建立版本化的 OpenAPI、任务状态、事件信封、Provider 能力声明、错误码和脱敏 fixtures。
先定义 Agnes LLM、Agnes Image、Agnes Video 的统一内部请求/响应模型；不要调用真实 API。
不要修改其他组件，不要写入真实 API key，不要引入未记录的产品范围。

完成后报告：
- 修改文件
- 合同变化
- 验证命令和结果
- 未解决风险
- 下一步负责人
- 将以上完整报告追加到本文件末尾的“执行记录与交接”章节，不要删除或覆盖原始指令。
- 验证通过后在对应任务分支创建一个清晰的 Git commit。
```

验收重点：其他组件可以只依赖合同，不需要读取 Provider 私有响应格式。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。

### 2026-07-18 执行记录

- `scope_completed`: 完成 `components/contracts` 的 v1 内部合同；未调用真实 API，未写入或使用真实密钥，未修改其他组件。
- `files_changed`:
  - `components/contracts/README.md`
  - `components/contracts/openapi/v1/openapi.yaml`
  - `components/contracts/schemas/v1/generation.schema.json`
  - `components/contracts/schemas/v1/event.schema.json`
  - `components/contracts/schemas/v1/provider.schema.json`
  - `components/contracts/schemas/v1/error.schema.json`
  - `components/contracts/schemas/v1/task-state.schema.json`
  - `components/contracts/errors/v1/error-codes.yaml`
  - `components/contracts/fixtures/v1/{llm,image,video}-{request,response}.json`
  - `components/contracts/fixtures/v1/job-state-changed-event.json`
  - `components/contracts/fixtures/v1/provider-capabilities.json`
  - `components/contracts/fixtures/v1/error-response.json`
- `contracts_added_or_changed`:
  - OpenAPI `3.1.0` `/v1/generations` submit/get/cancel 接口，统一 bearer 认证、幂等键和错误响应引用。
  - Agnes LLM、Image、Video 的统一内部请求模型，以及统一 `GenerationJob`/`GenerationResult` 响应；任务状态为 `queued -> in_progress -> succeeded|failed|cancelled|expired`。
  - 事件信封包含事件 ID、类型、版本、工作区、主题、幂等键和规范化 data，不含原始 Provider 响应。
  - Provider 能力声明、错误码与重试语义；Provider job ID 仅以不透明 `external_job_id` 暴露。
  - 脱敏 fixtures 覆盖三类请求/成功响应、状态变更事件、能力声明和可重试错误。
- `verification_commands_and_results`:
  - `pwd && git branch --show-current && git status --short --branch`：目录正确，分支为 `task/contracts`，初始工作区干净。
  - Python `json`/`jsonschema` 校验：14 个 JSON 文件可解析；请求、响应、事件、能力和错误 fixtures 全部通过 Draft 2020-12 校验。
  - Python `yaml.safe_load`：OpenAPI 与错误码 YAML 可解析，OpenAPI 版本和 3 个 v1 路径已检查。
  - `git diff --check`：通过。
- `known_risks`: 尚未接入各下游组件的消费者测试；OpenAPI 引用解析依赖下游工具对相对 JSON Schema `$ref` 的支持；真实 Agnes 字段映射、限额和 webhook 签名仍需在网关/worker 的本地 mock fixture 中复核。
- `next_owner`: `new-api-gateway` 由 `backend-architect` 依据本合同实现 Agnes 适配；`media-worker` 由 `ai-engineer` 消费任务状态、事件信封和脱敏结果；`test-automation-engineer` 后续补充跨组件合同回放测试。

### 2026-07-18 返工记录（按角色重新执行）

- `agent_invocations`:
  - 主责：`api-platform-engineer`，定义位置 `/home/angel/.codex/agents/api-platform-engineer.toml`；复核并修正状态机、版本化 OpenAPI 和错误响应覆盖。
  - 边界复核：`software-architect`，定义位置 `/home/angel/.codex/agents/software-architect.toml`；检查依赖方向、重试父子任务关系和事件信封边界。
  - 结构化输出复核：`ai-engineer`，定义位置 `/home/angel/.codex/agents/ai-engineer.toml`；检查 Agnes LLM/Image/Video 模型、结构化输出约束和多模态脱敏输入。
- `scope_completed`: 按任务要求重新读取全部前置文档并完成三角色复核；仅修改 `components/contracts`，以及本任务文档末尾的本次交接记录；未调用真实 API，未使用真实密钥。
- `files_changed`: 在既有合同基础上，复核涉及 `components/contracts/README.md`、`openapi/v1/openapi.yaml`、`schemas/v1/generation.schema.json`、`schemas/v1/event.schema.json`、`schemas/v1/provider.schema.json`、`fixtures/v1/llm-request.json`、`fixtures/v1/provider-capabilities.json`；其余 v1 合同与 fixtures 保持并纳入统一校验。
- `contracts_added_or_changed`:
  - README 与 Schema/OpenAPI 对齐完整状态转移：`queued`/`in_progress` 可进入规范化终态，重试通过 `parent_job_id` 关联原任务。
  - `GenerationJob` 保留不透明 `external_job_id`，不暴露 Provider 私有响应字段；Provider 能力声明补齐 `estimate_cost` 和 `verify_webhook` 操作语义。
  - 事件 `data` 改为封闭的规范化字段集合（状态、尝试次数、结果、错误），拒绝原始 Provider payload、凭据和签名 URL。
  - LLM `ChatMessage` 支持文本或内部 `asset_id` 图像部件；`output=json` 强制 `output_schema`，`output=text` 禁止携带结构化 Schema；fixture 使用合成资产引用。
  - OpenAPI 补齐 Provider rejected、output validation failed 等规范化 502 响应。
- `verification_commands_and_results`:
  - `pwd && git branch --show-current && git status --short --branch`：工作目录正确，分支为 `task/contracts`；返工开始时仅有本任务既有合同/交接变更，无其他路径修改。
  - Python `json`/`yaml`/`jsonschema` 校验：14 个 JSON、2 个 YAML 可解析，9 个 v1 fixtures 全部通过 Draft 2020-12 校验。
  - 结构化输出负向回归：缺失 `output_schema`、文本输出携带 Schema、未声明 Provider 字段均被拒绝。
  - 事件脱敏负向回归：`raw_provider_response` 注入被拒绝；OpenAPI v1 路径及本地 response `$ref` 全部可解析。
  - `git diff --check`：通过。
- `known_risks`: 下游尚未接入消费者合同回放；复杂结构化 JSON Schema 的 `$defs/$ref` 组合仍需网关适配层测试；OpenAPI 外部 JSON Schema `$ref` 的工具兼容性需在下游 CI 固化。
- `next_owner`: `backend-architect` 负责 gateway 消费并映射 Provider；`ai-engineer`/`media-worker` 消费规范化任务和事件；`test-automation-engineer` 添加跨组件合同回放及 Provider mock 测试。
