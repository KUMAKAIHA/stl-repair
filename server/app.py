"""STL / OBJ 在线网格修复服务。

启动：uvicorn app:app --host 0.0.0.0 --port 8095
"""
from __future__ import annotations

import io
import json
import os
import re
import shutil
import threading
import time
import uuid
from pathlib import Path
from typing import Dict, Optional

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

import mesh_repair as mr
import task_runner
from dedup import content_hash, find_reusable, touch_job
from progress import read_progress

# 修复在独立子进程池里跑（N 路并行，按模型体量加权防止 OOM）
_runner = task_runner.runner

BASE = Path(__file__).resolve().parent
DATA = Path(os.environ.get("STLREPAIR_DATA", "/opt/stl-repair/data"))
STATIC = BASE / "static"
DATA.mkdir(parents=True, exist_ok=True)
(DATA / "jobs").mkdir(parents=True, exist_ok=True)

MAX_UPLOAD = int(os.environ.get("STLREPAIR_MAX_UPLOAD", 1024 * 1024 * 1024))  # 1GB
JOB_TTL = int(os.environ.get("STLREPAIR_TTL", 6 * 3600))                     # 6 小时
JOB_MAX_COUNT = int(os.environ.get("STLREPAIR_MAX_JOBS", 200))               # 最多保留任务数
JOB_MAX_BYTES = int(os.environ.get("STLREPAIR_MAX_BYTES", 30 * 1024 ** 3))   # 任务目录总上限 30GB
DISK_MIN_FREE = int(os.environ.get("STLREPAIR_MIN_FREE", 5 * 1024 ** 3))

# 几何缓存版本号。只要预览参数（尤其 PREVIEW_MAX_FACES）变化，
# 这个号就必须加一，否则旧缓存会被一直复用 —— 用户看到的就是
# 「改了参数还是老样子」。之前把预览上限从 80 万提到 200 万时漏了这一步，
# 老虎躺这类老任务一直返回按 80 万面抽稀的旧缓存，看起来"雷霆大扇面"没消失。
# 几何缓存版本：
#   GEO_CACHE_VERSION   —— 打包格式版本（改 binary 布局时 +1）
#   REPAIR_ALGO_VERSION —— 修复算法版本（改补洞/法向/清理逻辑时 +1）
# 两者任一变，旧缓存自动作废。
GEO_CACHE_VERSION = "v4"   # v4: 预览面数 200万→32万，旧缓存作废
REPAIR_ALGO_VERSION = "r24"  # r24: API契约收口——非法options拒绝、修复前后格式互转、重提清旧进度、上传即标算法版本支持复用；旧缓存作废
# 子进程（spawn）需要同样的版本号来命名 geometry_after 缓存
os.environ.setdefault("STLREPAIR_CACHE_VERSION", GEO_CACHE_VERSION)
os.environ.setdefault("STLREPAIR_ALGO_VERSION", REPAIR_ALGO_VERSION)

ALLOWED_EXT = {".stl", ".obj"}

app = FastAPI(
    title="STL/OBJ 在线修复",
    version=REPAIR_ALGO_VERSION,
    docs_url="/api/docs",
    redoc_url=None,
    # 上传上限 1GB；Starlette 默认 multipart 只留 1MB 在内存里，其余落临时文件
    max_body_size=MAX_UPLOAD + 64 * 1024 * 1024,
)

# 几何预览是 float32 顶点数组，gzip 通常能压到 1/3 左右。
# 32 万面 ≈ 23MB → gzip 后约 8MB，弱网下差别很明显。
# minimum_size 设 64KB：小模型的预览本来就只有几百 KB，压缩反而增加 CPU 开销。
try:
    from starlette.middleware.gzip import GZipMiddleware
    app.add_middleware(GZipMiddleware, minimum_size=64 * 1024, compresslevel=6)
except Exception:      # starlette 版本太旧就跳过，不影响功能
    pass


@app.on_event("startup")
def _start_pool() -> None:
    """服务启动即拉起 worker 池，避免首个任务等进程冷启动。"""
    try:
        _runner.start()
    except Exception:
        pass


@app.on_event("shutdown")
def _stop_pool() -> None:
    try:
        _runner.shutdown()
    except Exception:
        pass


# --------------------------------------------------------------------------
# 任务存储
# --------------------------------------------------------------------------

def job_dir(job_id: str) -> Path:
    return DATA / "jobs" / job_id


def job_meta_path(job_id: str) -> Path:
    return job_dir(job_id) / "meta.json"


def read_meta(job_id: str) -> Dict:
    p = job_meta_path(job_id)
    if not p.exists():
        raise HTTPException(404, "任务不存在或已过期")
    with p.open("r", encoding="utf-8") as f:
        return json.load(f)


def write_meta(job_id: str, meta: Dict) -> None:
    tmp = job_meta_path(job_id).with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False)
    tmp.replace(job_meta_path(job_id))


def new_job() -> str:
    jid = uuid.uuid4().hex[:16]
    job_dir(jid).mkdir(parents=True, exist_ok=True)
    return jid


# 目录体积缓存：sm 只读属性，命中的目录不再重复 stat。
# 大模型任务 400MB / 1000+ 文件时，全量扫描一次要 200ms 以上；
# 上传和定时清理都会调用，不缓存的话每次都白扫。
_SIZE_CACHE: Dict[str, tuple] = {}     # path -> (mtime, size)
_SIZE_TTL = 600.0


def _cache_size(path: Path) -> int:
    key = str(path)
    try:
        mtime = path.stat().st_mtime
    except Exception:
        return 0
    hit = _SIZE_CACHE.get(key)
    if hit and hit[0] == mtime and time.time() - hit[2] < _SIZE_TTL:
        return hit[1]
    size = _dir_size(path)
    _SIZE_CACHE[key] = (mtime, size, time.time())
    return size


def _dir_size(path: Path) -> int:
    total = 0
    for p in path.rglob("*"):
        try:
            if p.is_file():
                total += p.stat().st_size
        except Exception:
            pass
    return total


def cleanup_old_jobs() -> dict:
    """自动清理：① 超时（默认 6h）② 超过任务数上限 ③ 超过目录总容量
    ④ 磁盘剩余空间低于阈值时强制清理最老的。返回清理统计。"""
    now = time.time()
    root = DATA / "jobs"
    stats = {"expired": 0, "overflow": 0, "bytes_freed": 0}
    if not root.exists():
        return stats

    jobs = []
    for d in root.iterdir():
        if not d.is_dir():
            continue
        try:
            st = d.stat()
            jobs.append((st.st_mtime, d))
        except Exception:
            pass
    # 老 → 新
    jobs.sort(key=lambda x: x[0])

    def drop(d: Path, reason: str) -> None:
        try:
            size = _dir_size(d)
            shutil.rmtree(d, ignore_errors=True)
            stats["bytes_freed"] += size
            if reason == "expired":
                stats["expired"] += 1
            else:
                stats["overflow"] += 1
        except Exception:
            pass

    # ① TTL
    alive = []
    for mtime, d in jobs:
        if now - mtime > JOB_TTL:
            drop(d, "expired")
        else:
            alive.append((mtime, d))

    # ④ 磁盘剩余过低：从最老的开始删，留出余量
    try:
        fs = shutil.disk_usage(str(DATA))
        while fs.free < DISK_MIN_FREE and len(alive) > 1:
            _, d = alive.pop(0)
            drop(d, "overflow")
            fs = shutil.disk_usage(str(DATA))
    except Exception:
        pass

    # ②③ 数量 / 总容量
    # 只扫一次盘：之前每删一个就重新 _dir_size() 整个目录，
    # 任务多时（200 个目录 × 每个几 GB）清理本身要几十秒，还会卡住上传。
    sizes = {}
    for _, d in alive:
        sizes[d.name] = _cache_size(d)
    total = sum(sizes.values())

    while alive and (len(alive) > JOB_MAX_COUNT or total > JOB_MAX_BYTES):
        _, d = alive.pop(0)
        size = sizes.pop(d.name, 0)
        drop(d, "overflow")
        total -= size

    return stats


def cleanup_all() -> dict:
    """清空全部任务数据（运维接口用）。"""
    stats = {"removed": 0, "bytes_freed": 0}
    root = DATA / "jobs"
    if not root.exists():
        return stats
    for d in list(root.iterdir()):
        if d.is_dir():
            size = _dir_size(d)
            shutil.rmtree(d, ignore_errors=True)
            stats["removed"] += 1
            stats["bytes_freed"] += size
    return stats


def count_allowed_ext(filename: str, content: bytes) -> str:
    ext = Path(filename or "").suffix.lower()
    if ext in ALLOWED_EXT:
        return ext
    # 没扩展名/扩展名不对时按内容判断
    if len(content) > 84:
        n = int.from_bytes(content[80:84], "little")
        if n > 0 and 84 + n * 50 <= len(content):
            return ".stl"
    head = content[:2048].lstrip()
    if head[:5].lower() == b"solid" or head[:6].lower() == b"facet ":
        return ".stl"
    txt = content[:4096].decode("utf-8", "ignore")
    if any(ln.lstrip().startswith(("v ", "f ", "o ", "g ")) for ln in txt.splitlines()):
        return ".obj"
    raise HTTPException(400, "仅支持 .stl / .obj 文件（无法从内容判断格式）")


# --------------------------------------------------------------------------
# API
# --------------------------------------------------------------------------

@app.get("/api/health")
def health():
    jobs = 0
    try:
        jobs = sum(1 for d in (DATA / "jobs").iterdir() if d.is_dir())
    except Exception:
        pass
    try:
        fs = shutil.disk_usage(str(DATA))
        jobs_bytes = _cache_size(DATA / "jobs")
        disk = {
            "total_gb": round(fs.total / 1024 ** 3, 1),
            "free_gb": round(fs.free / 1024 ** 3, 1),
            "used_pct": round((fs.total - fs.free) / fs.total * 100, 1),
            # 任务目录实际占用 + 平均每个任务多大，运维据此判断还能收几个
            "jobs_gb": round(jobs_bytes / 1024 ** 3, 2),
            "avg_job_mb": round(jobs_bytes / max(jobs, 1) / 1024 ** 2, 1),
            # 按 512MB 安全余量估算还能收几个任务。
            # 分母取 max(平均任务, 300MB)：实测大模型约 316MB，
            # 若只用平均值，几个小测试件就会把"还能收多少"夸大成上万。
            "jobs_room": max(0, int(
                (fs.free - 512 * 1024 ** 2)
                // max(jobs_bytes / jobs if jobs else 0, 300 * 1024 ** 2))),
        }
    except Exception:
        disk = {}
    pool = {}
    try:
        pool = _runner.snapshot()
    except Exception:
        pass
    return {"ok": True, "meshlab": mr.HAS_MESHLAB, "meshfix": mr.HAS_MESHFIX,
            "max_upload_mb": MAX_UPLOAD // (1024 * 1024),
            "ttl_hours": JOB_TTL / 3600, "jobs": jobs,
            "max_jobs": JOB_MAX_COUNT, "disk": disk, "pool": pool}


@app.post("/api/admin/cleanup")
def admin_cleanup(all: bool = False):
    """手动触发清理。all=true 清空全部任务。"""
    res = cleanup_all() if all else cleanup_old_jobs()
    try:
        fs = shutil.disk_usage(str(DATA))
        res["free_gb"] = round(fs.free / 1024 ** 3, 1)
    except Exception:
        pass
    return res


@app.post("/api/upload")
async def upload(file: UploadFile = File(...)):
    # 先看磁盘：一个任务大约要 4.5 倍原文件大小
    # （原图 + 修复结果 + 两份预览几何 + npz 缓存）。
    # 空间不足就先按规则清理，清完还不够就直接拒绝，别让用户白等上传。
    cleanup_old_jobs()

    content = await file.read()
    if not content:
        raise HTTPException(400, "文件为空")
    if len(content) > MAX_UPLOAD:
        raise HTTPException(413, f"文件超过 {MAX_UPLOAD // (1024 * 1024)}MB 上限")

    ext = count_allowed_ext(file.filename or "", content)

    # 重复上传检测：同内容 + 同扩展名 → 复用已有任务，不再新建目录。
    # 一个大模型任务占 ~360MB，重复上传几次就把磁盘吃满（48G 盘只剩 5G）。
    digest = content_hash(content)
    reused_id = find_reusable(DATA / "jobs", digest, ext, JOB_TTL)
    if reused_id:
        try:
            meta = read_meta(reused_id)
            # 复用前必须校验算法版本：旧 job 是老算法算出来的，
            # 复用它等于让用户看到过期结果（表现为"改了修复逻辑毫无变化"）。
            if meta.get("algo_version") == REPAIR_ALGO_VERSION:
                touch_job(job_dir(reused_id))     # 续期
                meta["reused"] = True
                meta["reuse_count"] = int(meta.get("reuse_count") or 0) + 1
                meta["last_reused_at"] = time.time()
                write_meta(reused_id, meta)
                print(f"[dedup] 复用任务 {reused_id}（第 {meta['reuse_count']} 次），"
                      f"内容 {digest}", flush=True)
                return meta
            print(f"[dedup] 任务 {reused_id} 算法版本 "
                  f"{meta.get('algo_version')!r} != {REPAIR_ALGO_VERSION!r}，不复用",
                  flush=True)
        except Exception:
            pass   # 复用失败就走正常新建

    # 空间预判：一个任务峰值约占原文件 4.5 倍。
    #
    # 注意别把 DISK_MIN_FREE 当硬门槛 —— 它只是"清理时该腾出多少余量"的目标，
    # 一旦 free 本来就低于它（大磁盘常年占满的机器很正常），
    # 连 5KB 的小文件都会被拒。这里只判断「本次真的放不下」。
    need = int(len(content) * 4.5)
    try:
        fs = shutil.disk_usage(str(DATA))
        # 留 512MB 缓冲，避免刚好卡在临界点上写完就满
        hard_floor = 512 * 1024 * 1024
        if fs.free < need + hard_floor:
            cleanup_old_jobs()                       # 再清一轮试试
            fs = shutil.disk_usage(str(DATA))
            if fs.free < need + hard_floor:
                raise HTTPException(
                    507,
                    f"磁盘空间不足：本次需要约 {need / 1024 ** 3:.1f}GB，"
                    f"当前只剩 {fs.free / 1024 ** 3:.1f}GB。"
                    f"请下载已有结果后等待自动清理，或联系管理员")
    except HTTPException:
        raise
    except Exception:
        pass

    jid = new_job()
    raw_path = job_dir(jid) / f"original{ext}"
    raw_path.write_bytes(content)

    t0 = time.time()
    try:
        mesh, fmt = mr.load_mesh(content, file.filename or f"upload{ext}", enforce_limit=False)
    except mr.RepairError as exc:
        shutil.rmtree(job_dir(jid), ignore_errors=True)
        raise HTTPException(400, str(exc))
    except Exception as exc:  # 解析异常统一转 400
        shutil.rmtree(job_dir(jid), ignore_errors=True)
        raise HTTPException(400, f"解析失败：{exc}")

    # 大模型（>80万面）只用浅统计：is_watertight/volume/body_count 各要好几秒。
    # 小模型保留完整诊断（含体积、壳体数、自交检测）。
    if len(mesh.faces) > mr.PREVIEW_MAX_FACES:
        st = mr.stats(mesh, deep=False)
        st["shallow"] = True
    else:
        st = mr.stats(mesh)

    # 预览几何预热：
    #  - 不超限：后台线程直接打包（纯 numpy，安全）
    #  - 超限：需要 pymeshlab 减面，不能在线程里跑，改为同步做（聚类 8 秒可接受）
    #    这样用户一进工作区就有图，不用等 40+ 秒
    mesh_ref = [mesh]
    if len(mesh.faces) <= mr.PREVIEW_MAX_FACES:
        def _prewarm() -> None:
            try:
                blob = mr.geometry_binary(mesh_ref[0], allow_decimate=False)
                (job_dir(jid) / f"geometry_before_{GEO_CACHE_VERSION}.bin").write_bytes(blob)
            except Exception:
                pass

        try:
            import threading as _th
            _th.Thread(target=_prewarm, daemon=True).start()
        except Exception:
            pass
    else:
        # 主线程减面 + 打包（pymeshlab 必须主线程）。
        # 注意：先减面一次，再用 allow_decimate=False 打包，避免 geometry_binary 内部重复减面。
        try:
            pv = mr.preview_mesh(mesh)
            blob = mr.geometry_binary(pv, max_faces=mr.PREVIEW_MAX_FACES, allow_decimate=False)
            (job_dir(jid) / f"geometry_before_{GEO_CACHE_VERSION}.bin").write_bytes(blob)
            st["preview_faces"] = len(pv.faces)
        except Exception:
            pass

    meta = {
        "id": jid,
        "filename": file.filename or f"model{ext}",
        "ext": ext,
        "format": fmt,
        "size": len(content),
        "created": time.time(),
        "status": "uploaded",
        "before": st,
        "defects_before": mr.defects(st),
        "analyze_seconds": round(time.time() - t0, 2),
        "sha": digest,
        # 上传完成即带算法版本：find_reusable 用它拒绝旧算法缓存。
        # 此前只有提交修复时才写该字段，导致“上传→再上传同文件但尚未修复”
        # 永远无法复用，重复上传白白新建任务占盘。
        "algo_version": REPAIR_ALGO_VERSION,
    }
    write_meta(jid, meta)
    return meta


@app.post("/api/repair/{job_id}")
def repair(job_id: str, options: str = Form("{}")):
    """提交修复任务（异步）。立即返回，用 /api/repair/{id}/status 轮询进度。"""
    meta = read_meta(job_id)
    # 契约：options 必须是合法 JSON 对象。此前解析失败被静默当作 {}，
    # 客户端拼错参数仍收到 accepted，却按默认参数修复，属于危险假成功。
    try:
        _parsed_opts = json.loads(options or "{}")
    except Exception as exc:
        raise HTTPException(400, f"options 不是合法 JSON：{exc}")
    if not isinstance(_parsed_opts, dict):
        raise HTTPException(400, "options 必须是 JSON 对象，例如 {}")

    # 参数变更检测。
    #
    # 原来只要 status=="repaired" 就直接返回旧结果，导致用户改了
    # 「减面到 / 体素重建 / 平滑」之后再点修复毫无反应（还用旧缓存）。
    # 现在比对 options 指纹，不同则作废旧结果重新跑。
    def _opts_key(o) -> str:
        import hashlib as _h
        try:
            s = json.dumps(o or {}, sort_keys=True, ensure_ascii=False)
        except Exception:
            s = "{}"
        return _h.sha1(s.encode("utf-8")).hexdigest()[:12]

    _new_opts = _parsed_opts

    if meta.get("status") == "repaired":
        # 除了 options，还要比对算法版本：算法变了旧结果就不再可信。
        # （此前只比 options，导致升级算法后仍返回旧版本的坏结果）
        same_opts = _opts_key(meta.get("options") or {}) == _opts_key(_new_opts)
        same_algo = (meta.get("algo_version") or "") == REPAIR_ALGO_VERSION
        if same_opts and same_algo:
            resp = dict(meta)
            resp.pop("logs", None)
            return resp
        # 参数或算法变了：作废旧结果，继续往下重新修复
        meta["status"] = "uploaded"
        meta.pop("repaired_at", None)
        meta.pop("after", None)
        write_meta(job_id, meta)
    if _runner.state(job_id) in ("queued", "running"):
        return {"id": job_id, "status": "accepted",
                "queue_position": _runner.position(job_id),
                "worker_state": _runner.state(job_id)}

    opts = dict(_parsed_opts)

    raw = job_dir(job_id) / f"original{meta['ext']}"
    if not raw.exists():
        raise HTTPException(410, "原始文件已不存在")

    faces = int((meta.get("before") or {}).get("faces") or 0)
    # 用户勾「减面到 N 面」时，实际处理规模是 N，不是原始面数。
    # 必须把 N 传给调度器，否则它按 268 万面估内存（约 4GB），
    # 叠加 2 路并行直接判超预算 → 任务永远停在 queued，
    # 前端只看到「修复进程被系统终止」。
    try:
        _dec = int(opts.get("decimate_to") or 0)
    except Exception:
        _dec = 0

    # ---- 内存不够时自动减面，而不是拒绝任务 ----
    #
    # 222 万面全精度实测需要约 6GB，而容器只有 6.35GB（还要留给主进程）。
    # 硬跑必被 cgroup OOM 杀掉；直接拒绝则用户什么都拿不到。
    #
    # 折中：按可用预算反推一个能跑的面数，自动加上 decimate_to，
    # 并在日志里说清楚「为了不 OOM 减了多少」。
    _auto_decimated = 0
    try:
        _budget = _runner.mem_budget_gb - _runner._main_proc_gb()
        _need = task_runner.estimate_peak_gb(int(meta.get("size") or 0),
                                             faces, _dec)
        # 留 8% 安全余量：估算值等于可用值时仍然会失败
        # （主进程在任务执行期间还会涨，实测 1.3GB → 1.5GB）
        _safe_budget = _budget * 0.92
        if _need > _safe_budget and faces > 0:
            # 按预算反推可处理面数（系数与 task_runner 内部保持一致）
            _coef = task_runner.MEM_GB_PER_FACE
            _safe = int(max(0.0, _safe_budget - 0.18) / _coef)
            _safe = max(50_000, min(_safe, faces))
            if _dec <= 0 or _dec > _safe:
                _dec = _safe
                opts["decimate_to"] = _safe
                _auto_decimated = _safe
                meta.setdefault("logs", []).append(
                    f"内存预算 {_budget:.1f}GB 不足以全精度处理 "
                    f"{faces:,} 面（需 {_need:.1f}GB），"
                    f"已自动减面到 {_safe:,} 面以避免中断")
    except Exception:
        _auto_decimated = 0

    mem_gb = task_runner.estimate_peak_gb(int(meta.get("size") or 0), faces, _dec)
    outdir = str(job_dir(job_id))
    queued = None
    # 预算公式是估算值；主进程 RSS、容器可用内存和调度器二次 0.92 安全系数
    # 可能让第一次 submit 仍被拒绝。调度器错误里会给出精确可处理面数，
    # 此时自动按该值再减面并重试（最多 3 次），而不是让 500 万面模型只能
    # 手动填「减面到」才能修。用户显式指定减面时同样只会减到更小值。
    for _attempt in range(4):
        try:
            queued = _runner.submit(
                job_id,
                (str(raw), meta["filename"], opts, outdir),
                input_bytes=int(meta.get("size") or 0),
                faces=faces,
                target_faces=_dec,
            )
            break
        except RuntimeError as exc:
            msg = str(exc)
            m = re.search(r"降到\s*([\d,]+)\s*面", msg)
            suggested = int(m.group(1).replace(",", "")) if m else 0
            # 调度器估算与 app 预算公式的舍入可能差几个面（实测建议值仍
            # 比实际可用高 0.01GB）；在建议值基础上再留 2% 余量确保重试收敛。
            old_dec = _dec or faces
            target_dec = min(suggested, int(old_dec * 0.98)) if _dec > 0 else suggested
            if ("内存不足" in msg and suggested >= 50_000
                    and target_dec >= 50_000 and target_dec < old_dec):
                _dec = target_dec
                opts["decimate_to"] = _dec
                _auto_decimated = _dec
                mem_gb = task_runner.estimate_peak_gb(
                    int(meta.get("size") or 0), faces, _dec)
                meta.setdefault("logs", []).append(
                    f"调度器内存校验后自动减面到 {_dec:,} 面并重试")
                continue
            raise HTTPException(429, msg)
    if queued is None:
        raise HTTPException(429, "服务器内存不足，自动减面重试仍失败")

    # 记录算法版本：复用时据此判断旧结果是否还能用
    meta["algo_version"] = REPAIR_ALGO_VERSION
    # 关键：清掉上一次的产物与耗时。
    #
    # 之前只改 status，repair_seconds / after 还是上一次的，
    # 前端轮询时会把「旧结果 + 旧耗时」当成这次已完成，
    # 表现为「改了参数没反应」「结果错位一步」。
    for _k in ("repair_seconds", "after", "defects_after", "fixed",
               "logs", "advice", "repaired_at"):
        meta.pop(_k, None)
    # result.json 也要删：status 接口会优先读它，
    # 不删的话新任务一开始就会看到上一次的结果。
    try:
        _rj = job_dir(job_id) / "result.json"
        if _rj.exists():
            _rj.unlink()
    except Exception:
        pass
    # 新任务不能继承上一次的 progress.json：否则客户端首轮轮询会读到旧
    # 100%/“完成”，下一轮又跳回 15%，表现为进度倒退到上一次结果。
    for _pk in ("progress.json", "progress.json.tmp"):
        try:
            _pp = job_dir(job_id) / _pk
            if _pp.exists():
                _pp.unlink()
        except Exception:
            pass
    meta.update({"status": "queued", "options": opts, "queued_at": time.time(),
                 "mem_estimate_gb": mem_gb})
    write_meta(job_id, meta)
    return {"id": job_id, "status": "accepted",
            "queue_position": queued.get("position", 1),
            "mem_gb": queued.get("mem_gb"),
            "workers": queued.get("workers"),
            "worker_state": "queued"}


@app.get("/api/repair/{job_id}/status")
def repair_status(job_id: str):
    """查询修复进度：worker 状态 + 排队位次 + 结果（完成后）。

    worker 子进程会把结果写进 job/result.json，这里读到即落库（幂等）。
    """
    meta = read_meta(job_id)
    st = _runner.state(job_id)
    if st == "unknown" and meta.get("status") == "repaired":
        st = "done"

    out = {
        "id": job_id,
        "status": meta.get("status"),
        "worker_state": st,
        "queue_position": _runner.position(job_id),
        "repair_seconds": meta.get("repair_seconds"),
    }

    # 子进程写的真实阶段进度（排队时没有）
    prog = read_progress(str(job_dir(job_id)))
    if prog:
        out["progress"] = prog
        if out.get("repair_seconds") is None and prog.get("elapsed"):
            out["elapsed"] = prog["elapsed"]

    # 子进程完成 → 收取 result.json
    if meta.get("status") != "repaired":
        res = _read_result(job_id)
        if res is not None:
            if res.get("ok"):
                meta.update({
                    "status": "repaired",
                    "after": res.get("after"),
                    "defects_after": res.get("defects_after"),
                    "logs": res.get("logs", []),
                    "repair_seconds": res.get("elapsed"),
                    "fixed": res.get("fixed"),
                    "advice": res.get("advice"),
                    "repaired_at": time.time(),
                    "geometry_ready": res.get("geometry_ready", False),
                })
                # 大模型没有预生成 OBJ：清掉旧的，让下载接口按需转
                obj_path = job_dir(job_id) / "repaired.obj"
                if not obj_path.exists():
                    pass
                write_meta(job_id, meta)
                st = "done"
            else:
                meta.update({
                    "status": "failed",
                    "error": res.get("error"),
                    "error_trace": res.get("trace"),
                    "repair_seconds": res.get("elapsed"),
                })
                write_meta(job_id, meta)
                st = "error"

    out["worker_state"] = st
    if meta.get("status") == "repaired":
        out.update({
            "status": "repaired",
            "after": meta.get("after"),
            "defects_after": meta.get("defects_after"),
            "fixed": meta.get("fixed"),
            "before": meta.get("before"),
            "defects_before": meta.get("defects_before"),
            "repair_seconds": meta.get("repair_seconds"),
            # 修复建议（如体素重建）：只提示，不自动执行
            "advice": meta.get("advice"),
        })
    elif st == "error":
        # 优先用调度器记下的真实原因（进程被 OOM 杀掉时 meta 里没有 error）
        reason, kind = "", ""
        try:
            reason, kind = _runner._last_error.get(job_id, ("", ""))
        except Exception:
            pass
        out["error"] = meta.get("error") or reason or "修复失败"
        if kind:
            out["error_kind"] = kind
        out["trace"] = (meta.get("error_trace") or "")[-1500:]
    return out


def _read_result(job_id: str) -> Optional[Dict]:
    p = job_dir(job_id) / "result.json"
    if not p.exists():
        return None
    try:
        with p.open("r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        # 可能正在写：稍后重试
        return None


@app.post("/api/repair/{job_id}/collect")
def repair_collect(job_id: str):
    """兼容接口：等价于查询一次 status（会顺带落库）。"""
    return repair_status(job_id)


@app.get("/api/pool")
def pool_status():
    return _runner.snapshot()


@app.get("/api/job/{job_id}")
def get_job(job_id: str):
    meta = read_meta(job_id)
    meta.pop("logs", None)
    return meta


@app.get("/api/logs/{job_id}")
def get_logs(job_id: str):
    return {"logs": read_meta(job_id).get("logs", [])}


def _content_disposition(filename: str) -> str:
    """构造 Content-Disposition 头，正确处理中文文件名。

    HTTP 头必须是 latin-1，直接用中文会抛
    UnicodeEncodeError: 'latin-1' codec can't encode characters。
    标准做法（RFC 5987）：ASCII 兜底放 filename，UTF-8 放 filename*。
    """
    from urllib.parse import quote
    ascii_fallback = filename.encode("ascii", "ignore").decode("ascii") or "download"
    # 去掉可能的引号，避免破坏语法
    ascii_fallback = ascii_fallback.replace('"', "")
    if ascii_fallback.strip("._-") == "":
        ascii_fallback = "download"
    quoted = quote(filename, safe="")
    return (f"attachment; filename=\"{ascii_fallback}\"; "
            f"filename*=UTF-8''{quoted}")


@app.get("/api/download/{job_id}")
def download(job_id: str, fmt: str = "stl",
             scale: str = "", rotate: str = "", translate: str = "",
             pivot: str = "center", which: str = "after",
             target_size: str = "", drop: int = 0):
    """下载修复结果；可选按 XYZ 三向缩放 / 旋转 / 平移后再导出。

    scale / rotate / translate 都是 "x,y,z" 形式的字符串，不传表示不变换。
    带变换时不会复用缓存文件（每次按参数实时生成），
    不带变换时仍走原来的磁盘文件 / 按需转 OBJ 路径。
    """
    meta = read_meta(job_id)
    fmt = fmt.lower()
    if fmt not in ("stl", "obj"):
        raise HTTPException(400, "fmt 只能是 stl 或 obj")
    if which not in ("before", "after"):
        raise HTTPException(400, "which 只能是 before 或 after")
    # 修复前原始模型在上传完成后就可下载/转换；只有 after 依赖修复完成。
    # 之前统一先卡 repaired，导致 which=before 在未修复时也返回409。
    if which == "after" and meta.get("status") != "repaired":
        raise HTTPException(409, "尚未完成修复")

    def parse_triple(text: str, name: str, default: float):
        if not text:
            return (default, default, default)
        parts = [p.strip() for p in text.split(",")]
        if len(parts) != 3:
            raise HTTPException(400, f"{name} 需要三个逗号分隔的数值，例如 1,1,1")
        try:
            return tuple(float(p) for p in parts)
        except ValueError:
            raise HTTPException(400, f"{name} 含非数字内容")

    sc = parse_triple(scale, "scale", 1.0)
    ro = parse_triple(rotate, "rotate", 0.0)
    tr = parse_triple(translate, "translate", 0.0)

    tsize = None
    if target_size:
        parts = [p.strip() for p in target_size.split(",")]
        if len(parts) != 3:
            raise HTTPException(400, "target_size 需要三个逗号分隔的数值")
        try:
            tsize = tuple(float(p) for p in parts)
        except ValueError:
            raise HTTPException(400, "target_size 含非数字内容")
        if any(v <= 0 for v in tsize):
            raise HTTPException(400, "target_size 必须全为正数")

    drop_to_ground = bool(int(drop or 0))

    has_transform = (tsize is not None or drop_to_ground
                     or sc != (1.0, 1.0, 1.0) or ro != (0.0, 0.0, 0.0)
                     or tr != (0.0, 0.0, 0.0))

    stem = Path(meta["filename"]).stem or "model"

    if not has_transform:
        # fmt 是输出格式契约，不能因为源文件是 STL 就把二进制 STL 原样
        # 命名为 .obj 返回；修复前/后两种来源都按请求格式转换并缓存。
        src_path = job_dir(job_id) / ("repaired.stl" if which == "after"
                                      else f"original{meta['ext']}")
        path = (job_dir(job_id) / f"repaired.{fmt}" if which == "after"
                else job_dir(job_id) / f"original_requested.{fmt}")
        if not path.exists():
            src_suffix = src_path.suffix.lower()
            if src_suffix == f".{fmt}":
                path = src_path
            elif src_path.exists():
                try:
                    mesh, _ = mr.load_mesh(src_path.read_bytes(), src_path.name)
                    path.write_bytes(mr.export_obj(mesh) if fmt == "obj" else mr.export_stl(mesh))
                except Exception as exc:
                    raise HTTPException(500, f"{fmt.upper()} 转换失败：{exc}")
        if not path.exists():
            raise HTTPException(404, "文件不存在")
        suffix = "" if which == "after" else "_original"
        return FileResponse(path, media_type="application/octet-stream",
                            headers={
                                "Content-Disposition":
                                    _content_disposition(f"{stem}{suffix}.{fmt}"),
                            })

    # 带变换：现读现算，不落盘（避免参数组合无限膨胀占满磁盘）
    src = job_dir(job_id) / (f"repaired.stl" if which == "after"
                             else f"original{meta['ext']}")
    if not src.exists():
        raise HTTPException(404, "源文件不存在")
    try:
        mesh, _ = mr.load_mesh(src.read_bytes(), src.name, enforce_limit=False)
        mesh = mr.apply_transform(mesh, scale=sc, rotate_deg=ro,
                                  translate=tr, pivot=pivot,
                                  target_size=tsize,
                                  drop_to_ground=drop_to_ground)
        data = mr.export_obj(mesh) if fmt == "obj" else mr.export_stl(mesh)
    except mr.RepairError as exc:
        raise HTTPException(400, str(exc))
    except Exception as exc:
        raise HTTPException(500, f"导出失败：{exc}")

    tag = f"_s{sc[0]:g}-{sc[1]:g}-{sc[2]:g}_r{ro[0]:g}-{ro[1]:g}-{ro[2]:g}"
    fname = f"{stem}{tag}.{fmt}"
    return Response(data, media_type="application/octet-stream",
                    headers={
                        "Content-Disposition": _content_disposition(fname),
                        "Cache-Control": "no-store",
                    })


def _options_key(options: dict | None) -> str:
    """把修复参数压成稳定的短串，用于缓存键。

    参数一变，after 缓存就必须重建 —— 否则用户改了「去重/补洞/体素重建」
    等选项，看到的还是上一次的结果。
    """
    import hashlib
    import json as _json
    if not options:
        return "def"
    try:
        raw = _json.dumps(options, sort_keys=True, ensure_ascii=False)
    except Exception:
        raw = str(sorted(options.items()))
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:8]


def _cached_geometry(job_id: str, which: str, path: Path,
                     options: dict | None = None,
                     lod: str = "full") -> bytes:
    """几何数据缓存到磁盘，之后直接秒回。

    lod="low"  → 32 万面，首屏秒显（带宽小）
    lod="full" → 最多 320 万面，补齐细节

    两级缓存分别命名，互不覆盖。
    """
    # 键包含：打包版本 + 算法版本 + 参数指纹 + LOD 级别
    tag = (which if which == "before"
           else f"{which}_{REPAIR_ALGO_VERSION}_{_options_key(options)}")
    lod_tag = "low" if lod == "low" else "full"
    cache = job_dir(job_id) / f"geometry_{tag}_{lod_tag}_{GEO_CACHE_VERSION}.bin"
    if cache.exists():
        cs, ps = cache.stat(), path.stat()
        # mtime 精度可能只有秒级，同一秒内重写会误判 → 用 >= 且要求缓存非空
        if cs.st_mtime >= ps.st_mtime and cs.st_size > 0:
            return cache.read_bytes()

    mesh = _cached_mesh(job_id, which, path)
    max_faces = (mr.PREVIEW_MAX_FACES if lod_tag == "low"
                 else mr.PREVIEW_FULL_FACES)
    blob = mr.geometry_binary(mesh, max_faces=max_faces)
    try:
        cache.write_bytes(blob)
    except Exception:
        pass
    del mesh
    return blob


def _cached_mesh(job_id: str, which: str, path: Path) -> "mr.trimesh.Trimesh":
    """把解析后的网格缓存成 npz，避免重复解析大文件（662MB OBJ 解析要 43s）。"""
    import numpy as np
    npz = job_dir(job_id) / f"mesh_{which}.npz"
    if npz.exists() and npz.stat().st_mtime >= path.stat().st_mtime:
        try:
            with np.load(npz) as d:
                return mr.trimesh.Trimesh(vertices=d["v"], faces=d["f"].astype(np.int64),
                                          process=False)
        except Exception:
            pass
    if which == "after":
        # 修复结果已经由保形管线焊好。这里若再走默认粗焊（diagonal×1.2e-4），
        # 会把细长支撑面再次压扁：实测 144,602 面被压成 142,960 面并冒出
        # 5 条假非流形边，预览和服务器模式导出都会跟着坏。只做同坐标精确合并。
        raw, _ = mr.load_mesh(path.read_bytes(), path.name, defer_weld=True)
        try:
            from smart_repair import _weld_at
            vv, ff, _, _ = _weld_at(
                np.asarray(raw.vertices, dtype=np.float64),
                np.asarray(raw.faces, dtype=np.int64), 1e-7)
            mesh = mr.trimesh.Trimesh(vertices=vv, faces=ff, process=False)
        except Exception:
            mesh = raw
    else:
        mesh, _ = mr.load_mesh(path.read_bytes(), path.name)
    try:
        np.savez(npz, v=np.asarray(mesh.vertices, dtype=np.float64),
                 f=np.asarray(mesh.faces, dtype=np.int32))
    except Exception:
        pass
    return mesh


@app.get("/api/geometry/{job_id}")
def geometry(job_id: str, which: str = "before", fmt: str = "bin",
             lod: str = "full"):
    """返回可直接渲染的几何。fmt=bin（默认，紧凑二进制）/ json（兼容）"""
    meta = read_meta(job_id)
    if which not in ("before", "after"):
        raise HTTPException(400, "which 只能是 before 或 after")
    if fmt not in ("bin", "json"):
        raise HTTPException(400, "fmt 只能是 bin 或 json")
    if lod not in ("low", "full"):
        raise HTTPException(400, "lod 只能是 low 或 full")
    if which == "after" and meta.get("status") != "repaired":
        raise HTTPException(409, "尚未完成修复")
    path = job_dir(job_id) / (f"original{meta['ext']}" if which == "before" else "repaired.stl")
    if not path.exists():
        raise HTTPException(404, "文件不存在")
    if fmt == "json":
        try:
            mesh, _ = mr.load_mesh(path.read_bytes(), path.name)
        except mr.RepairError as exc:
            raise HTTPException(400, str(exc))
        data = mr.geometry_json(mesh)
        data["defects"] = mr.defects(mr.stats(mesh, deep=False))
        return JSONResponse(data)
    try:
        blob = _cached_geometry(job_id, which, path, meta.get("options"), lod=lod)
    except mr.RepairError as exc:
        raise HTTPException(400, str(exc))
    return Response(blob, media_type="application/octet-stream",
                    headers={"Cache-Control": "no-store"})


@app.get("/api/preview/{job_id}", deprecated=True)
def preview(job_id: str, which: str = "after"):
    """已废弃的旧预览入口；请用 /api/geometry（按需打包二进制/JSON）。"""
    read_meta(job_id)
    name = "preview_after.stl" if which == "after" else "preview_before.stl"
    path = job_dir(job_id) / name
    if not path.exists():
        raise HTTPException(404, "预览不存在")
    return Response(path.read_bytes(), media_type="model/stl",
                    headers={"Cache-Control": "no-store"})


@app.get("/", response_class=HTMLResponse)
def index():
    p = STATIC / "index.html"
    return HTMLResponse(p.read_text(encoding="utf-8"),
                        headers={"Cache-Control": "no-cache, must-revalidate"})


class CachedStatic(StaticFiles):
    """带显式缓存策略的静态文件服务。

    见文件头部注释：无 Cache-Control 时浏览器的启发式缓存会在
    服务器更新后仍显示旧页面，调试时非常容易误判成"服务坏了"。
    """

    async def get_response(self, path: str, scope):
        resp = await super().get_response(path, scope)
        try:
            full = STATIC / path
            size = full.stat().st_size if full.exists() else 0
        except Exception:
            size = 0
        # 第三方库（体积大、几乎不变）长缓存；自己的代码每次校验
        if path.startswith("vendor/") and size > 50000:
            resp.headers["Cache-Control"] = "public, max-age=604800"
        else:
            resp.headers["Cache-Control"] = "no-cache, must-revalidate"
        return resp


app.mount("/static", CachedStatic(directory=str(STATIC)), name="static")
