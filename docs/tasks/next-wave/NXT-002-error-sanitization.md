# NXT-002 错误脱敏与安全回归

状态：`planned`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/error-sanitization`
分支：`nxt/002-error-sanitization`

## 执行指令

开始前确认 `pwd`、分支和干净状态与上方一致，并从 `/home/angel/.codex/agents` 调用主责 `application-security-engineer`，辅助 `secrets-credential-hygiene-engineer`、`security-architect`、`api-platform-engineer`、`ai-engineer`。前置依赖：无。

必须读取：

- `/home/angel/AGENTS.md`
- `docs/next-wave-architecture.md`
- `docs/audits/2026-07-18-full-project-audit.md`
- Gateway、Media Worker、Control Plane、Contracts、E2E README 和错误处理源码

## 分工

- `application-security-engineer`：唯一实现 owner，完成跨语言 sanitizer 和代码级回归。
- `secrets-credential-hygiene-engineer`：定义 canary、敏感字段/值分类及秘密扫描证据。
- `security-architect`：复核日志、审计、内部 API 与外部 API 信任边界，不代写实现。
- `api-platform-engineer`：复核公开 error allowlist，不改业务状态。
- `ai-engineer`：提供全合成嵌套 Provider 错误形态，不接触真实响应。

## 范围

建立一份版本化、可跨 Python/Node 消费的 sanitizer policy 和合成 canary fixtures；分别在 Gateway、Worker、Control Plane API/日志/审计边界实现等价策略。覆盖 Bearer、API key、token/key/secret/password 字段、URL userinfo、签名查询值、headers、嵌套数组/对象、异常字符串和循环/超深对象。

允许修改：`components/contracts/security/**`、Gateway/Worker/Control Plane 的错误与日志边界、相关测试、E2E security fixtures/tests、本任务文件。

禁止：修改任务状态、业务 API、Provider 网络、基础设施；记录原始 payload；使用真实密钥或真实 Provider 错误；把“整段删除”作为唯一策略而破坏可诊断的安全字段。

## 验收

- 审计中 `token=SENSITIVE_CANARY` 两条复现路径转为负向回归且 canary 不泄漏。
- normalized error、API response、log、audit、fixture 中均不存在任何 canary 值。
- 只输出明确 allowlist 的诊断字段；原始 Provider payload 不能跨合同。
- Python 和 Node 实现通过同一 policy/fixture 集；深度、大小和异常对象有边界。
- Gateway、Worker、Control Plane、E2E 安全回归和秘密扫描通过；`git diff --check` 通过。

## 交接与 Git

追加统一交接字段并记录每个指定智能体的实际结论。先等待用户审阅；获得明确认可后才按 `RUNBOOK.md` 提交、同步和合并。

## 执行记录与交接

由任务智能体追加，保留以上指令。

### 2026-07-18 执行记录

- 执行时间：`2026-07-18 17:51:04 CST`
- 工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/error-sanitization`
- 分支：`nxt/002-error-sanitization`
- Gate：开始前 `pwd`、分支和干净状态均符合任务书；前置依赖为“无”。
- 任务状态：保持 `planned`，未修改状态，未提交、未同步、未合并，等待用户审阅。
- 安全约束：全程未调用真实 API，未使用真实密钥或真实 Provider 响应；E2E 依赖仅通过 `npm ci --offline --ignore-scripts` 从本地缓存恢复。

#### 统一交接字段

- `agent_invocations`：`application-security-engineer`（唯一实现 owner）、`secrets-credential-hygiene-engineer`、`security-architect`、`api-platform-engineer`、`ai-engineer` 均已按任务书实际调用并记录结论。
- `scope_completed`：完成版本化跨语言 sanitizer policy、合成 canary fixtures、Gateway/Worker/Control Plane API/日志/审计边界接入，以及 E2E 安全回归和秘密扫描。
- `files_changed`：`components/contracts/security/**`；Gateway/Worker/Control Plane 的错误与日志边界及相关测试；`components/e2e/test/evidence.js`、`components/e2e/test/error-sanitization.test.js`；本任务文件。
- `contracts_changed`：新增 sanitizer security policy/fixtures；公开错误仍遵循既有 v1 error schema allowlist，未修改业务状态合同、业务 API 或 Provider 网络合同。
- `verification`：Gateway `12/12`、Worker `30/30`、Control Plane `8/8`、E2E `12 pass/0 fail/2 existing skips`；gitleaks、detect-secrets、canary 扫描和 `git diff --check` 通过。
- `known_risks`：两个既有 E2E 环境 skip、其他任务拥有的 `coverage_gap`/`contract_drift` 注记，以及普通日志必须持续通过 `sanitizeForLog` 的约束。
- `next_owner`：用户审阅认可后由当前任务代理按 `docs/tasks/next-wave/RUNBOOK.md` 提交、同步 `main`、重跑验证并从主工作树合并。

#### 实现摘要

- 在 `components/contracts/security/v1/` 建立版本化 `sanitizer-policy.json`、运行时 fragments 合成的 `canary-fixtures.json` 和共享 Node sanitizer。
- Gateway Python sanitizer 消费同一 policy/fixtures，将 Provider 错误投影为公开 error allowlist；原始 code、payload、headers 和顶层 `provider_status` 不跨合同。
- Media Worker 在 Provider adapter、`WorkerError`、公开 contract、metadata、queue/DLQ 和日志输出边界执行等价策略；上游 401/403 统一为 Provider 失败语义，不伪装成调用者认证/权限错误。
- Control Plane 对公开错误、任务状态诊断和审计写入执行字段 allowlist；原始嵌套 Provider payload 不进入存储、API 或审计。审计读取逐条清洗，保留完整数量、顺序和对象类型。
- E2E 新增 normalized error、API、log、audit、DLQ 和 fixture 的完整 canary 负向回归及精确字段 allowlist 断言。
- 策略覆盖 Bearer/Basic/API key、token/key/secret/password/credential/signature 字段和值、headers、URL userinfo 和签名查询、JWT/PEM、嵌套数组/对象、异常字符串、循环、超深/超大对象、accessor、Proxy 和 hostile Mapping；执行顺序为先脱敏、后截断。

#### 指定智能体实际结论

- `application-security-engineer`：唯一实现 owner；完成跨 Python/Node policy、各组件边界接入和代码级回归。根据最终复核修复审计数组截断、hostile Proxy/Mapping、getter/toString 和 Provider 401/403 信任语义问题。
- `secrets-credential-hygiene-engineer`：定义运行时 fragments canary、敏感字段/值/header/query 分类和“先脱敏后截断”规则；复现审计 B-03 两条泄漏路径，并给出 gitleaks/detect-secrets 精确误报排除证据。
- `security-architect`：复核 Provider -> Gateway -> Worker -> Control Plane、公开 API、日志、queue/DLQ 和审计信任边界；最终 closure review 确认三个阻断项均关闭，无剩余 blocking，可交接。
- `api-platform-engineer`：确认公开错误以 `error.schema.json` 为唯一 allowlist，禁止 raw Provider 字段和顶层 `provider_status`；确认错误 code/HTTP 语义兼容且不修改业务状态。
- `ai-engineer`：提供全合成 nested Provider error、headers、userinfo/signature query、Error/cause、循环/超深/超大形态及预期安全输出；未接触真实响应。

#### 验证结果

- `python3 -m unittest discover -s tests -v`（Gateway）：`12/12` 通过。
- `npm test`（Media Worker）：`30/30` 通过。
- `npm test`（Control Plane）：`8/8` 通过，包含 300 条审计记录数量/顺序回归。
- `npm test`（E2E）：`12` 通过、`0` 失败、`2` 个既有环境 skip；新增安全回归通过。
- gitleaks：16 个变更/新增文件逐文件扫描，`0` 命中。
- detect-secrets `--no-verify`：精确排除三条已审计的合成/代码误报后 `results: {}`；未进行网络验证。
- `rg 'SENSITIVE_CANARY|NXT002_SYNTHETIC_CANARY'`：无完整 canary 字面量落盘。
- `git diff --check`：通过。

#### 已知限制与后续

- E2E 的两个既有 skip 为 real-Provider 显式禁用和 Renderer 固定工具链当前不可用；本任务未启用真实 Provider smoke，也未修改 Renderer。
- E2E 输出中既有 `coverage_gap`/`contract_drift` 注记仍由其他 next-wave 任务处理，不属于本任务范围。
- `WorkerError.cause` 仅保留在内部错误对象中；公开 contract、DLQ、API 和审计均不序列化，普通日志必须继续通过 `sanitizeForLog`，不得直接记录原始 Error。
- 当前工作树包含本任务预期修改和本执行记录；按任务书要求，等待用户明确认可后再按 `RUNBOOK.md` 提交、同步和合并。
