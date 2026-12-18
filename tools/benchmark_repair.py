#!/usr/bin/env python3
"""STL 修复统一基准：对照原始模型与 Formware 参考，报告拓扑和形状保真指标。

用法：
  python benchmark_repair.py --name cup --input cup.stl \
      --reference formware=cup_fixed.stl \
      --candidate local=local.stl --candidate server=server.stl \
      --json-out result.json

指标只读取真实网格文件（从 STL 重新精确焊接顶点），不依赖修复过程自报统计，
因此能发现“内存中水密、导出 STL 重载后又出现非流形边”的回归。
"""
from __future__ import annotations
import argparse, json, math, os, sys, time
from pathlib import Path

import numpy as np
import trimesh

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))
import geometry_eval as ge  # noqa: E402


def load_report(path: str) -> dict:
    t0 = time.time()
    mesh = trimesh.load(path, filetype="stl", process=True, force="mesh")
    rep = ge.geometry_report(mesh)
    rep["path"] = str(path)
    rep["file_bytes"] = os.path.getsize(path)
    rep["load_seconds"] = round(time.time() - t0, 3)
    rep["mesh"] = mesh
    return rep


def compact(rep: dict) -> dict:
    return {k: (round(float(v), 4) if isinstance(v, (float, np.floating)) else
                [round(float(x), 4) for x in v] if isinstance(v, np.ndarray) else v)
            for k, v in rep.items() if k != "mesh"}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--name", required=True)
    ap.add_argument("--input", required=True)
    ap.add_argument("--candidate", action="append", default=[], metavar="LABEL=PATH")
    ap.add_argument("--reference", action="append", default=[], metavar="LABEL=PATH")
    ap.add_argument("--json-out")
    args = ap.parse_args()
    base = load_report(args.input)
    base_mesh = base.pop("mesh")
    base_compact = compact(base)
    candidates = []
    for spec in args.candidate + args.reference:
        label, path = spec.split("=", 1)
        rep = load_report(path)
        rep.pop("mesh", None)
        gate, reasons = ge.geometry_gate(base_compact, compact(rep))
        score = ge.geometry_score(base_compact, compact(rep))
        ar = rep["area"] / max(base["area"], 1e-12)
        vr = rep["volume"] / max(base["volume"], 1e-12)
        ex = np.maximum(rep["ext"] / np.maximum(base["ext"], 1e-12),
                        1.0 / np.maximum(rep["ext"] / np.maximum(base["ext"], 1e-12), 1e-12)) - 1
        candidates.append({"label": label, **compact(rep), "gate_ok": gate, "gate_reasons": reasons,
                           "score": round(float(score), 4), "area_ratio": round(float(ar), 5),
                           "volume_ratio": round(float(vr), 5),
                           "extent_max_delta": round(float(ex.max()), 5),
                           "topology_ok": bool(rep["closed"])})
    for c in candidates:
        closed = [r for r in candidates if r["topology_ok"] and r["label"] != c["label"]]
        if closed:
            best = min(closed, key=lambda r: abs(r["area"] / max(c["area"], 1e-9) - 1)
                       + abs(r["volume"] / max(c["volume"], 1e-9) - 1))
            c["closest_closed"] = best["label"]
            c["area_delta_pct"] = round(abs(c["area"] / max(best["area"], 1e-12) - 1) * 100, 4)
            c["volume_delta_pct"] = round(abs(c["volume"] / max(best["volume"], 1e-12) - 1) * 100, 4)
    out = {"name": args.name, "input": base_compact, "candidates": candidates}
    print(f"== {args.name} ==")
    print(f"input: faces={base['faces']:,} closed={base['closed']} area={base['area']:.3f} "
          f"volume={base['volume']:.3f} maxFace={base['maxFace']:.4f}")
    print("label            faces    closed  area_ratio  volume_ratio  maxFace   score    gate")
    for c in candidates:
        print(f"{c['label']:<16} {c['faces']:>8,} {str(c['closed']):<7} "
              f"{c['area_ratio']:>10.5f} {c['volume_ratio']:>12.5f} {c['maxFace']:>9.3f} "
              f"{c['score']:>8.3f} {str(c['gate_ok']):<5} {','.join(c['gate_reasons'])}")
    if args.json_out:
        Path(args.json_out).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
