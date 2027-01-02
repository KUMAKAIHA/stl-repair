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
from typing import Any, Callable, Dict, List, Optional, Tuple

import numpy as np
import trimesh
import geometry_eval as ge


def _finish_closed_shells(candidate, log):
    """分壳体收尾：剔除 float32 数值残渣，逐壳体翻正；显著壳体必须全部闭合。

    本地近流形补洞后可能出现：各真实壳体已经闭合，但附带 4 面/1e-4mm³ 的数值
    残渣导致整网格非流形，且补出的开口件 signed volume 为负。这里只做拓扑
    收尾，不重采样表面。任何显著壳体不闭合则返回 None，交给其他候选。
    """
    try:
        if candidate.is_watertight and candidate.is_winding_consistent and float(candidate.volume) > 0:
            return candidate
        parts = candidate.split(only_watertight=False)
        if not parts:
            return None
        vols = [abs(float(p.volume)) if len(p.faces) else 0.0 for p in parts]
        vmax = max(vols) if vols else 0.0
        num_tol = vmax * (2.0 ** -23)
        keep = []
        dropped = []
        for p, vv in zip(parts, vols):
            if vv <= num_tol:
                dropped.append((len(p.faces), vv))
                continue
            if not (p.is_watertight and p.is_winding_consistent):
                return None
            q = p.copy()
            if float(q.volume) < 0:
                q.invert()
            keep.append(q)
        if not keep:
            return None
        out = trimesh.util.concatenate(keep) if len(keep) > 1 else keep[0]
        if not (out.is_watertight and out.is_winding_consistent and float(out.volume) > 0):
            return None
        log(f"分壳体收尾：剔除 {len(dropped)} 个 float32 数值残渣（"
            + "、".join(f"{n}面/{v:.3g}mm³" for n, v in dropped) + "），"
            f"翻正朝内壳体并保留 {len(keep)} 个闭合实体")
        return out
    except Exception as exc:
        log(f"分壳体收尾跳过：{type(exc).__name__}: {exc}")
        return None


def _complete_shells_independently(mesh, log):
    """服务器专属：按原始连通壳逐件封口、逐件翻正，不混在一起重建。

    薄壁杯/装饰把手常由多个独立开口曲面片组成。直接 MeshFix 整网会舍弃
    开口片，隐式重建会磨平整杯；这里让已闭合实体原样保留，每个开口片单独
    用 MeshLab 沿真实边界封口，失败的自相交过滤回退到不加自交过滤，最后
    逐壳按有符号体积翻正，并用 float32 坐标保护防止 STL 重载塌边。
    """
    try:
        import pymeshlab
        from mesh_repair import _ensure_unique_float32_vertices as _uniq
        parts = mesh.split(only_watertight=False)
        if not parts:
            return None
        keep = []
        closed_existing = 0
        repaired = 0
        for p in parts:
            if len(p.faces) == 0:
                continue
            if bool(p.is_watertight) and bool(p.is_winding_consistent) and float(p.volume) > 0:
                keep.append(p.copy())
                closed_existing += 1
                continue
            got = None
            max_hole = max(30, int(len(p.faces)) * 3)
            for guarded in (True, False):
                ms = pymeshlab.MeshSet()
                try:
                    ms.add_mesh(pymeshlab.Mesh(
                        vertex_matrix=np.asarray(p.vertices, dtype=np.float64),
                        face_matrix=np.asarray(p.faces, dtype=np.int32)))
                    ms.apply_filter("meshing_close_holes", maxholesize=max_hole,
                                    selfintersection=guarded, refinehole=False)
                    cm = ms.current_mesh()
                    q = trimesh.Trimesh(vertices=np.asarray(cm.vertex_matrix(), dtype=np.float64),
                                        faces=np.asarray(cm.face_matrix(), dtype=np.int64), process=False)
                    if len(q.faces) > 0 and bool(q.is_watertight) and bool(q.is_winding_consistent):
                        if float(q.volume) < 0:
                            q.invert()
                        if float(q.volume) > 0:
                            got = q
                            break
                except Exception:
                    continue
                finally:
                    try:
                        ms.clear()
                    except Exception:
                        pass
            if got is None:
                return None
            keep.append(got)
            repaired += 1
        out = trimesh.util.concatenate(keep) if len(keep) > 1 else keep[0]
        out = _uniq(out, None)
        if not (out.is_watertight and out.is_winding_consistent and float(out.volume) > 0):
            return None
        log(f"服务器分壳封口：原样保留 {closed_existing} 个闭合实体，逐件封合并翻正 {repaired} 个开口曲面，"
            f"共 {len(keep)} 个闭合正体积壳体")
        return out
    except Exception as exc:
        log(f"服务器分壳封口跳过：{type(exc).__name__}: {exc}")
        return None

# 不设硬编码面数上限；旧值曾把 199 万面茶壶挡在同源本地候选与保形流程之外。
SMART_MAX_FACES = float("inf")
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


def try_smart_repair(mesh: trimesh.Trimesh, log, opts: Optional[Dict[str, Any]] = None,
                     progress: Optional[Callable[[int, str], None]] = None) -> Optional[Dict[str, Any]]:
    """尝试保形修复。成功返回 {'before': Trimesh, 'mesh': Trimesh, 'meta': dict}；失败 None。"""
    if len(mesh.faces) > SMART_MAX_FACES or len(mesh.faces) == 0:
        return None
    v = np.asarray(mesh.vertices, dtype=np.float64)
    f = np.asarray(mesh.faces, dtype=np.int64)
    def report(pct: int, stage: str) -> None:
        if progress:
            progress(int(pct), str(stage))
    report(5, "自适应焊接与服务器独立诊断")
    area_raw = _tri_area_sum(v, f)
    max_raw = _max_face_area(v, f)
    try:
        v, f = _adaptive_weld(v, f, log)
        before = trimesh.Trimesh(vertices=v.copy(), faces=f.copy(), process=False)
        # 几何评分快速通道：直接 MeshFix 若已闭合且形状评分 <=0.40，
        # 不再运行较重的本地保形候选与二阶段重建。杯子实测 score 0.008/0.352，
        # 分别从 23.6s/91.6s 降到约 5s/20s；这是按修完后的几何质量决定，
        # 不是按边界/非流形数量分流。未命名 score 约 1.2，会继续进入完整仲裁。
        base_rep = ge.geometry_report(before)
        fast_candidate = None
        fast_score_value = 1e9
        fast_gate_ok = False
        fast_rep_value = None
        # 与浏览器本地模式同源：服务器内置 Node 直接运行同一份 repair-worker.js。
        # 对每个本地规模范围内的模型都先生成该候选，它是服务器严格超集保证的基线。
        def _js_local_candidate(src):
            import os as _os, subprocess as _sp, tempfile
            node = "/usr/local/bin/node" if _os.path.exists("/usr/local/bin/node") else "/usr/bin/node"
            cli = "/app/js/repair_cli.mjs"
            if not (_os.path.exists(node) and _os.path.exists(cli)):
                return None
            # 不设面数硬上限：与浏览器本地 worker 一致，候选是否采用交给几何评分；
            # 子进程异常/超时仅使该候选不可用，由服务器其他候选继续。
            ip = op = None
            try:
                fd, ip = tempfile.mkstemp(suffix=".stl", prefix="jslocal_in_"); _os.close(fd)
                fd, op = tempfile.mkstemp(suffix=".stl", prefix="jslocal_out_"); _os.close(fd)
                with open(ip, "wb") as fh:
                    fh.write(trimesh.exchange.stl.export_stl(src))
                t0 = time.time()
                cp = _sp.run([node, cli, ip, op], capture_output=True, text=True, timeout=180)
                if cp.returncode != 0:
                    log(f"本地同源worker候选未生成：{cp.stderr.strip()[-160:]}")
                    return None
                out = trimesh.load(op, filetype="stl", process=True, force="mesh")
                log(f"本地同源worker候选：{len(out.faces):,} 面（{time.time()-t0:.1f}s）")
                return out
            except Exception as exc:
                log(f"本地同源worker候选跳过：{type(exc).__name__}: {exc}")
                return None
            finally:
                for p in (ip, op):
                    try:
                        if p: _os.unlink(p)
                    except Exception:
                        pass
        staged_candidate = None
        staged_score_value = 1e9
        staged_gate_ok = False
        staged_rep_value = None
        js_candidate = None
        js_score_value = 1e9
        js_gate_ok = False
        js_rep_value = None
        # 始终先运行本地同源 worker 候选（规模在本地可处理范围内）。
        report(15, "服务器候选：同源内核复验")
        js_candidate = _js_local_candidate(before)
        if js_candidate is not None:
            # 本地候选的各真实壳体可能已闭合，但整体被数值残渣/朝内壳体拖成
            # 非流形。先做纯拓扑分壳体收尾，再参与统一几何评分。
            _js_finished = _finish_closed_shells(js_candidate, log)
            if _js_finished is not None:
                js_candidate = _js_finished
        report(25, "同源内核复验完成，检查深度缺陷")
        if js_candidate is not None:
            js_rep_value = ge.geometry_report(js_candidate)
            _jg, _ = ge.geometry_gate(base_rep, js_rep_value)
            js_gate_ok = bool(_jg)
            js_score_value = ge.geometry_score(base_rep, js_rep_value) if js_gate_ok else 1e9
            log(f"本地同源worker几何：闭合={js_rep_value['closed']}，评分={js_score_value:.6f}")
            # 本地已接近完美：直接返回同源结果，服务器零质量回退且不必再跑重型算法。
            if js_rep_value["closed"] and js_gate_ok and js_score_value <= 0.002:
                log(f"服务器采用本地同源worker结果：评分 {js_score_value:.6f} <= 0.002")
                return {"before": before, "mesh": js_candidate,
                        "meta": {"faces": len(js_candidate.faces), "area": js_rep_value["area"],
                                 "max_face": js_rep_value["maxFace"], "path": "local_shared_worker"}}
        # 服务器专属候选：对原始各连通曲面片分别封口并逐壳翻正。不把开口的
        # 真实薄壁装饰件当成本地候选的“寄生面”删掉，也不把整件磨平重采样。
        shell_candidate = None
        if not base_rep["closed"]:
            report(28, "服务器独立候选：分壳保形封口")
            _cs_t = time.time()
            shell_candidate = _complete_shells_independently(before, log)
            if shell_candidate is not None:
                _sr = ge.geometry_report(shell_candidate)
                _sg, _ = ge.geometry_gate(base_rep, _sr)
                _ss = ge.geometry_score(base_rep, _sr) if _sg else 1e9
                log(f"服务器分壳封口候选：{len(shell_candidate.faces):,} 面，闭合={_sr['closed']}，"
                    f"评分={_ss:.3f}（{time.time()-_cs_t:.1f}s）")
        if not base_rep["closed"]:
            try:
                import pymeshfix
                t_fast = time.time()
                report(30, "服务器候选：MeshFix 直接修复")
                mf_fast = pymeshfix.MeshFix(
                    np.asarray(before.vertices, dtype=np.float64),
                    np.asarray(before.faces, dtype=np.int32))
                mf_fast.repair(joincomp=False, remove_smallest_components=False)
                fast_out = trimesh.Trimesh(
                    vertices=np.asarray(mf_fast.points, dtype=np.float64),
                    faces=np.asarray(mf_fast.faces, dtype=np.int64), process=False)
                fast_rep = ge.geometry_report(fast_out)
                fast_gate, _ = ge.geometry_gate(base_rep, fast_rep)
                fast_score = ge.geometry_score(base_rep, fast_rep) if fast_gate else 1e9
                fast_candidate, fast_score_value, fast_gate_ok = fast_out, fast_score, bool(fast_gate)
                fast_rep_value = fast_rep
                log(f"几何快速候选 meshfix_direct：闭合={fast_rep['closed']}，"
                    f"评分={fast_score:.3f}（{time.time() - t_fast:.1f}s）")
                if fast_rep["closed"] and fast_gate and fast_score <= 0.40:
                    _fc = [("meshfix_direct", fast_out)]
                    if js_candidate is not None and js_gate_ok:
                        _fc.append(("local_shared_worker", js_candidate))
                    if shell_candidate is not None:
                        _fc.append(("server_shell_closure", shell_candidate))
                    jarb = ge.arbitrate_candidates(before, _fc)
                    for d in jarb["decisions"]:
                        if d["name"] != "original":
                            log(f"快速候选仲裁 {d['name']}：采用={d['accepted']}，评分={d.get('score',0):.6f}")
                    if jarb["mesh"] is js_candidate and js_candidate is not None:
                        rr = jarb["report"]
                        log(f"几何快速通道采用本地同源worker候选：评分 {jarb['score']:.6f}")
                        return {"before": before, "mesh": js_candidate,
                                "meta": {"faces": len(js_candidate.faces), "area": rr["area"],
                                         "max_face": rr["maxFace"], "path": "local_shared_worker"}}
                    log(f"几何快速通道采用MeshFix直接候选：评分 {fast_score:.3f} <= 0.40")
                    return {"before": before, "mesh": fast_out,
                            "meta": {"faces": len(fast_out.faces), "area": fast_rep["area"],
                                     "max_face": fast_rep["maxFace"],
                                     "path": "geometric_fast_direct"}}
            except Exception as exc_fast:
                log(f"几何快速候选跳过：{type(exc_fast).__name__}: {exc_fast}")
        # 直接候选闭合但保真度不足（评分>0.40）：随即生成“限孔局部预修→重建”
        # 的重型候选，两者用同一几何评分比较。若重型候选已闭合且评分<=0.90，
        # 直接返回择优结果，跳过较慢且大概率失败的本地保形尝试（未命名约省25s）。
        if (fast_candidate is not None and fast_gate_ok and fast_rep_value is not None
                and fast_rep_value["closed"] and fast_score_value > 0.40):
            try:
                import pymeshfix
                t_st = time.time()
                report(45, "服务器候选：限孔预修 + MeshFix 重建")
                mf0 = pymeshfix.MeshFix(
                    np.asarray(before.vertices, dtype=np.float64),
                    np.asarray(before.faces, dtype=np.int32))
                mf0.join_closest_components()
                mf0.fill_holes(n_edges=200, refine=True)
                mid = trimesh.Trimesh(
                    vertices=np.asarray(mf0.points, dtype=np.float64),
                    faces=np.asarray(mf0.faces, dtype=np.int64), process=False)
                mf2 = pymeshfix.MeshFix(
                    np.asarray(mid.vertices, dtype=np.float64),
                    np.asarray(mid.faces, dtype=np.int32))
                mf2.repair(joincomp=False, remove_smallest_components=False)
                staged_out = trimesh.Trimesh(
                    vertices=np.asarray(mf2.points, dtype=np.float64),
                    faces=np.asarray(mf2.faces, dtype=np.int64), process=False)
                staged_rep = ge.geometry_report(staged_out)
                staged_gate, _ = ge.geometry_gate(base_rep, staged_rep)
                staged_score = ge.geometry_score(base_rep, staged_rep) if staged_gate else 1e9
                staged_candidate, staged_score_value = staged_out, staged_score
                staged_gate_ok, staged_rep_value = bool(staged_gate), staged_rep
                log(f"重型候选 meshfix_limited_then_repair：{len(staged_out.faces):,} 面，"
                    f"闭合={staged_rep['closed']}，评分={staged_score:.3f}"
                    f"（{time.time() - t_st:.1f}s）")
                _early = [("meshfix_direct", fast_candidate),
                          ("meshfix_limited_then_repair", staged_candidate)]
                if js_candidate is not None and js_gate_ok:
                    _early.append(("local_shared_worker", js_candidate))
                if shell_candidate is not None:
                    _early.append(("server_shell_closure", shell_candidate))
                early_arb = ge.arbitrate_candidates(before, _early)
                er = early_arb["report"]
                if er["closed"] and early_arb["score"] <= 0.90:
                    for d in early_arb["decisions"]:
                        if d["name"] != "original":
                            log(f"早期候选仲裁 {d['name']}：采用={d['accepted']}，"
                                f"评分={d.get('score', 0):.3f}")
                    log(f"几何评分提前收敛：最佳重型候选闭合且评分 {early_arb['score']:.3f} <= 0.90，"
                        "跳过本地保形候选的无效重算")
                    return {"before": before, "mesh": early_arb["mesh"],
                            "meta": {"faces": len(early_arb["mesh"].faces),
                                     "area": er["area"], "max_face": er["maxFace"],
                                     "path": "early_heavy_arbitration"}}
            except Exception as exc_st:
                log(f"重型预选候选跳过：{type(exc_st).__name__}: {exc_st}")
        v, f = _remove_duplicate_faces(v, f, log)
        report(55, "服务器保形候选：去重、拆捏合顶点与补洞")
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
        local_out = None
        local_ok = True
        for rnd in range(3):
            got = _fill_holes_arrays(v, f, log)
            if got is None:
                local_ok = False
                break
            v2, f2, filled = got
            v, f = v2, f2
            if filled == 0:
                break
        if local_ok:
            v, f, _ = _filter_components(v, f, min_ratio=0.001, remove_planar=False,
                                          log=log, why="移除碎片壳体")
            v, f = _compact(v, f)
            b, n = _edge_counts(v, f)
            conflicts = _winding_conflicts(v, f)
            if not (b or n or conflicts):
                local_out = trimesh.Trimesh(vertices=v, faces=f, process=False)
                log(f"本地保形候选生成：{len(f):,} 面")
            else:
                log(f"本地保形候选未闭合（边界 {b}、非流形 {n}、绕序冲突 {conflicts}），"
                    "转入服务器重型候选仲裁")
        # ---- 服务器重型候选：本地失败/保真不足时才生成，统一由几何评分仲裁 ----
        base_rep = ge.geometry_report(before)
        candidates = []
        if js_candidate is not None and js_gate_ok:
            candidates.append(("local_shared_worker", js_candidate))
        if shell_candidate is not None:
            candidates.append(("server_shell_closure", shell_candidate))
        local_score = None
        if local_out is not None:
            lr = ge.geometry_report(local_out)
            lg, _ = ge.geometry_gate(base_rep, lr)
            local_score = ge.geometry_score(base_rep, lr) if lg else None
            if lg:
                candidates.append(("local_shape_pipeline", local_out))
        need_heavy = (local_out is None or local_score is None or local_score > 0.05)
        if need_heavy:
            try:
                import pymeshfix
                arr_v = np.asarray(before.vertices, dtype=np.float64)
                arr_f = np.asarray(before.faces, dtype=np.int32)
                # 候选 A：精确焊接原拓扑上直接 MeshFix。杯子证明它最保形。
                t_mf = time.time()
                report(68, "服务器重型候选：精细 MeshFix 仲裁")
                if fast_candidate is not None:
                    direct = fast_candidate
                    dr = ge.geometry_report(direct)
                    dg, dscore = fast_gate_ok, fast_score_value
                    candidates.append(("meshfix_direct", direct))
                    log(f"重用已生成的直接候选 meshfix_direct：评分={dscore:.3f}")
                else:
                    mf = pymeshfix.MeshFix(arr_v, arr_f)
                    mf.repair(joincomp=False, remove_smallest_components=False)
                    direct = trimesh.Trimesh(
                        vertices=np.asarray(mf.points, dtype=np.float64),
                        faces=np.asarray(mf.faces, dtype=np.int64), process=False)
                    candidates.append(("meshfix_direct", direct))
                    dr = ge.geometry_report(direct)
                    dg, _ = ge.geometry_gate(base_rep, dr)
                    dscore = ge.geometry_score(base_rep, dr) if dg else 1e9
                    log(f"重型候选 meshfix_direct：{len(direct.faces):,} 面，"
                        f"闭合={dr['closed']}，评分={dscore:.3f}"
                        f"（{time.time() - t_mf:.1f}s）")
                # 候选 B：仅当直接重建保真度不够时，尝试“限孔局部保形预修→重建”。
                # 这是几何评分触发，不是边界/非流形计数阈值。
                if not dg or dscore > 0.60:
                    if staged_candidate is not None:
                        candidates.append(("meshfix_limited_then_repair", staged_candidate))
                        log(f"重用已生成的重型候选 meshfix_limited_then_repair：评分={staged_score_value:.3f}")
                    else:
                        t_mf2 = time.time()
                        mf0 = pymeshfix.MeshFix(arr_v, arr_f)
                        mf0.join_closest_components()
                        mf0.fill_holes(n_edges=200, refine=True)
                        mid = trimesh.Trimesh(
                            vertices=np.asarray(mf0.points, dtype=np.float64),
                            faces=np.asarray(mf0.faces, dtype=np.int64), process=False)
                        mf2 = pymeshfix.MeshFix(
                            np.asarray(mid.vertices, dtype=np.float64),
                            np.asarray(mid.faces, dtype=np.int32))
                        mf2.repair(joincomp=False, remove_smallest_components=False)
                        staged = trimesh.Trimesh(
                            vertices=np.asarray(mf2.points, dtype=np.float64),
                            faces=np.asarray(mf2.faces, dtype=np.int64), process=False)
                        candidates.append(("meshfix_limited_then_repair", staged))
                        sr = ge.geometry_report(staged)
                        sg, _ = ge.geometry_gate(base_rep, sr)
                        sscore = ge.geometry_score(base_rep, sr) if sg else 1e9
                        log(f"重型候选 meshfix_limited_then_repair：{len(staged.faces):,} 面，"
                            f"闭合={sr['closed']}，评分={sscore:.3f}"
                            f"（{time.time() - t_mf2:.1f}s）")
            except Exception as exc:
                log(f"服务器重型候选跳过：{type(exc).__name__}: {exc}")
        arb = ge.arbitrate_candidates(before, candidates)
        report(82, "候选几何评分与验收")
        # 服务器严格超集兜底：仅当本地同源/本地保形/MeshFix 仍没有可交付的闭合结果
        # 时才自动增加只存在于服务器的连续隐式重建候选。已有闭合候选时不再
        # 因评分偏高而擅自重建：隐式重建会改变表面/零件，应由用户明确勾选；
        # 壶嘴/把手案例中 MeshFix 已闭合，旧条件 score>0.90 仍白跑70s并被拒绝。
        # 它不依赖前端先勾选体素；所有候选仍走同一形状闸门与评分。
        if arb["mesh"] is before or not arb["report"]["closed"]:
            try:
                import time as _time
                from implicit_rebuild import implicit_rebuild
                t_ir = _time.time()
                report(86, "候选：保细节连续隐式重建（推断封闭）")
                ir_opts = dict(opts or {})
                ir = implicit_rebuild(before, ir_opts, log)
                ir_rep = ge.geometry_report(ir)
                ir_ok, ir_reasons = ge.geometry_gate(base_rep, ir_rep)
                log(f"服务器独立候选 implicit_detail_reconstruction：{len(ir.faces):,} 面，"
                    f"水密流形={ir_rep['closed']}，绕向冲突={ir_rep.get('winding_conflicts', 0)}，"
                    f"形状闸门={'通过' if ir_ok else '未过(' + ','.join(ir_reasons) + ')'}"
                    f"（{_time.time()-t_ir:.1f}s）")
                candidates.append(("implicit_detail_reconstruction", ir))
                arb = ge.arbitrate_candidates(before, candidates)
            except Exception as _ire:
                log(f"服务器隐式重建候选跳过：{type(_ire).__name__}: {_ire}")
        best = arb["mesh"]
        report(94, "候选仲裁完成，生成结果")
        for d in arb["decisions"]:
            if d["name"] != "original":
                log(f"候选仲裁 {d['name']}：采用={d['accepted']}，评分={d.get('score', 0):.3f}")
        if best is before or len(best.faces) == 0:
            log("所有候选均未通过几何闸门，保留精确焊接后的原网格/回退旧管线")
            return None
        rr = arb["report"]
        log(f"服务器候选仲裁结果：{len(best.faces):,} 面，水密流形={rr['closed']}，"
            f"面积 {rr['area']:.2f}，评分 {arb['score']:.3f}")
        return {"before": before, "mesh": best,
                "meta": {"faces": len(best.faces), "area": rr["area"],
                         "max_face": rr["maxFace"], "path": "arbitrated"}}
    except Exception as exc:
        log(f"保形修复异常，交回旧管线：{type(exc).__name__}: {exc}")
        return None
