"""保形修复管线（服务器端，与浏览器本地模式同一套语义）。

针对 Rhino 等「已经共享顶点、但带零面积裂口/退化草图残片」的模型：
  * 自适应焊接容差，避免固定粗焊把正常小三角压成假非流形；
  * 只删同顶点集的重复面；保留细长但非零的支撑面；
  * 补洞前移除独立的零厚度残片；
  * 只对 Newell 面积/周长² 极小的退化边界环合并近重合顶点（缝合裂口）；
  * 真实孔洞补面按反向绕向接入；最后验证水密、流形、面积没有爆炸。

任何一步验证失败都返回 None，由旧管线/安全兜底接管，绝不把中间坏结果当修复完成。
"""
from __future__ import annotations

import time
from collections import defaultdict
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import trimesh

SMART_MAX_FACES = 1_000_000
_PACK = 67108864.0   # 2^26，与本地 JS 的边键一致（顶点数 < 6700 万）


def _compact(v: np.ndarray, f: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    if len(f) == 0:
        return v[:0], f.reshape(0, 3).astype(np.int64)
    used, inv = np.unique(f.reshape(-1), return_inverse=True)
    return np.asarray(v[used], dtype=np.float64), inv.reshape(-1, 3).astype(np.int64)


def _edge_data(v: np.ndarray, f: np.ndarray):
    """返回 (undirected keys, counts, sorted order, directed flag)。"""
    nv = len(v)
    if len(f) == 0:
        z = np.zeros(0, dtype=np.int64)
        return z, z, z, np.zeros(0, dtype=bool)
    a, b, c = f[:, 0], f[:, 1], f[:, 2]
    src = np.concatenate([a, b, c])
    dst = np.concatenate([b, c, a])
    lo = np.minimum(src, dst)
    hi = np.maximum(src, dst)
    keys = lo * nv + hi
    order = np.argsort(keys, kind="stable")
    sk = keys[order]
    if len(sk):
        flags = np.empty(len(sk), dtype=bool)
        flags[0] = True
        flags[1:] = sk[1:] != sk[:-1]
        starts = np.flatnonzero(flags)
        counts = np.diff(np.append(starts, len(sk)))
        uniq = sk[starts]
    else:
        uniq = sk
        counts = np.zeros(0, dtype=np.int64)
    return uniq, counts, order, (src < dst)


def _edge_counts(v: np.ndarray, f: np.ndarray) -> Tuple[int, int]:
    _, counts, _, _ = _edge_data(v, f)
    return int((counts == 1).sum()), int((counts > 2).sum())


def _winding_conflicts(v: np.ndarray, f: np.ndarray) -> int:
    uniq, counts, order, flags = _edge_data(v, f)
    if len(counts) == 0:
        return 0
    starts = np.r_[0, np.cumsum(counts)[:-1]]
    two = counts == 2
    s = starts[two]
    if len(s) == 0:
        return 0
    # order 中同一无向边的两个面，若沿同一方向走这条边则绕序冲突。
    return int((flags[order[s]] == flags[order[s + 1]]).sum())


def _tri_area_sum(v: np.ndarray, f: np.ndarray) -> float:
    if len(f) == 0:
        return 0.0
    t = v[f]
    cr = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    return float(0.5 * np.linalg.norm(cr, axis=1).sum())


def _max_face_area(v: np.ndarray, f: np.ndarray) -> float:
    if len(f) == 0:
        return 0.0
    t = v[f]
    cr = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    return float(0.5 * np.linalg.norm(cr, axis=1).max())


def _weld_at(v: np.ndarray, f: np.ndarray, eps: float):
    q = np.round(v / eps).astype(np.int64)
    view = np.ascontiguousarray(q).view(
        [("x", np.int64), ("y", np.int64), ("z", np.int64)]).ravel()
    _, first, inv = np.unique(view, return_index=True, return_inverse=True)
    v2 = np.asarray(v[first], dtype=np.float64)
    f2 = inv.reshape(-1)[f].astype(np.int64)
    keep = (f2[:, 0] != f2[:, 1]) & (f2[:, 1] != f2[:, 2]) & (f2[:, 0] != f2[:, 2])
    f2 = f2[keep]
    v2, f2 = _compact(v2, f2)
    return v2, f2, len(v) - len(first), int((~keep).sum())


def _adaptive_weld(v: np.ndarray, f: np.ndarray, log):
    mn, mx = v.min(axis=0), v.max(axis=0)
    diag = float(np.linalg.norm(mx - mn)) or 1.0
    default_eps = max(diag * 1.2e-4, 1e-6)
    exact = min(1e-4, default_eps * 0.01)
    cands = [exact, default_eps * 0.01, default_eps * 0.03,
             default_eps * 0.1, default_eps * 0.35, default_eps]
    best = None
    seen = []
    for eps in cands:
        if any(abs(eps - x) <= 1e-12 * max(eps, x) for x in seen):
            continue
        seen.append(eps)
        v2, f2, merged, dropped = _weld_at(v, f, eps)
        b, n = _edge_counts(v2, f2)
        score = b + 12 * n + 0.05 * dropped
        log(f"自适应焊接候选 eps={eps:.6g}mm：边界 {b}、非流形 {n}、吞面 {dropped}，评分 {score:.1f}")
        if best is None or score < best[0]:
            best = (score, eps, v2, f2, merged, dropped)
    _, eps, v2, f2, merged, dropped = best
    log(f"自适应焊接选定 eps={eps:.6g}mm：合并 {merged:,} 顶点、吞掉 {dropped:,} 退化面，"
        f"{len(v2):,} 顶点 / {len(f2):,} 面")
    return v2, f2


def _remove_duplicate_faces(v: np.ndarray, f: np.ndarray, log) -> Tuple[np.ndarray, np.ndarray]:
    key = np.sort(f, axis=1)
    _, first = np.unique(key, axis=0, return_index=True)
    if len(first) == len(f):
        return v, f
    first.sort()
    removed = len(f) - len(first)
    log(f"移除重复面 {removed} 个（保留细长支撑面）")
    return _compact(v, f[first])


def _face_components(v: np.ndarray, f: np.ndarray):
    nv = len(v)
    parent = np.arange(nv, dtype=np.int64)

    def find(x: int) -> int:
        r = x
        while parent[r] != r:
            r = int(parent[r])
        while parent[x] != r:
            nx = int(parent[x])
            parent[x] = r
            x = nx
        return r

    for a, b, c in f:
        ra, rb, rc = find(int(a)), find(int(b)), find(int(c))
        if ra != rb:
            parent[ra] = rb
        rb = find(int(b))
        rc = find(int(c))
        if rb != rc:
            parent[rb] = rc
    roots = np.fromiter((find(int(x)) for x in f[:, 0]), dtype=np.int64, count=len(f))
    _, labels = np.unique(roots, return_inverse=True)
    return labels.astype(np.int64), int(labels.max()) + 1 if len(labels) else 0


def _filter_components(v: np.ndarray, f: np.ndarray, *, min_ratio: float,
                       remove_planar: bool, log, why: str):
    labels, count = _face_components(v, f)
    if count <= 1:
        return v, f, 0
    sizes = np.bincount(labels, minlength=count)
    max_size = int(sizes.max())
    keep_comp = sizes >= max(1, int(max_size * min_ratio))
    if remove_planar:
        diag = float(np.linalg.norm(v.max(axis=0) - v.min(axis=0))) or 1.0
        for c in range(count):
            if not keep_comp[c] or sizes[c] >= max_size * 0.05:
                continue
            pts = v[np.unique(f[labels == c])]
            dims = pts.max(axis=0) - pts.min(axis=0)
            if float(dims.min()) <= diag * 1e-5:
                keep_comp[c] = False
                log(f"预清理零厚度/碎片壳体：{int(sizes[c])} 面，尺寸 {dims.round(3).tolist()}")
    if keep_comp.all():
        return v, f, 0
    mask = keep_comp[labels]
    removed = int(count - keep_comp.sum())
    v2, f2 = _compact(v, f[mask])
    log(f"{why}：移除 {removed} 个独立碎片壳体，保留 {int(keep_comp.sum())} 个")
    return v2, f2, removed


def _split_bowtie_vertices(v: np.ndarray, f: np.ndarray, log, max_rounds: int = 5):
    total = 0
    for _round in range(max_rounds):
        nv, nf = len(v), len(f)
        inc: List[List[int]] = [[] for _ in range(nv)]
        for fi in range(nf):
            a, b, c = int(f[fi, 0]), int(f[fi, 1]), int(f[fi, 2])
            inc[a].append(fi)
            inc[b].append(fi)
            inc[c].append(fi)
        new_pts: List[np.ndarray] = []
        remap: Dict[Tuple[int, int], int] = {}
        for vid, fl in enumerate(inc):
            if len(fl) < 2:
                continue
            nbs = []
            for fi in fl:
                a, b, c = int(f[fi, 0]), int(f[fi, 1]), int(f[fi, 2])
                if a == vid:
                    nbs.append((b, c))
                elif b == vid:
                    nbs.append((c, a))
                else:
                    nbs.append((a, b))
            par = list(range(len(fl)))

            def find(x: int) -> int:
                while par[x] != x:
                    par[x] = par[par[x]]
                    x = par[x]
                return x

            def union(i: int, j: int) -> None:
                ri, rj = find(i), find(j)
                if ri != rj:
                    par[ri] = rj

            for i in range(len(fl)):
                for j in range(i + 1, len(fl)):
                    if (nbs[i][0] == nbs[j][0] or nbs[i][0] == nbs[j][1]
                            or nbs[i][1] == nbs[j][0] or nbs[i][1] == nbs[j][1]):
                        union(i, j)
            groups: Dict[int, List[int]] = {}
            for i in range(len(fl)):
                groups.setdefault(find(i), []).append(i)
            if len(groups) <= 1:
                continue
            first = True
            for members in groups.values():
                if first:
                    target = vid
                    first = False
                else:
                    target = nv + len(new_pts)
                    new_pts.append(v[vid].copy())
                for mi in members:
                    fi = fl[mi]
                    a, b, c = int(f[fi, 0]), int(f[fi, 1]), int(f[fi, 2])
                    slot = 0 if a == vid else (1 if b == vid else 2)
                    remap[(fi, slot)] = target
        if not new_pts:
            break
        v2 = np.vstack([v, np.asarray(new_pts, dtype=np.float64)])
        f2 = f.copy()
        for (fi, slot), target in remap.items():
            f2[fi, slot] = target
        v, f = v2, f2
        total += len(new_pts)
    if total:
        log(f"拆分分叉顶点 {total} 个")
    return v, f


def _boundary_loops(v: np.ndarray, f: np.ndarray) -> List[np.ndarray]:
    uniq, counts, order, _ = _edge_data(v, f)
    if not (counts == 1).any():
        return []
    nf = len(f)
    a, b, c = f[:, 0], f[:, 1], f[:, 2]
    src = np.concatenate([a, b, c])
    dst = np.concatenate([b, c, a])
    keys = np.minimum(src, dst) * len(v) + np.maximum(src, dst)
    mask = np.isin(keys, uniq[counts == 1])
    out: Dict[int, List[int]] = defaultdict(list)
    indeg: Dict[int, int] = defaultdict(int)
    for u, w in zip(src[mask].tolist(), dst[mask].tolist()):
        out[u].append(w)
        indeg[w] += 1
    nxt: Dict[int, int] = {}
    for u, vs in out.items():
        if len(vs) == 1 and indeg.get(u, 0) == 1:
            nxt[u] = vs[0]
    used = set()
    loops: List[np.ndarray] = []
    for start in nxt:
        if start in used:
            continue
        loop: List[int] = []
        cur = start
        while cur in nxt and cur not in used:
            used.add(cur)
            loop.append(cur)
            cur = nxt[cur]
            if cur == start:
                break
        if len(loop) >= 3 and nxt.get(loop[-1]) == loop[0]:
            loops.append(np.asarray(loop, dtype=np.int64))
    return loops


def _stitch_slits(v: np.ndarray, f: np.ndarray, log):
    loops = _boundary_loops(v, f)
    if not loops:
        return v, f
    diag = float(np.linalg.norm(v.max(axis=0) - v.min(axis=0))) or 1.0
    tol = max(diag * 3e-6, 1e-7)
    parent: Dict[int, int] = {}

    def find(x: int) -> int:
        r = x
        while parent[r] != r:
            r = parent[r]
        while parent[x] != r:
            nx = parent[x]
            parent[x] = r
            x = nx
        return r

    degen = 0
    snapped = 0
    for lp in loops:
        n = len(lp)
        if n < 3:
            continue
        pts = v[lp]
        nxtp = np.roll(pts, -1, axis=0)
        area = 0.5 * float(np.linalg.norm(np.cross(pts, nxtp).sum(axis=0)))
        per = float(np.linalg.norm(nxtp - pts, axis=1).sum())
        if area > 1e-3 * per * per:
            continue
        degen += 1
        if n > 512:
            continue
        for x in lp.tolist():
            parent.setdefault(x, x)
        for i in range(n):
            a = int(lp[i])
            d = np.linalg.norm(pts - pts[i], axis=1)
            for j in range(i + 1, n):
                if d[j] > tol:
                    continue
                b = int(lp[j])
                ra, rb = find(a), find(b)
                if ra != rb:
                    parent[max(ra, rb)] = min(ra, rb)
                    snapped += 1
    if snapped == 0:
        return v, f
    root = np.arange(len(v), dtype=np.int64)
    for x in parent:
        root[x] = find(x)
    f2 = root[f]
    keep = (f2[:, 0] != f2[:, 1]) & (f2[:, 1] != f2[:, 2]) & (f2[:, 0] != f2[:, 2])
    dropped = int((~keep).sum())
    v2, f2 = _compact(v, f2[keep])
    log(f"缝合裂口：合并 {snapped} 处近重合边界顶点（{degen} 个退化环，移除 {dropped} 个零面积面）")
    return v2, f2


def _triangulate_loop(loop: np.ndarray, v: np.ndarray):
    n = len(loop)
    if n < 3:
        return None
    if n == 3:
        return [[int(loop[0]), int(loop[1]), int(loop[2])]]
    pts = v[loop]
    # Newell 法向
    nrm = np.zeros(3, dtype=np.float64)
    for i in range(n):
        a, b = pts[i], pts[(i + 1) % n]
        nrm[0] += (a[1] - b[1]) * (a[2] + b[2])
        nrm[1] += (a[2] - b[2]) * (a[0] + b[0])
        nrm[2] += (a[0] - b[0]) * (a[1] + b[1])
    nl = float(np.linalg.norm(nrm))
    if nl < 1e-14:
        return None
    nrm /= nl
    ox, oy, oz = pts.mean(axis=0)
    if abs(nrm[0]) < 0.9:
        u = np.array([0.0, -nrm[2], nrm[1]])
    else:
        u = np.array([-nrm[2], 0.0, nrm[0]])
    u /= (np.linalg.norm(u) or 1.0)
    w = np.cross(nrm, u)
    d = pts - np.array([ox, oy, oz])
    px, py = d @ u, d @ w
    order = list(range(n))
    sa = 0.0
    for i in range(n):
        j = (i + 1) % n
        sa += px[i] * py[j] - px[j] * py[i]
    if sa < 0:
        order.reverse()
    alive = order[:]
    out = []
    guard = 0
    while len(alive) > 3 and guard < n * n + 1000:
        guard += 1
        clipped = False
        for i in range(len(alive)):
            ia = alive[(i - 1) % len(alive)]
            ib = alive[i]
            ic = alive[(i + 1) % len(alive)]
            ax, ay, bx, by, cx, cy = px[ia], py[ia], px[ib], py[ib], px[ic], py[ic]
            if (bx - ax) * (cy - ay) - (by - ay) * (cx - ax) <= 0:
                continue
            inside = False
            for o in alive:
                if o == ia or o == ib or o == ic:
                    continue
                dx, dy = px[o], py[o]
                d1 = (dx - bx) * (ay - by) - (ax - bx) * (dy - by)
                d2 = (dx - cx) * (by - cy) - (bx - cx) * (dy - cy)
                d3 = (dx - ax) * (cy - ay) - (cx - ax) * (dy - ay)
                if not ((d1 < 0 or d2 < 0 or d3 < 0) and (d1 > 0 or d2 > 0 or d3 > 0)):
                    inside = True
                    break
            if inside:
                continue
            out.append([int(loop[ia]), int(loop[ib]), int(loop[ic])])
            alive.pop(i)
            clipped = True
            break
        if not clipped:
            return None
    if len(alive) != 3:
        return None
    out.append([int(loop[alive[0]]), int(loop[alive[1]]), int(loop[alive[2]])])
    return out


def _fill_holes_arrays(v: np.ndarray, f: np.ndarray, log):
    loops = _boundary_loops(v, f)
    if not loops:
        return v, f, 0
    b0, n0 = _edge_counts(v, f)
    area0 = _tri_area_sum(v, f)
    diag = float(np.linalg.norm(v.max(axis=0) - v.min(axis=0))) or 1.0
    pinhole_eps = diag * 1e-4
    area_eps = max(diag * diag * 1e-12, 1e-20)
    new_pts: List[np.ndarray] = []
    new_faces: List[List[int]] = []
    filled = 0
    for lp in loops:
        n = len(lp)
        if n > 100000:
            continue
        pts = v[lp]
        extent = float(np.linalg.norm(pts.max(axis=0) - pts.min(axis=0)))
        if extent <= pinhole_eps:
            # 针孔塌缩会改动旧面，交给旧管线更稳妥。
            log("保形补洞遇到针孔，交回旧管线")
            return None
        if n >= 6:
            tris = _triangulate_loop(lp, v)
            if tris is not None:
                # 环沿旧面的绕向排列；补面反向走同一条边，闭合后体积才正确。
                for t in tris:
                    new_faces.append([t[0], t[2], t[1]])
                filled += 1
                continue
        ci = len(v) + len(new_pts)
        centre = pts.mean(axis=0)
        new_pts.append(centre)
        for i in range(n):
            a, b = int(lp[i]), int(lp[(i + 1) % n])
            cr = np.cross(v[b] - v[a], centre - v[a])
            if 0.5 * float(np.linalg.norm(cr)) > area_eps:
                new_faces.append([b, a, ci])
        filled += 1
    if not new_faces:
        return v, f, 0
    v2 = np.vstack([v, np.asarray(new_pts, dtype=np.float64)]) if new_pts else v
    f2 = np.vstack([f, np.asarray(new_faces, dtype=np.int64)])
    b1, n1 = _edge_counts(v2, f2)
    area1 = _tri_area_sum(v2, f2)
    if b1 > b0 or n1 > n0 + 2 or area1 > area0 * 1.25 + 1:
        log(f"保形补洞结果不安全（边界 {b0}→{b1}，非流形 {n0}→{n1}，面积 {area0:.1f}→{area1:.1f}），已回滚")
        return None
    log(f"保形补洞第 1 轮：{filled} 个真实孔洞，边界 {b0} → {b1}，面积 {area0:.2f} → {area1:.2f}")
    return v2, f2, filled


def try_smart_repair(mesh: trimesh.Trimesh, log) -> Optional[Dict[str, Any]]:
    """尝试保形修复。成功返回 {'before': Trimesh, 'mesh': Trimesh, 'meta': dict}；失败 None。"""
    if len(mesh.faces) > SMART_MAX_FACES or len(mesh.faces) == 0:
        return None
    v = np.asarray(mesh.vertices, dtype=np.float64)
    f = np.asarray(mesh.faces, dtype=np.int64)
    area_raw = _tri_area_sum(v, f)
    max_raw = _max_face_area(v, f)
    try:
        v, f = _adaptive_weld(v, f, log)
        before = trimesh.Trimesh(vertices=v.copy(), faces=f.copy(), process=False)
        # 近流形模型（如杯子）：真实拓扑已经几乎闭合，只剩少量重复贴合的
        # 非流形边或小裂口。此时 MeshFix 直接基于「精确焊接后的原始拓扑」
        # 修复效果最好：实测两个杯子与 Formware 参考的面积/体积只差千分之一，
        # 而旧管线会先粗焊、删面、再反复补洞反而越修越坏。
        b_seed, n_seed = _edge_counts(v, f)
        if (b_seed > 0 or n_seed > 0) and b_seed <= 128 and n_seed <= 256:
            try:
                import pymeshfix
                log(f"检测到近流形拓扑（边界 {b_seed}、非流形 {n_seed}），"
                    "直接对精确焊接后的原网格调用 MeshFix 消除局部缺陷")
                t_mf = time.time()
                mf = pymeshfix.MeshFix(
                    np.asarray(v, dtype=np.float64),
                    np.asarray(f, dtype=np.int32))
                mf.repair(joincomp=False, remove_smallest_components=False)
                ov = np.asarray(mf.points, dtype=np.float64)
                of = np.asarray(mf.faces, dtype=np.int64)
                ob, on = _edge_counts(ov, of)
                oc = _winding_conflicts(ov, of)
                oa = _tri_area_sum(ov, of)
                om = _max_face_area(ov, of)
                ok_area = area_raw * 0.90 <= oa <= area_raw * 1.10
                ok_max = om <= max(max_raw * 25.0, max_raw + 0.10 * float(np.dot(
                    np.ptp(v, axis=0), np.ptp(v, axis=0))))
                ok_faces = len(of) >= len(f) * 0.50
                if ob == 0 and on == 0 and oc == 0 and ok_area and ok_max and ok_faces:
                    out = trimesh.Trimesh(vertices=ov, faces=of, process=False)
                    log(f"近流形精确修复完成：{len(of):,} 面，边界 0，非流形 0，"
                        f"绕序冲突 0，面积 {oa:.2f}，最大面 {om:.3f}"
                        f"（{time.time() - t_mf:.1f}s）")
                    return {"before": before, "mesh": out,
                            "meta": {"faces": len(of), "area": oa, "max_face": om,
                                     "path": "near_manifold_meshfix"}}
                log(f"近流形 MeshFix 结果未通过验收（边界 {ob}、非流形 {on}、"
                    f"绕序 {oc}、面积 {oa:.2f}、最大面 {om:.3f}），继续通用保形管线")
            except Exception as exc:
                log(f"近流形 MeshFix 候选异常，继续通用保形管线：{type(exc).__name__}: {exc}")
        v, f = _remove_duplicate_faces(v, f, log)
        # 只删面积数值为零的面；不能用旧的 diag²×1e-12 阈值删细长支撑面。
        t = v[f]
        ar = 0.5 * np.linalg.norm(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]), axis=1)
        if (ar <= 1e-18).any():
            f = f[ar > 1e-18]
            v, f = _compact(v, f)
        v, f, _ = _filter_components(v, f, min_ratio=0.001, remove_planar=True,
                                      log=log, why="预清理独立碎片")
        v, f = _split_bowtie_vertices(v, f, log)
        v, f = _stitch_slits(v, f, log)
        for rnd in range(3):
            got = _fill_holes_arrays(v, f, log)
            if got is None:
                return None
            v2, f2, filled = got
            v, f = v2, f2
            if filled == 0:
                break
        v, f, _ = _filter_components(v, f, min_ratio=0.001, remove_planar=False,
                                      log=log, why="移除碎片壳体")
        v, f = _compact(v, f)
        b, n = _edge_counts(v, f)
        conflicts = _winding_conflicts(v, f)
        area = _tri_area_sum(v, f)
        max_face = _max_face_area(v, f)
        if b or n or conflicts:
            log(f"保形修复未达标准（边界 {b}、非流形 {n}、绕序冲突 {conflicts}），交回旧管线")
            return None
        if not (area_raw * 0.85 <= area <= area_raw * 1.15):
            log(f"保形修复面积越界（原始 {area_raw:.2f} → {area:.2f}），拒绝采用")
            return None
        if max_face > max(max_raw * 2.0, max_raw + 1.0):
            log(f"保形修复出现异常大面（{max_raw:.2f} → {max_face:.2f}），拒绝采用")
            return None
        out = trimesh.Trimesh(vertices=v, faces=f, process=False)
        log(f"保形修复完成：{len(f):,} 面，边界 0，非流形 0，绕序冲突 0，"
            f"面积 {area:.2f}，最大面 {max_face:.2f}")
        return {"before": before, "mesh": out,
                "meta": {"faces": len(f), "area": area, "max_face": max_face}}
    except Exception as exc:
        log(f"保形修复异常，交回旧管线：{type(exc).__name__}: {exc}")
        return None
