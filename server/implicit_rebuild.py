"""保细节连续隐式曲面重建（服务器专用，替代粗二值体素马赛克）。

核心不是把模型切成“实/空”格子后照轮廓描边，而是在高分辨率网格上构造
连续的移动最小二乘隐式场：
    f(x) = Σ w_i(x) · n_i·(x-p_i) / Σ w_i(x)
每个输入采样点的切平面在空间中连续外推；洞/断口内部没有采样点时，
邻近法向仍按平滑权重延续，所以零等值面自然封口而不是生成台阶。
远离表面的深处才用二值占据的距离符号作背景（只负责内/外，不参与零面）。
最后 Marching Cubes 在连续标量场上线性插值，得到无均匀栅格台阶的曲面。
分辨率由面数预算、表面积与内存格点预算推导，不固定 div。
"""
from __future__ import annotations

import math
import time
from typing import Any, Dict, Tuple

import numpy as np
import trimesh


def _boundary_gap_radius(mesh: trimesh.Trimesh) -> float:
    """估计最大开放破口的半径，用于自适应封闭半径（没有破口返回0）。"""
    try:
        import networkx as nx
        from scipy.spatial.distance import pdist
        ed = mesh.edges_sorted
        if len(ed) == 0:
            return 0.0
        u, cnt = np.unique(ed, axis=0, return_counts=True)
        bad = u[cnt == 1]
        if len(bad) == 0:
            return 0.0
        G = nx.Graph()
        G.add_edges_from(bad.tolist())
        rmax = 0.0
        vv = np.asarray(mesh.vertices, dtype=np.float64)
        for comp in nx.connected_components(G):
            ids = list(comp)
            if len(ids) < 2:
                continue
            if len(ids) > 384:
                ids = ids[::max(1, len(ids) // 384)]
            dist = float(pdist(vv[ids]).max())
            if math.isfinite(dist):
                rmax = max(rmax, 0.5 * dist)
        return rmax
    except Exception:
        return 0.0


def _vertex_normals(mesh: trimesh.Trimesh) -> Tuple[np.ndarray, np.ndarray]:
    v = np.asarray(mesh.vertices, dtype=np.float64)
    f = np.asarray(mesh.faces, dtype=np.int64)
    if len(f) == 0:
        return v, np.zeros_like(v)
    tri = v[f]
    fn = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    vn = np.zeros_like(v)
    for k in range(3):
        np.add.at(vn, f[:, k], fn)
    ln = np.linalg.norm(vn, axis=1)
    ok = ln > np.finfo(np.float64).tiny
    vn[ok] /= ln[ok, None]
    return v[ok], vn[ok]


def _self_intersection_count(mesh: trimesh.Trimesh):
    """服务器深检：闭合外观的网格仍可能有自相交（本地无法检出）。"""
    try:
        import pymeshlab
        ms = pymeshlab.MeshSet()
        try:
            ms.add_mesh(pymeshlab.Mesh(
                vertex_matrix=np.asarray(mesh.vertices, dtype=np.float64),
                face_matrix=np.asarray(mesh.faces, dtype=np.int32)))
            ms.apply_filter("compute_selection_by_self_intersections_per_face")
            sel = ms.current_mesh().face_selection_array()
            return int(np.sum(sel)) if sel is not None else 0
        finally:
            try:
                ms.clear()
            except Exception:
                pass
    except Exception:
        return None


def _auto_resolution(mesh: trimesh.Trimesh, budget: int, max_nodes: int) -> Tuple[int, float, int]:
    """由面积/目标三角数估 pitch，再由格点预算约束分辨率。"""
    ext = np.asarray(mesh.extents, dtype=np.float64)
    max_ext = float(ext.max())
    area = float(mesh.area)
    if not (max_ext > 0 and math.isfinite(area) and area > 0):
        raise ValueError("网格为空或面积无效")
    # Marching Cubes 在光滑曲面上约产生 2*A/h² 个三角面。
    pitch = math.sqrt(2.0 * area / max(float(budget), 1.0))
    n0 = max(4, int(math.ceil(max_ext / max(pitch, 1e-30))))
    dims = np.maximum(1, np.ceil(ext / max_ext * n0)).astype(np.int64) + 2
    nodes = int(np.prod(dims))
    if nodes > max_nodes:
        n0 = max(4, int(n0 * (max_nodes / max(nodes, 1)) ** (1.0 / 3.0)))
    return n0, pitch, nodes


def implicit_rebuild(mesh: trimesh.Trimesh, opts: Dict[str, Any] | None = None, log=print) -> trimesh.Trimesh:
    from scipy.spatial import cKDTree
    from scipy.ndimage import distance_transform_edt
    from skimage import measure

    opts = opts or {}
    t0 = time.time()
    budget = max(1, int(opts.get("voxel_max_faces") or 600_000))
    max_nodes = max(1_000_000, int(opts.get("implicit_max_grid_nodes") or budget * 40))
    k_neighbors = max(4, int(opts.get("implicit_neighbors") or 12))
    support_factor = max(1.0, float(opts.get("implicit_support_factor") or 1.6))
    n_req = int(opts.get("voxel_resolution") or opts.get("implicit_resolution") or 0)

    if float(mesh.volume) < 0:
        mesh = mesh.copy()
        mesh.invert()
    # 已经水密、流形、绕向一致且体积正确的模型没有任何需要“猜”的缺口：
    # 隐式重采样只会损失高频细节或引入凸点，直接保留原始三角面最优。
    try:
        already_closed = bool(mesh.is_watertight and mesh.is_winding_consistent and float(mesh.volume) > 0)
    except Exception:
        already_closed = False
    if already_closed and not n_req:
        si = _self_intersection_count(mesh)
        if si == 0:
            log("输入已是闭合流形且服务器深检无自相交，保细节重建直接保留原始表面，不做格点重采样")
            return mesh.copy()
        elif si is not None:
            log(f"输入水密但服务器深检发现 {si} 个自相交面，进入连续隐式重建消除自相交")
        else:
            log("输入水密但服务器自相交深检不可用，保守进入连续隐式重建")
    n_est, pitch_est, nodes_est = _auto_resolution(mesh, budget, max_nodes)
    if n_req > 0:
        ext = np.asarray(mesh.extents, dtype=np.float64)
        pitch_req = float(ext.max()) / n_req
        # 用户显式分辨率仍受格点资源预算约束，不让单机 OOM。
        dims_req = np.maximum(1, np.ceil(ext / float(ext.max()) * n_req)).astype(np.int64) + 2
        if int(np.prod(dims_req)) <= max_nodes:
            n_est, pitch_est = n_req, pitch_req
        else:
            log(f"请求分辨率 {n_req} 超出本机格点预算，自动下调到约 {n_est}")

    gap_radius = _boundary_gap_radius(mesh)
    # 面数估算校准：MC 在离散距离场上比理想 2A/h² 多，目标先用预算/1.5。
    pitch_est *= math.sqrt(1.5)
    log(f"连续隐式重建：目标面预算 {budget:,}，估计分辨率 {n_est}、pitch≈{pitch_est:.5f}、估价格点 {nodes_est:,}，最大开放缺口半径≈{gap_radius:.5f}")
    # 封闭网格先填实腔体；开放网格 fill() 不会错误填外部，下面再做闭运算。
    vg = mesh.voxelized(pitch=pitch_est).fill()
    pitch = np.asarray(vg.pitch, dtype=np.float64)
    if pitch.ndim == 0:
        pitch = np.repeat(float(pitch), 3)
    origin = np.asarray(vg.transform[:3, 3], dtype=np.float64)
    raw_mask = np.asarray(vg.matrix, dtype=bool)
    pitch_mean0 = float(pitch.mean())
    # 开放网格的占据只是一层薄壁：用自适应半径的形态学闭运算先封住缺口、
    # 填实内腔，再按同一半径回蚀，不把整个零件加厚。这是“复杂区域依据
    # 邻域结构推测闭合”的粗尺度先验；后续连续隐式场把它变成光滑曲面。
    r_pix = int(math.ceil(gap_radius * 1.1 / max(pitch_mean0, 1e-30))) if gap_radius > 0 else 0
    pad = r_pix + 3
    maskp = np.pad(raw_mask, pad, mode="constant", constant_values=False)
    if r_pix > 0:
        from scipy.ndimage import binary_fill_holes
        outer_dist = distance_transform_edt(~maskp)
        dilated = outer_dist <= r_pix
        filled = binary_fill_holes(dilated)
        inner_dist = distance_transform_edt(filled)
        maskp = inner_dist > r_pix
        log(f"开放轮廓推测封闭：最大缺口半径 {gap_radius:.5f} → 格子半径 {r_pix}（自适应），封闭体积 {float(maskp.sum())*float(np.prod(pitch)):.2f} mm³")
    mask = maskp
    log(f"隐式场格点 {maskp.shape}（{maskp.size:,} 节点），有效占据 {int(mask.sum()):,}")
    del vg, mask

    # 背景只提供远离表面处的内/外符号与距离量级。
    d_in = distance_transform_edt(maskp)
    d_out = distance_transform_edt(~maskp)
    pitch_mean = float(pitch.mean())
    # scipy EDT：d_in 在内部为正（到外部距离），d_out 在外部为正。
    # 与法向朝外的 IMLS 符号统一：外部正、内部负。
    field = ((d_out - d_in) * pitch_mean).astype(np.float64)
    # EDT 的等距面仍有少量格子取向的高频纹；轻微连续扩散只去栅格纹。
    from scipy.ndimage import gaussian_filter
    smooth_sigma = float(opts.get("implicit_field_sigma") or 0.8)
    if smooth_sigma > 0:
        field = gaussian_filter(field, sigma=smooth_sigma)

    points, normals = _vertex_normals(mesh)
    if len(points) < k_neighbors:
        raise ValueError("有效采样点过少，无法构造隐式场")
    tree = cKDTree(points)
    # 采样间距：只抽一部分点估中位最近邻，避免为每个顶点都查树。
    step = max(1, len(points) // 8192)
    sample = points[::step]
    dd, _ = tree.query(sample, k=2, workers=1)
    spacing = float(np.median(dd[:, 1])) if len(dd) else pitch_mean
    h = max(support_factor * pitch_mean, 1.5 * spacing)
    # 切平面外推只在“确实有足够观测支撑”的薄带内可信：
    # 距最近采样超过 trust 的深处/空洞中心交给连续距离背景，避免把切平面
    # 无限延长产生虚假的第二层零面。trust 至少覆盖一个格距以保持零面连续。
    trust = max(1.0 * pitch_mean, 0.75 * spacing, 1.1 * gap_radius)
    if gap_radius > 0:
        h = max(h, 1.5 * gap_radius)
    r = max(1, int(math.ceil(trust / pitch_mean)) + 1)
    band = ((d_in > 0) & (d_in <= r)) | ((d_out > 0) & (d_out <= r))
    idx_all = np.argwhere(band)
    log(f"连续隐式场：采样点 {len(points):,}，间距≈{spacing:.5f}，切平面支持半径≈{h:.5f}，可信半径≈{trust:.5f}，近表面求解节点 {len(idx_all):,}")
    del d_in, d_out, band

    offsets = np.einsum("ij,ij->i", normals, points)
    chunk = max(25_000, int(opts.get("implicit_chunk_nodes") or 200_000))
    solved = 0
    for start in range(0, len(idx_all), chunk):
        idx = idx_all[start:start + chunk]
        x = origin + (idx.astype(np.float64) - float(pad)) * pitch
        dist, near = tree.query(x, k=k_neighbors, distance_upper_bound=h, workers=1)
        if k_neighbors == 1:
            dist = dist[:, None]
            near = near[:, None]
        num = np.zeros(len(x), dtype=np.float64)
        den = np.zeros(len(x), dtype=np.float64)
        finite = np.isfinite(dist)
        safe_near = np.where(finite, near, 0)
        w = np.exp(-np.square(dist / h))
        w[~finite] = 0.0
        # Σ w·(n·x - n·p)，用逐邻居累加限制临时内存。
        for k in range(k_neighbors):
            ww = w[:, k]
            ok = ww > 0
            if not ok.any():
                continue
            nn = normals[safe_near[ok, k]]
            xx = x[ok]
            num[ok] += ww[ok] * (np.einsum("ij,ij->i", nn, xx) - offsets[safe_near[ok, k]])
            den[ok] += ww[ok]
        nearest = dist[:, 0] if dist.ndim > 1 else dist
        base = field[idx[:, 0], idx[:, 1], idx[:, 2]]
        # 连续权重：距采样越远，切平面推断权重平滑衰减到背景闭包场，
        # 不再硬切换导致一圈凸起/方块接缝。
        alpha = np.clip((trust - nearest) / max(trust * 0.5, 1e-30), 0.0, 1.0)
        has = (den > np.finfo(np.float64).tiny) & np.isfinite(nearest) & (nearest < trust)
        vals = base.copy()
        if has.any():
            vals[has] = base[has] * (1.0 - alpha[has]) + (num[has] / den[has]) * alpha[has]
        field[idx[:, 0], idx[:, 1], idx[:, 2]] = vals
        solved += len(x)
    # 对整个连续场（含背景与切平面推断的过渡）做一次轻度扩散：
    # 抑制局部切平面权重形成的细小凸包和高频波纹，不改变内/外拓扑。
    post_sigma = float(opts.get("implicit_post_sigma") if opts.get("implicit_post_sigma") is not None else 0.65)
    if post_sigma > 0:
        from scipy.ndimage import gaussian_filter as _gf
        field = _gf(field, sigma=post_sigma)
    log(f"连续隐式场求解完成：{solved:,} 个近表面节点，耗时 {time.time()-t0:.1f}s")

    try:
        verts, faces, _normals, _values = measure.marching_cubes(
            field, level=0.0, spacing=tuple(pitch), allow_degenerate=False,
            gradient_direction="descent")
    except Exception as exc:
        raise RuntimeError(f"连续隐式场等值面提取失败：{type(exc).__name__}: {exc}")
    del field
    # 索引 p 对应原 VoxelGrid 索引 p-pad 与 world origin+(p-pad)*pitch。
    verts = np.asarray(verts, dtype=np.float64) + origin - float(pad) * pitch
    faces = np.asarray(faces, dtype=np.int64)
    out = trimesh.Trimesh(vertices=verts, faces=faces, process=False)
    # skimage 的梯度方向对“负内正外”约定做显式体积校验，保证朝外。
    if float(out.volume) < 0:
        out.invert()
        log("隐式等值面绕向翻正为外向")
    # 清理连续场在极稀疏采样附近形成的数值微泡：合法实体在重建分辨率下
    # 至少应占满一个隐式格子的体积（pitch³）；小于单格体积的闭壳是插值噪声，
    # 无法被该分辨率可靠表达。判据来自当前格距，不是任意体积阈值。
    try:
        parts = out.split(only_watertight=False)
        if len(parts) > 1:
            vols = [abs(float(p.volume)) if len(p.faces) else 0.0 for p in parts]
            vmax = max(vols) if vols else 0.0
            # Marching Cubes 一个连通等值面至少要跨越相邻插值单元才能稳定存在；
            # 小于 4 个格点体积的孤立闭壳是局部场起伏产生的凸包/微泡。
            cell_vol = float(np.prod(pitch))
            min_component_vol = 4.0 * cell_vol
            keep = [p for p, vv in zip(parts, vols) if vv > min_component_vol]
            if keep and len(keep) < len(parts):
                log(f"隐式等值面数值微泡清理：{len(parts)} → {len(keep)} 个有效壳体（小于格点支持体积 {min_component_vol:.3f} mm³ 的孤立凸包/微泡剔除）")
                out = trimesh.util.concatenate(keep) if len(keep) > 1 else keep[0].copy()
                out.metadata.clear()
    except Exception as _pe:
        log(f"隐式等值面微泡清理跳过：{type(_pe).__name__}: {_pe}")
    # skimage 的等值面顶点已在网格内共享；不能再按坐标容差合并，
    # 否则会把极少数近邻顶点压成零面积三角形。
    out.remove_unreferenced_vertices()
    # MC 在连续场鞍点附近会产生极细长的针状三角。用很小幅度、拓扑保持的
    # quadric 边坍缩清除针状面（形状/面积/体积不变），直到不再含数值退化面。
    try:
        import pymeshlab
        def _deg_count(mesh_obj):
            tri = mesh_obj.triangles
            ar = 0.5 * np.linalg.norm(np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), axis=1)
            return int((ar < float(np.linalg.norm(mesh_obj.extents)) * 1e-9).sum())
        deg = _deg_count(out)
        if deg > 0:
            best = out
            best_deg = deg
            area0, vol0 = float(out.area), float(out.volume)
            target = int(min(len(out.faces), budget) * 0.95)
            for _pass in range(8):
                if target < 64:
                    break
                ms = pymeshlab.MeshSet()
                try:
                    ms.add_mesh(pymeshlab.Mesh(
                        vertex_matrix=np.asarray(best.vertices, dtype=np.float64),
                        face_matrix=np.asarray(best.faces, dtype=np.int32)))
                    ms.apply_filter("meshing_decimation_quadric_edge_collapse",
                                    targetfacenum=int(target), preservetopology=True, autoclean=True)
                    cm = ms.current_mesh()
                    cand = trimesh.Trimesh(vertices=np.asarray(cm.vertex_matrix(), dtype=np.float64),
                                           faces=np.asarray(cm.face_matrix(), dtype=np.int64), process=False)
                    if cand.is_watertight and cand.is_winding_consistent and float(cand.volume) > 0 and abs(float(cand.volume) / vol0 - 1.0) < 1e-3:
                        cd = _deg_count(cand)
                        if cd < best_deg:
                            best, best_deg = cand, cd
                        if cd == 0:
                            break
                finally:
                    try:
                        ms.clear()
                    except Exception:
                        pass
                target = int(len(best.faces) * 0.95)
            out = best
            log(f"等值面针状面清理：退化面 {deg} → {best_deg}，输出 {len(out.faces):,} 面")
    except Exception as _ce:
        log(f"等值面针状面清理跳过：{type(_ce).__name__}: {_ce}")
    log(f"连续隐式重建完成：{len(out.faces):,} 面 / {len(out.vertices):,} 顶点，"
        f"用时 {time.time()-t0:.1f}s")
    return out
