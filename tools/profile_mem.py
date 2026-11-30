"""分阶段内存峰值定位：找出 tiger 修复 4GB 峰值的来源。"""
import gc
import os
import sys

sys.path.insert(0, "/opt/stl-repair/app")
import numpy as np  # noqa: E402

import mesh_repair as mr  # noqa: E402


def rss() -> float:
    with open("/proc/self/status", encoding="utf-8") as f:
        for line in f:
            if line.startswith("VmRSS:"):
                return float(line.split()[1]) / 1024 / 1024
    return 0.0


def reset_hwm():
    """把 VmHWM 重置为当前 RSS（Linux 4.0+，需写 /proc/self/clear_refs）。"""
    try:
        with open("/proc/self/clear_refs", "w") as f:
            f.write("5")
    except Exception:
        pass


def step(tag, fn, *a, **kw):
    gc.collect()
    reset_hwm()
    before = rss()
    out = fn(*a, **kw)
    peak = rss()
    print(f"{tag:28s} rss {before:5.2f} → {peak:5.2f} GB  (Δ{peak-before:+.2f})")
    return out


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/tiger.stl"
    print(f"基线 RSS {rss():.2f} GB")
    logs = []
    o = dict(mr.DEFAULT_OPTIONS)

    m = step("load_mesh", mr.load_mesh, open(path, "rb").read(), os.path.basename(path))
    mesh = m[0]
    print(f"  faces={len(mesh.faces):,} verts={len(mesh.vertices):,}")

    step("stats(deep=True)", mr.stats, mesh)
    step("stats(deep=False)", mr.stats, mesh, deep=False)
    step("_count_edges", mr._count_edges, mesh)
    step("_boundary_edges", mr._boundary_edges, mesh)
    step("_boundary_loops", mr._boundary_loops, mesh)
    step("_boundary_loops_edges", mr._boundary_loops_edges, mesh)

    c = step("_cleanup", mr._cleanup, mesh, o, logs.append)
    step("_fix_normals", mr._fix_normals, c, logs.append)
    step("_fill_holes", mr._fill_holes, c, o, logs.append)
    step("_remove_small_bodies", mr._remove_small_bodies, c, o, logs.append)
    step("preview_mesh", mr.preview_mesh, c)
    step("export_stl", mr.export_stl, c)
    step("export_obj(1.9M面)", mr.export_obj, c)


if __name__ == "__main__":
    main()
