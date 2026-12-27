"""服务器修复的不可丢零件保护层。

修复候选（MeshFix、旧清理链、隐式重建等）只允许改造最大主体；原始输入
中其余所有独立连通实体都是真实零件资产，不得被候选的“移除碎片/只保留
主壳/重建分辨力”静默丢失。保护范围不要求零件已经闭合或体积为正：
壶嘴/把手常见为独立开口壳体（甚至 signed volume 为负），MeshFix 会舍弃
这种壳体，必须同样保留。验收前发现缺失就从原网格原样补回。
"""
from __future__ import annotations

from typing import Any, Dict, List, Tuple

import numpy as np
import trimesh


def extract_protected_parts(mesh: trimesh.Trimesh) -> List[Dict[str, Any]]:
    """保护除最大主体之外的所有原始独立零件（闭合或开口均保护）。"""
    try:
        parts = mesh.split(only_watertight=False)
    except Exception:
        return []
    if len(parts) <= 1:
        return []
    largest = max(range(len(parts)), key=lambda i: len(parts[i].faces))
    out: List[Dict[str, Any]] = []
    for i, p in enumerate(parts):
        if i == largest or len(p.faces) == 0:
            continue
        try:
            vol = float(p.volume)
            area = float(p.area)
            if not (np.isfinite(vol) and np.isfinite(area) and area > 0):
                continue
            # 独立复制，后续候选/清理释放原网格时保护件仍可用。
            q = trimesh.Trimesh(vertices=np.array(p.vertices, dtype=np.float64),
                                faces=np.array(p.faces, dtype=np.int64), process=False)
            out.append({"mesh": q, "volume": vol, "area": area,
                        "centroid": np.asarray(q.centroid, dtype=np.float64),
                        "diag": float(np.linalg.norm(q.extents)),
                        "faces": int(len(q.faces)),
                        "closed": bool(p.is_watertight),
                        "winding": bool(p.is_winding_consistent)})
        except Exception:
            continue
    return out


def _is_retained(p: Dict[str, Any], candidates: List[trimesh.Trimesh]) -> bool:
    pv = p["volume"]
    pc = p["centroid"]
    tol = max(p["diag"] * 0.25, np.finfo(np.float64).eps)
    for q in candidates:
        try:
            if len(q.faces) == 0:
                continue
            if float(np.linalg.norm(np.asarray(q.centroid) - pc)) > tol:
                continue
            if p.get("closed", False):
                # 闭合实体按体积（允许整体翻正）核对；候选翻面不算丢失。
                if not q.is_watertight:
                    continue
                qv = float(q.volume)
                if abs(abs(qv) - abs(pv)) <= max(abs(pv) * 0.05, 1e-9):
                    return True
            else:
                # 开口壳体体积没有确定意义，按其真实表面积核对；MeshFix
                # 常把开口壶嘴/把手直接舍弃，不能仅因 q 闭合就认为保留。
                qa = float(q.area)
                # 开口件修复后可能补上明显面积的新封口（壶把手实测 +21%），
                # 仍属同一零件；质心邻近已先约束空间，再用较宽的封口增长区间。
                if qa > 0 and abs(qa - p["area"]) <= max(p["area"] * 0.75, 1e-9):
                    return True
        except Exception:
            continue
    return False


def restore_protected_parts(mesh: trimesh.Trimesh, protected: List[Dict[str, Any]],
                            log=None) -> Tuple[trimesh.Trimesh, int]:
    """若候选丢失受保护零件，则把原始独立实体重新并入候选。"""
    if not protected or mesh is None or len(mesh.faces) == 0:
        return mesh, 0
    try:
        parts = mesh.split(only_watertight=False)
    except Exception:
        parts = [mesh]
    missing = [p["mesh"] for p in protected if not _is_retained(p, parts)]
    if not missing:
        return mesh, 0
    try:
        merged = trimesh.util.concatenate([mesh] + missing)
        if log:
            lost = []
            for p in protected:
                if any(p["mesh"] is m for m in missing):
                    kind = "闭合" if p.get("closed") else "开口"
                    lost.append(f"{p['faces']}面/{p['area']:.4g}mm²/{kind}")
            log(f"零件保护：候选丢失 {len(missing)} 个原始独立零件（{'; '.join(lost)}），已从原网格原样补回，不参与减面/重建")
        return merged, len(missing)
    except Exception as exc:
        if log:
            log(f"零件保护补回失败：{type(exc).__name__}: {exc}")
        return mesh, 0
