# 下一轮工作方案

架构依据：[下一轮项目架构书](../next-wave-architecture.md)<br>
执行入口：[next-wave/TASK-INDEX.md](next-wave/TASK-INDEX.md)<br>
Git 手册：[next-wave/RUNBOOK.md](next-wave/RUNBOOK.md)<br>
智能体矩阵：[next-wave-agent-matrix.md](../next-wave-agent-matrix.md)

上一版 9 项草案已根据审计证据和智能体职责重新拆为 13 个单一主责项目。拆分原则是把 HTTP 运行时与数据库持久化、Worker 持久化与 Provider 网络、Gateway 与宿主出口、集成栈与发布门禁分别隔离，减少一个任务跨越过多故障域。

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

## 执行波次

1. Gate A：并行执行 NXT-001、NXT-002，分别审阅并合并。
2. Gate B：执行 NXT-003、NXT-007、NXT-009；NXT-004 仅在 NXT-003 合并后开始。
3. Gate C：依次执行 NXT-005、NXT-006、NXT-008；互不依赖的任务可并行。
4. Gate D：执行 NXT-010，再执行 NXT-011。
5. Gate E：执行 NXT-012，最后执行 NXT-013。

任何任务出现合同变化，先由 NXT-001 的合同 owner 复核；出现真实凭证、付费请求、生产配置、公开网络暴露或不可逆数据操作，必须按 `/home/angel/AGENTS.md` 停止并请求确认。

## 智能体组织规则

- 每个任务只有一个实现主责，辅助智能体按任务书中的专项边界贡献或复核。
- 所有指定智能体必须从 `/home/angel/.codex/agents/<agent>.toml` 调用，并在交接记录中列出实际调用及结论。
- `software-architect` 只复核边界与 ADR；`security-architect` 只复核信任边界；`test-results-analyzer` 只判读证据；`git-workflow-master` 只处理 Git 流程。
- 辅助智能体不得静默修改不归本任务所有的合同、状态机、基础设施或产品代码。

## 凭证闸门

NXT-002、NXT-007、NXT-008 和 NXT-013 的本地合成门禁全部通过前，不得初始化真实 Agnes/DeepSeek 凭证。真实 Provider smoke 需要用户另行明确批准，不因完成本计划而自动获得授权。
