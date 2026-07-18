# NXT-013 跨服务 E2E、CI 与发布门禁

状态：`blocked_by_gate`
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

允许修改：`components/e2e/**`、根级 `scripts/verify*`、`.github/workflows/**`、测试/CI 文档和本任务文件。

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
