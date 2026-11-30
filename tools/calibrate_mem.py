"""标定修复过程的内存峰值：按模型规模实测，用于修正估算公式。

用法: python calibrate_mem.py <stl路径> [更多路径...]
"""
import os
import sys
import time
import tracemalloc

sys.path.insert(0, "/opt/stl-repair/app")
import mesh_repair as mr  # noqa: E402


def rss_gb() -> float:
    """当前进程 RSS（GB）。"""
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return float(line.split()[1]) / (1024 * 1024)
    except Exception:
        pass
    return 0.0


def peak_gb() -> float:
    """本进程历史 RSS 峰值（GB）。"""
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("VmHWM:"):
                    return float(line.split()[1]) / (1024 * 1024)
    except Exception:
        pass
    return 0.0


def main():
    paths = sys.argv[1:]
    if not paths:
        print("用法: python calibrate_mem.py <stl> [more...]")
        return 1
    print(f"{'文件':18s} {'大小MB':>8s} {'面数':>12s} {'峰值GB':>8s} {'用时s':>7s} "
          f"{'GB/百万面':>10s}")
    for p in paths:
        size = os.path.getsize(p)
        t0 = time.time()
        base = rss_gb()
        result = mr.repair(p, os.path.basename(p), {})
        el = time.time() - t0
        pk = peak_gb()
        faces = result["before"]["faces"] / 1e6
        print(f"{os.path.basename(p):18s} {size/1e6:8.1f} {result['before']['faces']:>12,} "
              f"{pk:8.2f} {el:7.1f} {pk/max(faces,1e-9):10.2f}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
