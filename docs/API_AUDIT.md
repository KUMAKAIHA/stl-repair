# API 模式完整性与功能组审计

审计日期：2026-12-28  
被测实例：`http://192.168.100.202:8095`（独立测试机；生产 211 不运行写测试）  
自动化脚本：[`tools/api_audit.py`](../tools/api_audit.py)  
最终结果：**55 / 55 通过**（r24）。

## 1. 功能组覆盖

| 功能组 | 入口 | 结论 |
|---|---|---|
| 健康与容量 | `GET /api/health`、`GET /api/pool` | 返回依赖可用性、容器池预算、队列/运行任务、磁盘与 TTL；ok |
| 接口发现 | `/openapi.json`、`/api/docs` | OpenAPI 暴露全部业务路由；Swagger UI 200；version=r24 |
| 上传与格式 | `POST /api/upload`（multipart `file`） | 二进制 STL、OBJ 可解析；空文件/垃圾内容/错误扩展名 400；返回 `id`、格式、尺寸、诊断、缺陷、哈希、算法版本 |
| 内容复用 | 同字节 + 同 ext + 未过期 + 同算法版本 | 上传完成即可复用，返回同一 `id`、`reused=true`、递增 `reuse_count` |
| 任务元数据 | `GET /api/job/{id}` | 返回持久化元数据（不内嵌大日志）；不存在任务 404 JSON |
| 提交修复 | `POST /api/repair/{id}`（multipart `options` JSON） | 异步 accepted；排队位次/内存估算/worker 数；未知任务 404 |
| 参数校验 | options / 下载 / geometry 查询参数 | 非 JSON、非对象、非法 fmt/which/lod/三元组/正值约束 → 400（原静默降级已修） |
| 进度与耗时 | `GET /api/repair/{id}/status` | 排队/running/done；真实阶段 pct+stage；阻塞 C 阶段每秒 elapsed 心跳；终态 100% 完成 |
| 兼容收集 | `POST /api/repair/{id}/collect` | 等价 status 查询并落库 |
| 日志 | `GET /api/logs/{id}` | 完成后返回完整处理/候选仲裁日志 |
| 修复前预览 | `GET /api/geometry/{id}?which=before&fmt=bin|json&lod=low|full` | bin：MGR1 + nFaces/nLines + float32 顶点/边界，帧长校验一致；json 兼容 |
| 修复后预览 | `GET /api/geometry/{id}?which=after...` | 未完成 409；完成后 low/full 正常；旧缓存按算法+参数指纹隔离 |
| 旧预览入口 | `/api/preview/{id}` | 旧接口仅兼容保留并在 OpenAPI 标记 deprecated；当前不生成旧 preview STL（404/410），客户端应使用 `/api/geometry` |
| 下载无变换 | `GET /api/download/{id}?fmt=stl|obj&which=before|after` | 输出格式契约成立；修复前/后 STL/OBJ 双向按需转换并缓存；修复前不依赖先完成修复，修复后未完成 409 |
| 下载变换 | 同上下载 + `scale` / `target_size` / `rotate` / `translate` / `drop` / `pivot` | 实测 target_size=90,60,30 + rotate=0,90,0 + drop=1 输出包围盒 90×60×30、minZ=0 |
| 缓存失效 | 提交不同 options | 旧结果/进度被清除，重新排队计算，不继承旧 100%/完成 |
| 错误契约 | 未知 job/路由/坏参数 | JSON 404/400，不返回 HTML，不把失败伪装为成功 |
| 运维清理 | `POST /api/admin/cleanup?all=true` | 仅在测试实例执行；任务清空，health jobs=0 |

## 2. 修复选项组（API `options` JSON）

| 键 | 类型 | 含义 |
|---|---|---|
| `fill_holes`、`fix_normals`、`remove_duplicates`、`remove_degenerate`、`merge_vertices` | bool | 常规清理/补洞/法向开关 |
| `remove_small_bodies` | bool | 传统清理开关；服务器不可丢零件保护层仍保护所有原始独立实体 |
| `keep_largest_only` | bool | 用户显式要求只留最大壳；这是唯一允许主动舍弃其他原始零件的开关 |
| `voxel_remesh` | bool | 显式启用保细节连续隐式重建（UI 文案已改名，内部兼容键保留） |
| `decimate_to` | int | 目标面数预算，0 为不指定 |
| `smooth_iters` | int | 平滑轮数 |
| `mem_cap_gb` | float | 服务器调度/子进程传入的内存预算；客户端通常无需指定 |

服务器 `try_smart_repair` 的结果仍统一通过几何闸门/候选评分，并叠加：

- 零件保护：任何候选丢失原始独立壳体（含开口/负 signed volume 壶嘴把手）在验收前原样补回；
- 分壳体收尾：仅剔 float32 数值残渣、逐壳翻正后参与仲裁；
- 深检：带方向公共边统计 winding_conflicts、MeshLab 自相交检查（适用规模内）；
- 进度：候选各阶段真实回调 + 心跳。

## 3. 本轮修复的接口缺陷

1. **非法 options 假成功**：`{broken` 或 `[1,2,3]` 以前被当作 `{}` 接受；现在 400，不创建误导性任务。
2. **下载格式名不副实**：
   - STL 上传件 `which=before&fmt=obj` 曾返回二进制 STL 却命名 `.obj`；
   - OBJ 上传件 `which=before&fmt=stl` 同类问题；
   - 未修复时 `which=before` 被错误 409；
   - 现在 before/after × stl/obj 都按请求格式真实转换，before 上传后即可取。
3. **重提参数继承旧进度**：修复后再改 options，`progress.json` 仍为上次 100%，首轮轮询假完成/进度倒退；现在提交时清 progress/result，从新阶段开始。
4. **上传去重键缺算法版本**：上传元数据未写 algo_version，未修复的同内容重复上传不能立即复用；现在上传即写入，第二次上传复用同一 job。
5. **参数枚举静默降级**：download 的非法 `which`、geometry 的非法 `which/fmt/lod` 以前被悄悄当地一个合法值；现在 400。
6. **文档版本**：OpenAPI `version` 原来是 0.1.0，现在跟 `REPAIR_ALGO_VERSION`（当前 r24）。

## 4. 未提供 / 使用边界（不要在客户端假定期望）

- 没有 API 取消正在运行的任务、单任务删除、任务列表分页接口；清理走 TTL/限额/`/api/admin/cleanup`。
- `/api/admin/cleanup`、上传/修复接口本身不做鉴权，定位是内网/本机工具；暴露公网前必须加反向代理鉴权、限流和请求体限制。
- 提交是异步轮询模型，没有 WebSocket/SSE 推送，也没有同步阻塞修复接口。
- `GET /api/preview` 是已废弃兼容入口，正常任务不生成它；预览统一走 `/api/geometry`。
- `lod=low/full` 是预览降采样预算，不改变修复产物；下载始终来自完整 repaired.stl / 原文件。
- 修复前 RAW 体积对开口模型没有确定物理意义；诊断以 boundary/nonmanifold/watertight/bodies 为准。
- 本轮功能组测试用 5,120 面 healthy STL 和 OBJ 做接口契约回归；重模型修复质量由独立 202 API/Chromium 回归覆盖（茶壶、主壶盖、主壶身壶嘴把手等）。

## 5. 复跑

完整功能/端点清单与上述审计保持一致；实现变更时先更新自动化脚本，再同步本文档。

```bash
python tools/api_audit.py http://192.168.100.202:8095
```

脚本结束默认 `cleanup?all=true` 清理测试实例；**禁止对 211 生产或用户数据实例运行**。加 `--keep` 可保留现场。
