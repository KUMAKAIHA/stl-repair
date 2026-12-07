"""修复任务在独立子进程中执行。

为什么要独立进程：
- pymeshlab 的 C++ 后端在多线程并发时会 segfault（libfilter_meshing.so），
  一个子进程只跑一个任务，天然规避线程安全问题；
- 修复过程内存峰值可达数 GB，子进程可单独设 RLIMIT_AS，
  失控时只死子进程，不会把 Web 服务一起带走；
- 真并行：3 个子进程各占一个核，互不阻塞。
"""
from __future__ import annotations

import json
import os
import resource
import time
import traceback
from typing import Dict

import mesh_repair as mr
from progress import write_progress


def init_worker() -> None:
    """子进程初始化：限制 BLAS 线程数。

    真正的地址空间限制在 run_repair_task 里按任务设定（不同模型需求差很多），
    这里只设一个宽松的兜底值，防止完全失控。
    """
    hard_cap = int(float(os.environ.get("STLREPAIR_MEM_HARD_CAP_GB", "13")) * 1024 ** 3)
    try:
        resource.setrlimit(resource.RLIMIT_AS, (hard_cap, hard_cap))
    except Exception:
        pass
    # 多个进程各自开满 BLAS 线程会互相抢核
    for k in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
              "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
        os.environ.setdefault(k, "2")


def _apply_mem_limit(limit_gb: float) -> None:
    """按任务设置本进程地址空间上限（软限制可再调低）。"""
    limit = int(max(1.0, limit_gb) * 1024 ** 3)
    try:
        resource.setrlimit(resource.RLIMIT_AS, (limit, limit + 1024 ** 3))
    except Exception:
        pass


def run_repair_task(job_id: str, path: str, filename: str,
                    options: Dict, outdir: str, mem_limit_gb: float = 0.0) -> Dict:
    """在子进程里跑完整修复并把产物写到 outdir。

    只返回元数据（不把几十 MB 的字节串 pickle 回主进程）；
    同时把结果落到 outdir/result.json，主进程的 /status 接口直接读它。
    """
    if mem_limit_gb > 0:
        _apply_mem_limit(mem_limit_gb)
        # 把内存上限传给 repair()，让它在载入后就按预算决定是否减面。
        # 否则 268 万面（估算 6.09GB）会绕过 MAX_REPAIR_FACES(4M)
        # 跑到中途被 cgroup OOM 杀掉，用户只看到"修复失败"。
        options = dict(options or {})
        options.setdefault("mem_cap_gb", mem_limit_gb)
    t0 = time.time()
    write_progress(outdir, 2, "读取文件", t0)

    def _on_progress(pct: int, stage: str) -> None:
        write_progress(outdir, pct, stage, t0)

    try:
        result = mr.repair(path, filename, options, progress=_on_progress)
    except MemoryError:
        payload = {
            "ok": False,
            "error": (f"内存不足：模型需要超过 {mem_limit_gb or '?'}GB。"
                      f"建议勾选「减面到」把面数降到 100 万以内，"
                      f"或改用「体素重建」。"),
            "error_kind": "memory",
            "elapsed": round(time.time() - t0, 2),
        }
        _write_json(os.path.join(outdir, "result.json"), payload)
        return payload
    except Exception as exc:  # 任何异常都转成结构化结果，父进程好处理
        payload = {
            "ok": False,
            "error": f"{type(exc).__name__}: {exc}",
            "trace": traceback.format_exc()[-3000:],
            "elapsed": round(time.time() - t0, 2),
        }
        _write_json(os.path.join(outdir, "result.json"), payload)
        return payload

    out = {}
    try:
        with open(os.path.join(outdir, "repaired.stl"), "wb") as f:
            f.write(result["stl"])
        if result["obj"]:
            with open(os.path.join(outdir, "repaired.obj"), "wb") as f:
                f.write(result["obj"])
        # 不再写 preview_after.stl：前端只用 geometry_after_*.bin（紧凑二进制），
        # /api/preview 没有任何调用方。这个文件和完整 STL 一样大（92MB），
        # 留着纯占盘。
    except Exception as exc:
        payload = {"ok": False, "error": f"写入产物失败：{exc}",
                   "trace": traceback.format_exc()[-2000:],
                   "elapsed": round(time.time() - t0, 2)}
        _write_json(os.path.join(outdir, "result.json"), payload)
        return payload

    # 顺手生成「修复后」渲染几何缓存，前端点开即秒显示。
    # 文件名必须和 app.py 的 GEO_CACHE_VERSION 一致，否则前端读不到、白等一次重算。
    # 不能 import app（会连带把 FastAPI 整个装起来）：
    # 版本号由 app.py 写进环境变量，spawn 出来的子进程能继承。
    GEO_CACHE_VERSION = os.environ.get("STLREPAIR_CACHE_VERSION", "v4")
    try:
        mesh, _ = mr.load_mesh(result["stl"], "repaired.stl")
        blob = mr.geometry_binary(mesh)
        # 与 app.py 的缓存键规则保持一致：after 必须带算法版本与参数指纹，
        # 否则改了算法/参数仍会读到旧缓存（用户反馈"修复后像是用了缓存"）。
        import hashlib
        import json as _json
        _algo = os.environ.get("STLREPAIR_ALGO_VERSION", "r3")
        try:
            _raw = _json.dumps(options or {}, sort_keys=True, ensure_ascii=False)
        except Exception:
            _raw = str(sorted((options or {}).items()))
        _opt = hashlib.sha1(_raw.encode("utf-8")).hexdigest()[:8]
        with open(os.path.join(outdir, f"geometry_after_{_algo}_{_opt}_{GEO_CACHE_VERSION}.bin"), "wb") as f:
            f.write(blob)
        out["geometry_ready"] = True
    except Exception:
        out["geometry_ready"] = False

    out.update({
        "ok": True,
        "after": result["after"],
        "defects_after": result["defects_after"],
        "logs": result["logs"],
        "elapsed": result["elapsed"],
        "fixed": result["fixed"],
        # 修复建议（如体素重建）：透传给前端显示，不自动执行
        "advice": result.get("advice"),
    })
    write_progress(outdir, 100, "完成", t0)
    _write_json(os.path.join(outdir, "result.json"), out)
    return out


def _write_json(path: str, payload: Dict) -> None:
    try:
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        os.replace(tmp, path)
    except Exception:
        pass
