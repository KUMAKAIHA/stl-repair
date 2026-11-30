"""把子进程的修复进度写到 progress.json，供 /status 读取。

为什么单独一个文件：修在全在子进程里跑，主进程拿不到它的内存状态。
worker 每完成一个阶段就原子写一次（tmp → rename），
主进程的轮询接口直接读，无需 IPC。
"""
from __future__ import annotations

import json
import os
import time
from typing import Optional


def write_progress(outdir: str, pct: int, stage: str,
                   started_at: Optional[float] = None) -> None:
    """原子写进度文件。失败静默（进度不影响修复本身）。"""
    path = os.path.join(outdir, "progress.json")
    try:
        tmp = path + ".tmp"
        payload = {
            "pct": int(pct),
            "stage": stage,
            "updated": time.time(),
        }
        if started_at is not None:
            payload["elapsed"] = round(time.time() - started_at, 1)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        os.replace(tmp, path)
    except Exception:
        pass


def read_progress(outdir: str) -> Optional[dict]:
    path = os.path.join(outdir, "progress.json")
    if not os.path.exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None
