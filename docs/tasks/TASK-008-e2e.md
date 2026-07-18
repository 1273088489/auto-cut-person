# TASK-008 End-to-End Verification

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/e2e

请先读取：
- /home/angel/AGENTS.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- components/e2e/README.md
- components/contracts/README.md

当前任务：
只负责 components/e2e。
由 test-automation-engineer 主责，api-tester、model-qa-specialist、test-results-analyzer 和 security-architect 分工负责 API、模型 fixtures、结果分析和安全回归。
建立不依赖真实 Provider 的契约测试、Provider replay fixtures、任务状态恢复测试、Renderer 媒体检查和 Web 核心流程 E2E。
真实 Provider smoke test 必须显式 opt-in、可关闭、限额并且不记录 key 或完整媒体响应。
所有失败都要给出可定位的组件、输入 fixture、期望状态和实际结果。
不要修改其他组件，不要写入真实 API key。

完成后报告：
- 修改文件
- 合同变化
- 验证命令和结果
- 未解决风险
- 下一步负责人
- 将以上完整报告追加到本文件末尾的“执行记录与交接”章节，不要删除或覆盖原始指令。
- 验证通过后在对应任务分支创建一个清晰的 Git commit。
```

验收重点：能证明成功、失败、重试、取消、超时和重复事件行为，而不是只测成功路径。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。

### 2026-07-18 执行记录

#### scope_completed

- 按任务矩阵调用 `test-automation-engineer` 主责，以及 `api-tester`、
  `model-qa-specialist`、`test-results-analyzer`、`security-architect` 辅助审查。
- 在 `components/e2e` 建立独立、可复现的 Node/Playwright 测试项目；所有
  Provider、媒体和 Web 数据均为本地合成 fixture，未调用真实 Provider API，
  未写入或输出真实密钥。
- 使用 AJV Draft 2020-12、format 校验和 YAML 解析验证 contracts v1 的 LLM、
  image、video、error、provider capability、event fixtures 与 OpenAPI 路径。
- 复用 media-worker 的 Agnes fixture transport、内存队列和私有对象存储，覆盖
  queued、in_progress、succeeded、failed、cancelled、expired、下载重试、重复
  submit、重复 webhook、缺失/错误签名和篡改 body。
- 验证 control-plane 幂等和有界重试，并将内存恢复限制标为 `coverage_gap`，
  将 contracts `in_progress` 与 control-plane `running` 差异标为
  `contract_drift`，没有用 E2E 适配层掩盖。
- 安装并校验 Renderer 锁定的 FFmpeg/ffprobe 工具链，执行三种画幅合成媒体的
  ffprobe、编码/音频检查与完整解码验证。
- 使用 Playwright 驱动 web-app 本地 mock，验证候选选择、渲染完成和预览核心
  流程；失败包装统一包含 component、fixture、expected、actual 和 category。
- 建立真实 Provider smoke 策略门：默认关闭；显式启用时仍要求预算开关、单次
  请求上限、成本上限、硬超时、HTTPS 非私网地址和环境注入 key。当前实现只
  验证门禁并始终跳过网络请求。

#### files_changed

- `components/e2e/README.md`
- `components/e2e/.gitignore`
- `components/e2e/package.json`
- `components/e2e/package-lock.json`
- `components/e2e/playwright.config.mjs`
- `components/e2e/fixtures/provider-replay-cases.json`
- `components/e2e/test/evidence.js`
- `components/e2e/test/contracts.test.js`
- `components/e2e/test/control-plane-recovery.test.js`
- `components/e2e/test/provider-replay.test.js`
- `components/e2e/test/real-provider-smoke.test.js`
- `components/e2e/test/renderer-media.test.js`
- `components/e2e/web/workflow.spec.ts`
- `docs/tasks/TASK-008-e2e.md`（仅追加本执行记录）

#### contracts_added_or_changed

- 无公共合同变更；未修改 `components/contracts` 或其他组件源码。
- 测试发现并保留以下合同风险：contracts/media-worker 使用 `in_progress` 和
  `expired`，control-plane/web 使用 `running` 且缺少 `expired`；contracts 的
  video model 为 `agnes-video-v2`，gateway/worker 部分路径使用
  `agnes-video-v2.0`。

#### verification_commands_and_results

- `cd components/e2e && npm install`：通过，安装 10 个锁定的测试依赖包。
- `cd components/web-app && npm ci`：通过，按现有 lockfile 安装 237 个包。
- `cd components/e2e && npm test`：13 项，12 通过，0 失败，1 跳过；跳过项为
  默认关闭的真实 Provider smoke。输出同时包含 1 个 `coverage_gap` 和 1 个
  `contract_drift` 证据，未计作合同已修复。
- 使用全合成环境变量运行 `npm run test:smoke`：门禁通过后仍按策略跳过网络，
  0 个真实请求。
- `cd components/e2e && npm run test:web`：Playwright desktop 1/1 通过。
- Renderer 锁定归档下载到 `/tmp` 后，通过
  `RENDERER_TOOLCHAIN_ARCHIVE=... npm run toolchain:install` 的大小、归档
  SHA-256、FFmpeg/ffprobe SHA-256 和许可证校验。
- `cd components/e2e && npm run test:renderer`：1/1 通过；既有
  `verify:fixtures` 完成 9:16、1:1、16:9 合成输出检查。
- `components/new-api-gateway`: Python unittest 8/8 通过。
- `components/control-plane`: Node test 5/5 通过。
- `components/media-worker`: Node test 21/21 通过。
- `components/renderer`: Node test 9/9 通过，`verify:toolchain` 通过且
  `hashesMatched: true`。
- `components/web-app`: ESLint 通过，Vitest 6/6 通过，TypeScript/Vite build
  通过。
- `git diff --check`：通过。

#### known_risks

- control-plane 的恢复测试只复用内存 Map，未证明 PostgreSQL/Redis 等生产
  durable adapter 的跨进程恢复，分类为 `coverage_gap`。
- contracts v1 与 control-plane/web 的 `in_progress`/`running`、`expired`
  状态漂移，以及 video model ID 漂移仍需组件 owner 统一。
- LLM/image 尚无与 video 同等级的完整异步规范化、持久化和恢复链路；当前 E2E
  只能证明合同 fixture，不应宣称真实 Provider replay 已贯通。
- Webhook HMAC 当前没有 timestamp/nonce 新鲜度控制，event ID 去重依赖当前
  inbox 持久化实现；需 media-worker owner 补充时间窗口和持久唯一约束。
- gateway/media-worker 的错误 message 清洗仍可能保留合成 canary 形式的
  token/key 文本；需对应组件 owner 统一脱敏。
- 生产 downloader 的逐跳 DNS/redirect SSRF 防护和实际媒体 magic-byte 校验
  仍需 media-worker/renderer owner 完成；本任务没有进行真实网络 fetch。

#### next_owner

- `backend-architect` / control-plane owner：统一任务状态合同并实现 durable
  recovery adapter 验证。
- `ai-engineer` / media-worker owner：补 webhook freshness、错误脱敏、逐跳
  SSRF 与媒体签名校验。
- `backend-architect` / new-api-gateway owner：统一 video model ID 和错误脱敏。
- `test-automation-engineer`：上述组件修复后重跑本 E2E gate，并在任何真实
  Provider smoke 实现前完成 host allowlist、成本核算和日志脱敏复核。
