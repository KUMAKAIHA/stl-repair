"""服务器端统一几何验收与候选评分（与 local/meshcore.js 同语义）。

修复路线不再由边界边/非流形边的绝对数量决定；各算法只产生候选，
统一比较拓扑闭合性与形状保真度，只有通过安全闸门且分数更低的候选才可提交。
"""
from __future__ import annotations
from typing import Any, Dict, List, Optional, Tuple
import numpy as np
import trimesh


def geometry_report(mesh: trimesh.Trimesh) -> Dict[str, Any]:
    v = np.asarray(mesh.vertices, dtype=np.float64)
    f = np.asarray(mesh.faces, dtype=np.int64)
    nf = len(f)
    if nf == 0 or len(v) == 0:
        return {"faces": 0, "area": 0.0, "volume": 0.0, "maxFace": 0.0,
                "ext": np.zeros(3), "diagonal": 0.0, "degenerate": 0,
                "boundary": 0, "nonmanifold": 0, "winding_conflicts": 0, "closed": False}
    t = v[f]
    cr = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    ar = 0.5 * np.linalg.norm(cr, axis=1)
    area = float(ar.sum())
    max_face = float(ar.max())
    vol = float(np.einsum("ij,ij->i", t[:, 0], np.cross(t[:, 1], t[:, 2])).sum() / 6.0)
    ext = np.ptp(v, axis=0)
    diag = float(np.linalg.norm(ext))
    nv = len(v)
    a, b, c = f[:, 0], f[:, 1], f[:, 2]
    lo = np.concatenate([np.minimum(a, b), np.minimum(b, c), np.minimum(c, a)])
    hi = np.concatenate([np.maximum(a, b), np.maximum(b, c), np.maximum(c, a)])
    # 带方向的公共边统计：服务器独立于本地 Worker 检出局部反向相邻面片。
    keys = lo * nv + hi
    order = np.argsort(keys, kind="stable")
    sk = keys[order]
    starts = np.r_[0, np.flatnonzero(np.diff(sk) != 0) + 1]
    ends = np.r_[starts[1:], len(sk)]
    sizes = ends - starts
    boundary = int((sizes == 1).sum())
    nonmanifold = int((sizes > 2).sum())
    src = np.concatenate([a, b, c])
    dst = np.concatenate([b, c, a])
    forward = (src < dst)[order]
    two = sizes == 2
    s2 = starts[two]
    winding_conflicts = int((forward[s2] == forward[s2 + 1]).sum())
    eps = max(diag * diag * 1e-18, 1e-22)
    degenerate = int((ar <= eps).sum())
    closed = bool(nf > 0 and boundary == 0 and nonmanifold == 0 and winding_conflicts == 0
                  and degenerate == 0 and area > 0 and vol > 0)
    return {"faces": nf, "area": area, "volume": vol, "maxFace": max_face,
            "ext": ext, "diagonal": diag, "degenerate": degenerate,
            "boundary": boundary, "nonmanifold": nonmanifold,
            "winding_conflicts": winding_conflicts, "closed": closed}


def geometry_gate(base: Dict[str, Any], cand: Dict[str, Any]) -> Tuple[bool, List[str]]:
    reasons: List[str] = []
    if cand["faces"] <= 0 or not (cand["area"] > 0):
        reasons.append("empty-or-zero-area")
    if cand.get("winding_conflicts", 0) > 0:
        reasons.append(f"winding-conflicts:{cand['winding_conflicts']}")
    ar = cand["area"] / max(base["area"], 1e-300)
    if not (0.80 <= ar <= 1.25):
        reasons.append(f"area-ratio:{ar:.3f}")
    max_allowed = max(base["maxFace"] * 25.0,
                      base["maxFace"] + 0.10 * base["diagonal"] ** 2)
    if cand["maxFace"] > max_allowed:
        reasons.append(f"max-face:{cand['maxFace']:.3f}>{max_allowed:.3f}")
    if cand["faces"] < base["faces"] * 0.20:
        reasons.append(f"faces:{cand['faces']}<0.20*base")
    for i, ax in enumerate("xyz"):
        if base["ext"][i] > 1e-9 and cand["ext"][i] / base["ext"][i] > 1.25:
            reasons.append(f"extent-expand:{ax}")
    return len(reasons) == 0, reasons


def geometry_score(base: Dict[str, Any], cand: Dict[str, Any]) -> float:
    eps = 1e-12
    ar = max(cand["area"], eps) / max(base["area"], eps)
    shape = abs(float(np.log(ar))) * 3.0
    if base["maxFace"] > eps and cand["maxFace"] > 0:
        shape += abs(float(np.log(cand["maxFace"] / base["maxFace"]))) * 0.2
    shape += abs(float(np.log(max(cand["faces"], 1) / max(base["faces"], 1)))) * 0.15
    for i in range(3):
        if base["ext"][i] > 1e-9:
            shape += abs(float(np.log(max(cand["ext"][i], eps) / base["ext"][i]))) * 2.0
    if cand["closed"]:
        return shape
    den = max(cand["faces"], 1)
    defect_density = (cand["boundary"] + 5.0 * cand["nonmanifold"]) / den
    open_penalty = 100.0 + min(10.0, defect_density * 50.0) + shape
    if cand["volume"] < 0:
        open_penalty += 5.0
    return open_penalty


def arbitrate_candidates(base_mesh: trimesh.Trimesh,
                         candidates: List[Tuple[str, Optional[trimesh.Trimesh]]]) -> Dict[str, Any]:
    base = geometry_report(base_mesh)
    best_mesh = base_mesh
    best_report = base
    best_score = geometry_score(base, base)
    decisions = [{"name": "original", "accepted": True, "score": best_score, "report": base}]
    for name, mesh in candidates:
        if mesh is None or len(mesh.faces) == 0:
            decisions.append({"name": name, "accepted": False, "reasons": ["empty"]})
            continue
        rep = geometry_report(mesh)
        ok, reasons = geometry_gate(base, rep)
        sc = geometry_score(base, rep)
        better = bool(ok and sc + 1e-9 < best_score)
        decisions.append({"name": name, "accepted": better, "score": sc,
                          "gate": {"ok": ok, "reasons": reasons}, "report": rep})
        if better:
            best_mesh, best_report, best_score = mesh, rep, sc
    return {"mesh": best_mesh, "report": best_report,
            "score": best_score, "decisions": decisions}
