"""修复任务调度：N 路并行 + 内存预算控制。

设计要点
- 独立子进程（不是线程）：pymeshlab 的 C++ 后端并发会 segfault，
  一进程一任务天然规避；子进程崩溃也不影响 Web 服务。
- 两个并发约束同时生效：
    1) 进程数上限 = STLREPAIR_WORKERS（默认 3）
    2) 内存预算：所有在跑任务的估算峰值之和 ≤ STLREPAIR_MEM_BUDGET_GB（默认 12G）
  所以 3 个 192 万面（各约 3.9G）合计 11.7G 能同时跑；
  再来第 4 个就要等，避免把 16G 的机器打爆。
- 系统可用内存低于保留值时自动降级为 1 路，给同机的其他服务让路。
"""
from __future__ import annotations

import collections
import os
import threading
import time
from concurrent.futures import ProcessPoolExecutor
from multiprocessing import get_context
from typing import Dict, List, Optional, Tuple

import repair_worker

DEFAULT_WORKERS = max(1, int(os.environ.get("STLREPAIR_WORKERS", "3")))
MAX_QUEUE = max(0, int(os.environ.get("STLREPAIR_MAX_QUEUE", "40")))
MEM_BUDGET_GB = float(os.environ.get("STLREPAIR_MEM_BUDGET_GB", "10"))
MEM_RESERVE_GB = float(os.environ.get("STLREPAIR_MEM_RESERVE_GB", "3.5"))
# 单个子进程的地址空间上限。204/208 这类小内存机器必须调低，
# 否则 RLIMIT_AS 设得比物理内存还大，进程会在 OOM 前被内核杀掉，
# 报错信息还显示成 MemoryError（看不出真正原因）。
MEM_HARD_CAP_GB = float(os.environ.get("STLREPAIR_MEM_HARD_CAP_GB", "13"))


def estimate_peak_gb(input_bytes: int, faces: int = 0) -> float:
    """估算单次修复的内存峰值（GB）。

    实测标定（VmHWM，独立进程）：
      392 万面 / 662MB OBJ（带 vt/vn） → 8.83 GB
      192 万面 / 92MB STL             → 4.05 GB  (≈2.11 GB/百万面)
      131 万面 / 63MB STL             → 约 2.8 GB
      5 千面                          → 0.16 GB

    优先用面数（OBJ 的文件体积和面数关系与 STL 差 3 倍，按字节估会高估）。
    """
    # 系数必须与 mesh_repair.MEM_GB_PER_FACE 保持一致。
    #
    # 原值 2.2e-6 严重低估：268 万面算出来 6.09GB，
    # 实测在 6GB 上限下跑到 68% 就 OOM；
    # 减面到 60 万面才能完整跑完（186 秒）。
    # 真实开销主要来自非流形边的邻接表，拓扑越烂系数越高。
    MEM_GB_PER_FACE = 8.0e-6

    # 关键：repair() 内部会自动减面，调度器不该按「原始面数」估内存。
    # 按原始面数估 268 万面 = 21.68GB，直接超过预算 5.5GB，
    # 任务会永远排不上 —— 用户看到的就是「内存不足」。
    #
    # 封顶依据用 MEM_BUDGET_GB（不是 MEM_HARD_CAP_GB）：
    # 预算才是调度器能否启动的判据，取硬上限会让 est=6.0 > budget=5.5 仍然排队。
    cap_gb = min(MEM_HARD_CAP_GB, MEM_BUDGET_GB)
    safe_faces = int(max(0.0, cap_gb - 0.18) / MEM_GB_PER_FACE)

    if faces > 0:
        eff = min(int(faces), safe_faces)
        return round(0.18 + eff * MEM_GB_PER_FACE, 2)
    f = max(1.0, int(input_bytes) / 50.0)     # 退回按 STL 的 50 字节/面估
    eff = min(f, safe_faces)
    return round(0.18 + eff * MEM_GB_PER_FACE, 2)


def _mem_available_gb() -> float:
    """从系统读 MemAvailable（GB）。"""
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemAvailable:"):
                    return float(line.split()[1]) / (1024 * 1024)
    except Exception:
        pass
    return 999.0


class TaskRunner:
    def __init__(self, workers: int = DEFAULT_WORKERS, max_queue: int = MAX_QUEUE,
                 mem_budget_gb: float = MEM_BUDGET_GB):
        self.workers = workers
        self.max_queue = max_queue
        self.mem_budget_gb = mem_budget_gb
        self._ctx = get_context("spawn")
        self._pool: Optional[ProcessPoolExecutor] = None
        self._cv = threading.Condition()
        # 待执行：[(submit_ts, job_id, args, mem_gb)]
        self._pending: collections.deque = collections.deque()
        # 执行中：job_id -> mem_gb
        self._running: Dict[str, float] = {}
        # 最近完成状态（供 /status 快速判断）
        self._done: Dict[str, Tuple[str, float]] = {}
        # 失败原因：job_id -> (message, kind)
        self._last_error: Dict[str, Tuple[str, str]] = {}
        self._started = False
        self._dispatcher: Optional[threading.Thread] = None
        self._stop = threading.Event()

    # ---------------- 生命周期 ----------------
    def start(self) -> None:
        if self._started:
            return
        self._pool = ProcessPoolExecutor(
            max_workers=self.workers,
            mp_context=self._ctx,
            initializer=repair_worker.init_worker,
            max_tasks_per_child=int(os.environ.get("STLREPAIR_TASKS_PER_CHILD", "25")),
        )
        self._stop.clear()
        self._dispatcher = threading.Thread(target=self._dispatch_loop,
                                           name="repair-dispatcher", daemon=True)
        self._dispatcher.start()
        self._started = True

    def shutdown(self) -> None:
        self._stop.set()
        with self._cv:
            self._cv.notify_all()
        if self._pool:
            self._pool.shutdown(wait=False, cancel_futures=True)
        self._pool = None
        self._started = False

    # ---------------- 调度核心 ----------------
    def _used_mem(self) -> float:
        return sum(self._running.values())

    def _effective_workers(self) -> int:
        avail = _mem_available_gb()
        if avail < MEM_RESERVE_GB:
            return 1
        if avail < MEM_RESERVE_GB * 2:
            return max(1, self.workers // 2)
        return self.workers

    def _can_start(self, item) -> bool:
        if len(self._running) >= self._effective_workers():
            return False
        return self._used_mem() + item[3] <= self.mem_budget_gb + 0.001

    def _dispatch_loop(self) -> None:
        while not self._stop.is_set():
            job = None
            with self._cv:
                if self._pending:
                    for i, item in enumerate(self._pending):
                        if self._can_start(item):
                            job = item
                            del self._pending[i]
                            break
                if job is None:
                    self._cv.wait(timeout=1.0)
                    continue
            _, job_id, args, mem_gb = job
            with self._cv:
                self._running[job_id] = mem_gb
            try:
                # args = (path, filename, options, outdir)；mem_limit 单独传
                fut = self._pool.submit(repair_worker.run_repair_task, job_id, *args,
                                        mem_limit_gb=min(mem_gb + 2.0, MEM_HARD_CAP_GB))
            except Exception as exc:
                with self._cv:
                    self._running.pop(job_id, None)
                    self._done[job_id] = ("error", time.time())
                    self._cv.notify_all()
                continue
            fut.add_done_callback(lambda f, jid=job_id: self._on_done(jid, f))

    def _on_done(self, job_id: str, fut) -> None:
        with self._cv:
            self._running.pop(job_id, None)
            try:
                res = fut.result() or {}
                ok = "done" if res.get("ok") else "error"
                # 记录失败原因，供 /status 展示（原来直接吞掉，用户只看到"修复失败"）
                if not res.get("ok"):
                    self._last_error[job_id] = (
                        res.get("error") or "修复失败",
                        res.get("error_kind") or "unknown",
                    )
            except Exception as exc:
                ok = "error"
                # 进程被 OOM/SIGKILL 杀掉时，worker 来不及写 result.json，
                # fut.result() 抛 BrokenProcessPool。这里转成可读信息。
                name = type(exc).__name__
                if "Broken" in name or "Terminated" in name or "Killed" in str(exc):
                    msg = ("修复进程被系统终止（很可能是内存不足）。"
                           "建议勾选「减面到」把面数降到 100 万以内再试。")
                    kind = "oom"
                else:
                    msg = f"修复进程异常：{name}: {exc}"
                    kind = "worker"
                self._last_error[job_id] = (msg, kind)
            self._done[job_id] = (ok, time.time())
            if len(self._done) > 500:
                cutoff = time.time() - 3600
                for k, (_, ts) in list(self._done.items()):
                    if ts < cutoff:
                        self._done.pop(k, None)
            self._cv.notify_all()

    # ---------------- 查询 ----------------
    def snapshot(self) -> Dict:
        with self._cv:
            ordered = list(self._pending)
            running = dict(self._running)
        return {
            "workers": self.workers,
            "effective_workers": self._effective_workers(),
            "mem_budget_gb": self.mem_budget_gb,
            "mem_used_gb": round(sum(running.values()), 2),
            "mem_available_gb": round(_mem_available_gb(), 1),
            "running": len(running),
            "queued": len(ordered),
            "queue_limit": self.max_queue,
            "running_jobs": list(running.keys()),
            "queued_jobs": [j for _, j, _, _ in ordered],
        }

    def state(self, job_id: str) -> str:
        with self._cv:
            if job_id in self._running:
                return "running"
            if any(j == job_id for _, j, _, _ in self._pending):
                return "queued"
            d = self._done.get(job_id)
            if d:
                return d[0]
        return "unknown"

    def position(self, job_id: str) -> int:
        """排队位次（1 = 下一个执行）；执行中/未知返回 0。

        与 submit 用同一套判断：前面有几个任务真正挡路。
        """
        with self._cv:
            if job_id in self._running:
                return 0
            target = None
            ahead = []
            for item in self._pending:
                if item[1] == job_id:
                    target = item
                    break
                ahead.append(item)
            if target is None:
                return 0
            run_mem = self._used_mem()
            run_cnt = len(self._running)
            blockers = 0
            for _, _, _, g in ahead:
                if run_cnt + blockers >= self._effective_workers():
                    blockers += 1
                elif run_mem + target[3] > self.mem_budget_gb + 0.001:
                    run_mem += g
                    blockers += 1
                else:
                    run_mem += g
            return blockers + 1

    # ---------------- 提交 ----------------
    def submit(self, job_id: str, args: Tuple, input_bytes: int = 0,
               faces: int = 0) -> Dict:
        self.start()
        mem_gb = estimate_peak_gb(input_bytes, faces) if (input_bytes or faces) else 0.5
        mem_gb = min(mem_gb, self.mem_budget_gb)
        with self._cv:
            waiting = len(self._pending) + len(self._running)
            if waiting >= self.workers + self.max_queue:
                raise RuntimeError(
                    f"服务繁忙：已有 {waiting} 个任务（并行 {self.workers} 路，"
                    f"排队上限 {self.max_queue}），请稍后再试")
            self._pending.append((time.time(), job_id, args, mem_gb))
            self._done.pop(job_id, None)
            self._cv.notify_all()
            # 位次：前面有多少个"真的挡路"的任务。
            run_mem = self._used_mem()
            run_cnt = len(self._running)
            blockers = 0
            for ts, jid, a, g in self._pending:
                if jid == job_id:
                    break
                if run_cnt + blockers >= self._effective_workers():
                    blockers += 1
                elif run_mem + mem_gb > self.mem_budget_gb + 0.001:
                    run_mem += g
                    blockers += 1
                else:
                    run_mem += g
            pos = blockers + 1
        return {"position": pos, "mem_gb": mem_gb, "workers": self.workers}


runner = TaskRunner()
