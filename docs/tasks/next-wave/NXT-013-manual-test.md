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
# 每次手工测试使用唯一 project、临时 env/secrets 和一组高位端口，
# 避免与其他 worktree 的 auto-cut-local 容器或 named volume 串用。
export COMPOSE_PROJECT_NAME="auto-cut-manual-$$"
export RUNTIME_DIR="/tmp/$COMPOSE_PROJECT_NAME"
export ENV_FILE="$RUNTIME_DIR/.env"
base_port=$((20000 + ($$ % 1000) * 10))
subnet_b=$((100 + (($$ / 250) % 100)))
subnet_c=$((1 + ($$ % 250)))
export SYNTHETIC_PROVIDER_SUBNET="11.${subnet_b}.${subnet_c}.0/24"
export SYNTHETIC_PROVIDER_IP="11.${subnet_b}.${subnet_c}.10"
export POSTGRES_PORT=$((base_port + 1))
export REDIS_PORT=$((base_port + 2))
export MINIO_API_PORT=$((base_port + 3))
export MINIO_CONSOLE_PORT=$((base_port + 4))
export OBJECT_GATEWAY_PORT=$((base_port + 5))
export GATEWAY_ADAPTER_PORT=$((base_port + 6))
export CONTROL_PLANE_PORT=$((base_port + 7))
export MEDIA_WORKER_PORT=$((base_port + 8))
export WEB_PORT=$((base_port + 9))
./scripts/bootstrap.sh
compose=(docker compose --project-name "$COMPOSE_PROJECT_NAME" --env-file "$ENV_FILE" -f compose.yaml -f compose.manual.yaml --profile gateway --profile application --profile synthetic)
"${compose[@]}" config --quiet
"${compose[@]}" up -d --build --wait
"${compose[@]}" ps
```

首次构建会下载或构建镜像，可能需要几分钟。期望 `postgres`、`redis`、
`minio`、`object-gateway`、`new-api`、`gateway-adapter`、`control-plane`、
`media-worker`、`renderer`、`synthetic-provider` 和 `web` 均为 `healthy`；
`minio-init` 是一次性任务，正常状态是 `Exited (0)`。

`compose.manual.yaml` 只用于本地浏览器验证。Docker 29 不会为仅连接
`internal: true` 网络的容器激活宿主端口，因此该 override 只把 Web 和对象网关
加入额外的 host-access bridge；数据库、Control Plane、Worker、Renderer、New API
和 synthetic Provider 仍只在内部网络中。不要把该 override 用于部署环境。

检查 Web 和对象网关：

```bash
curl --noproxy '*' -fsS "http://127.0.0.1:${WEB_PORT}/readyz"
curl --noproxy '*' -kfsS "https://127.0.0.1:${OBJECT_GATEWAY_PORT}/healthz"
```

浏览器打开命令 `echo "http://127.0.0.1:${WEB_PORT}"` 输出的地址。对象网关使用
本地自签名证书；浏览器若首次阻止签名上传或下载，先打开命令
`echo "https://127.0.0.1:${OBJECT_GATEWAY_PORT}/healthz"` 输出的地址并在浏览器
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
"${compose[@]}" ps
"${compose[@]}" logs --tail=120 \
  control-plane media-worker renderer gateway-adapter object-gateway web
```

常见现象：

- `web` 为 `not_ready`：先确认 `control-plane` 和 `renderer` healthy，再刷新页面。
- curl 返回代理生成的 503 或 TLS 错误：保留 `--noproxy '*'`，确认请求直连
  `127.0.0.1`，再判断容器状态。
- 上传失败或浏览器 TLS 错误：先访问对象网关的 `/healthz` 接受本地证书例外。
- 生成任务长时间不动：确认 `gateway-adapter`、`new-api`、`synthetic-provider`
  均 healthy；真实 Provider 不应被配置进本地环境。
- 渲染失败：保留 Renderer 日志和任务错误，不要重复删除数据库或 Docker 卷。

## 4. 停止与清理

结束测试后，在 `components/infra` 目录执行：

```bash
"${compose[@]}" down
```

这会停止并移除本次唯一 Compose project 的容器和网络，但保留它的 named
volumes 与临时凭证，便于定位失败。确认不再需要这次手工测试的数据后，才可执行
`"${compose[@]}" down -v` 并删除 `$RUNTIME_DIR`；这两个操作属于破坏性清理，
不能用于其他 project。

## 5. 当前范围说明

当前项目已经具备可启动、可观测、可重复的本地 synthetic runtime，后端签名对象、
lease fencing、Renderer receipt、审批和复用成片导出链路已接通。它仍不是生产发布
证明：真实 Provider 未运行，完整 UI 媒体旅程的自动化证据、视频 metadata/playback、
字幕轨、下载 checksum 和完整 WCAG axe 验收仍需后续专门补测。
