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
