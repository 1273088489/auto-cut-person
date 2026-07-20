# NXT-014 项目资料与多 Provider 合同

状态：`blocked_by_nxt013_merge`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/provider-contracts`
分支：`nxt/014-provider-contracts`

## 执行入口

确认 NXT-013 已合并到 `main`，工作树从该 merge commit 创建且干净。完整阅读 `PROVIDER-WAVE-HANDOFF.md`、架构书、Contracts README、Control Plane/OpenAPI、现有 generation/provider schema 和 NXT-013 交接。

主责 `api-platform-engineer`。辅助 `software-architect` 复核服务边界，`ai-engineer` 复核结构化输出与 capability，`backend-architect` 复核事务可实现性，`frontend-developer` 复核 Web 消费性。全部只在各自边界贡献，不并行改同一合同。

## 范围

- 发布 additive 项目 brief：行业、创作目的、自定义 label、目标受众和主推信息；description 保持顶层可编辑字段。
- 发布项目更新的版本/fencing 合同，以及描述优化、分镜生成、候选生成的 Control Plane operation 和 DTO。
- 定义 DeepSeek 描述建议结果，以及“一套四段分镜 + 三个方向”的 closed JSON schema；模型不生成内部 ID。
- 将 Provider identifier 和 capability 设计为可扩展值，兼容 DeepSeek、Agnes 和未来即梦/Seedance，不改变既有状态机。
- 明确任务成功对 revision/candidate asset 的服务端副作用、幂等和公开投影；原始 Provider payload、URL 和 credential 永不公开。
- 更新架构与合同说明，记录 DeepSeek 文本-only、Agnes polling-only 和人类确认边界。

允许修改：`components/contracts/**`、对应 contract E2E、`docs/architecture.md`、`docs/next-wave-architecture.md` 和本任务书。禁止实现 Control Plane、Worker、Gateway 或 Web；禁止真实 API/key。

## 验收与交接

- AJV/OpenAPI 引用、fixtures、向后兼容和所有消费者静态检查通过。
- 负向覆盖 custom label 条件、四段/三方向计数、长度限制、未知 Provider、敏感字段和无效 task effect。
- `npm` 合同门禁及 `git diff --check` 通过；报告记录每个智能体结论、接口变化和 NXT-015/016 的确切输入。
- 先等待用户审阅；认可后提交 `feat: define NXT-014 provider workflow contracts` 并按 RUNBOOK 合并。

## 执行记录与交接

由任务智能体追加，保留以上指令。

### 执行记录（待用户审阅，未提交）

- `agent_invocations`:
  - `api-platform-engineer`：已完整读取角色说明、任务书、交接、架构、RUNBOOK、矩阵及现有 Contracts/OpenAPI/schema/E2E；发布并验证本任务合同增量。
  - `software-architect`：只读复核确认 Contracts -> Control Plane -> Worker 边界；要求项目/version 与 revision fencing 一致、终态 effect 原子提交、公开 projection 不泄露 Provider 私有字段。
  - `ai-engineer`：只读复核确认 DeepSeek 必须 text-only/non-streaming/local JSON validation，模型输出不得含内部 ID，四场景/三方向为 closed exact-count schema；确认 Agnes polling-only 及 capability registry 语义。
  - `backend-architect`：只读复核确认 workspace-scoped idempotency replay 返回原 task/effect，candidate asset/receipt/projection/effect/success 同一验证后事务，stale fence 不得发布 effect。
  - `frontend-developer`：只读复核要求 workspace-scoped provider-neutral capability discovery、project update 返回 current revision fence、candidate 显式绑定已成功 storyboard task 和 direction index；均已纳入合同。
- `scope_completed`:
  - additive `Project.brief`（industry、creative purpose、conditional custom label、target audience、primary message），保持 top-level editable `description`。
  - fenced project update、`current_revision` fence、description suggestion/storyboard generation/candidate generation 三个幂等 Control Plane operation/DTO，及 provider-neutral capability discovery。
  - DeepSeek description suggestion 与 closed 一套四场景/三个方向 schema；模型 DTO 无内部 ID。provider identifier/capability 由可扩展 registry 声明控制，未知 capability 规范化为 `UNSUPPORTED_CAPABILITY`。
  - closed success effects，candidate asset + receipt + projection + effect + success 的 exactly-once 事务与公开投影规则；无 Provider raw payload、URL 或 credential。
- `files_changed`: `components/contracts/README.md`、`components/contracts/openapi/v1/control-plane.openapi.yaml`、`components/contracts/schemas/v1/{control-plane,generation,provider}.schema.json`、`components/contracts/fixtures/v1/{provider-capabilities,provider-capabilities-deepseek}.json`、`components/e2e/test/contracts.test.js`、`docs/{architecture,next-wave-architecture}.md`、本任务书。
- `contracts_changed`: 所有字段、DTO、operation 和 capability discovery 均为 `/v1` additive 合同。既有 task state enum、原有 Agnes LLM/image fixture capability 和既有资源字段未删除或改义。
- `verification`:
  - `node -e 'JSON.parse(...)'`：control-plane/provider schema JSON 解析通过。
  - `npm --prefix components/e2e run test:contracts`：7/7 通过；覆盖 AJV、OpenAPI refs、fixtures、消费者静态矩阵、敏感字段，以及 custom label、4/3 count、模型 ID、task effect state/kind/泄露、provider identifier 负向用例。
  - `git diff --check`：通过。
- `known_risks`: 此任务只发布合同与合成 fixture；NXT-015 尚未实现 fenced persistence/apply transaction，NXT-016 尚未实现 DeepSeek adapter。真实密钥、真实 Provider、Control Plane/Worker/Gateway/Web 均未读取、调用或实现。
- `next_owner`:
  - NXT-015 输入：实现 project brief 持久化、`If-Match`/revision fencing、人工 apply 产生 revision、workspace idempotency 与 closed task effect/candidate receipt 原子事务；实现 capability discovery 的 Control Plane 投影。
  - NXT-016 输入：实现 registry-selected DeepSeek `deepseek-v4-flash` text-only/non-streaming structured JSON adapter、能力 lookup `UNSUPPORTED_CAPABILITY` 与本地 `DescriptionSuggestion`/`StoryboardSuggestion` 验证；不得传送媒体 bytes/URL 或泄露 Provider payload。
