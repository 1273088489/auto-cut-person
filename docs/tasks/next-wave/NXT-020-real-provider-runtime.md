# NXT-020 真实 Provider Runtime 与受控出口

状态：`blocked_by_nxt016_nxt017_nxt019`
工作树：`/home/angel/projects/auto-cut2.0-next-worktrees/real-provider-runtime`
分支：`nxt/020-real-provider-runtime`

## 执行入口与智能体

确认 NXT-016、017、019 已合并。主责 `devops-automator`；辅助 `cloud-security-architect` 复核出口，`secrets-credential-hygiene-engineer` 复核 secret，`infrastructure-maintainer` 复核生命周期，`security-architect` 复核信任边界。

## 范围

- 新增独立 opt-in real-provider Compose override/profile；默认 synthetic 栈行为不变。
- real profile 分别挂载 `deepseek_api_key`、`agnes_video_api_key`，仅挂到需要它们的 Gateway/adapter；synthetic provider 容器零挂载。
- Provider base URL 使用 `https://api.deepseek.com` 和 `https://apihub.agnes-ai.com`，不把 `/v1` 重复写入 Agnes base。
- 配置最小 HTTPS egress、DNS/代理行为和 Agnes result downloader 接缝；不得开放入站公网端口。
- bootstrap 只创建目录和示例说明，不生成、覆盖或读取真实 Key；检查权限和存在性时不输出内容。
- 对齐 `E2E_REAL_PROVIDER_*` 环境名、请求/时长上限和 artifact 目录；真实调用仍留给 NXT-021。

允许修改：`components/infra/**`、必要 runtime docs/static policy 和本任务书。禁止真实 Provider 请求、生产部署、删除手工 volume 或降低 synthetic 隔离。

## 验收与交接

- Compose config/policy 证明 synthetic 无 real secret、real profile 最小挂载、端口 loopback、egress allowlist 和无 wildcard CORS。
- mock Provider runtime 全栈启动、secret canary 扫描、容器 inspect allowlist、日志脱敏和清理边界通过。
- infra verify、runtime mock、shell/static checks 和 `git diff --check` 通过。
- 用户审阅后提交 `feat: add NXT-020 real provider runtime` 并合并。

## 执行记录与交接

由任务智能体追加。
