# TASK-002 New API Gateway

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/new-api-gateway

请先读取：
- /home/angel/AGENTS.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- docs/decisions/ADR-001-new-api-gateway.md
- components/new-api-gateway/README.md
- components/contracts/README.md

当前任务：
只负责 components/new-api-gateway。
由 backend-architect 主责，api-platform-engineer、ai-engineer、security-architect 和 secrets-credential-hygiene-engineer 分工复核。
基于 New API 的已发布版本设计本地隔离部署；验证 Agnes LLM 和 Agnes Image 的兼容/自定义渠道；设计 Agnes Video 的任务适配边界：POST /v1/videos、保存 task_id/video_id、轮询 /agnesapi?video_id=、状态和结果 URL 映射。
优先复用 New API，不要复制其源码到主应用；若必须改源码，只创建最小隔离补丁并保留 AGPLv3 说明。
只使用占位符或本地环境变量，不读取、打印或提交真实 API key。
不要修改其他组件。

完成后报告：
- 修改文件
- 合同变化
- 验证命令和结果
- 未解决风险
- 下一步负责人
- 将以上完整报告追加到本文件末尾的“执行记录与交接”章节，不要删除或覆盖原始指令。
- 验证通过后在对应任务分支创建一个清晰的 Git commit。
```

验收重点：能用脱敏 fixtures 证明三类请求、错误和视频轮询映射，不要求真实付费调用。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。

### 2026-07-18 执行记录

#### scope_completed

- 已在 `task/new-api-gateway` 分支、指定 worktree 内完成 `components/new-api-gateway` 的本地隔离部署骨架与 Agnes 合同回放验证。
- 已实际调用指定智能体：`backend-architect`（主责）、`api-platform-engineer`、`ai-engineer`、`security-architect`、`secrets-credential-hygiene-engineer`。
- 未调用真实 API，未读取、打印或提交真实 API key；所有 provider URL、密钥和响应均为占位符或脱敏 fixture。

#### files_changed

- `components/new-api-gateway/README.md`
- `components/new-api-gateway/docker-compose.yml`
- `components/new-api-gateway/.env.example`
- `components/new-api-gateway/.gitignore`
- `components/new-api-gateway/LICENSE-AGPLv3-NOTICE.md`
- `components/new-api-gateway/config/agnes-channels.yaml`
- `components/new-api-gateway/src/__init__.py`
- `components/new-api-gateway/src/agnes_contract.py`
- `components/new-api-gateway/tests/test_agnes_contract.py`
- `components/new-api-gateway/fixtures/chat.request.json`
- `components/new-api-gateway/fixtures/chat.response.json`
- `components/new-api-gateway/fixtures/image.request.json`
- `components/new-api-gateway/fixtures/image.response.json`
- `components/new-api-gateway/fixtures/video.submit.response.json`
- `components/new-api-gateway/fixtures/video.poll.queued.json`
- `components/new-api-gateway/fixtures/video.poll.in-progress.json`
- `components/new-api-gateway/fixtures/video.poll.completed.json`
- `components/new-api-gateway/fixtures/video.poll.failed.json`
- `components/new-api-gateway/fixtures/error.rate-limit.json`

#### contracts_added_or_changed

- New API 使用固定版本容器镜像、内部 bridge network 和 loopback-only 端口；上游源码未 vendoring，AGPLv3 notice 保留在组件内。
- Agnes LLM 映射 `/v1/chat/completions`；Agnes Image 映射 `/v1/images/generations`，`response_format` 始终保留在 `extra_body`。
- Agnes Video 请求构造为 `POST /v1/videos`，提交响应强制保存 `task_id` 与 `video_id`；轮询路径为 `/agnesapi?video_id=<escaped video_id>`。
- 视频状态映射为 `queued -> queued`、`in_progress/processing/running -> running`、`completed -> succeeded`、`failed -> failed`；完成态要求 HTTPS 结果 URL，供后续 worker 下载。
- 错误统一为 `code/message/retryable/provider_status`，不携带原始 payload 或密钥。
- provider URL 校验拒绝非 HTTPS、userinfo、localhost、保留/私有/回环/链路本地地址，降低 SSRF 风险；ID 做空白校验、裁剪和 URL 编码。
- `.env.example` 仅包含 `change-me-local-only` 占位符；组件 `.gitignore` 忽略 `.env`、Python 缓存和字节码。

#### verification_commands_and_results

- `pwd` -> `/home/angel/projects/auto-cut2.0-worktrees/new-api-gateway`。
- `git branch --show-current` -> `task/new-api-gateway`。
- 初始 `git status --short --branch` -> 仅 `## task/new-api-gateway`，无意外修改。
- `python3 -m unittest discover -s components/new-api-gateway/tests -p 'test*.py' -v` -> 8 tests passed。
- `python3 -m compileall -q components/new-api-gateway/src components/new-api-gateway/tests` -> passed。
- PyYAML 解析 `config/agnes-channels.yaml` -> passed，三条 channel 均存在。
- `git diff --check` -> passed；脱敏 secret-pattern scan -> 无命中；`git check-ignore` -> `.env` 与 `__pycache__` 被正确忽略。
- Docker Compose `config --quiet` 未执行：当前环境未安装 `docker`；未进行任何网络或 provider 调用。

#### known_risks

- New API 镜像版本 `calciumion/new-api:v0.8.4` 尚未在本环境拉取或运行验证；上线前需完成镜像来源、digest、AGPL notice 和变更审查。
- `validate_provider_url` 不能单独防止 DNS rebinding；实际 media worker 连接时仍需解析后对端地址校验、超时和下载大小上限。
- Agnes Video custom channel 的真实字段仍需由脱敏 provider replay 或官方 schema 复核；当前实现只承诺已记录的兼容字段和状态集合。
- Compose 运行依赖本地 `.env` 和 Docker/Postgres；未提供真实凭据，也不应在本任务中启用付费 smoke test。

#### next_owner

- `media-worker`（`ai-engineer` 主责）接入 `agnes_contract`，实现幂等提交、轮询退避、结果下载到私有 object store 和最终元数据校验。
- `infra`（`devops-automator`）负责在具备 Docker 的隔离环境中执行 compose 健康检查、镜像 digest 固定、日志脱敏和 secret broker 接入。
- `test-automation-engineer` 在后续 E2E 任务中复用本组件 fixtures，补充超时、重试和任务恢复测试。

### 2026-07-18 复核记录

#### review_scope

- 已重新调用 `backend-architect`、`api-platform-engineer`、`ai-engineer`、`security-architect` 和 `secrets-credential-hygiene-engineer`，对现有实现进行只读复核。
- 复核范围包括 Compose 隔离部署、Agnes LLM/Image/Video 合同、脱敏 fixtures、错误归一化、SSRF、凭据边界和 AGPLv3 隔离。
- 本轮未调用真实 API、未使用真实密钥、未拉取镜像或启动容器。

#### verification_updates

- 当前环境已安装 Docker `29.6.2` 和 Docker Compose `v5.3.1`；前一执行记录中的“未安装 Docker”是当时状态，现已过时。
- `docker compose --env-file components/new-api-gateway/.env.example -f components/new-api-gateway/docker-compose.yml config --quiet` -> passed，无配置或凭据输出。
- `python3 -m unittest discover -s components/new-api-gateway/tests -p 'test*.py' -v` -> 8 tests passed。
- 10 个 JSON fixture 均可解析；静态密钥扫描未发现真实凭据或 PII。
- `docker info` -> failed：当前用户无 `/var/run/docker.sock` 访问权限，因此镜像、容器 UID/capabilities、健康检查和实际网络尚未验证。
- `git diff --cached --check` -> 发现 `components/new-api-gateway/src/__init__.py:2` 文件末尾多余空行。

#### review_findings

- **High：Compose 运行阻断。** `new-api` 仅连接 `internal: true` 的 `gateway-internal` 网络，会阻断其访问 Agnes HTTPS 上游。应拆分 DB-only internal 网络与 New API 受控 egress 网络，并在本地 mock provider 下验证 DNS、TLS、DB 和上游可达性。
- **High：视频请求 fixture 缺失。** 当前只有视频提交响应和轮询 fixtures，没有 `video.request.json`，也没有 `build_video_request` 成功路径及 `POST /v1/videos` method/path 断言，尚未完整满足“三类请求均由脱敏 fixtures 证明”的验收要求。
- **High：完成状态过早。** provider `completed` 当前直接映射为内部 `succeeded`，早于结果下载、持久化和元数据校验，与项目“持久化后才 succeeded”的门禁冲突。应区分 provider completed 与 product succeeded，或仅由 media worker 在持久化后提升状态。
- **High：错误包装与脱敏不足。** `normalize_error` 不能直接安全处理标准 `{error: {...}}` 外层包装；完整响应可能被 stringify 到 `message`，破坏错误合同并回显嵌套敏感信息。应显式解包、使用稳定安全消息，并增加 token/key/query-secret 回显测试。
- **Medium：Image 合同漂移。** channel 配置使用 `extra_body.response_format=b64_json`，helper、fixture 和测试使用 `url`；需统一返回格式或明确并分别测试双模式。
- **Medium：模型映射漂移。** channel 配置的 Agnes 模型名使用首字母大写，helper/fixture 使用全小写，且未声明 alias 映射；需确认大小写语义并统一。
- **Medium：重试和任务关联不完整。** `provider_timeout` fixture 当前归一为不可重试；轮询归一化也未验证响应 `video_id` 与请求 ID 一致。media worker 接入前需明确错误码重试分类和 ID correlation。
- **Medium：SSRF 防线只覆盖合同层。** 当前校验不能阻止域名解析到私网、DNS rebinding、重定向换址或非标准数值主机；实际下载器必须在每次连接和重定向前解析 A/AAAA、拒绝非公网地址，并限制协议、端口、超时、大小和重定向次数。
- **Medium：部署加固未完成。** PostgreSQL 缺少 healthcheck，`depends_on` 不等待 ready；密钥通过环境变量注入且可被 Docker inspect 读取；镜像仅按 tag 固定，未锁 digest；容器未声明最小权限、只读根文件系统或资源限制。
- **Medium：DSN 特殊字符风险。** 数据库密码直接插入 URL，包含 `@:/?#%` 等保留字符时可能破坏 DSN；应限制为 URL-safe 值或使用正确编码/分字段配置。
- **Low：AGPL 交接资料不足。** 组件隔离和 notice 方向正确，但发布清单仍需记录准确 release/digest、upstream 来源、许可证/版权和 Corresponding Source 获取方式。

#### review_conclusion

- 离线合同与静态 Compose 配置验证通过，但不能据此声明本地 New API 部署已可运行。
- 修复 Compose egress、视频请求 fixture、状态门禁和错误解包四项 High 问题前，TASK-002 不应进入最终运行时验收。
- 修复后应在具备 Docker daemon 权限的隔离环境中使用占位凭据和本地 mock provider 验证；不需要真实 Agnes API 或付费调用。

#### files_changed_in_review

- 仅追加本复核记录到 `docs/tasks/TASK-002-new-api-gateway.md`；未修改组件实现。

#### next_owner_after_review

- `backend-architect`：修复 Compose 网络、DB healthcheck、状态边界、错误解包和配置一致性。
- `api-platform-engineer` 与 `ai-engineer`：补充视频请求 fixture、完整错误 wrapper、Image 双模式/统一模式和任务 ID correlation 测试。
- `security-architect` 与 `secrets-credential-hygiene-engineer`：复核下载器 connect-time SSRF、防重定向、secret 注入、容器权限和镜像 digest。
- `devops-automator`：在 Docker daemon 可用的本地隔离环境完成 mock provider 运行时验证。
