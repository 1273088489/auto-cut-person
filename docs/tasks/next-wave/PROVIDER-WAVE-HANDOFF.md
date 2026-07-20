# NXT-014 至 NXT-021 真实生成链路交接

状态：`prepared_for_review`
基线：`main@8383979`，NXT-013 上传链路修复仍在 `nxt/013-release-gate` 等待用户审阅

## 新对话目标

NXT-013 合并后，从 NXT-014 开始打通以下产品路径：

```text
创建项目 -> 上传素材 -> DeepSeek 优化描述 -> DeepSeek 生成分镜与三个方向
-> 用户选择方向 -> Agnes 文生/图生视频 -> 私有回存 -> 渲染 -> 预览
-> 人工批准 -> 导出与签名下载
```

NXT-013 已闭环白屏、浏览器 signed PUT/GET、对象网关 CORS、上传/导出即时刷新和合成发布门禁，但真实 LLM/视频 Provider 没有连接。当前 Web 的“生成脚本与分镜”提交 `input: {}`；因此“同步失败”不是只缺 API Key，单纯填写 Key 不会修复链路。

## 已确认的产品决策

- 文本 Provider 使用 DeepSeek，统一模型 `deepseek-v4-flash`。官方已声明旧 `deepseek-chat`、`deepseek-reasoner` 将于 2026-07-24 弃用，不得写死旧名。
- 项目使用“行业分类 + 创作目的”两级资料，两级均允许自定义；同时持久化描述、目标受众和主推信息。
- 描述优化保留用户原文，显示建议稿，只有用户确认后才替换。
- 一次脚本调用生成一套四段可编辑分镜和三个表达方向，不生成三套完整分镜。
- 用户选中一个方向后才创建一个 Agnes 视频，避免预生成三个收费结果。
- Agnes Video V2.0 只使用轮询，暂不实现 Webhook。
- 首次真实 Agnes smoke 使用 `1152x768`、`121` 帧、`24 fps`；最长等待 90 分钟，超时保留任务引用，不自动重新创建。
- 后续要支持即梦、Seedance 等 Provider；Web 和公共业务合同不得出现 Agnes-only 分支。

## 官方 Provider 合同

DeepSeek：

- Base URL：`https://api.deepseek.com`
- 创建：`POST /chat/completions`
- 认证：`Authorization: Bearer <API_KEY>`
- JSON Output：非流式请求使用 `response_format: {"type":"json_object"}`，服务端仍须执行本地 schema 校验。

Agnes Video V2.0：

- Base URL：`https://apihub.agnes-ai.com`，代码自行追加路径。
- 创建：`POST /v1/videos`；查询：`GET /agnesapi?video_id=...`。
- wire model：`agnes-video-v2.0`。
- 时长由 `num_frames / frame_rate` 控制；帧数 `<=441` 且满足 `8n+1`。
- 图生视频字段为 `image`；关键帧为 `extra_body.image`。
- 完成媒体 URL 位于 `metadata.url`；实际时长/尺寸以 `seconds`、`size`、`metadata.size_mapping` 为准。

## 密钥位置

用户在 NXT-021 真实 smoke 前自行创建：

```text
components/infra/.runtime/secrets/deepseek_api_key
components/infra/.runtime/secrets/agnes_video_api_key
```

文件只含一行 Key 原文，权限 `0600`；不加 `Bearer `、变量名、引号或 JSON。NXT-014 至 NXT-020 不读取真实内容，synthetic 容器不得挂载这些 secret。

## Git 与开始条件

1. 当前 NXT-013 先由用户审阅；明确认可后在 `nxt/013-release-gate` 提交并以 `--no-ff` 合并到 `main`。
2. 在主仓库重跑最窄回归并把 commit/merge 哈希追加到 NXT-013 执行记录。
3. 按 `docs/tasks/next-wave/RUNBOOK.md` 从最新 `main` 创建 NXT-014 工作树。
4. 新对话只执行 `NXT-014-provider-contracts.md`，不得提前实现后续任务。

## 已知边界

- DeepSeek 首版只消费文本 brief 和资产名称/类型，不上传用户图片/视频；图像理解另立任务。
- 当前没有 TTS Provider，首版可完成字幕/画面链路，但不把合成口播音频冒充已接入。
- 用户已授权一次受限 real smoke；该授权只由 NXT-021 使用，最多两次 DeepSeek completion 和一个 Agnes create。
- 不推送、不发布、不操作生产账号，不删除现有手工 Compose volume。
