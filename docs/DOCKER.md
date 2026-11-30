# Docker 相关说明

## 镜像信息

| 项 | 值 |
| --- | --- |
| 镜像名 | `kumakaiha/stl-repair` |
| 标签 | `latest` / 语义版本号（如 `1.0.0`） |
| 基础镜像 | `python:3.12-slim-bookworm` |
| 暴露端口 | `8095` |
| 数据卷 | `/data` |
| 运行用户 | `stlrepair` (uid 10001，非 root) |
| 健康检查 | `GET /api/health` |

## 构建

```bash
# 本地构建
./docker-build.sh

# 构建 + 推送到 Docker Hub
./docker-build.sh --push

# 指定版本
VERSION=1.2.0 ./docker-build.sh --push
```

或用 docker compose：

```bash
docker compose build
docker compose up -d
```

## 镜像设计要点

### 两阶段构建

```dockerfile
FROM python:3.12-slim AS wheels     # 装 gcc，打 wheel
RUN pip wheel --wheel-dir /wheels -r requirements.txt

FROM python:3.12-slim AS runtime    # 只装 wheel，不含 gcc
COPY --from=wheels /wheels /wheels
RUN pip install --no-index --find-links=/wheels -r requirements.txt
```

最终镜像不含编译工具链，约 **700MB**（主要是 pymeshlab 的 C++ 库 106MB + numpy/scipy）。

### 非 root 运行

```dockerfile
RUN useradd -m -u 10001 -s /usr/sbin/nologin stlrepair \
    && mkdir -p /data/jobs \
    && chown -R stlrepair:stlrepair /data /app
USER stlrepair
```

`/data` 必须可写，挂卷时注意宿主机目录权限。

### 单 Web 进程 + 子进程池

```dockerfile
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8095", "--workers", "1"]
```

**不要改成多 worker**：修复任务本身在内部子进程池里并行，
多 worker 会导致每个 worker 各起一个池，内存翻倍且调度失效。

## 运行参数

### 最小可用

```bash
docker run -d -p 8095:8095 -v stlrepair-data:/data kumakaiha/stl-repair:latest
```

### 生产建议

```bash
docker run -d \
  --name stl-repair \
  --restart unless-stopped \
  -p 8095:8095 \
  -v stlrepair-data:/data \
  -e STLREPAIR_MAX_UPLOAD=1073741824 \
  -e STLREPAIR_TTL=21600 \
  -e STLREPAIR_MAX_JOBS=200 \
  -e STLREPAIR_MAX_BYTES=32212254720 \
  -e STLREPAIR_MIN_FREE=5368709120 \
  -e STLREPAIR_WORKERS=3 \
  -e STLREPAIR_MEM_BUDGET_GB=10 \
  --memory 14g \
  --log-opt max-size=20m \
  --log-opt max-file=3 \
  kumakaiha/stl-repair:latest
```

完整的变量说明见 [`docs/CONFIGURATION.md`](../docs/CONFIGURATION.md)。

### 内存限制怎么设

| 机器内存 | `--memory` | `MEM_BUDGET_GB` | `WORKERS` |
| --- | --- | --- | --- |
| 8 GB | 6g | 4 | 2 |
| 16 GB | 14g | 10 | 3 |
| 32 GB | 20g | 14 | 4 |
| 64 GB | 40g | 30 | 6 |

经验：`--memory` ≈ `MEM_BUDGET_GB` + 4GB（给 Web 主进程和系统）。

## 离线部署

目标机器不能联网时：

```bash
# 有网的机器
docker pull kumakaiha/stl-repair:latest
docker save kumakaiha/stl-repair:latest -o stl-repair.tar

# 传到目标机器
scp stl-repair.tar user@target:/tmp/

# 目标机器
docker load -i /tmp/stl-repair.tar
docker run -d -p 8095:8095 -v stlrepair-data:/data kumakaiha/stl-repair:latest
```

镜像约 700MB，`docker save` 后 tar 约 700MB（已压缩的层不会变小）。

## 多架构

默认构建 `linux/amd64`。要支持 ARM（如树莓派、Mac M 系列服务器）：

```bash
docker buildx create --use --name multi 2>/dev/null || docker buildx use multi
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  -t kumakaiha/stl-repair:latest \
  --push .
```

> **注意**：`pymeshlab` 的 ARM64 wheel 覆盖不全，ARM 构建可能失败。
> 若失败，可改用 `--platform linux/amd64` 配合 QEMU 模拟运行（慢但能用）。

## 健康检查

镜像内置：

```dockerfile
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8095/api/health || exit 1
```

```bash
docker inspect --format='{{.State.Health.Status}}' stl-repair
# healthy
```

`start-period=20s` 是因为首次启动要拉起 3 个修复子进程。

## 常见问题

### 容器启动就退出

```bash
docker logs stl-repair
```

常见原因：

- `/data` 没有写权限 → 加 `-e` 或检查挂卷权限
- 端口被占 → `-p 8096:8095`
- 内存限制太小 → 调大 `--memory`

### 上传 413 但日志没有记录

请求根本没进到应用。检查：

1. `STLREPAIR_MAX_UPLOAD`（应用层）
2. 反向代理的 body size（Nginx/Caddy/Traefik）
3. Docker 前面若有 Cloudflare，免费版限制 100MB

### 容器内存被 OOM kill

```bash
docker inspect --format='{{.State.OOMKilled}}' stl-repair
```

调到 `true` 说明超了 `--memory`。调小 `MEM_BUDGET_GB` 或调大 `--memory`。

### 数据卷越来越大

清理是自动的（TTL + 数量 + 容量 + 磁盘余量四重），但如果 `MAX_BYTES` 设得太大
而磁盘又够，任务会一直堆着。手动清理：

```bash
curl -X POST http://127.0.0.1:8095/api/admin/cleanup          # 按规则清理
curl -X POST 'http://127.0.0.1:8095/api/admin/cleanup?all=true'  # 全清
```
