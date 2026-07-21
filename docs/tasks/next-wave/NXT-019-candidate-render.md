# NXT-019 候选媒体、私有资产与渲染接缝

状态：`implementation_in_progress`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/candidate-render`
分支：`nxt/019-candidate-render`

## 执行入口与智能体

确认 NXT-018 已合并。主责 `backend-architect`；辅助 `ai-engineer` 复核候选 Provider 请求，`video-streaming-engineer` 复核 render descriptor/媒体，`database-reliability-engineer` 复核事务恢复，`application-security-engineer` 复核资产授权。

## 范围

- 用户选择一个方向后创建一个候选视频 task；同一动作不得隐式创建三个 Provider job。
- 可用图片作为 Agnes `image` 输入；无图片时文生视频；上传视频不发送给 Agnes，可作为已有 renderer source。
- 将 Worker committed receipt 关联为 workspace/project/revision scoped 私有 candidate asset；旧 revision 或旧 lease 不能覆盖当前选择。
- render descriptor 只消费已验证私有 candidate asset 或明确选择的 ready uploaded video，不使用 Provider 临时 URL。
- 新候选、分镜或选择变化使旧 render/approval/export 失效；重启和重复 completion 保持幂等。
- 补齐 Web 所需候选生成状态和“开始渲染”服务端门禁，但不在本任务重做 NXT-018 页面布局。

允许修改：`components/control-plane/**`、必要的 `components/renderer/**` 消费合同、对应集成测试和本任务书。共享合同变化回到 NXT-014；Worker Provider 语义回到 NXT-017。

## 验收与交接

- 覆盖 image/text mode、无效资产、跨 workspace、重复提交、过期 revision、receipt mismatch、重启恢复和 render source fencing。
- Control Plane/Renderer unit、fresh PostgreSQL/Object Store integration、合成媒体 render/probe 和 `git diff --check` 通过。
- 用户审阅后提交 `feat: connect NXT-019 candidate assets to rendering` 并合并。

## 执行记录与交接

由任务智能体追加。

### 2026-07-21 实施与验收记录（未达到完全验收）

- `gate`：实施前已核对工作树为声明路径、分支为 `nxt/019-candidate-render`、工作树干净；NXT-017 merge `a5365e5` 与 NXT-018 merge `3ec9350` 均为当前 `main` 的祖先。
- `scope_completed`：Control Plane 的候选创建现在只产生一个 `candidate_generation` task，并可选接收同 workspace/project、ready、私有、MIME 验证过的 image asset；无图片时形成 text-to-video request。任务 lease 仅在内部附加短期 image input URL，持久化 task/public DTO/audit 不包含该 URL。Worker 已提交的私有 object receipt 需包含 private workspace key、SHA-256、`video/mp4`、正字节数和 private access，才会在 fenced completion transaction 中创建 candidate video asset、receipt、new revision/effect 和审计事实；旧 lease/revision 无法写入。
- `render_fence`：render task 和 lease descriptor 只接受 private、ready、`video/mp4`、有字节数的 source。candidate source 还必须由当前 revision 的 candidate receipt 证明，并与该 revision 的显式 `selectedCandidateId` 相同；明确指定的 ready uploaded video 可作为 source。candidate completion 会原子创建并选中该 candidate asset。Provider URL、临时 URL 和跨 workspace asset 不能成为 render source。candidate/revision 的新状态会沿用既有事务使旧 render、approval 和 export 失效。
- `scope_expansion`：为使 NXT-017 已验证的私有持久化 receipt 能抵达 NXT-019 的 Control Plane transaction，最小修改 `components/media-worker` trusted Control Plane handoff，仅投影已验证 receipt，不改变 Provider wire 或公开 job DTO。为让 Web 使用 image-to-video，向已发布 CandidateGenerationRequest additive 加入 `image_asset_id`；合同门禁通过。未访问真实 Provider、key、用户素材或共享对象存储。
- `web`：Web API 现在从最新成功 storyboard task 与所选方向创建一个 fenced candidate video task；开始 render 时只可使用当前 revision 已选中的 ready `video/mp4` candidate asset，不能从任意 image/video 素材猜测 source。候选任务状态在候选页面显示，未完成时不提供进入渲染的操作。新增 HTTP API 回归覆盖 fence、方向索引、video capability 和 selected MP4 source。
- `files_changed`：`components/control-plane/{src,http,test}`、`components/media-worker/src/{control-plane-port,worker}.js`、`components/web-app/src/{App,api/**}`、`components/contracts/schemas/v1/control-plane.schema.json` 与本任务书。Renderer 无源代码变更；其现有私有 asset catalog/manifest contract 被组件回归验证。
- `verification`：本轮 `components/control-plane npm run check && npm test` 通过（29/29）；`components/media-worker npm run check && npm test` 通过（68/68）；`components/web-app npm run lint && npm test && npm run build` 通过（37 tests）；受控本地 Vite + Playwright `npm run test:e2e` 通过（desktop/mobile 6/6，媒体加载、键盘、a11y、overflow）。`git diff --check` 通过。此前记录的 PostgreSQL、contract、Renderer fixture 结果仅作为历史证据，不替代本轮跨组件验证。
- `cross_component`：Docker 代理恢复后，以 disposable loopback PostgreSQL 16 与 MinIO 执行 Control Plane `test:integration` 6/6；新增用例创建 fenced storyboard/candidate task，以实际 `MediaWorker`、`S3PrivateObjectStore`、MinIO 和 trusted completion 完成 candidate lease。验证实际 `HEAD`、candidate receipt、candidate asset、显式 selected candidate、公开 task DTO 不含 receipt。Worker S3 integration 1/1 通过，私有 object key 已统一为 `private/<workspace>/provider-results/<sha256>`。
- `renderer_descriptor`：以实际 Renderer fixture MP4 写入 disposable MinIO 的 `private/descriptor-render/source.mp4`，以 Control Plane 相同的 SigV4 signed GET 下载，作为 Renderer asset catalog video source 完成 FFmpeg render/probe/full decode。输出为 360x640、4s、H.264/AAC MP4，audio loudness 为 -16 LUFS。
- `known_risks`：无已知 NXT-019 验收阻断。临时容器、测试数据库、bucket 网络均已在验证后删除；未访问真实 Provider、用户素材或生产凭据。
- `next_owner`：可进行最终 diff 审阅；认可后按任务书提交 `feat: connect NXT-019 candidate assets to rendering` 并合并。
