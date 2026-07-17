# TASK-005 Renderer

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/renderer

请先读取：
- /home/angel/AGENTS.md
- docs/platforms/web.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- components/renderer/README.md
- components/contracts/README.md

当前任务：
只负责 components/renderer。
由 video-streaming-engineer 主责，short-video-editing-coach 定义商家短视频模板语义，voice-ai-integration-engineer 定义字幕/音频对齐要求，ai-engineer 复核生成素材元数据。
建立版本化 render manifest，并实现或设计 FFmpeg 渲染流程：9:16、1:1、16:9，图片/视频片段、字幕、配音、音乐、转场、缩略图和输出元数据检查。
Renderer 不直接调用 Provider；输入必须是内部 asset_id 或已持久化文件。
先使用本地 fixture，不使用真实 API key 或用户媒体。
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

验收重点：输出通过 ffprobe，时长、分辨率、帧率、音频轨道和可播放性与 manifest 一致。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。
