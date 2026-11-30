"""识别重复上传：同一文件内容（SHA-256 前 16 位）直接复用已有任务。

为什么需要：用户反馈"一模一样的模型我上传过几次"，每次都新建一个任务目录，
92MB 的模型一个任务就占 ~360MB（原图 92 + 修复结果 92 + 两份预览几何 132 +
npz 44），传三次就 1GB。磁盘只有 48GB、已用 90%，很容易传炸。

策略：
  - 上传时算内容哈希（边读边算，不额外占内存）
  - 命中未过期的同哈希任务 → 复用它的 id，刷新 mtime（续期），不再新建目录
  - 只复用「同哈希 + 同扩展名」的，避免 stl/obj 混淆
  - 复用前检查文件是否还在（可能被清理了），不在就正常新建
"""
from __future__ import annotations

import hashlib
import os
import time
from pathlib import Path
from typing import Dict, Optional


def content_hash(data: bytes) -> str:
    """内容指纹。取 SHA-256 前 16 位（64 bit），碰撞概率可忽略。"""
    return hashlib.sha256(data).hexdigest()[:16]


def find_reusable(jobs_root: Path, digest: str, ext: str,
                  ttl_seconds: float) -> Optional[str]:
    """在已有任务里找可以复用的（同哈希、同扩展名、未过期、原文件还在）。"""
    if not jobs_root.exists():
        return None
    now = time.time()
    best: Optional[tuple] = None
    for d in jobs_root.iterdir():
        if not d.is_dir():
            continue
        try:
            st = d.stat()
        except Exception:
            continue
        if now - st.st_mtime > ttl_seconds:
            continue
        meta_path = d / "meta.json"
        if not meta_path.exists():
            continue
        # 原文件必须还在（清理可能删了部分文件）
        if not (d / f"original{ext}").exists():
            continue
        try:
            import json
            with meta_path.open("r", encoding="utf-8") as f:
                meta = json.load(f)
        except Exception:
            continue
        if meta.get("sha") != digest:
            continue
        if meta.get("ext") != ext:
            continue
        # 取最新（mtime 最大）的那个
        if best is None or st.st_mtime > best[0]:
            best = (st.st_mtime, d.name)
    return best[1] if best else None


def touch_job(job_dir: Path) -> None:
    """刷新任务目录 mtime，等于给它的 TTL 续期。"""
    try:
        os.utime(job_dir, None)
    except Exception:
        pass
