# 下一轮工作方案

架构依据：[下一轮项目架构书](../next-wave-architecture.md)<br>
执行入口：[next-wave/TASK-INDEX.md](next-wave/TASK-INDEX.md)<br>
Git 手册：[next-wave/RUNBOOK.md](next-wave/RUNBOOK.md)<br>
智能体矩阵：[next-wave-agent-matrix.md](../next-wave-agent-matrix.md)

上一版 9 项草案已根据审计证据和智能体职责重新拆为 13 个单一主责项目。NXT-001 至 NXT-013 负责合成运行栈和发布门禁；其后新增 NXT-014 至 NXT-021，负责项目资料、DeepSeek 文本生成、Agnes Video V2.0、候选媒体、渲染接缝和经明确授权的真实 Provider smoke。拆分原则是把合同、业务持久化、Provider 语义、Web 工作流、运行网络和发布证据分别隔离，避免一个任务跨越过多故障域。

| ID | 小项目 | 唯一主责 | 依赖 |
|---|---|---|---|
| NXT-001 | 合同、状态和迁移统一 | `api-platform-engineer` | 无 |
| NXT-002 | 错误脱敏与安全回归 | `application-security-engineer` | 无 |
| NXT-003 | Control Plane HTTP 与身份边界 | `backend-architect` | 001, 002 |
| NXT-004 | Control Plane PostgreSQL 持久化 | `backend-architect` | 003 |
| NXT-005 | Worker 队列、租约与恢复 | `backend-architect` | 004 |
| NXT-006 | Provider 传输、安全下载与私有写入 | `ai-engineer` | 002, 005 |
| NXT-007 | New API 固定版本、渠道初始化与 Video adapter | `backend-architect` | 001, 002 |
| NXT-008 | 受控出口与 Docker 网络修复 | `devops-automator` | 007 |
| NXT-009 | Renderer 生产可靠性加固 | `video-streaming-engineer` | 001 |
| NXT-010 | Web 真实运行时接入 | `frontend-developer` | 004, 006, 007 |
| NXT-011 | Revision、审核与导出服务端门禁 | `backend-architect` | 004, 010 |
| NXT-012 | 全栈 Compose、备份与恢复 | `devops-automator` | 004-011 |
| NXT-013 | 跨服务 E2E、CI 与发布门禁 | `test-automation-engineer` | 001-012 |
| NXT-014 | 项目资料与多 Provider 合同 | `api-platform-engineer` | 013 |
| NXT-015 | Control Plane 项目与生成事务 | `backend-architect` | 014 |
| NXT-016 | DeepSeek Gateway 与密钥边界 | `backend-architect` | 014 |
| NXT-017 | Worker 多 Provider 与 Agnes 轮询 | `ai-engineer` | 015, 016 |
| NXT-018 | 项目、描述优化与分镜 Web 流程 | `frontend-developer` | 015, 017 |
| NXT-019 | 候选媒体、私有资产与渲染接缝 | `backend-architect` | 017, 018 |
| NXT-020 | 真实 Provider runtime 与受控出口 | `devops-automator` | 016, 017, 019 |
| NXT-021 | 全链路 E2E、真实 smoke 与发布门禁 | `test-automation-engineer` | 018-020 |

## 执行波次

1. Gate A：并行执行 NXT-001、NXT-002，分别审阅并合并。
2. Gate B：执行 NXT-003、NXT-007、NXT-009；NXT-004 仅在 NXT-003 合并后开始。
3. Gate C：依次执行 NXT-005、NXT-006、NXT-008；互不依赖的任务可并行。
4. Gate D：执行 NXT-010，再执行 NXT-011。
5. Gate E：执行 NXT-012，最后执行 NXT-013。
6. Gate F：NXT-013 合并后执行 NXT-014；NXT-015 与 NXT-016 仅在合同合并后并行。
7. Gate G：执行 NXT-017，再执行 NXT-018；NXT-019 在真实候选工作流明确后开始。
8. Gate H：执行 NXT-020，最后执行 NXT-021。真实付费 smoke 只在 NXT-021 的显式闸门内运行。

NXT-014 之后出现共享合同变化，由 NXT-014 的合同 owner 复核；不得回写已合并迁移或借用开放 JSON 字段隐藏新语义。出现真实凭证、额外付费请求、生产配置、公开网络暴露或不可逆数据操作，必须按 `/home/angel/AGENTS.md` 停止并请求确认。

## 智能体组织规则

- 每个任务只有一个实现主责，辅助智能体按任务书中的专项边界贡献或复核。
- 所有指定智能体必须从 `/home/angel/.codex/agents/<agent>.toml` 调用，并在交接记录中列出实际调用及结论。
- `software-architect` 只复核边界与 ADR；`security-architect` 只复核信任边界；`test-results-analyzer` 只判读证据；`git-workflow-master` 只处理 Git 流程。
- 辅助智能体不得静默修改不归本任务所有的合同、状态机、基础设施或产品代码。

## 真实链路决策

- DeepSeek 统一使用 `deepseek-v4-flash`；不写死即将弃用的 `deepseek-chat`。
- 项目资料使用行业分类与创作目的两级结构，两级均支持自定义 label。
- 描述优化先预览，用户确认后才替换原文。
- 脚本生成一次产出一套四段可编辑分镜和三个表达方向。
- 用户确认一个方向后才创建一个 Agnes 视频任务；Agnes 只使用轮询，不实现 Webhook。
- Provider registry 必须允许以后新增即梦、Seedance 等 adapter，Web 不包含 Provider 私有分支。

## 凭证闸门

NXT-002、NXT-007、NXT-008 和 NXT-013 的本地合成门禁全部通过前，不得初始化真实 Agnes/DeepSeek 凭证。真实 Provider smoke 需要用户另行明确批准，不因完成本计划而自动获得授权。

NXT-021 已获得一次受限真实 smoke 的产品授权，但仍必须满足技术闸门：NXT-014 至 NXT-020 已合并、synthetic 全链路通过、独立 real-provider profile 已验证不会把密钥挂入 synthetic 容器、用户已自行写入 secret 文件。一次 smoke run 最多发起两次 DeepSeek completion 和一个 Agnes 视频创建；失败不得自动创建新的付费任务。
