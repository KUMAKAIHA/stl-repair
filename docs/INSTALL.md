# 安装手册

两种运行方式，选一种即可：

- **Docker**（推荐）：一条命令起服务，环境隔离，升级简单
- **裸机 systemd**：不用 Docker，直接跑 Python 服务

部署完成后，打开页面顶部有**模式切换**：

| 模式 | 计算位置 | 适合 |
| --- | --- | --- |
| **本地模式（默认）** | 你的浏览器（Web Worker） | 涉密模型、多人各自使用、文件不外传 |
| **服务器模式** | 服务器 CPU（MeshLab + MeshFix） | 大模型、极端破碎网格、需要体素重建/减面/平滑 |

> 两种模式**共用同一个页面**。选本地模式时文件**根本不会发到服务器**；
> 选服务器模式时才走 `/api/upload` 上传。

---

## 一、Docker 部署（推荐）

### 1. 拉镜像

```bash
docker pull kumakaiha/stl-repair:latest
```

### 2. 起容器

**方式 A：一条命令**

```bash
docker run -d \
  --name stl-repair \
  --restart unless-stopped \
  -p 8095:8095 \
  -v stlrepair-data:/data \
  -e STLREPAIR_MAX_UPLOAD=1073741824 \
  -e STLREPAIR_TTL=21600 \
  -e STLREPAIR_MAX_JOBS=200 \
  -e STLREPAIR_WORKERS=3 \
  -e STLREPAIR_MEM_BUDGET_GB=10 \
  --memory 14g \
  kumakaiha/stl-repair:latest
```

**方式 B：docker-compose（推荐，参数写进文件好维护）**

```bash
mkdir -p /opt/stl-repair && cd /opt/stl-repair
curl -O https://raw.githubusercontent.com/kumakaiha/stl-repair/main/docker-compose.yml
docker compose up -d
```

### 3. 验证

```bash
curl http://127.0.0.1:8095/api/health
```

应返回：

```json
{"ok": true, "meshlab": true, "meshfix": true,
 "max_upload_mb": 1024, "ttl_hours": 6.0, "jobs": 0,
 "pool": {"workers": 3, "mem_budget_gb": 10.0, ...}}
```

浏览器打开 `http://<服务器IP>:8095/` 即可。

### 4. 环境变量

见 [`docs/CONFIGURATION.md`](CONFIGURATION.md)。最常用的几个：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `STLREPAIR_MAX_UPLOAD` | 1 GB | 单文件上限 |
| `STLREPAIR_TTL` | 6 小时 | 文件保留时长 |
| `STLREPAIR_MAX_JOBS` | 200 | 最多保留任务数 |
| `STLREPAIR_MAX_BYTES` | 30 GB | 任务目录总容量 |
| `STLREPAIR_WORKERS` | 3 | 并行修复进程数 |
| `STLREPAIR_MEM_BUDGET_GB` | 10 | 并行任务内存预算 |

---

## 二、裸机 systemd 部署

### 1. 依赖

```bash
# Debian 12 / Ubuntu 22.04+
apt-get update
apt-get install -y python3 python3-venv python3-pip \
                   libopengl0 libglu1-mesa curl
```

> `libopengl0` / `libglu1-mesa` 是 pymeshlab 的补洞、减面等 filter 需要的，
> 缺了会看到 `libfilter_meshing.so: cannot open shared object file`。

### 2. 装代码

```bash
git clone https://github.com/kumakaiha/stl-repair.git /opt/stl-repair
cd /opt/stl-repair
```

### 3. 建虚拟环境

```bash
python3 -m venv /opt/stl-repair/venv
/opt/stl-repair/venv/bin/pip install --upgrade pip
# 如果 pip 慢，换国内源：
# /opt/stl-repair/venv/bin/pip config set global.index-url https://mirrors.aliyun.com/pypi/simple/
/opt/stl-repair/venv/bin/pip install -r requirements.txt
```

验证依赖装好：

```bash
/opt/stl-repair/venv/bin/python -c "
import fastapi, trimesh, pymeshlab, pymeshfix
print('fastapi', fastapi.__version__)
print('trimesh', trimesh.__version__)
print('pymeshlab ok')
print('pymeshfix ok')
"
```

### 4. 装服务

```bash
bash install-service.sh
```

或手动：

```bash
install -Dm644 deploy/stl-repair.service /etc/systemd/system/stl-repair.service
install -Dm644 deploy/stl-repair-clean.service /etc/systemd/system/
install -Dm644 deploy/stl-repair-clean.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now stl-repair stl-repair-clean.timer
```

### 5. 验证

```bash
systemctl status stl-repair
curl http://127.0.0.1:8095/api/health
```

---

## 三、从源码构建 Docker 镜像

```bash
git clone https://github.com/kumakaiha/stl-repair.git
cd stl-repair
docker build -t stl-repair:local .
```

构建用多阶段：第一阶段装编译工具打 wheel，第二阶段只装运行依赖，
最终镜像不含 gcc，体积小很多。

如果 pip 慢，构建时指定源：

```bash
docker build --build-arg PIP_INDEX=https://pypi.org/simple/ -t stl-repair:local .
```

---

## 四、本地模式单独使用（不需要服务器）

如果只想在单机上用**纯浏览器计算**（不起服务器），直接打开页面、
在右上角切换到「本地模式」即可 —— 模型不会上传，
计算全部在浏览器内完成。

本地模式不需要独立安装包：服务端页面本身就包含两套引擎，
切换即可。

---

## 五、反向代理（可选）

如果要用域名 / HTTPS 访问：

**Nginx**

```nginx
server {
    listen 80;
    server_name stl.example.com;

    client_max_body_size 1G;        # 必须 ≥ STLREPAIR_MAX_UPLOAD
    proxy_read_timeout 1800s;       # 大模型修复可能要几分钟
    proxy_send_timeout 1800s;

    location / {
        proxy_pass http://127.0.0.1:8095;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

**Caddy**

```caddy
stl.example.com {
    reverse_proxy 127.0.0.1:8095
    request_body {
        max_size 1GB
    }
}
```

关键是 `client_max_body_size` / `max_size` 要和上传上限对齐，
否则浏览器会收到 413 而服务端日志里什么都没记录。

---

## 六、故障排查

### 上传 413

- 检查 `STLREPAIR_MAX_UPLOAD`
- 检查反向代理的 body size（Nginx `client_max_body_size`、Caddy `max_size`）
- Docker 前面若有 Traefik / Cloudflare，也有各自限制

### 上传后一直"排队中"

```bash
curl http://127.0.0.1:8095/api/pool
```

看 `running` / `queued` / `mem_used_gb`：

- `running == workers`：已经在满负荷跑，等着
- `mem_used_gb` 接近 `mem_budget_gb`：大模型占满预算，小模型也要排队
- 都空闲却一直排队：查 `journalctl -u stl-repair` 有无线程/进程异常

### 修复报 `MemoryError`

模型太大，超出单子进程的 `RLIMIT_AS`。两种解法：

1. 调大 `STLREPAIR_MEM_HARD_CAP_GB`（同时确认机器内存够）
2. 在页面上勾选"减面到"先降面数

### 服务被 OOM killer 杀掉

```bash
dmesg -T | grep -i "killed process"
journalctl -u stl-repair | grep -i oom
```

通常是 3 个大模型同时跑。调小 `STLREPAIR_MEM_BUDGET_GB` 或 `STLREPAIR_WORKERS`。

### 本地模式报"本地计算出错"

打开浏览器控制台看具体错误。常见：

- `repair-worker.js` 404 → 部署时漏拷静态文件，重新 `./deploy.sh`
- 内存不足 → Chrome 单标签页约 4GB 上限，换服务器模式或先减面

### 法向修复后模型内外翻转

多壳体模型可能出现。页面上勾选"只保留最大壳体"先确认是否是碎片干扰；
若仍有问题，检查模型是否整体法向朝内（诊断里"体积为负"）。

---

## 七、升级

**Docker**

```bash
docker pull kumakaiha/stl-repair:latest
docker compose up -d            # 自动用新镜像重建
```

**裸机**

```bash
cd /opt/stl-repair
git pull
/opt/stl-repair/venv/bin/pip install -r requirements.txt
systemctl restart stl-repair
```

升级不会动 `$STLREPAIR_DATA`（默认 `/opt/stl-repair/data`），历史任务保留到 TTL 到期。

---

## 八、卸载

**Docker**

```bash
docker compose down -v          # -v 会连数据卷一起删
docker rmi kumakaiha/stl-repair:latest
```

**裸机**

```bash
systemctl disable --now stl-repair stl-repair-clean.timer
rm -rf /etc/systemd/system/stl-repair*
systemctl daemon-reload
rm -rf /opt/stl-repair
```
