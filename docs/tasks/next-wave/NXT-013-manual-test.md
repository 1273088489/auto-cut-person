# NXT-013 本地手工测试

本指南用于在 WSL2 中验证当前分支合并后的本地 synthetic Compose 环境。它只
使用本地合成 Provider、临时凭证和仓库内的合成视频，不需要真实 API key，也不会
访问公网 Provider。

`bootstrap.sh` 创建的 `new_api_gateway_token` 是 mock-only 文件，不是已在
New API 注册的 relay token。下面的 synthetic 视频测试不构成 New API LLM/Image
relay 或真实 Provider 已验证的声明。

## 1. 启动

在仓库目录执行：

```bash
cd /home/angel/projects/auto-cut2.0/components/infra
# 若已有旧 .env，先确认它没有被其他测试占用；带 tag-only NEW_API_IMAGE
# 的旧文件应保留为备份并重新生成，不能用于本次门禁配置。
if grep -q '^NEW_API_IMAGE=[^=]*@sha256:' .env 2>/dev/null; then :; elif test -f .env; then mv .env .env.pre-nxt013-backup; fi
./scripts/bootstrap.sh
docker compose --env-file .env \
  --profile gateway --profile application --profile synthetic \
  config --quiet
docker compose --env-file .env \
  --profile gateway --profile application --profile synthetic \
  up -d --build --wait
docker compose --env-file .env \
  --profile gateway --profile application --profile synthetic ps
```

首次构建会下载或构建镜像，可能需要几分钟。期望 `postgres`、`redis`、
`minio`、`object-gateway`、`new-api`、`gateway-adapter`、`control-plane`、
`media-worker`、`renderer`、`synthetic-provider` 和 `web` 均为 `healthy`；
`minio-init` 是一次性任务，正常状态是 `Exited (0)`。

检查 Web 和对象网关：

```bash
curl -fsS http://127.0.0.1:4173/readyz
curl -kfsS https://127.0.0.1:9443/healthz
```

浏览器打开 `http://127.0.0.1:4173`。对象网关使用本地自签名证书；浏览器若
首次阻止签名上传或下载，先打开 `https://127.0.0.1:9443/healthz` 并在浏览器
中接受本地证书例外，再回到 Web 页面。不要把该例外或任何 `.runtime/secrets`
文件用于生产环境。

## 2. UI 冒烟流程

页面会自动创建本地 synthetic workspace 和 project。按页面导航依次操作：

1. 在“素材”上传
   `/home/angel/projects/auto-cut2.0/components/web-app/public/fixtures/synthetic-preview.mp4`。
   等状态变为“已就绪”。也可以使用自己制作的非敏感 MP4；不要使用真实客户素材。
2. 在“脚本与分镜”点击“生成脚本与分镜”，等待任务离开进行中状态，并确认出现
   候选方案。
3. 选择一个候选方案并保存；进入“渲染”，点击“开始渲染”，等待状态变为完成。
4. 进入“预览”，确认视频播放器能加载成片并能播放；逐项勾选字幕、品牌、声音和
   行动信息检查，然后点击“批准此预览”。
5. 进入“导出记录”，点击“创建导出”，等待记录变为成功，再点击下载图标。
   下载结果应为 MP4；可用下面的命令检查容器格式：

```bash
ffprobe -v error -show_entries format=format_name:stream=index,codec_type,codec_name \
  -of json ~/Downloads/*.mp4
```

如果浏览器将下载文件重命名，请对最新的 MP4 文件运行命令。当前门禁没有把
上述整条 UI 媒体旅程纳入 Playwright required 测试，因此手工结果应记录浏览器、
输入文件、任务状态和下载文件 checksum，而不要把一次手工通过当作长期稳定性证明。

## 3. 失败定位

查看服务状态和最近日志：

```bash
docker compose --env-file .env \
  --profile gateway --profile application --profile synthetic ps
docker compose --env-file .env \
  --profile gateway --profile application --profile synthetic logs --tail=120 \
  control-plane media-worker renderer gateway-adapter object-gateway web
```

常见现象：

- `web` 为 `not_ready`：先确认 `control-plane` 和 `renderer` healthy，再刷新页面。
- 上传失败或浏览器 TLS 错误：先访问对象网关的 `/healthz` 接受本地证书例外。
- 生成任务长时间不动：确认 `gateway-adapter`、`new-api`、`synthetic-provider`
  均 healthy；真实 Provider 不应被配置进本地环境。
- 渲染失败：保留 Renderer 日志和任务错误，不要重复删除数据库或 Docker 卷。

## 4. 停止与清理

结束测试后，在 `components/infra` 目录执行：

```bash
docker compose --env-file .env \
  --profile gateway --profile application --profile synthetic down
```

这会停止并移除当前 Compose project 的容器和网络，但保留本地 named volumes
与 `.runtime` 凭证，便于下次复测。若要从全新空数据开始，先确认不再需要本地
测试数据后再执行 `down -v`；该操作会删除 PostgreSQL、Redis、MinIO 和网关
状态卷，属于破坏性清理。

## 5. 当前范围说明

当前项目已经具备可启动、可观测、可重复的本地 synthetic runtime，后端签名对象、
lease fencing、Renderer receipt、审批和复用成片导出链路已接通。它仍不是生产发布
证明：真实 Provider 未运行，完整 UI 媒体旅程的自动化证据、视频 metadata/playback、
字幕轨、下载 checksum 和完整 WCAG axe 验收仍需后续专门补测。
