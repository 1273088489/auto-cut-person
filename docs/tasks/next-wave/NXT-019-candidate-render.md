# NXT-019 候选媒体、私有资产与渲染接缝

状态：`blocked_by_nxt018`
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
