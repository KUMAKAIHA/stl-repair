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

    真正的内存限制在 run_repair_task 里按任务设定（不同模型需求差很多），
    这里只设一个宽松的兜底值，防止完全失控。

    注意：**不能用 RLIMIT_AS**。
    RLIMIT_AS 限制的是虚拟地址空间，而 CPython + numpy + trimesh 的
    虚拟内存是实际 RSS 的 2-3 倍（mmap、arena、共享库映射都算在内）。
    实测 222 万面模型峰值 RSS 约 3.9GB，但虚拟空间接近 6GB ——
    于是设 6GB 的 RLIMIT_AS 会让它在真实占用 3GB 时就抛 MemoryError，
    用户看到「内存不足：模型需要超过 5.41GB」，明明容器还有余量。

    改用 RLIMIT_DATA（只限数据段），并把兜底值放宽到硬上限的 2 倍，
    真正的保护交给 cgroup 的 OOM killer。
    """
    hard_cap = int(float(os.environ.get("STLREPAIR_MEM_HARD_CAP_GB", "13")) * 1024 ** 3)
    # 不在 worker 里设 RLIMIT（见 _apply_mem_limit 的说明）：
    # RLIMIT_AS / RLIMIT_DATA 都比实际 RSS 高得多，会让正常任务误报内存不足。
    # 内存保护交给容器 cgroup（--memory 已设）。
    _ = hard_cap
    # 多个进程各自开满 BLAS 线程会互相抢核
    for k in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
              "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
        os.environ.setdefault(k, "2")


def _apply_mem_limit(limit_gb: float) -> None:
    """按任务设置本进程的数据段上限。

    **当前实现为「不设限」**，原因见下（保留函数以便将来恢复）。

    ── 为什么不用 RLIMIT_AS ──
    RLIMIT_AS 限制虚拟地址空间，而 CPython + numpy + trimesh 的虚拟内存
    是实际 RSS 的 2-3 倍。实测 222 万面峰值 RSS 3.9GB，虚拟空间近 6GB，
    设 5.41GB 会让它在真实占用 3GB 时就抛 MemoryError。

    ── 为什么连 RLIMIT_DATA 也不用 ──
    RLIMIT_DATA 虽只算数据段，但仍比 RSS 高（含 malloc arena、
    未归还的 free 块）。实测 5.41GB 的 RLIMIT_DATA 依然让 222 万面
    任务在跑到 _fix_normals 阶段时抛 MemoryError，而此刻容器
    还有 2GB 余量 —— 限得太死。

    正确做法是依赖 cgroup 的 OOM 保护：容器已经设了 --memory，
    超了由内核杀，而不是让 Python 在还有余量时误报。

    代价：单任务可能吃满容器导致并发任务被挤掉。已通过
    task_runner 的 _main_proc_gb 扣减 + TASKS_PER_CHILD=1 缓解。
    """
    # 故意不设 RLIMIT：让 cgroup 兜底，避免「明明有内存却报内存不足」
    _ = limit_gb
    return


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
    _last_progress = {"pct": 2, "stage": "读取文件"}
    write_progress(outdir, 2, "读取文件", t0)

    def _on_progress(pct: int, stage: str) -> None:
        _last_progress["pct"] = int(pct)
        _last_progress["stage"] = str(stage)
        write_progress(outdir, pct, stage, t0)

    # 心跳：重算法（MeshFix/MeshLab/C++）单阶段可能运行数分钟且不回调。
    # 独立线程每秒刷新 elapsed（不改阶段/百分比），前端能持续显示“已用 N 秒”，
    # 不会把仍在计算的服务器修复误判成卡在解析中。
    import threading
    _stop_heartbeat = threading.Event()
    def _heartbeat():
        while not _stop_heartbeat.wait(1.0):
            write_progress(outdir, _last_progress["pct"], _last_progress["stage"], t0)
    _hb_thread = threading.Thread(target=_heartbeat, name="repair-progress-heartbeat", daemon=True)
    _hb_thread.start()
    def _stop_hb():
        _stop_heartbeat.set()
        _hb_thread.join(timeout=2.0)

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
        _stop_hb()
        return payload
    except Exception as exc:  # 任何异常都转成结构化结果，父进程好处理
        payload = {
            "ok": False,
            "error": f"{type(exc).__name__}: {exc}",
            "trace": traceback.format_exc()[-3000:],
            "elapsed": round(time.time() - t0, 2),
        }
        _write_json(os.path.join(outdir, "result.json"), payload)
        _stop_hb()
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
        _stop_hb()
        return payload

    # 顺手生成「修复后」渲染几何缓存，前端点开即秒显示。
    # 文件名必须和 app.py 的 GEO_CACHE_VERSION 一致，否则前端读不到、白等一次重算。
    # 不能 import app（会连带把 FastAPI 整个装起来）：
    # 版本号由 app.py 写进环境变量，spawn 出来的子进程能继承。
    GEO_CACHE_VERSION = os.environ.get("STLREPAIR_CACHE_VERSION", "v4")
    try:
        mesh, _ = mr.load_mesh(result["stl"], "repaired.stl")
        blob = mr.geometry_binary(mesh)
        # 关键：立刻释放这份「为生成预览而重新载入的网格」。
        # 222 万面约 1.5GB，不释放会一直挂到下一个任务，
        # 实测 worker 进程 RSS 会堆到 5.46GB 不降。
        del mesh
        import gc as _gc
        _gc.collect()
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
        del blob
        out["geometry_ready"] = True
    except Exception:
        out["geometry_ready"] = False

    # 任务结束统一回收：result 里带着 STL/OBJ 的完整字节（222 万面约 130MB），
    # 不释放的话 worker 会一直占着，累积到容器 OOM。
    #
    # 注意顺序：必须先把需要的字段取出来，再 clear()。
    # 之前把 clear() 写在 out.update() 之前，导致 result["after"] 抛 KeyError。
    _keep_after = result["after"]
    _keep_defects = result["defects_after"]
    _keep_logs = result["logs"]
    _keep_elapsed = result["elapsed"]
    _keep_fixed = result["fixed"]
    _keep_advice = result.get("advice")
    try:
        import gc as _gc2
        result.clear()
        del result
        _gc2.collect()
    except Exception:
        pass

    out.update({
        "ok": True,
        "after": _keep_after,
        "defects_after": _keep_defects,
        "logs": _keep_logs,
        "elapsed": _keep_elapsed,
        "fixed": _keep_fixed,
        # 修复建议（如体素重建）：透传给前端显示，不自动执行
        "advice": _keep_advice,
    })
    _stop_hb()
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
