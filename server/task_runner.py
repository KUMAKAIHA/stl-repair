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

# 每面内存系数（GB/面）。2026-12-10 实测 222 万面峰值 5.8GB 重新标定。
# 模块级常量：submit() 报错信息里也要用它算「建议减到多少面」。
MEM_GB_PER_FACE = 2.8e-6
# 单个子进程的地址空间上限。204/208 这类小内存机器必须调低，
# 否则 RLIMIT_AS 设得比物理内存还大，进程会在 OOM 前被内核杀掉，
# 报错信息还显示成 MemoryError（看不出真正原因）。
MEM_HARD_CAP_GB = float(os.environ.get("STLREPAIR_MEM_HARD_CAP_GB", "13"))


def _clamp_config() -> None:
    """启动时校正内存配置，避免「配置 128G、机器只有 11G」这种致命误配。

    不直接报错退出 —— 服务还得能跑。做法是把超配的值压到物理内存以内，
    并打一条醒目的日志，让运维在 `docker logs` 里能看到。
    """
    global MEM_BUDGET_GB, MEM_HARD_CAP_GB
    try:
        avail = _mem_available_gb()
    except Exception:
        return
    if avail <= 0:
        return

    ceiling = avail * 0.90
    changed = []

    if MEM_BUDGET_GB > ceiling:
        changed.append(f"MEM_BUDGET_GB {MEM_BUDGET_GB:.1f} → {ceiling:.1f}")
        MEM_BUDGET_GB = ceiling
    if MEM_HARD_CAP_GB > ceiling:
        changed.append(f"MEM_HARD_CAP_GB {MEM_HARD_CAP_GB:.1f} → {ceiling:.1f}")
        MEM_HARD_CAP_GB = ceiling

    if changed:
        print("[task_runner] ⚠ 内存配置超过物理可用量，已自动压到 90%："
              + "; ".join(changed)
              + f"（当前可用 {avail:.1f}GB）", flush=True)


def estimate_peak_gb(input_bytes: int, faces: int = 0,
                     target_faces: int = 0) -> float:
    """估算单次修复的内存峰值（GB）。

    实测标定（ru_maxrss，独立进程，2026-12 向量化优化后重测）：
        300,960 面 → 1.85 GB
        515,074 面 → 2.03 GB
        815,910 面 → 3.02 GB
       1,181,413 面 → 约 4.2 GB
    拟合 ≈ 3.5e-6 GB/面。

    优先用面数（OBJ 的文件体积和面数关系与 STL 差 3 倍，按字节估会高估）。
    """
    # 系数必须与 mesh_repair.MEM_GB_PER_FACE 保持一致。
    #
    # 实测（268 万面全精度，容器限 6.5GB）：
    #   load+weld 1.84G → _cleanup 1.87G → _fill_holes 2.20G
    #   → _fix_normals 3.28G → _remove_bodies 3.87G
    # 拟合 ≈ 1.38e-6，取 1.45e-6 留余量。
    #
    # 历史：早先 OOM 时调到 8e-6（268 万面估 21.7GB），
    # 导致任务排不上队、或被砍到 62 万面。那次 OOM 的真因是
    # _weld/_fix_normals 实现低效，向量化后峰值已降到 3.87GB。
    # 系数见模块级 MEM_GB_PER_FACE

    # 关键：repair() 内部会自动减面，调度器不该按「原始面数」估内存。
    # 按原始面数估 268 万面会远超预算，任务永远排不上。
    #
    # 封顶依据用 MEM_BUDGET_GB（不是 MEM_HARD_CAP_GB）：
    # 预算才是调度器能否启动的判据。
    # ---- 关键：配置值必须与「实际物理内存」取小 ----
    #
    # 如果部署时把 STLREPAIR_MEM_BUDGET_GB 设成 128（机器实际只有 11GB），
    # 按原逻辑 cap_gb=128 会让调度器放行任意大任务，
    # 后果是内核 OOM killer 随机杀进程（包括其他容器），比直接报错更糟。
    #
    # 这里用 MemAvailable 做硬约束：预算再大也不能超过实际可用内存的 90%。
    real_avail = _mem_available_gb()
    phys_budget = real_avail * 0.90
    cap_gb = min(MEM_HARD_CAP_GB, MEM_BUDGET_GB, phys_budget)

    # 二次保险：即便上面算出来仍偏大，也按当前可用内存兜底
    if cap_gb <= 0:
        return 0.0
    safe_faces = int(max(0.0, cap_gb - 0.18) / MEM_GB_PER_FACE)

    # 用户勾了「减面到 N 面」时，实际处理规模就是 N（repair 内部先减面），
    # 不能按原始面数估 —— 否则 268 万面 + 并行 2 路会被判超预算，
    # 任务永远排在 queued，前端看到的就是「修复进程被系统终止」。
    use_faces = int(faces)
    if target_faces and target_faces > 0 and use_faces > 0:
        use_faces = min(use_faces, int(target_faces))

    if use_faces > 0:
        eff = min(use_faces, safe_faces)
        return round(min(0.18 + eff * MEM_GB_PER_FACE, phys_budget), 2)
    f = max(1.0, int(input_bytes) / 50.0)     # 退回按 STL 的 50 字节/面估
    eff = min(f, safe_faces)
    return round(0.18 + eff * MEM_GB_PER_FACE, 2)


def _mem_available_gb() -> float:
    """读可用于本容器的内存上限（GB）。

    优先读 cgroup 限额（容器场景下这才是真上限），
    其次 MemAvailable，最后 MemTotal × 0.9。

    为什么不能只看 MemAvailable：
      它扣除了其他容器的占用，在「专用跑 stl-repair 的机器」上会低估。
      例如 211 有 11.7G，配置 12G 却被压到 7.6G —— 明明余量充足。
    """
    # 1) cgroup v2 限额
    for path in ("/sys/fs/cgroup/memory.max",
                 "/sys/fs/cgroup/memory/memory.limit_in_bytes"):
        try:
            with open(path, "r", encoding="utf-8") as f:
                raw = f.read().strip()
            if raw and raw != "max":
                v = int(raw)
                if 0 < v < (1 << 50):        # 排除 "unlimited" 的极大值
                    return v / (1024 ** 3)
        except Exception:
            pass

    # 2) MemAvailable / MemTotal
    avail = total = 0.0
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemAvailable:"):
                    avail = float(line.split()[1]) / (1024 * 1024)
                elif line.startswith("MemTotal:"):
                    total = float(line.split()[1]) / (1024 * 1024)
    except Exception:
        pass

    if avail > 0:
        # 取「可用」与「总量 90%」的较大者：
        #   · 机器闲 → 两者接近，用哪个都行
        #   · 机器被别的容器占用 → MemAvailable 偏小，
        #     但用户既然配到这个量，说明他有把握；按总量 90% 兜底更合理
        return max(avail, total * 0.90) if total > 0 else avail
    if total > 0:
        return total * 0.90

    # 3) 全读不到：返回 0 而不是 999（999 会让保护失效，误判为内存无限）
    return 0.0


# 配置校正在 _mem_available_gb 定义之后执行
_clamp_config()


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
        self._dispatch_failures: Dict[str, int] = {}

    def _new_pool(self) -> ProcessPoolExecutor:
        return ProcessPoolExecutor(
            max_workers=self.workers,
            mp_context=self._ctx,
            initializer=repair_worker.init_worker,
            max_tasks_per_child=int(os.environ.get("STLREPAIR_TASKS_PER_CHILD", "1")),
        )

    # ---------------- 生命周期 ----------------
    def start(self) -> None:
        if self._started:
            return
        self._pool = self._new_pool()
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

    def _main_proc_gb(self) -> float:
        """本进程（uvicorn + 已解析网格）当前占用的内存，GB。

        这是并发判断的关键输入：容器限额 6.35GB 时，主进程本身常驻
        2GB 左右（uvicorn + numpy/trimesh 库 + 缓存），两个 worker
        各 3.2GB，合计 8.4GB —— 必然 OOM。

        原来的 _effective_workers 只看「容器可用内存」，
        没扣这部分，于是照样启动 2 个 worker，内核直接杀进程。
        """
        try:
            import resource
            # ru_maxrss 是峰值，用当前 RSS 更准
            with open("/proc/self/statm", "r") as f:
                pages = int(f.read().split()[1])
            return pages * 4096 / (1024 ** 3)
        except Exception:
            return 0.0

    def _effective_workers(self) -> int:
        avail = _mem_available_gb()
        main_use = self._main_proc_gb()
        # 扣掉主进程占用后，真正能分给 worker 的余量
        usable = max(0.0, avail - main_use)
        if usable < MEM_RESERVE_GB:
            return 1
        if usable < MEM_RESERVE_GB * 2:
            return max(1, self.workers // 2)
        # 关键：再按「预算」二次约束 —— 两个 worker 的内存之和
        # 不能超过 mem_budget_gb（这是用户/部署方给的硬预算）
        if self.mem_budget_gb < 2 * MEM_RESERVE_GB:
            return 1
        return self.workers

    def _can_start(self, item) -> bool:
        if len(self._running) >= self._effective_workers():
            return False
        # 判断依据是「所有 worker 的估算峰值之和」不超过预算。
        #
        # 不要把主进程占用加进来：mem_gb 是子进程峰值，而 mem_budget_gb
        # 本来就是「留给 worker 的预算」（部署时已按容器限额减去主进程
        # 开销）。之前误加了主进程占用，导致 4.49GB 的任务在 5.5GB 预算下
        # 永远算不过（4.49 + 1.7 > 5.5），任务卡在 queued 不执行。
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
                #
                # 子进程的 RLIMIT_AS 取「任务估算 + 2GB 余量」，但绝不能超过
                # 物理可用内存的 90%。否则把 MEM_HARD_CAP_GB 误设成 128 时，
                # 子进程会拿到 130G 的地址空间上限 —— 内核最终 OOM killer
                # 随机杀进程（可能波及其他容器），比直接拒绝更危险。
                phys_ceiling = _mem_available_gb() * 0.90
                child_limit = min(mem_gb + 2.0, MEM_HARD_CAP_GB, phys_ceiling)
                child_limit = max(child_limit, 1.0)      # 至少 1GB，否则起不来
                fut = self._pool.submit(repair_worker.run_repair_task, job_id, *args,
                                        mem_limit_gb=child_limit)
            except Exception as exc:
                # 进程池可能因上一个 worker 被 OOM/SIGKILL 或 max_tasks_per_child
                # 退出竞态而进入 BrokenProcessPool。此前这里只写 _done=error，
                # 不记录原因也不重建池：之后所有任务都会提交失败并显示通用
                # “修复失败/无日志”，看起来像所有模型突然都不能修。
                reason = f"任务调度失败：{type(exc).__name__}: {exc}"
                attempts = self._dispatch_failures.get(job_id, 0) + 1
                self._dispatch_failures[job_id] = attempts
                try:
                    print(f"[dispatch] {job_id} 第{attempts}次提交失败：{type(exc).__name__}: {exc}", flush=True)
                except Exception:
                    pass
                with self._cv:
                    self._running.pop(job_id, None)
                    if attempts <= 1:
                        # 立即换一个全新执行器，并把任务放回队首重试一次。
                        self._pending.appendleft(job)
                    else:
                        self._last_error[job_id] = (reason + "（重建进程池后仍失败）", "worker")
                        self._done[job_id] = ("error", time.time())
                    self._cv.notify_all()
                try:
                    old = self._pool
                    self._pool = self._new_pool()
                    if old is not None:
                        old.shutdown(wait=False, cancel_futures=True)
                except Exception as pool_exc:
                    with self._cv:
                        self._last_error[job_id] = (reason + f"；重建进程池失败：{pool_exc}", "worker")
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
               faces: int = 0, target_faces: int = 0) -> Dict:
        self.start()
        mem_gb = (estimate_peak_gb(input_bytes, faces, target_faces)
                  if (input_bytes or faces) else 0.5)

        # ---- 关键：需要的内存超过预算时，不能让它无限排队 ----
        #
        # 原来 mem_gb 被 clamp 到 mem_budget_gb，于是「需要 5.5GB」的任务
        # 在 5.5GB 预算下永远排不上（还要扣主进程占用），状态卡在 queued，
        # 用户看到「修复失败」或一直转圈。
        #
        # 现在：若估算值本身就超过可用余量，直接告诉调用方「需要减面」，
        # 由 app.py 转成明确提示，而不是静默排队。
        main_use = self._main_proc_gb()
        usable = max(0.5, self.mem_budget_gb - main_use) * 0.92
        if mem_gb > usable:
            raise RuntimeError(
                f"内存不足：本模型估算需要 {mem_gb:.1f}GB，"
                f"当前可用约 {usable:.1f}GB（总预算 {self.mem_budget_gb:.1f}GB，"
                f"主进程占用 {main_use:.1f}GB）。"
                f"请勾选「减面到」把面数降到 "
                f"{int(max(0.0, usable - 0.18) / MEM_GB_PER_FACE):,} 面以内再试。")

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
            run_mem = self._used_mem() + self._main_proc_gb()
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
