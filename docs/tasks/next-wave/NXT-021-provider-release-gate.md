# NXT-021 全链路 E2E、真实 Smoke 与发布门禁

状态：`blocked_by_nxt018_nxt019_nxt020`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/provider-release-gate`
分支：`nxt/021-provider-release-gate`

## 执行入口与智能体

确认 NXT-018、019、020 已合并。主责 `test-automation-engineer`；辅助 `api-tester` 复核 API，`model-qa-specialist` 复核结构化输出，`test-results-analyzer` 复核证据，`security-architect` 复核真实边界，`accessibility-auditor` 复核浏览器流程。

## 范围

- 根 synthetic 门禁覆盖：创建项目、上传、描述建议预览/应用、生成分镜/三方向、选择方向、候选视频、私有回存、渲染、预览、批准、导出和签名下载。
- Playwright desktop/Pixel 7 使用响应和状态等待，不用 hard sleep；断言 page/console error、API、媒体字节/hash、axe、状态即时刷新和重启恢复。
- 真实 smoke 为显式 opt-in：最多两次 DeepSeek completion（描述、分镜）和一个 Agnes 5 秒 create；不自动创建第二个付费任务。
- Agnes 最长等待 90 分钟。仍 queued/in_progress 时记 `inconclusive_wait_timeout` 并保存脱敏续查引用，不判 Provider failed、不取消任务。
- 真实结果下载后校验 MIME、MP4、ffprobe/full decode、私有对象 receipt，并继续完成 render/preview/approval/export。
- artifact analyzer 阻断 required skip/retry、coverage gap、contract drift、secret、axe 和真实请求超额。

允许修改：`components/e2e/**`、根发布门禁、必要 CI workflow、测试文档、本任务书。为修测试而改变生产行为须回到对应 owner。

## 验收、授权与交接

- 先连续两次通过完整 synthetic 根门禁，再检查 real secret 文件存在/0600；不得输出内容。
- 用户已授权一次上述受限 real smoke。若技术闸门未满足、Key 未填写或网络不可用，保持 `not_run`，不得猜测成功。
- 记录 normalized request count、状态、耗时、usage、媒体摘要和残余风险；禁止 Authorization、原始 Provider payload、临时 URL 和用户素材。
- 最终 `git diff --check` 通过，用户审阅后提交 `test: complete NXT-021 provider release gate` 并合并；不推送或发布。

## 执行记录与交接

由任务智能体追加。
