"""服务器修复的不可丢零件保护层。

修复候选（MeshFix、旧清理链、隐式重建等）只被允许改造需要修复的主体；
原始输入中其余闭合、绕向一致、正体积的独立实体是可信零件，不得被候选
的“移除碎片/只保留主壳/重建分辨力”静默丢失。验收前若发现缺失，直接从
原始网格原样补回，保持其坐标、拓扑和精度不变。
"""
from __future__ import annotations

from typing import Any, Dict, List, Tuple

import numpy as np
import trimesh


def extract_protected_parts(mesh: trimesh.Trimesh) -> List[Dict[str, Any]]:
    """保护除最大主体之外的所有独立闭合正体积零件。"""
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
            if not (bool(p.is_watertight) and bool(p.is_winding_consistent)):
                continue
            vol = float(p.volume)
            area = float(p.area)
            if not (np.isfinite(vol) and vol > 0 and np.isfinite(area) and area > 0):
                continue
            # 独立复制，后续候选/清理释放原网格时保护件仍可用。
            q = trimesh.Trimesh(vertices=np.array(p.vertices, dtype=np.float64),
                                faces=np.array(p.faces, dtype=np.int64), process=False)
            out.append({"mesh": q, "volume": vol, "area": area,
                        "centroid": np.asarray(q.centroid, dtype=np.float64),
                        "diag": float(np.linalg.norm(q.extents)),
                        "faces": int(len(q.faces))})
        except Exception:
            continue
    return out


def _is_retained(p: Dict[str, Any], candidates: List[trimesh.Trimesh]) -> bool:
    pv = p["volume"]
    pc = p["centroid"]
    tol = max(p["diag"] * 0.25, np.finfo(np.float64).eps)
    for q in candidates:
        try:
            if len(q.faces) == 0 or not q.is_watertight or not q.is_winding_consistent:
                continue
            qv = float(q.volume)
            if qv <= 0 or abs(qv - pv) > max(pv * 0.05, 1e-9):
                continue
            if float(np.linalg.norm(np.asarray(q.centroid) - pc)) <= tol:
                return True
        except Exception:
            continue
    return False


def restore_protected_parts(mesh: trimesh.Trimesh, protected: List[Dict[str, Any]],
                            log=None) -> Tuple[trimesh.Trimesh, int]:
    """若候选丢失受保护零件，则把原始闭合实体重新并入候选。"""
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
            lost = [f"{p['faces']}面/{p['volume']:.3g}mm³" for p in protected if any(p["mesh"] is m for m in missing)]
            log(f"零件保护：候选丢失 {len(missing)} 个原始闭合实体（{'; '.join(lost)}），已从原网格原样补回，不参与减面/重建")
        return merged, len(missing)
    except Exception as exc:
        if log:
            log(f"零件保护补回失败：{type(exc).__name__}: {exc}")
        return mesh, 0
