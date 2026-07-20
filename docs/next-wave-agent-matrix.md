# 下一轮智能体工作矩阵

本矩阵适用于 `docs/tasks/next-wave/` 的 NXT-001 至 NXT-021。首轮任务的历史矩阵仍保留在 `docs/agent-work-matrix.md`，不得把旧 `task/*` 分支当作下一轮分支。

## 主责与专项分工

| 项目 | 主责 | 辅助智能体 | 分工边界 |
|---|---|---|---|
| NXT-001 合同 | `api-platform-engineer` | `software-architect`, `ai-engineer`, `database-reliability-engineer`, `backend-architect` | API/Schema/事件 owner；架构、模型语义、迁移和消费者可实现性分别复核 |
| NXT-002 脱敏 | `application-security-engineer` | `secrets-credential-hygiene-engineer`, `security-architect`, `api-platform-engineer`, `ai-engineer` | sanitizer 实现；秘密分类、信任边界、公开错误字段和合成 Provider 错误分别复核 |
| NXT-003 HTTP | `backend-architect` | `application-security-engineer`, `api-platform-engineer`, `devops-automator` | 服务入口/身份/授权/健康；AppSec、合同和运行容器专项复核 |
| NXT-004 持久化 | `backend-architect` | `database-optimizer`, `database-reliability-engineer`, `application-security-engineer` | repository/事务；查询调优、恢复迁移和租户审计分别复核 |
| NXT-005 Worker durability | `backend-architect` | `database-reliability-engineer`, `ai-engineer`, `devops-automator` | durable queue/inbox/lease/receipt；恢复、Provider 状态接缝和 runtime 分别复核 |
| NXT-006 Provider transport | `ai-engineer` | `security-architect`, `application-security-engineer`, `video-streaming-engineer`, `backend-architect` | Provider 语义和 HTTP transport；SSRF、输入安全、媒体验证、取消/对象 adapter 分别复核 |
| NXT-007 Gateway | `backend-architect` | `api-platform-engineer`, `ai-engineer`, `secrets-credential-hygiene-engineer`, `software-architect`, `devops-automator` | New API runtime/bootstrap；合同、Agnes Video、secret、AGPL、可运维性分别复核 |
| NXT-008 Egress | `devops-automator` | `cloud-security-architect`, `infrastructure-maintainer`, `security-architect`, `secrets-credential-hygiene-engineer` | Compose/出口/诊断；网络策略、Docker 运维、威胁边界、私密配置分别复核 |
| NXT-009 Renderer | `video-streaming-engineer` | `backend-architect`, `test-automation-engineer` | FFmpeg/媒体可靠性；容器契约和回归证据分别复核 |
| NXT-010 Web runtime | `frontend-developer` | `ux-architect`, `accessibility-auditor`, `api-platform-engineer` | HTTP adapter/UI；工作流、WCAG/真实控件、合同消费分别复核 |
| NXT-011 Revision gate | `backend-architect` | `frontend-developer`, `short-video-editing-coach`, `application-security-engineer`, `accessibility-auditor` | 服务端 revision/approval/export 真相；前端接入、创作语义、越权、可访问性分别复核 |
| NXT-012 Stack recovery | `devops-automator` | `infrastructure-maintainer`, `cloud-security-architect`, `database-reliability-engineer`, `secrets-credential-hygiene-engineer` | 全栈 Compose/backup/restore；生命周期、网络、恢复一致性、secret 分别复核 |
| NXT-013 Release gate | `test-automation-engineer` | `api-tester`, `model-qa-specialist`, `test-results-analyzer`, `security-architect`, `accessibility-auditor` | 部署黑盒 E2E/CI；API、模型回放、证据判读、安全、浏览器可访问性分别复核 |
| NXT-014 Provider contracts | `api-platform-engineer` | `software-architect`, `ai-engineer`, `backend-architect`, `frontend-developer` | 共享 schema/OpenAPI owner；架构演进、模型输出、事务可实现性和 Web 消费性分别复核 |
| NXT-015 Project generation | `backend-architect` | `database-reliability-engineer`, `application-security-engineer`, `api-platform-engineer` | 项目 brief、任务和 revision 事务；迁移恢复、授权、合同一致性分别复核 |
| NXT-016 DeepSeek gateway | `backend-architect` | `ai-engineer`, `secrets-credential-hygiene-engineer`, `security-architect`, `api-platform-engineer` | Gateway channel/runtime owner；DeepSeek wire contract、secret、出口和内部 API 分别复核 |
| NXT-017 Multi-provider worker | `ai-engineer` | `backend-architect`, `video-streaming-engineer`, `application-security-engineer`, `model-qa-specialist` | Provider registry、DeepSeek/Agnes adapter 和 polling；runtime、媒体、脱敏和结构化输出分别复核 |
| NXT-018 Creative workflow Web | `frontend-developer` | `ux-architect`, `accessibility-auditor`, `api-platform-engineer`, `short-video-editing-coach` | 项目/描述/分镜/候选 UI；流程、WCAG、合同和创作语义分别复核 |
| NXT-019 Candidate render | `backend-architect` | `ai-engineer`, `video-streaming-engineer`, `database-reliability-engineer`, `application-security-engineer` | 候选生成编排和 render descriptor；Provider、媒体、事务恢复和授权分别复核 |
| NXT-020 Real provider runtime | `devops-automator` | `cloud-security-architect`, `secrets-credential-hygiene-engineer`, `infrastructure-maintainer`, `security-architect` | 独立 profile、egress 和运行手册；网络、secret、容器生命周期和信任边界分别复核 |
| NXT-021 Provider release gate | `test-automation-engineer` | `api-tester`, `model-qa-specialist`, `test-results-analyzer`, `security-architect`, `accessibility-auditor` | synthetic/real 浏览器门禁和 artifact；API、模型结果、证据、安全和可访问性分别复核 |

## 能力依据

角色均来自 `/home/angel/.codex/agents/*.toml`：

- `api-platform-engineer`：contract-first、OpenAPI、版本兼容和网关语义。
- `backend-architect`：服务端、数据库、API 和运行时边界。
- `ai-engineer`：模型部署与 Provider 集成、请求/状态/结果映射。
- `application-security-engineer`：代码级威胁建模、SAST/DAST 和安全修复。
- `security-architect`：跨系统信任边界、纵深防御和 SSRF/出口设计。
- `secrets-credential-hygiene-engineer`：秘密发现、注入、轮换和泄漏响应。
- `database-optimizer`：schema、索引、查询计划；`database-reliability-engineer`：迁移、备份、恢复和高可用。
- `video-streaming-engineer`：FFmpeg、转码、媒体质量和输出验证。
- `frontend-developer`：React/UI/性能；`ux-architect`：工作流；`accessibility-auditor`：WCAG 和辅助技术。
- `devops-automator`：基础设施自动化与 CI/CD；`infrastructure-maintainer`：运行可靠性；`cloud-security-architect`：云网络与容器安全。
- `test-automation-engineer`：Playwright、确定性测试、flake 和 CI；`api-tester`：API；`model-qa-specialist`：模型输出；`test-results-analyzer`：证据质量。

## 不应混用

- 只有 `api-platform-engineer` 可以发布共享合同；辅助角色不能静默改状态 enum 或错误码。
- `security-architect` 不代替 AppSec 写 sanitizer；`secrets-credential-hygiene-engineer` 不定义业务错误。
- `database-optimizer` 不签署恢复策略；DBRE 不负责查询调优。
- `ai-engineer` 不拥有通用 Control Plane/队列架构；`backend-architect` 不决定 Provider 模型语义。
- `devops-automator` 不改业务状态机；应用智能体不改宿主 Docker daemon。
- `frontend-developer` 不在浏览器侧补造授权、审核或导出真相。
- `test-results-analyzer`、`project-shepherd`、`git-workflow-master` 只做证据、状态或 Git 工作流，不改领域实现。

所有任务要求记录实际调用，而不是只在任务书中列名。辅助智能体的意见必须以交接记录中的结论和验证证据为准。
