# NXT-007 New API 固定版本、渠道初始化与 Video adapter

状态：`blocked_by_gate`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/gateway-bootstrap`
分支：`nxt/007-gateway-bootstrap`

## 执行指令

确认路径、分支和干净状态；确认 NXT-001、NXT-002 已合并并快进。调用 `/home/angel/.codex/agents` 中主责 `backend-architect`，辅助 `api-platform-engineer`、`ai-engineer`、`secrets-credential-hygiene-engineer`、`software-architect`、`devops-automator`。

读取 `/home/angel/AGENTS.md`、架构书、ADR-001、NXT-001/002 交接、New API README、Docker Compose、Agnes adapter/source、Infra gateway profile 和 AGPL notices。

## 分工

- `backend-architect`：唯一实现 owner，负责 release runtime、幂等 bootstrap 和内部 gateway endpoint。
- `api-platform-engineer`：复核 channel/API 映射与版本合同。
- `ai-engineer`：负责 Agnes Video submit/poll/result adapter 和脱敏 replay fixture。
- `secrets-credential-hygiene-engineer`：复核 secret file、日志、inspect 和 rotation 边界。
- `software-architect`：复核 AGPL 隔离、升级路径和不复制上游源码。
- `devops-automator`：复核可重复启动、health/readiness 和容器生命周期。

## 范围

固定经审阅的 New API release（优先 digest；若受上游限制必须记录理由），验证 release-specific env、schema、health、channel API；实现可重复、可 diff 的 Agnes LLM/Image channel bootstrap，并把 Agnes Video adapter 作为明确运行时组件接入。提供无真实 key 的 mock Provider proof 和 AGPL source/license 记录。

允许修改：`components/new-api-gateway/**`、其 Compose/配置/adapter/fixtures、必要许可证说明和本任务文件。

禁止：真实 key、真实 Provider request、修改 Control Plane/Worker/Web/Renderer、把 Provider 私有错误原样输出、把未审阅 tag 宣称为 immutable digest。

## 验收

- 空环境配置检查、health、channel bootstrap 重复执行和 diff 均通过。
- LLM、Image、Video submit/poll、错误、超时和能力限制由 mock replay 证明；Image response mode 保留在正确字段。
- 不在 compose rendering、logs、fixtures、handoff 中出现 credential；secret 注入可解释且最小化。
- New API 与 Worker 的内部 endpoint、超时、认证和错误 contract 有文档。
- Python 单测、compile、Compose 静态验证、秘密扫描和 `git diff --check` 通过。

## 交接与 Git

先等待用户审阅。获得明确认可后才提交并按 `RUNBOOK.md` 合并；不要因为 mock 通过就初始化真实 Agnes。

## 执行记录与交接

由任务智能体追加，保留以上指令。

### 2026-07-18 执行记录

- 执行时间：`2026-07-18 21:43:39 CST`
- 工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/gateway-bootstrap`
- 分支：`nxt/007-gateway-bootstrap`
- Gate：`pwd`、分支和初始干净状态符合任务书；`main` 已包含 NXT-001 merge `c94bf48` 和 NXT-002 merge `2128f8b`；开始时 `main...HEAD` 为 `0/0`。
- 任务状态：实现与本地验证完成，未提交、未同步、未合并，等待用户审阅。
- 安全约束：全程仅使用合成 fixture、保留域 `.invalid` 和本机 loopback mock；未调用真实 Provider API，未读取、写入或使用真实密钥。

#### 统一交接字段

- `agent_invocations`：
  - 主责 `backend-architect`：唯一实现 owner，完成 release runtime、channel bootstrap、内部 endpoint、Video adapter、mock 和测试。
  - `api-platform-engineer`：复核 alias/API/Image 字段、状态、幂等与错误合同；最终确认无组件内 blocker。
  - `devops-automator`：复核 Compose、profiles、network、health/readiness 和 lifecycle；确认独立组件静态门禁通过，并指出 Infra 旧 profile 尚未集成。
  - `cloud-security-architect`：复核 raw New API 隔离、Worker 访问面、secret file、non-root/read-only/capability 和许可证事实。
  - `secrets-credential-hygiene-engineer`：复核 build context、secret 最小挂载、日志/fixture/SQLite、rotation/revocation 和秘密扫描；最终无 blocker。
  - 本轮按用户明确指定的上述主责/辅助角色执行；所有辅助角色均为只读复核。
- `scope_completed`：固定经审阅 New API release；建立隔离 Compose runtime；实现可执行、幂等、可 diff 的 LLM/Image channel bootstrap；发布 Worker-facing LLM/Image/Video adapter；提供无网络 unit replay、内部 mock Provider 和本机 loopback HTTP proof；修正上游许可证记录。
- `files_changed`：
  - Runtime/Compose：`Dockerfile`、`docker-compose.yml`、`.dockerignore`、`.env.example`、`.env.mock.example`、`.gitignore`。
  - 配置/来源：新增 `config/agnes-channels.json`、与共享合同逐字一致的 `config/sanitizer-policy.json` runtime snapshot、`UPSTREAM-SOURCE.md`；删除不可执行且漂移的 `config/agnes-channels.yaml`；更新 `LICENSE-AGPLv3-NOTICE.md` 和 `README.md`。
  - 实现：`src/agnes_contract.py`、`src/bootstrap_channels.py`、`src/gateway_runtime.py`、`src/mock_provider.py`。
  - 脚本：`scripts/bootstrap-local.sh`、`scripts/bootstrap-mock.sh`、`scripts/new-api-entrypoint.sh`、`scripts/verify.sh`。
  - Fixtures/tests：新增 `fixtures/video.request.json`、`tests/test_bootstrap_channels.py`、`tests/test_gateway_runtime.py`，更新 `tests/test_agnes_contract.py`。
- `contracts_changed`：
  - New API 固定为 `calciumion/new-api:v0.8.4.2@sha256:12c9737a7359a6f275b8b1c019bdb1f90f206bb85f8d74004efa4a7effe332ea`；source tag/commit 为 `v0.8.4.2@2a1ed607380b34bd9a95572fd3aa3ccda9596d10`。
  - 内部 alias 唯一映射到 `Agnes-2.0-Flash`、`Agnes-Image-2.0-Flash`、`Agnes-Video-V2.0`；禁止大小写或 `.0` 隐式容忍。
  - Image 内部请求只接受 `extra_body.response_format=url`，仅在 New API HTTP wire 边界 flatten 为 `response_format`。
  - Video 保存 `task_id + video_id`，按 `video_id` 轮询；`queued/in_progress/completed/failed` 保持 Provider 层语义，`completed` 仅表示 output-ready，不提升为产品 `succeeded`。
  - Worker endpoint 为 `/internal/v1/llm/chat`、`/internal/v1/images/generations`、`/internal/v1/videos`、`/internal/v1/videos/{video_id}` 和 `/result`；除 health 外要求独立 Bearer token，超时默认 15 秒且有界。
  - Video submit 在 Provider 调用前写入 SQLite `pending` reservation；并发同键只提交一次，timeout/network/不确定 5xx 保持 pending 防重复，明确 `429` 释放 reservation 并按 `Retry-After` 允许同键重试。
  - 公开错误只保留 `code/message/retryable/request_id/retry_after_seconds` allowlist；Provider payload/header/私有错误不跨边界。
- `verification`：
  - `./scripts/verify.sh`：通过，Python `30/30`；包含 compileall、manifest 空环境检查、Compose 静态配置、外部 secret 目录 `0700`/文件 `0600` 回归、canonical/runtime sanitizer policy `cmp`、staged 容器布局 import 和 `git diff --check`。
  - `shellcheck scripts/*.sh`：通过。
  - 默认、`bootstrap`、`mock` 及组合 profiles 的 `docker compose ... config --quiet`：通过。
  - 本机 loopback mock HTTP runtime：readiness `200`；LLM 和 Image replay 成功；Video submit 返回双 ID，同键返回 `Idempotent-Replay: true`；poll 依次为 `queued -> in_progress -> completed`；rate-limit 返回 `429`、`Retry-After: 60` 和 `retry_after_seconds: 60`。
  - `gitleaks detect --source components/new-api-gateway --no-git --redact`：`0` 命中。
  - `detect-secrets` 的 4 条结果均为已审计误报：公开 source commit、license SHA-256、源码中的同一 commit，以及 userinfo 拒绝单测。
  - credential/canary 正则扫描：无命中；尾随空白扫描：无命中；最终 `git diff --check`：通过。
- `known_risks`：
  - Docker daemon socket 无权限，未实际执行 image build/pull、Compose `up --wait`、容器 health、UID 65532、read-only rootfs、capability 或 `docker inspect/logs` 运行验证；这些只具有 source/Compose 静态证据，未伪称容器实跑通过。
  - 未使用真实 New API admin/relay token，未对固定 New API 容器执行真实 channel API `apply -> noop diff`；幂等 bootstrap 由 fake admin client 单测证明。
  - `components/infra` 的既有 gateway profile 仍是旧 `v0.8.4` raw New API 路径，且不消费本任务 adapter。该文件不在本任务允许修改范围内；在 NXT-012 对齐前不得把 Infra gateway profile 作为 NXT-007 已完成路径。
  - Adapter `/health/ready` 只证明自身 secret/config/SQLite；数据库、新 API liveness 和 channel all-noop diff 是分层 readiness，Worker 不得只凭 adapter readiness 推断 LLM/Image 上游可用。
  - 上游 `v0.8.4.2` 根许可证实际为 Apache-2.0，而非早期架构假设的 AGPLv3；组件文档已保留旧链接并纠正事实，仍维持进程和网络隔离。
  - SQLite 幂等存储仅支持单 adapter 进程；水平扩展需共享事务存储、pending reconciliation 和 retention policy。
  - New API 固定 release 只支持运行时 `SQL_DSN`/`SESSION_SECRET` 环境变量；wrapper 避免值进入 Compose `Config.Env`，但本机 Docker 管理员仍可读取进程环境，已列入信任边界。
- `next_owner`：
  - 用户审阅认可后，当前任务代理按 `docs/tasks/next-wave/RUNBOOK.md` 提交、同步最新 `main`、重跑门禁并由主工作树合并。
  - `cloud-security-architect` / NXT-008：在真实 Provider 获批前实现受控 HTTPS egress、重定向/DNS 复核和运行时容器安全证据。
  - `devops-automator` / NXT-012：将 `components/infra` gateway profile 对齐到本任务固定 digest、adapter、bootstrap、secret 和 readiness 合同。
  - `media-worker` 后续 owner：只消费本文档化的内部 adapter，不直接访问 raw New API admin/web 或 Agnes Video 私有接口。
