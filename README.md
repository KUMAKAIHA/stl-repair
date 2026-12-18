# STL / OBJ 在线修复（自托管）

对标 [Formware Online STL Repair](https://www.formware.co/onlinestlrepair) 的自托管替代品，
额外支持 **OBJ**（Formware 只收 STL）。

- Docker Hub：**`kumakaiha/stl-repair:latest`**（当前 1.5.14）
- 部署方式：见 [`docs/INSTALL.md`](docs/INSTALL.md)（Docker 或 systemd，主机名/端口自行配置）

**一个页面，两种模式：**

| 模式 | 计算位置 | 文件是否上传 | 适合 |
| --- | --- | --- | --- |
| **本地模式（默认）** | 你的浏览器（Web Worker） | **不上传** | 涉密模型、多人各自使用 |
| **服务器模式** | 服务器 CPU（MeshLab + MeshFix） | 上传 | 大模型、极端破碎网格、体素重建/减面/平滑 |

页面顶部一键切换，默认是本地模式。

---

## 快速开始

### Docker（推荐）

```bash
docker run -d --name stl-repair --restart unless-stopped \
  -p 8095:8095 -v stlrepair-data:/data --memory 14g \
  kumakaiha/stl-repair:latest
```

浏览器打开 `http://<服务器IP>:8095/`。

### 裸机

```bash
git clone https://github.com/kumakaiha/stl-repair.git /opt/stl-repair
cd /opt/stl-repair
python3 -m venv venv && venv/bin/pip install -r requirements.txt
bash install-service.sh
```

详细步骤见 [docs/INSTALL.md](docs/INSTALL.md)。

### 纯浏览器（不需要服务器）

解压 `stlrepair-local.zip`，双击 `启动.bat`。见 [local/README.md](local/README.md)。

---

## 两种模式的能力差异

| 能力 | 本地模式 | 服务器模式 |
| --- | --- | --- |
| 补洞 | 扇形封口 + 分叉顶点拆分 | MeshLab close_holes → trimesh → **MeshFix 兜底** |
| 法向 | BFS 一致化 + 按壳体翻正 | MeshLab 一致化 + 按壳体翻正 |
| 非流形边 | 拆分分叉顶点 | MeshLab 清理 |
| 体素重建 | ❌ | ✅（会磨平细节，需手动勾选） |
| 减面 | 聚类 | MeshLab quadric / clustering |
| 平滑 | ❌ | ✅ 拉普拉斯平滑 |
| 极端破碎网格 | 只能部分修复 | ✅ MeshFix 重建，能完全水密 |
| 390 万面耗时 | 约 50 s（浏览器） | 约 170 s（服务器，含排队） |
| 文件上传 | 无 | 有（1GB 上限） |
| 并发 | 每人一份互不影响 | 3 路并行 + 排队 |
| 内存上限 | 浏览器约 4GB | 可配置（默认 10G 预算） |

**选择建议：**
- 模型水密、只是想清理 → 本地模式，秒级完成，文件不外传
- 模型撕裂严重、必须完全水密 → 服务器模式（MeshFix 兜底）
- 超过 300MB → 服务器模式（浏览器内存吃紧）
- 需要减面/平滑/体素重建 → 服务器模式

实测对比（`messy.stl`，76 条非流形边 + 193 个分叉顶点）：

```
本地模式：0.5s，非流形边 76→0，但仍 308 条边界边（部分修复）
服务器模式：3.2s，完全水密 ✅
```

---

## 功能一览

| 能力 | 支持 |
| --- | --- |
| 输入格式 | STL（二进制/ASCII）、OBJ（四边形、多对象、负索引、vt/vn/材质） |
| 输出格式 | STL + OBJ |
| 补洞 / 法向 / 非流形边 / 重复面 / 退化面 / 碎片壳体 | ✅ |
| 3D 预览（孔洞红线高亮、修复前后对比） | ✅ three.js，全本地无 CDN |
| 体素重建 / 减面 / 平滑（服务器模式） | ✅ |
| **XYZ 三向缩放 / 旋转 / 平移 + 变换后导出** | ✅ 预览实时生效，导出按当前变换 |
| **Z-up 坐标系** | ✅ Z 轴朝上，底面在 XY 平面，符合切片软件惯例 |
| **自动贴地** | ✅ 任何变换后底面压到 z=0 |
| **碎裂模型诊断** | ✅ 识别碎块/非流形，建议是否用体素重建（不自动执行） |
| REST API | ✅ 见下 |
| 自动清理 | ✅ TTL + 数量 + 容量 + 磁盘余量四重 |
| 并行修复 | ✅ 3 路进程池 + 内存预算 |

---

## 视口交互

模型加载后视口里有三样辅助：

| 元素 | 说明 |
| --- | --- |
| **地面网格** | 按模型尺寸自动选格子边长（约 20 格），画在包围盒底面；带淡淡的实体地面，看得出"地平线" |
| **拖拽手柄** | 底部工具条切换「移动 / 旋转 / 缩放 / 关闭」，直接在视口里拖动模型 |
| **角落尺寸** | 右下角常驻显示 X / Y / Z 三轴尺寸与包围盒，拖拽时实时更新 |

拖拽手柄和右侧数值面板是**双向同步**的：

- 拖手柄 → 面板里的缩放/旋转/平移输入框自动填入对应数值
- 改面板 → 点「预览变换」立刻在视口里体现

拖动时会临时禁用轨道旋转，避免「想抓手柄结果转了视角」。

---

## 变换与导出

模型加载后右侧有「变换与导出」面板：

| 参数 | 说明 |
| --- | --- |
| **尺寸 mm** | 输入目标实际尺寸。填 `100` 就是 100mm |
| **旋转°** | 绕 X / Y / Z 轴的角度 |
| **吸附** | 90° / 45° / 30° / 15°（默认）/ 5° / 1° / 不吸附 |
| **等比缩放** | 勾选后改一个轴，另外两轴按同比例跟随 |
| **基准** | 包围盒中心 / 最小角 / 坐标原点 |

### 性能：拖动/输入不卡

172 万面的模型，改参数**不重建几何、不遍历顶点**：

| 操作 | 耗时 |
| --- | --- |
| 改尺寸 / 旋转角度 | **0.0ms**（只改 group 矩阵，GPU 算） |
| 拖拽手柄（连续 30 次） | **0.6ms 总计**，帧间隔 22ms |
| 松手后精确贴地 | 约 50ms（只做一次） |

贴地策略：拖动中走「包围盒角点」快速估算（O(1)），
松手后用真实顶点精确校正 —— 兼顾流畅与精度。

### 预览与导出完全一致

预览用 three.js 的矩阵（GPU 在绘制时应用），导出用 CPU 烘焙顶点 ——
**两者数学完全等价**，所以「看到的」就是「导出的」：

```
预览：  world = R·S·(v − c) + c + t        （three.js 的 TRS 矩阵）
导出：  out   = R·S·(v − c) + c + t        （transformMesh 烘焙）

c = 包围盒中心，R/S/T 用同一组参数
→ 逐点相同（实测偏差 0.00）
```

关键点：**改变尺寸不重建几何**。改参数只更新 group 的变换矩阵，
172 万面的模型也是 ~400ms 响应，不会卡。

坐标系统一：几何保持原始坐标不预平移，绕包围盒中心旋转通过
`group.position = c − R·S·c` 补偿，贴地同理 —— 全部一次算清，零顶点遍历。

### 自动贴地

任何变换（含旋转）后都会把模型底面压到 `y = 0`，地面网格就在那里。
导出文件的 `minY` 恒为 `0`。

实测（`圆管 7.stl`，原始 11 × 8.82 × 5.26，172 万面）：

| 操作 | 导出包围盒 | 预览=导出 | 贴地 |
| --- | --- | --- | --- |
| X 填 155 | **155 × 8.82 × 5.26** | 偏差 0.00 | minY=0 ✅ |
| 转 Y 90° 后 X 填 200 | 5.26 × 8.82 × **200** | 偏差 0.00 | minY=0 ✅ |
| 转 X 45° | 5.26 × 139.87 × 143.27 | 偏差 0.00 | minY=0 ✅ |
| 归零 | 11 × 8.82 × 5.26 | 偏差 0.00 | minY=0 ✅ |

> 绕 Y 转 90° 后，X 方向的尺寸体现在 Z 轴上 —— 这是旋转的正常结果。

### API

`GET /api/download/{id}`：

```bash
# 目标尺寸 100×50×25 mm，并贴地
curl -o out.stl "HOST/api/download/$JID?fmt=stl&target_size=100,50,25&drop=1"

# 旋转 90° 后按目标尺寸
curl -o r.stl "HOST/api/download/$JID?fmt=stl&target_size=200,100,50&rotate=0,90,0&drop=1"

# 传统倍率方式仍然支持
curl -o s.stl "HOST/api/download/$JID?fmt=stl&scale=2,2,2"
```

| 参数 | 格式 | 说明 |
| --- | --- | --- |
| `target_size` | `x,y,z` mm | 目标世界包围盒尺寸（推荐，与网页一致） |
| `scale` | `x,y,z` 倍率 | 传统方式，`target_size` 存在时忽略 |
| `rotate` | `x,y,z` 度 | 绕轴旋转 |
| `translate` | `x,y,z` | 平移 |
| `drop` | `0` / `1` | 是否贴地 |
| `pivot` | `center` / `min` / `origin` | 基准点 |
| `which` | `after` / `before` | 修复后 / 修复前 |


## 架构

```
浏览器
  │
  ├─ 本地模式 ────────────────────────────────────────┐
  │   Web Worker                                      │
  │    ├─ meshparse.js    OBJ/STL 解析（纯 JS）        │
  │    ├─ meshcore.js     网格算法（TypedArray）       │
  │    └─ repair-worker.js 调度                       │
  │    零网络请求，文件不出浏览器                        │
  │                                                    │
  └─ 服务器模式 ──────────────────────────────────────┐
      HTTP :8095                                      │
      ▼                                               │
    FastAPI (uvicorn, 单进程)                          │
      ├─ /api/upload          上传 + 诊断              │
      ├─ /api/repair/{id}     提交（异步，进进程池）    │
      ├─ /api/repair/{id}/status  轮询进度/排队位次     │
      ├─ /api/download/{id}   下载 STL / OBJ           │
      ├─ /api/geometry/{id}   二进制几何（预览）        │
      └─ /api/pool            进程池状态               │
            │
            ▼
      修复进程池（task_runner.py）
        ├─ Worker #1  ─┐
        ├─ Worker #2   ├─ 独立子进程，各带 RLIMIT_AS
        └─ Worker #3  ─┘   pymeshlab / trimesh / pymeshfix
            │
            ▼
      数据目录：/data/jobs/<job_id>/（6h TTL）
```

---

## API（服务器模式）

```bash
# 1) 上传（返回诊断）
curl -F "file=@model.stl" http://HOST:8095/api/upload

# 2) 提交修复（异步，立即返回）
curl -X POST -F 'options={}' http://HOST:8095/api/repair/<id>
#   → {"status":"accepted","queue_position":1,"mem_gb":4.0,"workers":3}

# 3) 轮询进度
curl "http://HOST:8095/api/repair/<id>/status"
#   → {"status":"queued|repaired","worker_state":"queued|running|done", ...}

# 4) 下载
curl -o fixed.stl "http://HOST:8095/api/download/<id>?fmt=stl"
curl -o fixed.obj "http://HOST:8095/api/download/<id>?fmt=obj"

# 5) 其它
GET  /api/pool                              # 进程池状态
GET  /api/geometry/<id>?which=before|after  # 二进制几何
GET  /api/logs/<id>                         # 处理日志
GET  /api/health                            # 健康检查（含池状态）
POST /api/admin/cleanup                     # 手动清理
GET  /api/docs                              # OpenAPI
```

一次完整调用：

```bash
JID=$(curl -s -F "file=@broken.stl" http://HOST:8095/api/upload | jq -r .id)
curl -s -X POST -F 'options={}' http://HOST:8095/api/repair/$JID > /dev/null

while :; do
  S=$(curl -s "http://HOST:8095/api/repair/$JID/status")
  ST=$(echo "$S" | jq -r .status)
  [ "$ST" = "repaired" ] && break
  [ "$ST" = "failed" ] && { echo "$S" | jq -r .error; exit 1; }
  sleep 2
done
curl -s -o fixed.stl "http://HOST:8095/api/download/$JID?fmt=stl"
```

---

## 配置

所有参数可用环境变量覆盖。完整列表见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)。

最常用的：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `STLREPAIR_MAX_UPLOAD` | 1 GB | 单文件上传上限 |
| `STLREPAIR_TTL` | 6 小时 | 文件保留时长 |
| `STLREPAIR_MAX_JOBS` | 200 | 最多保留任务数 |
| `STLREPAIR_MAX_BYTES` | 30 GB | 任务目录总容量 |
| `STLREPAIR_MIN_FREE` | 5 GB | 磁盘剩余下限 |
| `STLREPAIR_WORKERS` | 3 | 并行修复进程数 |
| `STLREPAIR_MEM_BUDGET_GB` | 10 | 并行任务内存预算 |

---

## 自动清理

服务每次上传时、以及每小时定时器，都会跑一遍四重清理：

| 规则 | 默认 |
| --- | --- |
| 任务存活时间 | 6 小时 |
| 最多任务数 | 200 |
| 任务目录总容量 | 30 GB |
| 磁盘剩余下限 | 5 GB |

手动触发：

```bash
curl -X POST http://127.0.0.1:8095/api/admin/cleanup          # 按规则清理
curl -X POST 'http://127.0.0.1:8095/api/admin/cleanup?all=true'  # 全清
```

---

## 实现要点（踩坑记录）

1. **STL 是"三角汤"**——每个面自带 3 个独立顶点，不按位置焊接的话健康模型也会被判成
   "5120 个孔洞 / 5120 个壳体"。
2. **非流形边会让 MeshLab 补洞报错**（要求 edge-manifold），所以顺序必须是
   先去重/去退化 → 再修非流形 → 才补洞。
3. **补洞首选扇形封口，不用 MeshLab `close_holes`**：实测 192 万面模型上
   MeshLab 会生成 **197 个零面积三角形** 反而破坏水密；纯扇形封口两步封闭、零退化面。
4. **MeshFix 极慢**：190 万面单次 `repair()` 要 **548 秒**（占原总耗时 72%），
   所以只在面数 ≤ 40 万且前几步都失败时才启用。
5. **法向不能整体 `invert()`**：多零件模型各壳体朝向可能相反，
   必须按壳体拆开、各自用体积符号判断。
6. **体素重建的 marching_cubes 结果是体素索引坐标**，必须 `apply_transform(vg.transform)`，
   否则 60³ 的模型会变成 185³。
7. **pymeshlab 不是线程安全的**：后台线程调用会 **segfault**。服务器模式因此用
   **独立子进程池**（一进程一任务）；本地模式用 Web Worker 也是同一个道理。
8. **预览要"够细 + 够快"**：本地模式超过 80 万面自动聚类降采样（1.2 秒），
   否则主线程算法向要卡 20 秒。降采样只影响显示，导出仍是完整精度。
9. **大 OBJ 解析别用 trimesh**：662MB / 392 万面的 Rhino OBJ，
   trimesh 要 43 秒，纯 numpy 解析只要 14 秒（`_parse_obj_fast`），结果逐字节一致。
10. **JS 端用整数键代替对象**：边用 `Float64(a × 2²⁶ + b)` 作键，
    392 万面排序 2.7 秒；用 Map 慢 10 倍还会撑爆内存。
11. **针孔要塌缩而不是封口**：直径 < 对角线 × 1e-4 的浮点裂缝，
    扇形封口会造出零面积三角形，直接把环上顶点并到质心才对。
12. **单位不要乱猜**：OBJ/STL 都不写单位，Rhino 可能以 m/cm 导出，
    但也可能就是 1mm 的小件——无法判断，所以只在明显不现实时标注，不擅自换算。
13. **「多壳体」不是缺陷**：多零件模型本来就该有多个 body，不能算修复失败。

---

## 验收记录（2026-11 实测）

| 用例 | 结果 |
| --- | --- |
| 健康 STL（5,120 面球） | 判为健康，不做破坏性修改 ✅ |
| 破洞 STL（162 孔洞 / 601 边界边） | 服务器模式 0.3 s 水密 ✅ |
| 脏模型（重复面 40 + 非流形 76 + 11 壳体） | 服务器 3.2 s 完全水密；本地 0.5 s 部分修复 ✅ |
| 多零件 OBJ（2 立方体 + 三角片，负索引/四边形） | 全部保留、补洞 ✅ |
| 假 ASCII 二进制 STL（header 以 solid 开头） | 正确解析 ✅ |
| **老虎躺2.stl（192 万面 / 92MB，1544 孔洞）** | 服务器 172 s 水密 ✅ |
| **11.29.obj（392 万面 / 662MB，Rhino）** | 服务器 166 s 水密；本地 27 s + 50 s ✅ |
| 1GB 上传上限 | 1GB+1B 返回 413；350MB 正常通过 ✅ |
| 自动清理 | TTL / 数量 / 容量 / 磁盘四项全通过 ✅ |
| 并行（3 小模型） | 3 路并行 6 s 全完 ✅ |
| 并行（2 大模型） | 2 路并行 78 s（串行 140 s，1.8×）✅ |
| API 自检 | `tools/selftest.py` 106 项全通过 ✅ |
| 浏览器端到端 | Playwright 全流程无报错 ✅ |

---

## 仓库结构

```
stl-repair/
├── server/                    服务器模式
│   ├── app.py                 FastAPI 入口
│   ├── mesh_repair.py         修复核心算法（Python）
│   ├── task_runner.py         进程池调度（内存预算 + 排队）
│   ├── repair_worker.py       子进程任务
│   └── static/                前端（双模式共用）
│       ├── index.html
│       ├── app.js             模式切换 + 渲染 + UI
│       ├── meshcore.js        本地模式：JS 网格算法内核
│       ├── meshparse.js       本地模式：OBJ/STL 解析
│       ├── repair-worker.js   本地模式：Web Worker
│       └── vendor/            three.js（无 CDN）
├── local/                     纯浏览器版（不含服务器代码，可独立分发）
├── docs/
│   ├── INSTALL.md             安装手册
│   ├── CONFIGURATION.md       环境变量参考
│   └── DOCKER.md              Docker 说明
├── deploy/                    systemd unit 模板
├── tools/                     测试与工具脚本
├── Dockerfile
├── docker-compose.yml
├── docker-build.sh
├── requirements.txt
├── install-service.sh
└── deploy.sh
```

---

## 许可

MIT
