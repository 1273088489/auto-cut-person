# 下一轮项目架构书

状态：`Extended for provider integration review`
规划基线：`main@8383979`，另含待审阅 NXT-013 工作树修改
依据：`docs/audits/2026-07-18-full-project-audit.md`

## 1. 目标与非目标

下一轮把当前“已测试的组件原型”推进为可在干净 WSL2 环境本地启动、可持久化、可恢复、可执行合成端到端流程的首版应用。

本轮目标：

- 统一跨组件合同并让漂移直接阻断合并；
- 建立 Control Plane HTTP 运行时和 PostgreSQL 持久化；
- 建立可恢复 Worker、真实 HTTP Provider 传输、安全下载及私有对象存储；
- 将 New API、Renderer、Web 和基础设施接入同一可验证运行栈；
- 用全合成数据完成上传、生成、审核、渲染、预览、导出的真实跨服务 E2E；
- 在所有本地门禁通过前继续禁止真实 Provider 凭证和付费请求。

本轮不包含公网部署、生产账号、计费、多租户商业化、自动发布平台、自由时间线 NLE、真实用户素材迁移或生产数据恢复。

## 2. 保留的架构决策

不引入新框架或新服务边界，沿用现有技术方向：

| 边界 | 技术与职责 |
|---|---|
| Web App | React + TypeScript，只调用 Control Plane API |
| Control Plane | Node.js 服务，拥有项目、资产、修订、任务、审核、审计和授权 |
| Media Worker | Node.js 后台进程，负责 Provider 调用、轮询、Webhook、下载和任务恢复 |
| New API Gateway | 独立 AGPLv3 容器，拥有上游渠道、配额和 Provider 凭证边界 |
| Renderer | 固定 FFmpeg/ffprobe 工具链，只消费内部资产和版本化 manifest |
| PostgreSQL | 业务事实、幂等记录、租约、收据、审核和审计的持久事实源 |
| Redis | 可重建的队列与短期协调，不作为唯一业务事实源 |
| MinIO | 私有素材、Provider 结果和导出文件；浏览器只接收短期签名 URL |

New API 保持独立部署和许可证隔离。业务代码不得复制其源码，也不得让 Web 或 Renderer 直接访问 Provider。

## 3. 目标运行拓扑

```text
Browser
  |
  | HTTPS/JSON, signed upload/download
  v
Web App ---> Control Plane ---> PostgreSQL
                 |  |               ^
                 |  +--> MinIO       |
                 |                  leases/receipts/audit
                 +--> Redis queue --> Media Worker
                                         |
                         controlled HTTPS egress
                              |          |
                              v          v
                         New API      Agnes Video
                              |          |
                              +----> Provider result
                                         |
                                  safe downloader
                                         v
                                       MinIO
                                         |
                                  Renderer Worker
                                         |
                                         v
                                  signed export URL
```

容器默认只绑定 loopback。数据库、Redis、MinIO 管理面和应用内部端口不对公网开放。Provider 出口必须经过明确的 HTTPS 出口策略，且不能访问 RFC1918、loopback、link-local、metadata 或解析后落入私网的地址。

## 4. 领域状态与不变量

任务规范状态固定为：

```text
queued -> in_progress -> succeeded
                      -> failed
                      -> cancelled
                      -> expired
```

已有数据库中的 `running` 通过前向迁移映射为 `in_progress`。迁移不得原地篡改已部署迁移文件。

必须由服务端维护以下不变量：

1. Provider 的 `completed` 不是产品成功；只有输出通过大小、类型、媒体探测和完整解码校验，并写入私有对象存储且收据持久化后，内部任务才可进入 `succeeded`。
2. 每次候选、分镜或模板修改都会产生新 revision；旧 revision 的 render、approval 和 export 不得复用。
3. 导出只允许使用“与当前 render 精确关联”的持久化审核批准。
4. 幂等键按 workspace 隔离；租约带 fencing token，过期持有者不能提交终态。
5. Redis 消息可以重放；PostgreSQL 唯一约束、inbox 和 receipt 决定是否已处理。
6. 原始 Provider payload、密钥、签名 URL 和请求头不得进入公开合同、审计详情或普通日志。

## 5. 数据所有权

| 数据 | 唯一所有者 | 允许的消费者 |
|---|---|---|
| workspace/project/revision | Control Plane / PostgreSQL | Web、Worker 通过版本化 API/事件 |
| task/idempotency/lease/audit | Control Plane / PostgreSQL | Worker 通过受限仓储或服务合同 |
| queue signal | Redis | Control Plane 生产，Worker 消费；不得作为事实源 |
| provider channel/key/quota | New API | Worker 只能使用网关令牌和规范化接口 |
| provider external ID | Worker 持久化记录 | Control Plane 保存不透明引用 |
| source/result/export object | MinIO | 通过 bucket-scoped 身份或短期签名 URL |
| render manifest/receipt | Renderer + PostgreSQL receipt | Control Plane 查询状态，Web 不可伪造 |
| approval | Control Plane / PostgreSQL | Web 提交和读取，export gate 强制检查 |

## 6. 接口与依赖方向

- `contracts` 是唯一跨组件类型和状态语义来源；消费者不得复制枚举。
- Web 只依赖 Control Plane HTTP 合同，不依赖 Worker、New API、MinIO 管理凭证或 Provider 字段。
- Control Plane 不包含 Provider 私有映射；它发布任务并消费规范化状态。
- Worker 通过端口适配 PostgreSQL、Redis、S3 和 Provider，领域流程不得依赖具体客户端实现。
- Renderer 不进行 Provider 网络调用；只读取已验证的内部资产并写入临时结果，发布由收据事务控制。
- Infrastructure 只组合已发布的运行时合同，不修改业务状态机。
- E2E 消费公开入口并可用本地 mock Provider；测试不得把 `contract_drift`、`coverage_gap` 或必需项 skip 当成成功。

## 7. 安全边界

- 统一 sanitizer 在 Gateway、Worker、Control Plane API、日志和审计边界执行；字段名与值模式双重识别，默认拒绝原始嵌套 payload。
- Provider 下载器对每次 DNS 解析、连接和重定向重新校验目标；限制重定向次数、字节数、总时限、空闲时限、MIME、魔数和媒体解码。
- Webhook 必须校验原始 body、签名、时间窗口、nonce/event 唯一性；响应后再排队。
- 容器使用非 root 用户、只读文件系统和最小 capability；对象存储使用 bucket-scoped 凭证。
- `.env.example` 只包含变量名和说明。真实密钥、私人代理值、用户媒体、日志和运行证据不得提交 Git。

## 8. 任务拆分与合并门禁

下一轮拆为 13 个小项目，完整任务书位于 `docs/tasks/next-wave/`。

```text
Gate A: NXT-001 contract + NXT-002 sanitizer
   |
   +--> NXT-003 control HTTP --> NXT-004 control persistence
   |                                  |
   |                                  +--> NXT-005 worker durability
   |                                           |
   |                                           +--> NXT-006 provider transport
   |
   +--> NXT-007 gateway bootstrap --> NXT-008 controlled egress
   |
   +--> NXT-009 renderer hardening

NXT-003 + NXT-004 + NXT-006 + NXT-007
   --> NXT-010 Web runtime integration
   --> NXT-011 revision/approval gate

NXT-004..NXT-011 --> NXT-012 stack/recovery
NXT-001..NXT-012 --> NXT-013 true E2E/release gate
```

`NXT-001` 与 `NXT-002` 是首个强制合并门禁。依赖任务未合并到 `main` 时，后续任务不得开始实现。并行任务只能修改各自任务书允许的路径；跨边界变更必须先回到合同任务或在交接中明确请求下一所有者。

## 9. Git 与交付规则

- 每项任务使用 `/home/angel/projects/auto-cut2.0-next-worktrees/<task>` 独立工作树和 `nxt/<id>-<slug>` 分支。
- 开始前必须确认 `pwd`、分支、干净状态和依赖提交；不得从旧 `task/*` 工作树继续开发。
- 实现阶段不直接修改 `main`。任务报告追加到本任务书的“执行记录与交接”。
- 用户审阅前不提交、不合并；获得明确认可后再提交任务分支、同步最新 `main`、重跑验证并由主仓库合并。
- 合并后执行该任务的最窄回归和 `git diff --check`；失败时保留分支，不进入下一 Gate。

## 10. NXT-014 至 NXT-021 真实生成扩展

NXT-013 证明的是合成上传、对象往返和本地发布门禁，不代表真实模型链路已连接。真实链路继续沿用既有服务边界，不新增浏览器直连 Provider，也不让 Renderer 持有模型凭证。

```text
Project brief -> DeepSeek description suggestion (human apply)
              -> DeepSeek storyboard + three directions
              -> human selects one direction
              -> Agnes text/image-to-video task (polling)
              -> validated private candidate asset + receipt
              -> Renderer -> preview -> approval -> export
```

- `contracts` 发布 provider-neutral 项目 brief、结构化文本结果和候选媒体关联；Provider 名称使用可扩展 identifier，不以单值 enum 锁死 Agnes。
- Control Plane 拥有项目资料、描述建议任务、分镜 revision 和候选/渲染关联。模型建议不自动覆盖用户文本，模型结果不绕过 revision 与审批真相。
- 项目更新与生成终态使用 revision version/fencing token；过期持有者不得写入成功 effect。工作区级幂等重放返回原 task/effect。候选成功必须将私有 asset、receipt、revision projection、closed effect 与 `succeeded` 在一个验证后的事务中提交。
- 描述和分镜都是待人工应用的 suggestion，不自动修改项目或新建 revision。DeepSeek 输出为本地校验的 closed JSON：正好四段分镜和三个方向，模型不生成内部 ID。
- New API Gateway 持有 DeepSeek/Agnes credential 和上游 mapping；DeepSeek 使用 `https://api.deepseek.com/chat/completions` 与 `deepseek-v4-flash`。
- Media Worker 通过 registry 解析 provider/capability。同步 DeepSeek completion 仍包装为可恢复内部任务；Agnes Video 使用官方 `agnes-video-v2.0`、`num_frames/frame_rate`、`image` 和 `metadata.url`，只启用 polling。
- 首版 DeepSeek 是文本输入：项目 brief 与资产名称/类型可进入 prompt，原始图片或视频内容不发送给 DeepSeek。图像理解是后续独立能力。
- 用户选定一个方向后才生成一个收费候选视频。Provider `completed` 仍须经过下载、媒体校验、私有写入与 receipt 后才能成为产品成功。
- 真实密钥只存在于独立 real-provider runtime secret，synthetic profile 不得挂载。真实 smoke 是显式 opt-in 发布门禁，不是普通测试默认行为。

## 10. 完成定义

下一轮只有同时满足以下条件才算完成：

- 干净 WSL2 环境可按文档用一个根命令启动合成全栈；
- 进程和容器重启不丢项目、任务、审核、收据和导出记录；
- 全合成项目完成签名上传、生成、审核、渲染、真实 video 预览和签名下载；
- 合同、安全、迁移、恢复、媒体、Web、可访问性和 E2E 必需检查全部通过且无 required skip；
- 备份、变更、恢复和恢复后校验通过；
- 无真实凭证、私人代理值、用户媒体或 Provider 原始响应进入 Git、日志和测试证据；
- 真实 Provider smoke 仍保持显式批准、单请求、费用上限和全程脱敏，不属于默认完成条件。
