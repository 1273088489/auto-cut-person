# TASK-004 Media Worker

Copy the following prompt into a new conversation opened at the listed
worktree.

```text
工作目录：
/home/angel/projects/auto-cut2.0-worktrees/media-worker

请先读取：
- /home/angel/AGENTS.md
- docs/architecture.md
- docs/project-plan.md
- docs/agent-work-matrix.md
- components/media-worker/README.md
- components/contracts/README.md

当前任务：
只负责 components/media-worker。
由 ai-engineer 主责，voice-ai-integration-engineer 负责音频/字幕接口，video-streaming-engineer 负责媒体 URL 和持久化，backend-architect 负责队列边界。
实现 Provider submit/status/result/cancel/verify_webhook 抽象；实现轮询、webhook 去重、指数退避、超时、幂等和失败分类。
对 Agnes Video 使用 video_id 查询并把结果下载到私有对象存储；对临时 URL 不能依赖长期有效性。
使用脱敏 Provider fixtures 和本地 mock，不调用真实模型。
不要修改其他组件，不要写入真实 API key。

完成后报告：
- 修改文件
- 合同变化
- 验证命令和结果
- 未解决风险
- 下一步负责人
- 将以上完整报告追加到本文件末尾的“执行记录与交接”章节，不要删除或覆盖原始指令。
- 验证通过后在对应任务分支创建一个清晰的 Git commit。
```

验收重点：重复 webhook、轮询超时、Provider 失败和下载失败都能得到可恢复或终态结果。

## 执行记录与交接

任务完成后由负责智能体追加，保留原始任务指令不变。
