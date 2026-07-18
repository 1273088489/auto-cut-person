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
