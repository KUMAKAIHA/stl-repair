# 环境变量参考

所有参数都可以用环境变量覆盖（systemd、Docker、docker-compose 通用）。
**不填就用默认值**，默认值已针对 8 核 / 16GB 的机器调过。

## 一、上传与容量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `STLREPAIR_MAX_UPLOAD` | `1073741824`（1 GB） | 单文件上传上限（字节）。超过返回 413 |
| `STLREPAIR_MAX_BYTES` | `32212254720`（30 GB） | 任务目录总容量上限，超出从最老任务开始删 |
| `STLREPAIR_MIN_FREE` | `5368709120`（5 GB） | 磁盘剩余空间下限，低于此值强制清理最老任务 |

调大上传上限时记得同步确认磁盘和内存：

```bash
# 想支持 2GB 上传（需要 16GB 内存 + 至少 50GB 磁盘）
STLREPAIR_MAX_UPLOAD=2147483648
```

## 二、文件保留时长（自动清理）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `STLREPAIR_TTL` | `21600`（6 小时） | 任务存活时间（秒）。到期自动删除 |
| `STLREPAIR_MAX_JOBS` | `200` | 最多保留任务数，超出删最老的 |

清理规则是**四重**的，任何一条触发都会删任务：

1. 超过 `TTL` 秒未访问
2. 任务数超过 `MAX_JOBS`
3. 任务目录总容量超过 `MAX_BYTES`
4. 磁盘剩余低于 `MIN_FREE`（从最老的开始删，直到高于阈值）

服务每次上传时也会顺手跑一遍清理，另有独立定时器每小时跑一次。

> **注意**：文件到期后**无法恢复**。如果需要长期保留某些结果，请在页面上及时下载。

## 三、并行度与内存

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `STLREPAIR_WORKERS` | `3` | 最大并行修复进程数 |
| `STLREPAIR_MEM_BUDGET_GB` | `10` | 所有在跑任务的内存预算合计 |
| `STLREPAIR_MEM_RESERVE_GB` | `3.5` | 系统可用内存低于此值时自动降为 1 路 |
| `STLREPAIR_MEM_HARD_CAP_GB` | `13` | 单个子进程 RLIMIT_AS 硬上限 |
| `STLREPAIR_MAX_QUEUE` | `40` | 排队上限，超过返回 429 |
| `STLREPAIR_TASKS_PER_CHILD` | `25` | 子进程最多跑几个任务后重启（防内存泄漏） |

### 两个约束同时生效

- 进程数 ≤ `WORKERS`
- 所有在跑任务的内存估算合计 ≤ `MEM_BUDGET_GB`

实测标定（`estimate_peak_gb`）：**约 2.2 GB / 百万面 + 0.18 GB 固定开销**

| 模型 | 估算峰值 | 3 路并行合计 |
| --- | --- | --- |
| 5 万面 | 0.28 GB | 0.84 GB ✅ |
| 131 万面 | 3.06 GB | 9.2 GB ✅ |
| **192 万面** | **4.4 GB** | **13.2 GB**（超出 10G 预算，只能跑 2 路） |

所以：

- **3 个小模型**：3 路并行
- **3 个 192 万面**：2 路并行 + 1 路排队（不会 OOM）
- 想强行 3 个大模型：`STLREPAIR_MEM_BUDGET_GB=13`，但要确认机器没别的负载

## 四、数据目录

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `STLREPAIR_DATA` | `/data`（容器）<br>`/opt/stl-repair/data`（bare metal） | 任务数据根目录 |

目录结构：

```
$STLREPAIR_DATA/jobs/<job_id>/
├── meta.json              任务元信息
├── original.stl|obj       原始文件
├── repaired.stl|obj       修复结果
├── result.json            子进程返回结果
├── geometry_before.bin    预览几何缓存
└── geometry_after.bin
```

**Docker 部署务必挂卷**，否则容器重建会丢数据：

```yaml
volumes:
  - stlrepair-data:/data
```

## 五、其他

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `STLREPAIR_MEM_PER_WORKER` | `6` | **已废弃**，改用 `MEM_HARD_CAP_GB` |
| `PIP_INDEX` | 阿里云镜像 | 仅 Docker 构建时用 |

## 六、完整示例

### docker-compose.yml

```yaml
services:
  stl-repair:
    image: kumakaiha/stl-repair:latest
    ports: ["8095:8095"]
    environment:
      # 上传 2GB、保留 12 小时、最多 500 个任务
      STLREPAIR_MAX_UPLOAD: "2147483648"
      STLREPAIR_TTL: "43200"
      STLREPAIR_MAX_JOBS: "500"
      STLREPAIR_MAX_BYTES: "107374182400"   # 100GB
      STLREPAIR_MIN_FREE: "10737418240"     # 10GB
      # 4 路并行、内存预算 14G（适合 32GB 内存的机器）
      STLREPAIR_WORKERS: "4"
      STLREPAIR_MEM_BUDGET_GB: "14"
      STLREPAIR_MEM_RESERVE_GB: "4"
      STLREPAIR_MEM_HARD_CAP_GB: "8"
      STLREPAIR_MAX_QUEUE: "100"
    volumes:
      - stlrepair-data:/data
    mem_limit: 18g
volumes:
  stlrepair-data:
```

### systemd（bare metal）

```ini
[Service]
Environment=STLREPAIR_MAX_UPLOAD=1073741824
Environment=STLREPAIR_TTL=21600
Environment=STLREPAIR_MAX_JOBS=200
Environment=STLREPAIR_MAX_BYTES=32212254720
Environment=STLREPAIR_MIN_FREE=5368709120
Environment=STLREPAIR_WORKERS=3
Environment=STLREPAIR_MEM_BUDGET_GB=10
Environment=STLREPAIR_MEM_RESERVE_GB=3.5
MemoryMax=15G
```

### 查看当前生效的配置

```bash
curl -s http://127.0.0.1:8095/api/health | python3 -m json.tool
```

返回里包含：

```json
{
  "max_upload_mb": 1024,
  "ttl_hours": 6.0,
  "jobs": 3,
  "max_jobs": 200,
  "disk": {"total_gb": 48.0, "free_gb": 8.8},
  "pool": {
    "workers": 3,
    "effective_workers": 3,
    "mem_budget_gb": 10.0,
    "mem_used_gb": 0,
    "mem_available_gb": 11.4,
    "running": 0,
    "queued": 0,
    "queue_limit": 40
  }
}
```

## 七、容量规划参考

**实测**（92MB / 192 万面 STL，修复一次）：

| 文件 | 大小 | 说明 |
| --- | --- | --- |
| `original.stl` | 92 MB | 原图，必须留着（重新修复要用） |
| `repaired.stl` | 92 MB | 修复结果，下载用 |
| `geometry_before_v2.bin` | 66 MB | 预览几何（float32 三角坐标） |
| `geometry_after_v2.bin` | 66 MB | 同上 |
| 其余（meta/result/progress） | < 1 MB | |
| **合计** | **约 316 MB** | ≈ **原文件 × 3.4** |

> 早先还有一份 `preview_after.stl`（92MB），前端从未调用，已删掉。

容量规划按 **平均 100 MB / 模型**（大模型偏多时按 316MB 算）：

| 保留时长 | 每天 10 个 | 建议 `MAX_BYTES` |
| --- | --- | --- |
| 6 小时（默认） | ~0.9 GB | 30 GB 够用 |
| 24 小时 | ~3.2 GB | 30 GB |
| 7 天 | ~22 GB | 50 GB |

### 重复上传会自动合并

同一份文件（SHA-256 前 16 位相同 + 同扩展名）重复上传时，
**直接复用已有任务，不再新建目录**，并把它的 TTL 续期。

实测：同一文件传 5 次 → 始终只有 1 个任务目录，磁盘零增长。

> 这对「同一个模型反复试修复参数」的场景特别有用 ——
> 早先传 3 次就占 3×316MB ≈ 1GB，48GB 的盘很容易被撑满。

### 磁盘保护

上传前会按 `原文件 × 4.5 + 512MB` 预判空间，放不下直接返回 **HTTP 507**，
不会让你白等上传完才失败：

```json
{"detail": "磁盘空间不足：本次需要约 3.5GB，当前只剩 3.0GB。
           请下载已有结果后等待自动清理，或联系管理员"}
```

### 看还能收多少个

```bash
curl -s http://127.0.0.1:8095/api/health | jq .disk
```

```json
{
  "total_gb": 48.0, "free_gb": 5.1, "used_pct": 89.5,
  "jobs_gb": 0.93,          // 任务目录实际占用
  "avg_job_mb": 315.9,      // 平均每个任务
  "jobs_room": 19           // 还能收大约 19 个（按 300MB 起步估）
}
```

### 清理性能

实测 200 个任务目录、1.6GB：**冷缓存 325ms，热缓存 11ms**。

> 早先的实现每删一个任务就重新扫一遍整个目录树，
> 200 个任务时是 O(n²) 磁盘扫描，清理会拖到几十秒并卡住上传。
> 现在一次遍历算完所有尺寸，并加 10 分钟体积缓存。
