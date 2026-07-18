# NXT-011 Revision、审核与导出服务端门禁

状态：`blocked_by_gate`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/revision-approval`
分支：`nxt/011-revision-approval`

## 执行指令

确认路径、分支和干净状态；确认 NXT-004、NXT-010 已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `backend-architect`，辅助 `frontend-developer`、`short-video-editing-coach`、`application-security-engineer`、`accessibility-auditor`。

读取 `/home/angel/AGENTS.md`、架构书、NXT-001/004/010 交接、Control Plane/Web README、OpenAPI、现有 candidate/render/approval/export 类型和测试。

## 分工

- `backend-architect`：唯一 owner，定义并实现 revision、render、approval、export 的服务端不变量和事务门禁。
- `frontend-developer`：只接入已发布 API 并补 UI 状态，不在客户端决定授权/审核真相。
- `short-video-editing-coach`：复核候选、分镜、模板和导出语义，避免技术状态误作创作语义。
- `application-security-engineer`：复核 tenant、审批主体、重放和越权。
- `accessibility-auditor`：复核审核控件的键盘/读屏状态。

## 范围

每次候选/分镜/模板变化创建新 revision，并使旧 render/export/approval 失效；approval 持久化且精确指向 revision + render；`createExport` 服务端拒绝未批准或过期 render；提供状态迁移、审计、重复请求和并发测试。前端只呈现服务端结果。

允许修改：Control Plane revision/approval/export 实现与测试、Web 对应调用/状态测试、必要的已发布合同变更（须由 `api-platform-engineer` 审阅）和本任务文件。

禁止：浏览器本地 approval 作为唯一门禁、复用旧 render、绕过 workspace authorization、真实媒体/Provider、修改基础设施。

## 验收

- 候选或 revision 变化后旧 render 不可用于预览/导出。
- 无服务端 approval、approval 主体不匹配、render 版本不匹配、重复/过期审批均被拒绝。
- 并发 revision、approval、export 请求具幂等和审计证据。
- Web 真实 UI 显示保存、待审、拒绝、重试和导出失败状态；可访问性回归通过。
- Control Plane/Web 最窄测试、API 合同验证和 `git diff --check` 通过。

## 交接与 Git

先等待用户审阅；认可后才提交并按 `RUNBOOK.md` 合并。

## 执行记录与交接

由任务智能体追加，保留以上指令。
