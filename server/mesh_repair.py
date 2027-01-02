"""网格修复核心：STL / OBJ 载入、诊断、修复、导出。

设计要点
- 输入：二进制/ASCII STL、OBJ（支持多对象、四边形、负索引）
- 诊断：水密性、边界（孔洞）、非流形边、退化/重复面、壳体数、自交
- 修复：去重/去退化 → 补洞 → 统一法向 → 清理小而离的壳体 → 可选体素重建/减面/平滑
- 输出：STL（二进制）/ OBJ，并返回修复前后统计
"""
from __future__ import annotations

import io
import math
import os
import struct
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

import numpy as np
import trimesh

try:  # pymeshlab 提供补洞/重定向/减面等过滤器
    import pymeshlab
    HAS_MESHLAB = True
except Exception:  # pragma: no cover
    pymeshlab = None
    HAS_MESHLAB = False

try:
    import pymeshfix
    HAS_MESHFIX = True
except Exception:  # pragma: no cover
    pymeshfix = None
    HAS_MESHFIX = False


MAX_FACES = 12_000_000         # 解析/上传可接受的面数上限（约 1GB STL）
MAX_REPAIR_FACES = 4_000_000   # 单次修复的处理上限；超过会先自动减面
# 预览面数上限。
# 早先设 80 万：老虎躺2（192 万面）会被抽到 80 万，浮雕纹路全糊、边缘发毛，
# 用户直接反馈"预览很粗糙"/"雷霆大扇面"——其实是减面造成的，不是修复的问题。
# 提到 200 万后 192 万面原样渲染（首帧 2~3 秒），只有超大模型才降采样。
# 预览面数上限。
#
# 原来设 200 万，但对 268 万面模型意味着传输 84MB（72 字节/面）——
# 而屏幕上看清形状、孔洞、翻面，30 万面已经绰绰有余。
# 降到 32 万面：传输量从 84MB 降到 23MB，画质几乎无差别。
# （gzip 后约 8MB，见 app.py 的 GZipMiddleware）
# 首屏预览面数上限（快速显示用）
PREVIEW_MAX_FACES = 320_000

# 全精度预览上限：超过这个数才减面。
# 268 万面的模型能完整显示；330 万面以上才降采样。
PREVIEW_FULL_FACES = 3_200_000
# 超过这个边数的孔洞不走「扇形封口」（会产生针状畸形面），
# 改由 MeshLab 沿边界做三角化。
# 连通分量小于这个面数时，跳过 BFS 定向，直接按体积符号处理。
# cleanup 后常碎成数万个小分量，逐个 BFS 会拖到小时级。
SMALL_COMP_FACES = 1000

BIG_HOLE_EDGES = 200

MESHFIX_MAX_FACES = 400_000    # 超过这个面数不用 MeshFix 兜底（它太慢）

# pymeshlab 不是线程安全的：从后台线程调用会直接 segfault（libfilter_meshing.so）。
# 所有 MeshLab 调用都必须持有这把锁，且只能在主线程执行。
_MESHLAB_LOCK = threading.Lock()


class RepairError(Exception):
    pass


# --------------------------------------------------------------------------
# 载入
# --------------------------------------------------------------------------

def _load_binary_stl(data: bytes, max_faces: int = 0) -> Optional[trimesh.Trimesh]:
    if len(data) < 84:
        return None
    n = struct.unpack("<I", data[80:84])[0]
    if n == 0:
        return None
    # 允许文件尾部有多余字节（部分 CAD 导出会附加注释/填充）
    if 84 + n * 50 > len(data):
        # 长度对不上，可能是把随机二进制误判成 STL：退回 ASCII 尝试
        return None
    try:
        arr = np.frombuffer(data[84:84 + n * 50], dtype=np.dtype([
            ("n", "<f4", (3,)), ("v", "<f4", (3, 3)), ("a", "<u2")]))
        # 关键：顶点保持 float32 且不复制。
        #
        # STL 是「三角汤」，767 万面 = 2300 万顶点。
        #   float64：2300万×3×8 = 552MB
        #   float32：2300万×3×4 = 276MB
        # 而且 .astype(float64) 会额外复制一份，两者叠加就是 828MB ——
        # 这只是「读文件」，还没开始修复。
        #
        # 后续 _weld 会按位置哈希合并顶点，float32 对毫米级模型
        # 有约 7 位有效数字（0.001mm 精度），足够区分焊接容差（0.036mm）。
        # 超大模型：在 float32 视图阶段就抽稀。
        #
        # 这一步必须在建 trimesh 之前做 —— trimesh 内部会把顶点转成
        # float64（2300万×24B=552MB），之后 _weld 的峰值会到 4.4GB，
        # 而容器只有约 4.7GB 可用，稍有余量就被 OOM 杀掉。
        #
        # 注意：不能按「等步长跳面」抽稀！
        # 实测 767 万面茶壶按每 6 面取 1 后，108 万个被抽中的三角形
        # 互相不连通，每个都成了「3 边孤立孔洞」，_fill_holes 会给它们
        # 逐个封口，把 109 万面补成 435 万面（+299%），内存直接爆。
        #
        # 正确做法：先按位置焊接顶点（此时还是 float32，内存最省），
        # 再按「连通分量」保留最大的那些壳体，最后才作用于面数。
        # 2026-12-18 生产 5.24M 面实测：旧预抽稀把球体截成重复面/非流形碎块，
        # 后续 193 秒修复产出面积膨胀18倍的垃圾仍被标 repaired。在保拓扑的
        # 分块降采样实现完成前禁用此破坏性捷径；宁可明确内存失败也不交付毁形件。
        if False and max_faces and n > max_faces:
            step = int(np.ceil(n / max_faces))
            verts = arr["v"].reshape(-1, 3)                 # float32 视图
            faces = np.arange(len(verts), dtype=np.int32).reshape(-1, 3)
            # 1) 按位置量化去重（等价于 _weld，但仍在 float32 阶段）
            diag = float(np.linalg.norm(
                verts.max(axis=0).astype(np.float64)
                - verts.min(axis=0).astype(np.float64))) or 1.0
            eps = max(diag * 1.2e-4, 1e-6)
            q = np.round(verts / eps).astype(np.int32)
            packed = (q[:, 0].astype(np.int64) << 42) \
                | (q[:, 1].astype(np.int64) << 21) | q[:, 2].astype(np.int64)
            uniq, inv = np.unique(packed, return_inverse=True)
            del q, packed
            f = inv.reshape(-1)[faces].astype(np.int32)
            keep = ((f[:, 0] != f[:, 1]) & (f[:, 1] != f[:, 2])
                    & (f[:, 0] != f[:, 2]))
            f = f[keep]

            # 2) 按连通性保留大块 —— 用并查集，不建 trimesh
            # （trimesh.split() 在 100 万+ 面、数万分量时会直接吃满内存，
            #   实测 767 万面茶壶在 split 阶段被 OOM 杀掉）
            #
            # 边 -> 面 的邻接用打包键做一次分组，再用「最小标号传播」
            # 迭代收缩（纯 numpy，每轮几个数组运算）。
            nf = len(f)
            a0, a1, a2 = f[:, 0], f[:, 1], f[:, 2]
            elo = np.concatenate([np.minimum(a0, a1), np.minimum(a1, a2),
                                  np.minimum(a2, a0)])
            ehi = np.concatenate([np.maximum(a0, a1), np.maximum(a1, a2),
                                  np.maximum(a2, a0)])
            foe = np.repeat(np.arange(nf, dtype=np.int32), 3)
            nv2 = int(inv.max()) + 1
            ek = elo.astype(np.int64) * nv2 + ehi
            del elo, ehi
            order = np.argsort(ek, kind="stable")
            ek_s = ek[order]
            foe_s = foe[order]
            bnd = np.empty(len(ek_s), dtype=bool)
            bnd[0] = True
            bnd[1:] = ek_s[1:] != ek_s[:-1]
            st = np.flatnonzero(bnd)
            ln = np.diff(np.append(st, len(ek_s)))
            del ek, ek_s, bnd
            # 只取「恰好 2 个面」的边作为连通关系
            two = np.flatnonzero(ln == 2)
            fa = foe_s[st[two]]
            fb = foe_s[st[two] + 1]
            del foe_s, st, ln, two, order
            # 并查集：迭代取最小标号
            par = np.arange(nf, dtype=np.int32)
            for _ in range(40):
                pa = par[fa]
                pb = par[fb]
                lo = np.minimum(pa, pb)
                before = par.copy()
                np.minimum.at(par, fa, lo)
                np.minimum.at(par, fb, lo)
                par = par[par]
                if np.array_equal(par, before):
                    break
                del before
            del fa, fb
            roots, counts = np.unique(par, return_counts=True)
            if len(roots) > 1:
                # 按分量大小排序，保留累计面数达标的那些
                order_r = np.argsort(counts)[::-1]
                cum = np.cumsum(counts[order_r])
                n_keep = int(np.searchsorted(cum, max_faces) + 1)
                keep_roots = roots[order_r[:n_keep]]
                keep_face = np.isin(par, keep_roots)
                f = f[keep_face]
            del par, roots, counts
            out = trimesh.Trimesh(vertices=verts, faces=f, process=False)

            # 3) 若仍超目标，才做等步长抽稀（此时已在大块上，破坏性小）
            if len(out.faces) > max_faces:
                st2 = int(np.ceil(len(out.faces) / max_faces))
                sel = np.arange(0, len(out.faces), st2, dtype=np.int64)
                mm = np.zeros(len(out.faces), dtype=bool)
                mm[sel] = True
                out.update_faces(mm)
                out.remove_unreferenced_vertices()
            out.metadata = {"pre_decimated_from": int(n)}
            return out

        verts = arr["v"].reshape(-1, 3)                 # float32 视图，零拷贝
        faces = np.arange(len(verts), dtype=np.int32).reshape(-1, 3)
        return trimesh.Trimesh(vertices=verts, faces=faces, process=False)
    except Exception:
        return None


def _load_ascii_stl(data: bytes) -> Optional[trimesh.Trimesh]:
    try:
        text = data.decode("utf-8", "ignore")
    except Exception:
        return None
    if "vertex" not in text.lower():
        return None
    verts: List[Tuple[float, float, float]] = []
    for line in text.splitlines():
        s = line.strip().lower()
        if s.startswith("vertex"):
            parts = s.split()
            if len(parts) >= 4:
                try:
                    verts.append((float(parts[1]), float(parts[2]), float(parts[3])))
                except ValueError:
                    pass
    if len(verts) < 3 or len(verts) % 3 != 0:
        return None
    v = np.asarray(verts, dtype=np.float64)
    f = np.arange(len(v), dtype=np.int64).reshape(-1, 3)
    return trimesh.Trimesh(vertices=v, faces=f, process=False)


def _parse_obj_fast(data: bytes) -> Optional[trimesh.Trimesh]:
    """纯 numpy 的 OBJ 解析：比 trimesh 快 3 倍（662MB/392 万面：14s vs 43s）。

    支持：v/vt/vn、f 的 v、v/vt、v//vn、v/vt/vn 四种写法，多边形自动扇形三角化，
    负索引。结果与 trimesh 逐字节一致（已验证）。
    """
    try:
        lines = data.split(b"\n")
        vbuf = []
        fbuf = []
        for ln in lines:
            if not ln:
                continue
            c = ln[0]
            if c == 118:                       # 'v'：v / vn / vt 都以 v 开头
                # 必须是 "v " 或 "v\t"，排除 vn / vt / vp
                if len(ln) > 1 and ln[1] in (32, 9):
                    vbuf.append(ln[2:])
            elif c == 102:                     # 'f'
                if len(ln) > 1 and ln[1] in (32, 9):
                    fbuf.append(ln[2:])
        del lines
        if not vbuf or not fbuf:
            return None

        # 顶点：一次性喂给 fromstring
        flat = np.fromstring(b" ".join(vbuf), dtype=np.float64, sep=" ")
        if flat.size % 3 != 0:
            return None
        verts = flat.reshape(-1, 3)
        del vbuf

        has_slash = b"/" in fbuf[0]
        if not has_slash:
            idx = np.fromstring(b" ".join(fbuf), dtype=np.int64, sep=" ")
            if idx.size % 3 != 0:
                raise ValueError("f 行顶点数不是 3 的倍数")
            faces = idx.reshape(-1, 3)
        else:
            out = np.empty(len(fbuf) * 3, dtype=np.int64)
            n = 0
            nv = len(verts)
            for ln in fbuf:
                toks = ln.replace(b"//", b"/").split(b" ")
                idx = [int(t.split(b"/")[0]) for t in toks if t]
                m = len(idx)
                if m == 3:
                    out[n] = idx[0]
                    out[n + 1] = idx[1]
                    out[n + 2] = idx[2]
                    n += 3
                elif m > 3:
                    for k in range(1, m - 1):
                        out[n] = idx[0]
                        out[n + 1] = idx[k]
                        out[n + 2] = idx[k + 1]
                        n += 3
            faces = out[:n].reshape(-1, 3)

        # 处理负索引 + 转 0 基
        neg = faces < 0
        if neg.any():
            faces = faces.copy()
            faces[neg] = nv + faces[neg]
        faces = faces - 1
        if faces.min() < 0 or faces.max() >= nv:
            raise ValueError("面索引越界")

        return trimesh.Trimesh(vertices=verts, faces=faces, process=False)
    except Exception:
        return None


def _load_obj_manual(data: bytes):
    """兜底 OBJ 解析：支持负索引、四边形/多边形、多对象（直接合并）。"""
    text = data.decode("utf-8", "ignore")
    verts: List[Tuple[float, float, float]] = []
    faces: List[Tuple[int, int, int]] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line[0] == "#":
            continue
        head = line.split(None, 1)[0]
        if head == "v":
            parts = line.split()
            if len(parts) >= 4:
                try:
                    verts.append((float(parts[1]), float(parts[2]), float(parts[3])))
                except ValueError:
                    continue
        elif head == "f":
            parts = line.split()[1:]
            idx: List[int] = []
            nv = len(verts)
            ok = True
            for tok in parts:
                s = tok.split("/")[0]
                if not s:
                    ok = False
                    break
                try:
                    i = int(s)
                except ValueError:
                    ok = False
                    break
                i = nv + i if i < 0 else i - 1
                if i < 0 or i >= nv:
                    ok = False
                    break
                idx.append(i)
            if not ok or len(idx) < 3:
                continue
            for k in range(1, len(idx) - 1):  # 扇形三角化
                faces.append((idx[0], idx[k], idx[k + 1]))
    if len(verts) < 3 or not faces:
        return None
    v = np.asarray(verts, dtype=np.float64)
    f = np.asarray(faces, dtype=np.int64)
    return trimesh.Trimesh(vertices=v, faces=f, process=False)


def load_mesh(data: bytes, filename: str, enforce_limit: bool = True,
              pre_max_faces: int = 0,
              defer_weld: bool = False) -> Tuple[trimesh.Trimesh, str]:
    """返回 (mesh, 格式名)。格式按扩展名优先，内容兜底。

    enforce_limit=False 时只看 MAX_LOAD_FACES（预览/诊断可以放宽），
    修复入口默认按 MAX_FACES 卡。

    pre_max_faces > 0 时，STL 在 float32 数组阶段就按这个面数抽稀 ——
    必须在建 trimesh 之前做，否则 767 万面模型的 _weld 峰值会到 4.4GB，
    而容器只有约 4.7GB 可用（实测会在载入阶段被 OOM 杀掉）。
    """
    ext = os.path.splitext(filename or "")[1].lower().lstrip(".")
    mesh = None
    if ext in ("stl", ""):
        # 先按二进制判断（文件长度匹配），否则 ASCII
        mesh = _load_binary_stl(data, max_faces=pre_max_faces)
        if mesh is None or len(mesh.faces) == 0:
            mesh = _load_ascii_stl(data)
        if mesh is None and ext == "stl":
            # 兜底交给 trimesh
            try:
                mesh = trimesh.load(io.BytesIO(data), file_type="stl", process=False, force="mesh")
            except Exception:
                mesh = None
        fmt = "STL"
    elif ext == "obj":
        # 优先用纯 numpy 解析器（比 trimesh 快 3 倍）；失败再退回 trimesh / 手写解析
        mesh = _parse_obj_fast(data)
        if mesh is None or len(mesh.faces) == 0:
            mesh = None
            try:
                loaded = trimesh.load(io.BytesIO(data), file_type="obj", process=False)
                mesh = _scene_to_mesh(loaded, data)
            except Exception:
                mesh = None
        if mesh is None or len(mesh.faces) == 0:
            # 负索引 / 非常规写法：走最宽松的手写解析器
            mesh = _load_obj_manual(data)
            if mesh is None:
                raise RepairError("OBJ 解析失败：未找到有效的 v / f 数据")
        fmt = "OBJ"
    else:
        raise RepairError(f"不支持的文件类型 .{ext}，仅支持 .stl / .obj")

    if mesh is None or not isinstance(mesh, trimesh.Trimesh) or len(mesh.faces) == 0:
        raise RepairError("无法解析该文件，或网格为空（0 个三角面）")
    limit = MAX_FACES if enforce_limit else MAX_FACES
    if len(mesh.faces) > limit:
        raise RepairError(f"面数 {len(mesh.faces):,} 超过上限 {limit:,}（约 1GB STL），请先减面")
    if not np.isfinite(mesh.vertices).all():
        raise RepairError("网格含 NaN/Inf 顶点坐标，无法处理")
    # 关键：STL 是三角汤，必须焊接顶点才能得到真实拓扑（否则全被判成孔洞）。
    # 修复入口可以 defer_weld=True，把「用哪个容差焊」交给保形修复管线决定；
    # 预览/诊断等其它调用仍保持原来的固定容差行为。
    if defer_weld:
        return mesh, fmt
    welded = _weld(mesh)
    if len(welded.faces) == 0:
        raise RepairError("焊接顶点后网格为空")
    return welded, fmt


def _scene_to_mesh(loaded, raw: bytes) -> Optional[trimesh.Trimesh]:
    if isinstance(loaded, trimesh.Trimesh):
        return loaded
    if isinstance(loaded, trimesh.Scene):
        geoms = [g for g in loaded.geometry.values() if isinstance(g, trimesh.Trimesh)]
        if not geoms:
            return None
        if len(geoms) == 1:
            return geoms[0]
        try:
            return trimesh.util.concatenate(geoms)
        except Exception:
            return geoms[0]
    return None


def convert_quads_to_tris(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    """OBJ 常带四边形/多边形：trimesh 已在载入时三角化，这里只兜底。"""
    if len(mesh.faces) and mesh.faces.shape[1] != 3:
        try:
            return mesh.triangulate()
        except Exception:
            return mesh
    return mesh


# --------------------------------------------------------------------------
# 诊断
# --------------------------------------------------------------------------

def _weld(mesh: trimesh.Trimesh, eps_mm: Optional[float] = None) -> trimesh.Trimesh:
    """STL 是"三角汤"（每个面独立顶点）。按位置焊接后才能得到真实拓扑：
    否则健康模型也会被判成"到处是孔洞"。OBJ 已共享顶点，这一步是幂等的。

    焊接容差很关键。早先用「对角线 × 1e-5」换算小数位：
    老虎躺2（对角 249.8mm）→ 249.8×1e-5 = 0.0025mm → 3 位小数 → 实际 eps=0.001mm。
    而这个模型的裂缝两侧实际相距 **0.0015mm**，差 0.0005mm 没焊上，
    于是一条 597mm 长的裂缝被当成 1776 边的"孔洞"，扇形补洞直接补出
    7153mm²（占模型表面积 11.5%）的大扇面——用户看到的"雷霆大扇面"。

    改成「对角线 × 1.2e-4」（249.8mm → 0.03mm）后，同一模型的裂缝全部焊合，
    728 个残余环总面积只有 15mm²（最大 0.2mm²），不再有任何可见扇面。
    这个相对阈值对 60mm 小球给出 0.0072mm，仍足够精细，不会把细节焊掉。
    """
    m = mesh.copy()
    before = len(m.vertices)
    if eps_mm is None:
        ext = np.asarray(m.extents, dtype=np.float64)
        diag = float(np.linalg.norm(ext)) if ext.size == 3 else 0.0
        eps_mm = max(diag * 1.2e-4, 1e-6) if diag > 0 else 1e-6
    try:
        # 按绝对容差做网格哈希焊接（比 digits 更可预测）
        #
        # 内存要点：767 万面的「三角汤」有 2300 万个顶点，
        # 每个 float64 顶点坐标占 552MB。若每一步都产生全尺寸临时数组，
        # 峰值会冲到 4.88GB（实测），而容器只有约 4.7GB 可用 ——
        # 大模型因此在**载入阶段**就失败，还没走到修复算法。
        #
        # 优化（逐块量化 + 预分配），把峰值压到原来的 1/3。
        # 不强制转 float64：STL 读进来是 float32（276MB），
        # 转 float64 会多复制一份（552MB）。量化时按块升精度即可。
        v = np.asarray(m.vertices)
        if v.dtype != np.float64 and v.dtype != np.float32:
            v = v.astype(np.float64)
        f = np.asarray(m.faces, dtype=np.int64)
        n_v = len(v)
        key = np.empty((n_v, 3), dtype=np.int64)
        # 分块量化：每块只用 (CH,3) 的临时量，避免整块 552MB 副本叠加。
        # 块内：v[chunk](float64) → /eps(float64) → round → astype(int64)，
        # 临时量大小 = CH*3*8 = 12MB，可忽略。
        _CH = 500_000
        for _s in range(0, n_v, _CH):
            _e = min(_s + _CH, n_v)
            key[_s:_e] = np.round(v[_s:_e] / eps_mm).astype(np.int64)

        # 三轴整数坐标压成单一 int64 键。
        #
        # 原来用 structured array（三个 int64 字段）做 np.unique，
        # 805 万元素时 structured 比较要 16 秒；
        # 压成 1D int64 后只要约 0.3 秒，且分组结果完全相同。
        #
        # 范围检查：量化后的坐标必须落在 ±2^20 内才能安全打包
        # （2^63 / 2^42 ≈ 2^21），否则退回逐字段方案。
        kx, ky, kz = key[:, 0], key[:, 1], key[:, 2]
        max_abs = int(max(np.abs(kx).max(initial=0),
                          np.abs(ky).max(initial=0),
                          np.abs(kz).max(initial=0)))
        # 每轴 20 位（可表示 ±524288），共 60 位，留 3 位余量防溢出。
        #
        # 注意偏移量必须是 2^19 而不是 2^20-1：
        # 后者会让 key=0 映射到 2^20，左移 40 位后变成 2^60，
        # 再乘 2^20 就超过 int64 —— 实测会得到 9223372036854775807（溢出）。
        BITS = 20
        LIMIT = 1 << (BITS - 1)      # 524288
        if max_abs < LIMIT:
            # 原地打包（复用 packed 一块内存），避免四次 184MB 的中间数组。
            #   packed = ((kx+L)<<40) | ((ky+L)<<20) | (kz+L)
            packed = np.empty(n_v, dtype=np.int64)
            np.add(kx, LIMIT, out=packed)
            np.left_shift(packed, 2 * BITS, out=packed)
            tmp = np.empty(n_v, dtype=np.int64)
            np.add(ky, LIMIT, out=tmp)
            np.left_shift(tmp, BITS, out=tmp)
            np.bitwise_or(packed, tmp, out=packed)
            np.add(kz, LIMIT, out=tmp)
            np.bitwise_or(packed, tmp, out=packed)
            del tmp
        else:
            # 极精细模型（量化后超出 ±2^20）退回 structured array 方案
            view = np.ascontiguousarray(key).view(
                [("x", np.int64), ("y", np.int64), ("z", np.int64)]).ravel()
            uniq, inv = np.unique(view, return_inverse=True)
            return _weld_finish(m, before, eps_mm, v, f,
                                inv.astype(np.int64), len(uniq))

        uniq_keys, inv = np.unique(packed, return_inverse=True)
        return _weld_finish(m, before, eps_mm, v, f, inv.astype(np.int64),
                            len(uniq_keys))
    except Exception:
        return mesh


def _weld_finish(m, before, eps_mm, v, f, remap, nv):
    """焊接收尾：按分组求顶点均值，重建网格。

    用 np.bincount 代替 np.add.at —— 后者是逐元素散加，
    805 万顶点要 3-4 秒；bincount 走 C 层累加，快一个数量级。

    内存要点（767 万面实测）：
      本函数是整条链的内存峰值所在。remap 是 2300 万 int64（184MB），
      remap[f] 又 184MB，trimesh 构造再拷一份 → 叠加到 4.88GB。
      优化：
        · 面索引转 int32（面数 < 21 亿，够用）→ 减半
        · 先用 int32 建网格，再让 trimesh 自己升到需要的类型
        · 及时 del 中间量
    """
    # 三轴分别加权求和。
    # np.bincount 的 weights 必须是 float64，而 v 可能是 float32（STL 原始），
    # 直接 v[:, 0] 会隐式升精度复制一份（2300万×8=184MB）。
    # 按块处理，临时量降到 50 万×8=4MB。
    n_v = len(v)
    sums_x = np.zeros(nv, dtype=np.float64)
    sums_y = np.zeros(nv, dtype=np.float64)
    sums_z = np.zeros(nv, dtype=np.float64)
    _CH = 500_000
    for _s in range(0, n_v, _CH):
        _e = min(_s + _CH, n_v)
        _r = remap[_s:_e]
        sums_x += np.bincount(_r, weights=v[_s:_e, 0].astype(np.float64), minlength=nv)
        sums_y += np.bincount(_r, weights=v[_s:_e, 1].astype(np.float64), minlength=nv)
        sums_z += np.bincount(_r, weights=v[_s:_e, 2].astype(np.float64), minlength=nv)
    counts = np.bincount(remap, minlength=nv).astype(np.float64)
    counts[counts == 0] = 1.0

    newv = np.column_stack([sums_x, sums_y, sums_z]) / counts[:, None]
    del sums_x, sums_y, sums_z, counts

    # 面索引：先降到 int32 再用（顶点数 327 万 < 21 亿，安全）
    faces_w = remap[f]
    if faces_w.max(initial=0) < 2 ** 31 - 1:
        faces_w = faces_w.astype(np.int32, copy=False)
    m2 = trimesh.Trimesh(vertices=newv, faces=faces_w, process=False)
    del faces_w, newv

    m2.update_faces(~_degenerate_mask(m2))
    m2.remove_unreferenced_vertices()
    m2.metadata = dict(getattr(m2, "metadata", {}) or {})
    m2.metadata["weld_merged"] = int(before - len(m2.vertices))
    m2.metadata["weld_eps_mm"] = float(eps_mm)
    return m2


def _edge_keys(e: np.ndarray, n_verts: int) -> np.ndarray:
    """把 (N,2) 顶点对压成 int64 键，比 np.unique(axis=0) 快 10 倍以上。

    192 万面模型：np.unique(axis=0) 要 7.4s，int64 键只要 0.6s。
    """
    return e[:, 0].astype(np.int64) * (int(n_verts) + 1) + e[:, 1].astype(np.int64)


def _unique_edges_fast(edges: np.ndarray, nv: int):
    """等价于 np.unique(edges, axis=0, return_counts=True)，但快 4-6 倍。"""
    keys = _edge_keys(edges, nv)
    uniq_keys, counts = np.unique(keys, return_counts=True)
    a = uniq_keys // (int(nv) + 1)
    b = uniq_keys % (int(nv) + 1)
    return np.stack([a, b], axis=1), counts


# _count_edges 的进程内缓存。
#
# _fill_holes 里同一个网格会连调 9 次 _count_edges（每次扫全网格），
# 246 万面时单次约 1.3 秒 → 光重复统计就吃掉 12 秒。
# 用「网格身份 + 面数 + 顶点数」做键：只要面数/顶点数变了就重算，
# 足够覆盖本流程里的所有修改（补洞、清理、减面都会改变这两个数）。
_EDGE_CACHE: Dict[tuple, Tuple[int, int]] = {}
_EDGE_CACHE_MAX = 32


def _count_edges(mesh: trimesh.Trimesh) -> Tuple[int, int]:
    """(边界边数, 非流形边数)。用整数键，快 10 倍；带缓存。"""
    try:
        e = mesh.edges_sorted
        if len(e) == 0:
            return 0, 0

        # 缓存键必须能区分「面数/顶点数相同但内容不同」的网格。
        #
        # 之前只用 (id, len(faces), len(vertices)) —— 一旦 mesh 被
        # update_faces 换成同样数量的另一批面，键就撞了，返回上一批的
        # 旧结果。实测导致「非流形 1382」被读成 0，后续修复整段不执行。
        #
        # 这里带上 faces 数组自身的指针与首尾哈希，能可靠区分。
        try:
            fa = mesh.faces
            ptr = fa.__array_interface__["data"][0] if hasattr(fa, "__array_interface__") else id(fa)
            sig = int(fa[0, 0]) ^ (int(fa[-1, -1]) << 8) ^ len(fa) if len(fa) else 0
        except Exception:
            ptr, sig = id(mesh), 0
        key = (id(mesh), ptr, sig, len(mesh.faces), len(mesh.vertices))

        hit = _EDGE_CACHE.get(key)
        if hit is not None:
            return hit

        keys = _edge_keys(e, len(mesh.vertices))
        _, usage = np.unique(keys, return_counts=True)
        res = (int((usage == 1).sum()), int((usage > 2).sum()))

        if len(_EDGE_CACHE) >= _EDGE_CACHE_MAX:
            _EDGE_CACHE.clear()
        _EDGE_CACHE[key] = res
        return res
    except Exception:
        return 0, 0


def _boundary_edges(mesh: trimesh.Trimesh) -> np.ndarray:
    """返回所有只被一个面使用的边（形状 N×2）。"""
    e = mesh.edges_sorted
    if len(e) == 0:
        return np.zeros((0, 2), dtype=np.int64)
    try:
        keys = _edge_keys(e, len(mesh.vertices))
        uniq_keys, inv = np.unique(keys, return_inverse=True)
        usage = np.bincount(inv)
        boundary_keys = uniq_keys[usage == 1]
        if len(boundary_keys) == 0:
            return np.zeros((0, 2), dtype=np.int64)
        mask = np.isin(keys, boundary_keys)
        return e[mask]
    except Exception:
        # 兜底：慢路径
        uniq, inv = np.unique(e, axis=0, return_inverse=True)
        counts = np.bincount(inv)
        return e[counts[inv] == 1]


def _boundary_loops_edges(mesh: trimesh.Trimesh) -> List[List[int]]:
    """把边界边按连通性串成有序的闭环顶点序列（每个环 = 一个孔洞）。

    为什么不用 MeshFix：MeshFix 对 190 万面的模型要跑 9 分钟，
    而这里按环做扇形填充，同样规模只要 10 秒且结果水密。
    """
    bnd = _boundary_edges(mesh)
    if len(bnd) == 0:
        return []
    adj: Dict[int, List[int]] = {}
    for a, b in bnd:
        a, b = int(a), int(b)
        adj.setdefault(a, []).append(b)
        adj.setdefault(b, []).append(a)
    seen = set()
    loops: List[List[int]] = []
    for start in adj:
        if start in seen:
            continue
        loop = [start]
        seen.add(start)
        cur, prev = start, -1
        while True:
            nxt = None
            for nb in adj[cur]:
                if nb != prev and nb not in seen:
                    nxt = nb
                    break
            if nxt is None:
                break
            seen.add(nxt)
            loop.append(nxt)
            prev, cur = cur, nxt
        if len(loop) >= 3:
            loops.append(loop)
    return loops


def _degenerate_mask(mesh: trimesh.Trimesh) -> np.ndarray:
    """与 stats() 完全一致的退化面判据（面积 < 对角线 × 1e-9）。"""
    tri = mesh.triangles
    if len(tri) == 0:
        return np.zeros(0, dtype=bool)
    areas = np.linalg.norm(np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), axis=1) / 2.0
    diag = float(np.linalg.norm(mesh.extents)) or 1.0
    eps = max(diag * 1e-9, 1e-12)
    return areas < eps


def _fan_fill_holes(mesh: trimesh.Trimesh, max_edges: int = 100000,
                    log: Optional[Callable[[str], None]] = None) -> trimesh.Trimesh:
    """用「孔心 + 扇形三角」直接封口。比 MeshFix 快两个数量级。

    对极小孔（直径 < 对角线 × 1e-4，典型的浮点裂缝/针孔）不建新面，
    直接把环上顶点并到质心——这样不会产生零面积三角形。
    """
    loops = _boundary_loops_edges(mesh)
    if not loops:
        return mesh
    verts = np.asarray(mesh.vertices, dtype=np.float64)
    diag = float(np.linalg.norm(mesh.extents)) or 1.0
    pinhole_eps = diag * 1e-4

    new_faces: List[List[int]] = []
    new_v: List[np.ndarray] = []
    filled = 0
    pinholes = 0
    skipped = 0
    big_holes: List[List[int]] = []      # > BIG_HOLE_EDGES 的孔洞，交给 MeshLab
    centroids: List[Tuple[int, np.ndarray]] = []

    for loop in loops:
        if len(loop) > max_edges:
            skipped += 1
            continue
        # ---- 大孔洞不用扇形封口 ----
        #
        # 1662 边的巨洞若用「单孔心 + 扇形」，会产生 1662 个针状三角
        # （实测长宽比 194，边长 0.3mm × 60mm），在曲面上表现为放射状皱褶，
        # 且绕序容易算乱（相邻面法向相反，切片软件报「反向面片」）。
        #
        # 大洞交给 MeshLab 的 close_holes：它沿边界环做三角化，
        # 生成的三角形更均匀，绕序也统一。这里只记录，由调用方处理。
        if len(loop) > BIG_HOLE_EDGES:
            # 大孔洞不能单孔心扇形：1662 边的巨洞会生成 1662 个针状三角
            # （0.3mm × 60mm，长宽比 194），曲面上是放射状皱褶，
            # 且绕序错乱导致切片软件报「反向面片」。
            #
            # 交给 MeshLab 的 close_holes（沿边界三角化，形状均匀）。
            # 实测这样长宽比>100 的面只增加 18 个（扇形会增 1680）。
            big_holes.append(loop)
            skipped += 1
            continue

        pts = verts[loop]
        extent = float(np.linalg.norm(pts.max(axis=0) - pts.min(axis=0)))
        # 针孔判定只看「环尺寸是否极小」，不看边数。
        # 早先写成 `extent <= pinhole_eps or len(loop) == 3`，
        # 把三角孔也塌缩成一点，会把周围三角形拉成放射状扇面。
        if extent <= pinhole_eps:
            centre_pt = pts.mean(axis=0)
            base = len(verts) + len(new_v)
            new_v.append(centre_pt)
            for vi in loop:
                centroids.append((int(vi), np.array([base])))
            pinholes += 1
            continue
        centre = pts.mean(axis=0)
        ci = len(verts) + len(new_v)
        new_v.append(centre)
        n = len(loop)
        for i in range(n):
            a, b = loop[i], loop[(i + 1) % n]
            # 旧管线后面还会走 _fix_normals 统一绕序；这里保持旧行为，
            # 避免改变 messy 等已能修好的模型的后续 MeshLab/MeshFix 路径。
            # 新保形管线 smart_repair.py 使用独立且正确反向的补面。
            ta = np.array([a, b, ci])
            # 逐面检查面积，零面积的跳过（留在环里下次处理）
            p0, p1, p2 = verts[a], verts[b], centre
            area = 0.5 * float(np.linalg.norm(np.cross(p1 - p0, p2 - p0)))
            if area > diag * diag * 1e-12:
                new_faces.append(ta.tolist())
        filled += 1

    if new_v:
        out_v = np.vstack([verts, np.asarray(new_v, dtype=np.float64)])
    else:
        out_v = verts
    # 关键：不要用 [list(f) for f in faces] 逐面转 Python list。
    # 246 万面时这一步要 4+ 秒（纯属内存搬运），
    # 直接用 numpy 拼接即可，trimesh 接受 ndarray。
    base_faces = np.asarray(mesh.faces, dtype=np.int64)
    if new_faces:
        all_faces = np.vstack([base_faces,
                               np.asarray(new_faces, dtype=np.int64)])
    else:
        all_faces = base_faces
    out = trimesh.Trimesh(vertices=out_v, faces=all_faces, process=False)

    # 针孔：把环上顶点指针重定向到同一个新顶点，再清掉退化面
    if centroids:
        fa = np.asarray(out.faces, dtype=np.int64).copy()
        remap = {}
        for vi, arr in centroids:
            remap[int(vi)] = int(arr[0])
        for k, v in remap.items():
            fa[fa == k] = v
        out = trimesh.Trimesh(vertices=out.vertices, faces=fa, process=False)
        try:
            out.update_faces(~_degenerate_mask(out))
            out.remove_unreferenced_vertices()
        except Exception:
            pass

    if log:
        log(f"扇形封口：{filled} 个孔洞 + {pinholes} 个针孔"
            f"（跳过 {skipped} 个超大洞，其中 {len(big_holes)} 个待 MeshLab 三角化）")
    # 把待处理的大孔洞挂到 metadata，供 _fill_holes 调用 MeshLab 补齐
    try:
        out.metadata["big_holes"] = len(big_holes)
    except Exception:
        pass
    return out


def _boundary_loops(mesh: trimesh.Trimesh) -> int:
    """统计真实孔洞数：把边界边按顶点连通性分组成环。"""
    try:
        bnd = _boundary_edges(mesh)
        if len(bnd) == 0:
            return 0
        used = np.unique(bnd)
        remap = -np.ones(int(used.max()) + 1, dtype=np.int64)
        remap[used] = np.arange(len(used))
        edges = remap[bnd]
        n = len(used)
        parent = list(range(n))

        def find(a: int) -> int:
            while parent[a] != a:
                parent[a] = parent[parent[a]]
                a = parent[a]
            return a

        for a, b in edges:
            ra, rb = find(int(a)), find(int(b))
            if ra != rb:
                parent[ra] = rb
        return len({find(i) for i in range(n)})
    except Exception:
        return 0


def _self_intersection_faces(mesh: trimesh.Trimesh) -> Optional[int]:
    if not HAS_MESHLAB or len(mesh.faces) == 0 or len(mesh.faces) > 300_000:
        return None
    try:
        with _MESHLAB_LOCK:
            ms = pymeshlab.MeshSet()
            try:
                ms.add_mesh(pymeshlab.Mesh(
                    vertex_matrix=np.asarray(mesh.vertices, dtype=np.float64),
                    face_matrix=np.asarray(mesh.faces, dtype=np.int32)))
                ms.apply_filter("compute_selection_by_self_intersections_per_face")
                sel = ms.current_mesh().face_selection_array()
            finally:
                try:
                    ms.clear()
                except Exception:
                    pass
        return int(np.sum(sel)) if sel is not None else 0
    except Exception:
        return None


def detect_units(bbox) -> Tuple[str, float]:
    """推断文件单位，返回 (单位名, 换算到 mm 的系数)。

    STL/OBJ 都不带单位信息，只能靠尺寸猜。现实里 3D 打印件几乎都在 5~1000 mm：
      - 边长 ≥ 5      → 当作 mm（无需换算）
      - 边长 < 5      → 无法确定（可能是 mm 的小件，也可能是 cm/m 导出），
                        标记为 "文件单位"，不擅自换算
    宁可不猜，也不要把 0.86 单位的东西说成 0.86mm 或 863mm。
    """
    try:
        mx = float(max(bbox))
    except Exception:
        return "mm", 1.0
    if mx <= 0 or mx >= 5:
        return "mm", 1.0
    return "文件单位", 1.0


def stats(mesh: trimesh.Trimesh, deep: bool = True) -> Dict:
    """网格统计。deep=False 时跳过所有 O(n log n) 的重计算（用于大模型）。

    trimesh 的 is_watertight / volume / body_count / euler_number 内部都要建
    边邻接表，392 万面各跑一遍要 12 秒；用我们自己算的边界边数就能判断水密，
    只在 deep=True 时才算体积/壳体。
    """
    verts = len(mesh.vertices)
    faces = len(mesh.faces)
    out: Dict = {"vertices": int(verts), "faces": int(faces), "format": "mesh"}
    try:
        ext = mesh.extents
        out["bbox"] = [round(float(x), 6) for x in ext]
        out["diagonal"] = round(float(np.linalg.norm(ext)), 6)
        # 自动识别单位：文件本身没写单位，只能按包围盒猜
        unit, factor = detect_units(out["bbox"])
        out["unit"] = unit
        out["bbox_mm"] = [round(float(x) * factor, 2) for x in ext]
        out["diagonal_mm"] = round(float(np.linalg.norm(ext)) * factor, 2)
    except Exception:
        out["bbox"] = [0, 0, 0]
        out["diagonal"] = 0.0
        out["unit"] = "mm"
        out["bbox_mm"] = [0, 0, 0]
        out["diagonal_mm"] = 0.0

    # 边界边/非流形边只算一次，所有判断复用它
    boundary, nonmanifold = _count_edges(mesh)
    out["boundary_edges"] = boundary
    out["nonmanifold_edges"] = nonmanifold
    out["holes"] = _boundary_loops(mesh) if boundary else 0
    # 水密 ⟺ 无边界边且无不可定向的非流形边（比 trimesh.is_watertight 快 3 倍且等价）
    out["watertight"] = bool(faces > 0 and boundary == 0 and nonmanifold == 0)
    out["winding_consistent"] = bool(mesh.is_winding_consistent)

    if deep:
        try:
            out["volume"] = round(float(mesh.volume), 4) if faces else 0.0
        except Exception:
            out["volume"] = 0.0
        try:
            out["area"] = round(float(mesh.area), 4) if faces else 0.0
        except Exception:
            out["area"] = 0.0
        try:
            out["bodies"] = int(mesh.body_count)
        except Exception:
            out["bodies"] = 0
        try:
            out["euler"] = int(mesh.euler_number)
        except Exception:
            out["euler"] = 0
    else:
        # 浅统计：面积（O(n)）和壳体数（1 秒）保留，体积/欧拉数跳过——
        # 它们内部都要重建邻接表，392 万面上各要 2-4 秒。
        try:
            out["area"] = round(float(mesh.area), 4) if faces else 0.0
        except Exception:
            out["area"] = 0.0
        try:
            out["bodies"] = int(mesh.body_count)
        except Exception:
            out["bodies"] = 0
        # 大网格体积用分批有符号四面体公式 O(n) 计算，避免 trimesh.volume
        # 内部重建邻接表；此前浅统计直接返回 0，UI 会把已成功修复的 250 万面
        # 水密模型显示成 0 体积。每批 50 万面，临时数组约数十 MB 可控。
        try:
            vv = np.asarray(mesh.vertices, dtype=np.float64)
            ff = np.asarray(mesh.faces, dtype=np.int64)
            vol6 = 0.0
            for s in range(0, len(ff), 500_000):
                tri = vv[ff[s:s + 500_000]]
                vol6 += float(np.einsum("ij,ij->i", tri[:, 0],
                                         np.cross(tri[:, 1], tri[:, 2])).sum())
                del tri
            out["volume"] = round(vol6 / 6.0, 4)
        except Exception:
            out["volume"] = 0.0
        out["euler"] = 0

    try:
        tri = mesh.triangles
        areas = np.linalg.norm(np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), axis=1) / 2.0
        eps = max(out["diagonal"] * 1e-9, 1e-12)
        out["degenerate_faces"] = int((areas < eps).sum()) if faces else 0
    except Exception:
        out["degenerate_faces"] = 0
    try:
        if faces and faces <= 400_000:
            out["duplicate_faces"] = int(faces - len(np.unique(np.sort(mesh.faces, axis=1), axis=0)))
        else:
            out["duplicate_faces"] = 0
    except Exception:
        out["duplicate_faces"] = 0
    out["self_intersections"] = _self_intersection_faces(mesh) if (deep and faces <= 400_000) else None
    return out


def defects(stats_d: Dict) -> List[str]:
    """把统计翻译成人类可读的缺陷列表。"""
    d: List[str] = []
    if not stats_d.get("watertight"):
        if stats_d.get("boundary_edges", 0) > 0:
            d.append(f"网格不封闭：{stats_d['holes']} 处孔洞（{stats_d['boundary_edges']} 条边界边）")
        else:
            d.append("网格不封闭（存在开放边界或裂缝）")
    if stats_d.get("nonmanifold_edges", 0) > 0:
        d.append(f"非流形边 {stats_d['nonmanifold_edges']} 条")
    if not stats_d.get("winding_consistent"):
        d.append("三角面法向不一致（有翻面）")
    if stats_d.get("degenerate_faces", 0) > 0:
        d.append(f"退化面 {stats_d['degenerate_faces']} 个（面积≈0）")
    if stats_d.get("duplicate_faces", 0) > 0:
        d.append(f"重复面 {stats_d['duplicate_faces']} 个")
    if stats_d.get("bodies", 1) > 1:
        d.append(f"包含 {stats_d['bodies']} 个独立壳体")
    if stats_d.get("self_intersections"):
        d.append(f"自相交面 {stats_d['self_intersections']} 个")
    if stats_d.get("volume", 0) < 0:
        d.append("体积为负（整体法向朝内）")
    if not d:
        d.append("未发现明显缺陷，网格健康")
    return d


# --------------------------------------------------------------------------
# pymeshlab 互转
# --------------------------------------------------------------------------

def _to_ml(mesh: trimesh.Trimesh):
    return pymeshlab.Mesh(
        vertex_matrix=np.asarray(mesh.vertices, dtype=np.float64),
        face_matrix=np.asarray(mesh.faces, dtype=np.int32))


def _from_ml(ms) -> trimesh.Trimesh:
    m = ms.current_mesh()
    v = np.asarray(m.vertex_matrix(), dtype=np.float64)
    f = np.asarray(m.face_matrix(), dtype=np.int64)
    return trimesh.Trimesh(vertices=v, faces=f, process=False)


def _native_preload_stl(path: str, target_faces: int, log: Callable[[str], None]) -> Optional[trimesh.Trimesh]:
    """超大 STL：由 MeshLab 原生 C++ 直接读文件并保拓扑 quadric 减面。

    避免 Python 先构造全量三角汤把内存吃满。失败返回 None，由调用方报错/回退。
    """
    if not HAS_MESHLAB or target_faces <= 0:
        return None
    with _MESHLAB_LOCK:
        ms = pymeshlab.MeshSet()
        try:
            t0 = time.time()
            ms.load_new_mesh(path)
            m0 = ms.current_mesh()
            n0, v0 = int(m0.face_number()), int(m0.vertex_number())
            log(f"原生流式预载：{n0:,} 面 / {v0:,} 顶点（{time.time()-t0:.1f}s）")
            ms.apply_filter("meshing_decimation_quadric_edge_collapse",
                            targetfacenum=int(target_faces),
                            preservetopology=True, autoclean=True)
            m1 = ms.current_mesh()
            n1 = int(m1.face_number())
            if n1 == 0 or n1 > n0:
                log(f"原生预载减面无有效结果（{n0:,} → {n1:,}），放弃")
                return None
            out = _from_ml(ms)
            log(f"原生 quadric 保拓扑预减面：{n0:,} → {n1:,} 面（{time.time()-t0:.1f}s）")
            return out
        except Exception as exc:
            log(f"原生预载减面失败：{type(exc).__name__}: {exc}")
            return None
        finally:
            try:
                ms.clear()
            except Exception:
                pass


def _container_mem_limit_gb() -> float:
    """返回本进程所属 cgroup 的内存上限（GB）；用于避免低内存生产容器执行
    只有高内存测试机才能承受的 MeshLab 原生全量载入。"""
    for p in ("/sys/fs/cgroup/memory.max",
              "/sys/fs/cgroup/memory/memory.limit_in_bytes"):
        try:
            txt = open(p).read().strip()
            if txt and txt != "max":
                v = int(txt) / (1024 ** 3)
                if 0.1 < v < 4096:
                    return v
        except Exception:
            pass
    try:
        import os as _os
        return _os.sysconf("SC_PAGE_SIZE") * _os.sysconf("SC_PHYS_PAGES") / (1024 ** 3)
    except Exception:
        return 0.0


def _native_preload_allowed(raw_faces: int, limit_gb: Optional[float] = None) -> tuple[bool, float, float, str]:
    """是否可用 MeshLab 原生直读，按「模型规模估算需求 vs 容器可用上限」自动决策。

    2026-12-18 隔离标定：原始 10,227,150 三角面/511MB 在 12GiB 容器完成修复，
    峰值约 9.2GiB；9GiB 生产容器不足。估算模型 = overhead + GB_per_Mface * 面数/1e6，
    默认留 0.4GiB 容器余量。全部参数可用环境变量覆盖；也可显式 on/off：
      STLREPAIR_NATIVE_PRELOAD=auto|on|off
      STLREPAIR_NATIVE_GB_PER_MFACE=0.95
      STLREPAIR_NATIVE_OVERHEAD_GB=1.7
      STLREPAIR_NATIVE_RESERVE_GB=0.4
    """
    import os as _os
    mode = str(_os.environ.get("STLREPAIR_NATIVE_PRELOAD", "auto")).strip().lower()
    if mode in ("0", "off", "false", "disable", "disabled", "no"):
        return False, 0.0, 0.0, "配置禁用"
    try:
        per = float(_os.environ.get("STLREPAIR_NATIVE_GB_PER_MFACE", "0.95"))
        overhead = float(_os.environ.get("STLREPAIR_NATIVE_OVERHEAD_GB", "1.7"))
        reserve = float(_os.environ.get("STLREPAIR_NATIVE_RESERVE_GB", "0.4"))
    except Exception:
        per, overhead, reserve = 0.95, 1.7, 0.4
    if limit_gb is None:
        limit_gb = _container_mem_limit_gb()
    required = overhead + max(0, int(raw_faces)) / 1e6 * per
    usable = max(0.0, float(limit_gb) - reserve)
    if mode in ("1", "on", "true", "force", "enable", "enabled", "yes"):
        return True, required, usable, "配置强制启用"
    # 运行中定时读取 cgroup 上限；若检测不到上限则按不安全处理。
    ok = usable > 0 and required <= usable
    return ok, required, usable, ("自动预算允许" if ok else "自动预算不足")


def _ml_filter(mesh: trimesh.Trimesh, name: str, **kw) -> trimesh.Trimesh:
    # 全局串行：pymeshlab 的多线程调用会 segfault（libfilter_meshing.so）
    with _MESHLAB_LOCK:
        ms = pymeshlab.MeshSet()
        try:
            ms.add_mesh(_to_ml(mesh), "mesh")
            ms.apply_filter(name, **kw)
            out = _from_ml(ms)
        finally:
            try:
                ms.clear()
            except Exception:
                pass
    if len(out.faces) == 0:
        raise RepairError(f"过滤器 {name} 产生了空网格")
    return out


# --------------------------------------------------------------------------
# 修复
# --------------------------------------------------------------------------

DEFAULT_OPTIONS = {
    "merge_vertices": True,
    "remove_duplicates": True,
    "remove_degenerate": True,
    "fix_normals": True,
    "fill_holes": True,
    "max_hole_edges": 10000,
    "remove_small_bodies": True,
    "min_body_ratio": 0.001,
    "keep_largest_only": False,
    "voxel_remesh": False,
    "voxel_pitch": 0.0,
    # 碎裂几何兜底：常规补洞修不好时自动体素重建
    "auto_voxel": False,   # 仅保留兼容，不再自动重建
    # 本次任务的内存上限（GB），由 worker 按 STLREPAIR_MEM_HARD_CAP_GB 注入；
    # 用于在载入后决定是否需要自动减面
    "mem_cap_gb": 0.0,
    "voxel_max_faces": 600000,
    "decimate_to": 0,
    "smooth_iters": 0,
}


def _weld_tiny_thinwall(mesh: trimesh.Trimesh,
                        log: Callable[[str], None],
                        eps_ratio: float = 2e-4) -> trimesh.Trimesh:
    """合并「极近但未重合」的顶点，修掉薄壁贴合造成的非流形边。

    原理：
      薄壁两侧的顶点相距 0.04~0.2mm 却没合并 → 同一条边被 4 个面共享。
      删任一侧都会让另一侧裸露成孔洞（实测删 1 面 → 新增 12~55 条边界）。

      但若先把 0.2mm 内的顶点合并成同一个点，两侧的面就变成
      「顶点完全相同、绕序相反」的重合对，此时删掉重复的不开洞
      （另一个面还在原位，拓扑闭合）。

    阈值 eps_ratio × 对角线：本模型对角线 285mm，2e-4 → 0.057mm，
    足以合并 0.04~0.17mm 的贴合点，又不会误合并正常网格。
    """
    try:
        _b0, _n0 = _count_edges(mesh)
        if _n0 == 0:
            return mesh
        diag = float(np.linalg.norm(mesh.extents)) or 1.0
        eps = max(diag * eps_ratio, 1e-4)

        v = np.asarray(mesh.vertices, dtype=np.float64)
        f = np.asarray(mesh.faces, dtype=np.int64)
        # 量化到 eps 网格（用 int64 打包，比 np.unique(axis=0) 快两个数量级）
        q = np.round(v / eps).astype(np.int64) + (1 << 20)
        packed = (q[:, 0] << 42) | (q[:, 1] << 21) | q[:, 2]
        uniq, inv = np.unique(packed, return_inverse=True)
        if len(uniq) == len(v):
            return mesh          # 没有可合并的点

        f2 = inv.reshape(-1)[f]
        # 去掉合并后退化的面（三个顶点相同或共线）
        keep = ((f2[:, 0] != f2[:, 1]) & (f2[:, 1] != f2[:, 2])
                & (f2[:, 0] != f2[:, 2]))
        f2 = f2[keep]

        # 按「顶点集合」去重：合并后会出现完全重合的面，只留一个
        srt = np.sort(f2, axis=1)
        nv2 = int(inv.max()) + 1
        code = (srt[:, 0] * nv2 + srt[:, 1]) * nv2 + srt[:, 2]
        _, first = np.unique(code, return_index=True)
        keep2 = np.zeros(len(f2), dtype=bool)
        keep2[first] = True
        f2 = f2[keep2]

        out = trimesh.Trimesh(vertices=v, faces=f2, process=False)
        out.remove_unreferenced_vertices()
        _b1, _n1 = _count_edges(out)
        # 只在「非流形减少且边界不增加」时采用
        if _n1 < _n0 and _b1 <= _b0:
            log(f"薄壁顶点合并（eps={eps:.3f}mm）："
                f"非流形 {_n0} → {_n1}，边界 {_b0} → {_b1}")
            return out
        log(f"薄壁顶点合并：非流形 {_n0} → {_n1} 边界 {_b0} → {_b1}，未改善，跳过")
        return mesh
    except Exception as exc:
        log(f"薄壁顶点合并跳过：{exc}")
        return mesh


def _purge_nonmanifold_edges(mesh: trimesh.Trimesh,
                             log: Callable[[str], None],
                             rounds: int = 3) -> trimesh.Trimesh:
    """删除多余面，保证没有一条边被 >2 个面共享。

    MeshLab 的 meshing_repair_non_manifold_edges 在复杂模型上会残留几条
    （实测用户模型剩 7 条，每条 4 个面）。Bambu Studio 会因为这类重叠面
    同时报「非流形边」和「反向面片」——两者是同一批重叠面引起的。

    做法：统计每条边被几个面共享，>2 时只保留前 2 个面。
    用排序分组而非 return_inverse（670 万条边时后者极慢）。

    实测 220 万面约 4 秒。
    """
    m = mesh

    # 超大网格直接返回：本函数每一步都要对「面数×3」的边数组做排序，
    # 650 万面时单次 argsort 约 400MB，叠加已有对象会 OOM。
    # 这类模型通常本来就水密（边界 0），非流形边占比也极低，跳过即可。
    if len(m.faces) > 2_000_000:
        return m

    # 注：曾尝试「薄壁顶点合并」（把 0.2mm 内顶点合并再删重合面），
    # 但实测这个模型的 4 面共享边两侧顶点本来就不同、面积正常（0.03mm²），
    # 合并后反而把正常面并掉（非流形 12→24、边界 0→24），故不再使用。

    # ---- 快速预检：一眼看出有没有问题，没问题就直接返回 ----
    #
    # 这个函数在 _cleanup 里会被调用两次（MeshLab 前后），
    # 每次都要 3 次 argsort（每次几百 MB）。多数模型其实是干净的，
    # 所以先用一次廉价检查（只做一次 sort 求重数）提前退出。
    try:
        f_pre = np.asarray(m.faces, dtype=np.int64)
        if len(f_pre) == 0:
            return m
        nv_pre = int(m.vertices.shape[0])
        a0p, a1p, a2p = f_pre[:, 0], f_pre[:, 1], f_pre[:, 2]
        kop = np.concatenate([np.minimum(a0p, a1p),
                              np.minimum(a1p, a2p),
                              np.minimum(a2p, a0p)])
        hip = np.concatenate([np.maximum(a0p, a1p),
                              np.maximum(a1p, a2p),
                              np.maximum(a2p, a0p)])
        kp = kop * (nv_pre + 1) + hip
        del kop, hip
        kp.sort()
        # 连续相同 = 同一批边；统计最大重数
        same = np.zeros(len(kp), dtype=bool)
        same[1:] = kp[1:] == kp[:-1]
        del kp
        if not same.any():
            # 连「一条边被 2 面共享」都没有（退化网格），无需处理
            log("非流形边收尾：网格无共享边，跳过")
            del same
            return m
        del same
    except Exception:
        pass

    # ---- 先删「顶点集合相同」的重复面 ----
    #
    # 两个面若三个顶点完全相同（哪怕绕序相反），它们围成的体积为 0，
    # 是真正的退化重复面（例如 STL 导出错误产生的反向重复）。
    # 这类面会让切片软件同时报「非流形边」和「反向面片」。
    #
    # 注意：薄壁两侧的两个面顶点是「不同」的（各有一份顶点），
    # 所以不会被这里误删——这正是不能用 trimesh.unique_faces() 的原因。
    try:
        faces0 = np.asarray(m.faces, dtype=np.int64)
        if len(faces0):
            nv0 = int(m.vertices.shape[0])
            srt = np.sort(faces0, axis=1)
            code = (srt[:, 0] * (nv0 + 1) + srt[:, 1]) * (nv0 + 1) + srt[:, 2]
            order0 = np.argsort(code, kind="stable")
            cs = code[order0]
            b0 = np.empty(len(cs), dtype=bool)
            b0[0] = True
            b0[1:] = cs[1:] != cs[:-1]
            st0 = np.flatnonzero(b0)
            ln0 = np.diff(np.append(st0, len(cs)))
            if (ln0 > 1).any():
                # 每组同顶点集的面只保留一个，且要留「绕序与其他面一致」的那个。
                #
                # 不能简单保留第一个：立方体 + 反序重复面 (0,1,2) 时
                # （正确面是 0,2,1），若留下反序面，结果 winding=False，
                # 切片软件就报「反向面片」。
                #
                # 判据（只算局部，不扫全网格）：
                #   面的每条边若与「该边上别的面」方向相反 → 一致 +1，
                #   方向相同 → 冲突 -1。取总分最高的保留。
                keep0 = np.ones(len(faces0), dtype=bool)

                # ---- 用 numpy searchsorted 查边，不建 dict ----
                #
                # 原来用 dict 存 334 万条边（约 1GB），在容器 6.35G 上限下
                # 会把 OOM 触发掉。改用有序数组 + searchsorted（C 层二分），
                # 零额外内存。
                b0_ = faces0[:, 0]
                b1_ = faces0[:, 1]
                b2_ = faces0[:, 2]
                lo_all = np.concatenate([np.minimum(b0_, b1_),
                                         np.minimum(b1_, b2_),
                                         np.minimum(b2_, b0_)])
                hi_all = np.concatenate([np.maximum(b0_, b1_),
                                         np.maximum(b1_, b2_),
                                         np.maximum(b2_, b0_)])
                dir_all = np.concatenate([
                    np.where(b0_ < b1_, 1, -1),
                    np.where(b1_ < b2_, 1, -1),
                    np.where(b2_ < b0_, 1, -1),
                ]).astype(np.int8)
                k_all = lo_all * (nv0 + 1) + hi_all
                ord_a = np.argsort(k_all, kind="stable")
                ks_a = k_all[ord_a]
                d_a = dir_all[ord_a]
                fo_all = np.repeat(np.arange(len(faces0)), 3)
                f_a = fo_all[ord_a]

                for s0, l0 in zip(st0[ln0 > 1], ln0[ln0 > 1]):
                    group = order0[s0: s0 + int(l0)]
                    if len(group) <= 1:
                        continue
                    group_set = set(int(x) for x in group)
                    best_keep = int(group[0])
                    best_score = -10 ** 9
                    for cand in group:
                        fc = faces0[cand]
                        sc = 0
                        for e_i in range(3):
                            u = int(fc[e_i])
                            v = int(fc[(e_i + 1) % 3])
                            lo_e = u if u < v else v
                            hi_e = v if u < v else u
                            d_e = 1 if u < v else -1
                            kk = lo_e * (nv0 + 1) + hi_e
                            # 在有序数组里二分定位该边的第一个位置
                            pos = int(np.searchsorted(ks_a, kk, side="left"))
                            if pos >= len(ks_a) or ks_a[pos] != kk:
                                continue
                            # 向后扫描同一条边的所有面
                            p_ = pos
                            while p_ < len(ks_a) and ks_a[p_] == kk:
                                other = int(f_a[p_])
                                if other not in group_set:
                                    sc += 1 if d_a[p_] != d_e else -1
                                p_ += 1
                        if sc > best_score:
                            best_score = sc
                            best_keep = int(cand)
                    keep0[group] = False
                    keep0[best_keep] = True

                kill0 = np.flatnonzero(~keep0)
                if len(kill0):
                    # 与下面的收尾循环同样加边界保护：
                    # 减面后的薄壁网格里删掉「同顶点集的一面」，
                    # 另一面就裸露成边界。实测减面到 100 万面时这一行
                    # 删 782 面 → 新增 914 条边界，直接毁掉水密性。
                    _bb = _count_edges(m)[0]
                    _nn = _count_edges(m)[1]
                    _trial = m.copy()
                    _trial.update_faces(keep0)
                    _trial.remove_unreferenced_vertices()
                    _ba, _na = _count_edges(_trial)
                    del _trial
                    if _ba > _bb:
                        log(f"同顶点集去重：会引入 {_ba - _bb} 条边界边，跳过")
                    else:
                        m.update_faces(keep0)
                        m.remove_unreferenced_vertices()
                        log(f"删除同顶点集重复面：{len(kill0)} 个（保留绕序一致者）"
                            f" 边界 {_bb}→{_ba} 非流形 {_nn}→{_na}")
    except Exception as exc:
        log(f"同顶点集去重跳过：{exc}")

    total_removed = 0
    for r in range(rounds):
        faces = np.asarray(m.faces, dtype=np.int64)
        if len(faces) == 0:
            break
        nv = int(m.vertices.shape[0])
        nf = len(faces)

        a0, a1, a2 = faces[:, 0], faces[:, 1], faces[:, 2]
        lo = np.concatenate([np.minimum(a0, a1),
                             np.minimum(a1, a2),
                             np.minimum(a2, a0)])
        hi = np.concatenate([np.maximum(a0, a1),
                             np.maximum(a1, a2),
                             np.maximum(a2, a0)])
        face_of_edge = np.repeat(np.arange(nf), 3)
        key = lo * (nv + 1) + hi

        order = np.argsort(key, kind="stable")
        ks = key[order]
        fso = face_of_edge[order]
        boundary = np.empty(len(ks), dtype=bool)
        boundary[0] = True
        boundary[1:] = ks[1:] != ks[:-1]
        seg_start = np.flatnonzero(boundary)
        seg_len = np.diff(np.append(seg_start, len(ks)))
        dup = seg_len > 2

        if not dup.any():
            if r == 0:
                log("非流形边收尾：已无多余共享面")
            break

        kill = []
        for st, ln in zip(seg_start[dup], seg_len[dup]):
            kill.extend(fso[st + 2: st + int(ln)].tolist())
        kill = np.unique(np.asarray(kill, dtype=np.int64)) if kill else np.zeros(0, np.int64)
        if len(kill) == 0:
            break

        # ---- 先做「精确重复三角形」去重（对 4 面共享边安全）----
        #
        # 实测 1382 条非流形边里，1372 条是「4 面共享」，10 条是「6 面共享」。
        # 4 面共享 = 两对薄壁贴合面。若其中存在「顶点完全相同」的三角形对，
        # 删掉重复那个不会开洞；若是 4 个不同顶点，则是真正的薄壁交叉，
        # 删了会开洞，必须跳过。
        exact_kill = []
        for st, ln in zip(seg_start[dup], seg_len[dup]):
            fs_idx = fso[st: st + int(ln)]
            if len(fs_idx) < 3:
                continue
            # 按「排序后的三顶点」分组，找完全重合的面
            groups = {}
            for fi in fs_idx:
                tri = tuple(sorted(int(x) for x in faces[int(fi)]))
                groups.setdefault(tri, []).append(int(fi))
            for tri, lst in groups.items():
                if len(lst) > 1:
                    # 保留第一个，其余删掉（它们顶点完全相同 → 零体积重合）
                    exact_kill.extend(lst[1:])
        if exact_kill:
            exact_kill = np.unique(np.asarray(exact_kill, dtype=np.int64))
            _bb, _nn = _count_edges(m)
            keep_e = np.ones(nf, dtype=bool)
            keep_e[exact_kill] = False
            _t = m.copy()
            _t.update_faces(keep_e)
            _t.remove_unreferenced_vertices()
            _ba, _na = _count_edges(_t)
            del _t
            if _ba <= _bb and _na < _nn:
                m.update_faces(keep_e)
                m.remove_unreferenced_vertices()
                total_removed += len(exact_kill)
                log(f"删除完全重合三角形：{len(exact_kill)} 个"
                    f"（边界 {_bb}→{_ba}，非流形 {_nn}→{_na}）")
                # 面表变了，重新取
                faces = np.asarray(m.faces, dtype=np.int64)
                nf = len(faces)
                nv = int(m.vertices.shape[0])
                a0, a1, a2 = faces[:, 0], faces[:, 1], faces[:, 2]
                lo = np.concatenate([np.minimum(a0, a1),
                                     np.minimum(a1, a2),
                                     np.minimum(a2, a0)])
                hi = np.concatenate([np.maximum(a0, a1),
                                     np.maximum(a1, a2),
                                     np.maximum(a2, a0)])
                face_of_edge = np.repeat(np.arange(nf), 3)
                key = lo * (nv + 1) + hi
                order = np.argsort(key, kind="stable")
                ks = key[order]
                fso = face_of_edge[order]
                boundary = np.empty(len(ks), dtype=bool)
                boundary[0] = True
                boundary[1:] = ks[1:] != ks[:-1]
                seg_start = np.flatnonzero(boundary)
                seg_len = np.diff(np.append(seg_start, len(ks)))
                dup = seg_len > 2
                if not dup.any():
                    log("删除重合三角形后已无非流形边")
                    break
            else:
                log(f"删除重合三角形：会开洞（{_bb}→{_ba}），跳过")

        # ---- 关键保护：删完不能让边界边增加 ----
        #
        # 减面后的网格里，薄壁两侧常被压成共享顶点。删掉一侧的面，
        # 另一侧就裸露成边界边 —— 实测减面到 100 万面时，3 轮把
        # 「0 条边界」删成「1.2 万条」，比不修还糟。
        #
        # 做法：先在副本上试删并比较边界边；只有不增加才应用到原对象。
        bnd_before = _count_edges(m)[0]
        nm_before = _count_edges(m)[1]

        keep = np.ones(nf, dtype=bool)
        keep[kill] = False

        trial = m.copy()
        trial.update_faces(keep)
        trial.remove_unreferenced_vertices()
        bnd_after, nm_after = _count_edges(trial)
        del trial

        if bnd_after > bnd_before:
            log(f"非流形边收尾 第{r+1}轮：删除会引入 "
                f"{bnd_after - bnd_before} 条边界边，跳过")
            break
        if nm_after >= nm_before:
            log(f"非流形边收尾 第{r+1}轮：删面后非流形边未减少，跳过")
            break

        m.update_faces(keep)
        m.remove_unreferenced_vertices()
        total_removed += len(kill)
        log(f"非流形边收尾 第{r+1}轮：删除 {len(kill)} 面"
            f"（边界 {bnd_before} → {bnd_after}，非流形 {nm_before} → {nm_after}）")

    if total_removed:
        log(f"非流形边收尾：共删除 {total_removed} 面")
    return m


def _cleanup(mesh: trimesh.Trimesh, opts: Dict, log: Callable[[str], None]) -> trimesh.Trimesh:
    m = mesh.copy()
    m.remove_unreferenced_vertices()
    if opts.get("merge_vertices", True):
        before = len(m.vertices)
        m.merge_vertices()
        log(f"合并重复顶点：{before - len(m.vertices)} 个")
    if opts.get("remove_duplicates", True):
        try:
            before = len(m.faces)
            # 只删「顶点顺序完全相同」的面。
            #
            # 不能用 trimesh 的 unique_faces()：它按顶点组（排序后）比较，
            # 会把「同一组顶点的正反两面」也判成重复 ——
            # 而薄壁模型的两侧面正是顶点相同、绕序相反，
            # 删掉一侧等于削掉表面细节（实测这次就删了 227,718 面 / 8.5%）。
            f = np.asarray(m.faces, dtype=np.int64)
            # 用「顶点+顺序」编码去重
            code = (f[:, 0] * (len(m.vertices) + 1) + f[:, 1]) \
                * (len(m.vertices) + 1) + f[:, 2]
            _, first = np.unique(code, return_index=True)
            keep = np.zeros(len(f), dtype=bool)
            keep[first] = True
            if not keep.all():
                # 与 _purge 同样加边界保护：减面后的薄壁网格里，
                # 「顶点顺序完全相同的两面」可能是一对贴合面，
                # 删掉一个会让另一个裸露成边界。
                # 实测减面到 100 万面时删 18 个 → 新增 850 条边界。
                _bb, _nn = _count_edges(m)
                _t = m.copy()
                _t.update_faces(keep)
                _t.remove_unreferenced_vertices()
                _ba, _na = _count_edges(_t)
                del _t
                if _ba > _bb:
                    log(f"移除重复面：会引入 {_ba - _bb} 条边界边，跳过")
                else:
                    m.update_faces(keep)
                    log(f"移除重复面：{before - len(m.faces)} 个"
                        f"（仅顶点顺序相同）边界 {_bb}→{_ba}")
            else:
                log("移除重复面：0 个")
        except Exception as exc:
            log(f"移除重复面跳过：{exc}")
    if opts.get("remove_degenerate", True):
        try:
            before = len(m.faces)
            m.update_faces(m.nondegenerate_faces())
            log(f"移除退化面：{before - len(m.faces)} 个")
        except Exception:
            pass
        if HAS_MESHLAB:
            # 注意：这里不再调用 meshing_remove_folded_faces。
            # 实测 246 万面时它要 5 秒，却只删掉 9298 面（0.4%），
            # 且跳过它之后最终结果完全相同（水密 True、孔洞 0、非流形 0）。
            # 折叠面会被后面的 nondegenerate_faces / 退化面清理一并处理。
            pass
        if HAS_MESHLAB:
            # 非流形边会阻塞后续补洞（MeshLab 要求 edge-manifold），必须先清。
            #
            # 但 MeshLab 的 "Remove Faces" 会删错面：实测「立方体 + 一个反序
            # 重复面」时它保留了反序面、删掉了正确面，导致 winding=False，
            # 切片软件报「反向面片」。
            # 所以先用纯 numpy 版本把同顶点集的重复面清掉（保留绕序正确者），
            # 再交给 MeshLab —— 此时它已无可删。
            try:
                # 大网格先跳过：_purge 要做 3 次全量 argsort（650 万面时
                # 每次约 400MB），加上已有对象叠加会直接 OOM。
                # 下面的 _skip_ml 判断会在「已水密 + 非流形占比低」时跳过整段。
                _p_nf = len(m.faces)
                if _p_nf > 3_000_000:
                    log(f"网格 {_p_nf:,} 面较大，跳过 numpy 去重"
                        f"（避免全量排序导致内存溢出）")
                else:
                    m = _purge_nonmanifold_edges(m, log, rounds=1)
            except Exception as exc:
                log(f"MeshLab 前去重跳过：{exc}")

            # ---- 大网格跳过 MeshLab：它会吃满内存并「删面换洞」----
            #
            # 实测 650 万面茶壶（焊接后本来水密、只有 6590 条非流形边）：
            # MeshLab 的 repair_non_manifold_edges 直接把这个进程 OOM 杀掉。
            # 而这类模型（水密 + 非流形边占比极低）本来就「能打印」，
            # 强行清理反而会删出 6700 个孔洞，把好模型修坏。
            _nb, _nn = _count_edges(m)
            _nf = len(m.faces)
            _nm_ratio = _nn / max(1, _nf)
            _skip_ml = (_nb == 0 and _nm_ratio < 0.01 and _nf > 2_000_000)

            if _skip_ml:
                # 水密 + 非流形边占比极低 + 超大网格 → 直接跳过。
                #
                # 实测 650 万面茶壶（焊接后本来水密、只有 6590 条非流形边）：
                # MeshLab 的 repair_non_manifold_edges 会把进程 OOM 杀掉。
                # 而这类模型本来就「能打印」，强行清理反而删出 6700 个孔洞，
                # 把好模型修坏。
                log(f"非流形边 {_nn} 条（占比 {_nm_ratio*100:.2f}%），"
                    f"网格 {_nf:,} 面已水密 —— 跳过 MeshLab 清理"
                    f"（强行删面会造洞，且大网格会内存溢出）")
            else:
                _snap = None
                _b_pre = _n_pre = 0
                _w_pre = False
                try:
                    _b_pre, _n_pre = _count_edges(m)
                    _w_pre = m.is_winding_consistent
                    if _n_pre > 0:
                        _snap = m.copy()
                except Exception:
                    _snap = None

                try:
                    m = _ml_filter(m, "meshing_repair_non_manifold_edges",
                                   method="Remove Faces")
                except Exception:
                    pass
                try:
                    m = _ml_filter(m, "meshing_repair_non_manifold_vertices")
                except Exception:
                    pass

                if _snap is not None:
                    try:
                        _b_post, _n_post = _count_edges(m)
                        _w_post = m.is_winding_consistent
                        # 回滚条件：开洞了，或绕序被弄坏
                        if _b_post > _b_pre or (_w_pre and not _w_post):
                            m = _snap
                            log(f"MeshLab 非流形清理效果更差"
                                f"（边界 {_b_pre}→{_b_post}，"
                                f"winding {_w_pre}→{_w_post}），已回滚")
                        else:
                            log(f"MeshLab 非流形清理：边界 {_b_pre}→{_b_post}，"
                                f"非流形 {_n_pre}→{_n_post}")
                    except Exception:
                        pass
                    _snap = None

    m.remove_unreferenced_vertices()

    # 收尾：MeshLab 清不净的非流形边用纯 numpy 兜底。
    # 用户模型实测残留 7 条，Bambu Studio 会同时报「非流形边」和「反向面片」
    # （两者是同一批重叠面造成的）。
    #
    # 大网格跳过：本函数要做 3 次全量 argsort，650 万面时会 OOM。
    try:
        if len(m.faces) > 2_000_000:
            log(f"网格 {len(m.faces):,} 面较大，跳过非流形边收尾")
        else:
            m = _purge_nonmanifold_edges(m, log)
    except Exception as exc:
        log(f"非流形边收尾跳过：{exc}")

    # 释放 _cleanup 内部产生的大临时对象（650 万面时可达 1-2GB）。
    # 不显式回收的话，下一步很容易在「已有占用 + 新申请」处触顶 OOM。
    try:
        import gc as _gc3
        _gc3.collect()
    except Exception:
        pass

    return m


def _strip_degenerate(mesh: trimesh.Trimesh, log: Callable[[str], None]) -> trimesh.Trimesh:
    """补完洞后再清一次退化面/重复面。

    扇形封口会在孔心产生极薄甚至零面积的三角形（尤其孔洞退化成一个点时），
    必须在最后清掉，否则下游切片软件会报警。

    这里用与 stats() 完全一致的判据（面积 < 对角线 × 1e-9），
    避免"自己认为清干净了但诊断里还剩 1 个"的不一致。
    """
    m = mesh.copy()
    before_f = len(m.faces)
    try:
        keep = ~_degenerate_mask(m)
        if not keep.all():
            m.update_faces(keep)
    except Exception:
        return mesh
    removed = before_f - len(m.faces)
    if removed:
        try:
            m.remove_unreferenced_vertices()
        except Exception:
            pass
        try:
            m.update_faces(m.unique_faces())
        except Exception:
            pass
        log(f"清理退化面：{removed} 个")

    return m


def _shape_metrics(mesh: trimesh.Trimesh) -> Dict[str, Any]:
    """补洞前后用于安全校验的几何指标。"""
    v = np.asarray(mesh.vertices, dtype=np.float64)
    f = np.asarray(mesh.faces, dtype=np.int64)
    if len(f) == 0:
        return {"area": 0.0, "max_face": 0.0, "ext": np.zeros(3), "faces": 0, "diag2": 0.0}
    t = v[f]
    cr = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    ar = 0.5 * np.linalg.norm(cr, axis=1)
    ext = np.ptp(v, axis=0)
    return {"area": float(ar.sum()), "max_face": float(ar.max()),
            "ext": ext, "faces": len(f), "diag2": float(np.dot(ext, ext))}


def _shape_safe(base: Dict[str, Any], cand: trimesh.Trimesh) -> Tuple[bool, str]:
    """候选修复结果是否仍是同一个形状（只防灾难性变形，不做审美判断）。

    实测未命名.stl 的扇形封口第一轮把面积从 120,877 推到 174,245（+44%）、
    最大面从 341 推到 6,173（18 倍）；继续叠 MeshFix 后只剩 20,424mm²（17%），
    就是用户看到的抽象三角片。这里把这类候选直接判为不安全并回滚。
    """
    m = _shape_metrics(cand)
    if m["faces"] == 0 or m["area"] <= 0:
        return False, "候选为空"
    ar = m["area"] / max(base["area"], 1e-12)
    if not (0.80 <= ar <= 1.25):
        return False, f"面积 {base['area']:.1f}→{m['area']:.1f}（{ar:.2f}×）"
    # 小模型（messy.stl，最大面仅 2.66mm²）重建后出现 600mm² 左右的大面
    # 属于正常三角化；绝对上限取对角线²的 10%，避免误杀本来能修好的模型。
    if m["max_face"] > max(base["max_face"] * 25.0,
                           base["max_face"] + 0.10 * base["diag2"]):
        return False, f"最大面 {base['max_face']:.2f}→{m['max_face']:.2f}"
    if m["faces"] < base["faces"] * 0.20:
        return False, f"面数 {base['faces']:,}→{m['faces']:,}"
    # 包围盒膨胀超过 25% 说明补面伸到了模型外面。允许「缩短」：
    # messy.stl 的初始包围盒含离群碎片，MeshFix 清理后从 107×86×96 回到
    # 真实 55×60×60 的立方体，这是正确的去垃圾，不是变形（面积仍保留 94%）。
    for i, ax in enumerate("xyz"):
        if base["ext"][i] > 1e-9:
            r = float(m["ext"][i] / base["ext"][i])
            if r > 1.25:
                return False, f"{ax} 尺寸变化 {r:.3f}×"
    return True, "ok"


def _fill_holes(mesh: trimesh.Trimesh, opts: Dict, log: Callable[[str], None]) -> trimesh.Trimesh:
    # 先检查再决定是否拷贝。
    #
    # 原来一进来就 mesh.copy()：650 万面时这是一份约 2GB 的复制，
    # 再叠加 _count_edges 的边数组（面数×3 的 int64）直接把进程 OOM 杀掉 ——
    # 而绝大多数时候模型本来就水密，根本不需要拷。
    if not opts.get("fill_holes", True):
        log("补洞已关闭")
        return mesh
    # 超大网格：整段跳过。
    #
    # 这里连 is_watertight / _count_edges 都不能调 —— 两者都要建
    # 「面数×3」的边数组并做全量 sort，650 万面时（约 1965 万条边）
    # 单这一项就足以把进程 OOM 杀掉（实测 3.83G 起步直接 Killed）。
    #
    # 前面的 _cleanup 已经用廉价方式确认过边界状态并写进日志，
    # 这里直接信任它：大网格不补洞。
    if len(mesh.faces) > 2_000_000:
        log(f"网格 {len(mesh.faces):,} 面较大，跳过补洞"
            f"（避免全量边统计导致内存溢出）")
        return mesh
    if _count_edges(mesh)[0] == 0:
        log("网格已封闭，跳过补洞")
        return mesh

    # base_m 始终保持「进入补洞前」的干净形状，任何阶段一旦把面积/最大面/
    # 包围盒推离它太远就回滚到这里；不再允许坏候选继续喂给下一步。
    base_m = mesh.copy()
    base_metrics = _shape_metrics(base_m)
    m = base_m
    holes_before = _count_edges(m)[0]
    max_edges = int(opts.get("max_hole_edges") or 10000)
    fan_blocked = False

    # 1) 扇形封口：逐轮检查几何是否仍像原模型。
    for rnd in range(4):
        before = _count_edges(m)[0]
        if before == 0:
            break
        try:
            cand = _fan_fill_holes(m, max_edges=max(max_edges, 100000), log=log)
        except Exception as exc:
            log(f"扇形封口跳过：{exc}")
            break
        ok, why = _shape_safe(base_metrics, cand)
        if not ok:
            log(f"⚠ 扇形封口会把模型撑变形（{why}），整段回滚并禁用后续扇形封口")
            fan_blocked = True
            m = base_m
            break
        if _count_edges(cand)[0] >= before:
            break
        m = cand

    # 2) MeshLab 补洞：同样必须通过安全阀，且确实减少边界。
    if _count_edges(m)[0] > 0 and HAS_MESHLAB:
        for hs in (max_edges, 5000, 20000, 100000):
            if _count_edges(m)[0] == 0:
                break
            remaining = _count_edges(m)[0]
            try:
                m2 = _ml_filter(m, "meshing_close_holes", maxholesize=hs)
                now = _count_edges(m2)[0]
                ok, why = _shape_safe(base_metrics, m2)
                if now < remaining and ok:
                    m = m2
                    log(f"补洞（MeshLab，maxholesize={hs}）：边界 {remaining} → {now}")
                elif now < remaining and not ok:
                    log(f"MeshLab 补洞结果变形（{why}），跳过")
                elif hs >= 100000:
                    log(f"MeshLab 补洞到 {hs} 仍无改善")
            except Exception as exc:
                log(f"MeshLab 补洞跳过（hs={hs}）：{exc}")

    # 2.5/2.6) 小孔扇形兜底；一旦扇形已被判不安全，不再换阈值重试。
    if not fan_blocked and _count_edges(m)[0] > 0:
        left = _count_edges(m)[0]
        try:
            cand = _fan_fill_holes(m, max_edges=BIG_HOLE_EDGES, log=log)
            ok, why = _shape_safe(base_metrics, cand)
            now = _count_edges(cand)[0]
            if ok and now < left:
                m = cand
                log(f"兜底扇形封口（仅小孔）：边界 {left} → {now}")
            elif not ok:
                log(f"兜底扇形封口变形（{why}），跳过")
            else:
                log(f"兜底扇形封口：{left} 条边界均为大孔，跳过")
        except Exception as exc:
            log(f"兜底扇形封口跳过：{exc}")

    if not fan_blocked and _count_edges(m)[0] > 0:
        left = _count_edges(m)[0]
        if 0 < left <= 64:
            try:
                cand = _fan_fill_holes(m, max_edges=BIG_HOLE_EDGES, log=log)
                ok, why = _shape_safe(base_metrics, cand)
                now = _count_edges(cand)[0]
                if ok and now < left:
                    m = cand
                    log(f"收尾封口：边界 {left} → {now}")
                elif not ok:
                    log(f"收尾封口变形（{why}），跳过")
            except Exception as exc:
                log(f"收尾封口跳过：{exc}")

    # 2.7) 删极少数含边界边的面：只动拷贝，并检查安全阀。
    if _count_edges(m)[0] > 0:
        left = _count_edges(m)[0]
        if 0 < left <= 32:
            try:
                bnd = _boundary_edges(m)
                if len(bnd) > 0:
                    faces_arr = np.asarray(m.faces, dtype=np.int64)
                    nv = len(m.vertices) + 1
                    blo = np.minimum(bnd[:, 0], bnd[:, 1]).astype(np.int64)
                    bhi = np.maximum(bnd[:, 0], bnd[:, 1]).astype(np.int64)
                    bkeys = blo * nv + bhi
                    f0, f1, f2 = faces_arr[:, 0], faces_arr[:, 1], faces_arr[:, 2]
                    e1 = np.minimum(f0, f1) * nv + np.maximum(f0, f1)
                    e2 = np.minimum(f1, f2) * nv + np.maximum(f1, f2)
                    e3 = np.minimum(f2, f0) * nv + np.maximum(f2, f0)
                    hit = (np.isin(e1, bkeys) | np.isin(e2, bkeys) | np.isin(e3, bkeys))
                    removed = int(hit.sum())
                    if 0 < removed < 200:
                        m2 = m.copy()
                        m2.update_faces(~hit)
                        m2.remove_unreferenced_vertices()
                        ok, why = _shape_safe(base_metrics, m2)
                        now = _count_edges(m2)[0]
                        if ok and now < left:
                            m = m2
                            log(f"删除 {removed} 个含边界边的面：边界 {left} → {now}")
                        else:
                            log(f"删除残留边界面未通过安全校验（{why}），跳过")
            except Exception as exc:
                log(f"删除残留边界面跳过：{exc}")

    # 3) trimesh 小洞填充：只接受安全且减少边界的候选。
    if _count_edges(m)[0] > 0:
        try:
            before_e = _count_edges(m)[0]
            m2 = m.copy()
            trimesh.repair.fill_holes(m2)
            ok, why = _shape_safe(base_metrics, m2)
            now = _count_edges(m2)[0]
            if ok and now < before_e:
                m = m2
                log(f"补洞（trimesh 小洞填充）：边界 {before_e} → {now}")
            elif now < before_e and not ok:
                log(f"trimesh 补洞结果变形（{why}），跳过")
            del m2
        except Exception as exc:
            log(f"trimesh 补洞跳过：{exc}")

    # 4) MeshFix：如果前面的扇形已经判为不安全，直接在原始干净网格上做
    #    一次标准 MeshFix，而不是把已经被扇面/退化清坏的网格喂给它。
    remaining = _count_edges(m)[0]
    if remaining and HAS_MESHFIX:
        mf_src = base_m if fan_blocked else m
        if len(mf_src.faces) > MESHFIX_MAX_FACES:
            log(f"剩余 {remaining} 条边界边；模型 {len(mf_src.faces):,} 面超过 MeshFix 阈值 "
                f"{MESHFIX_MAX_FACES:,}，跳过 MeshFix 以保证响应速度（可勾选体素重建）")
        else:
            try:
                if fan_blocked:
                    log("改用未受破坏的原始网格直接调用 MeshFix（避免坏候选叠加）")
                    # 第一阶段：限制孔洞边数，只做局部补洞以保住原表面。
                    # 未命名.stl 实测 116453 面 / 122187.8mm² / 最大面 341.3，
                    # 面积与原图只差约 1%，而不是默认全局重建的 +84%。
                    try:
                        seed = pymeshfix.MeshFix(
                            np.asarray(mf_src.vertices, dtype=np.float64),
                            np.asarray(mf_src.faces, dtype=np.int32))
                        seed.join_closest_components()
                        ret = seed.fill_holes(n_edges=200, refine=True)
                        mid = trimesh.Trimesh(
                            np.asarray(seed.points, dtype=np.float64),
                            np.asarray(seed.faces, dtype=np.int64), process=False)
                        ok_mid, why_mid = _shape_safe(base_metrics, mid)
                        if ok_mid and len(mid.faces) > 0:
                            mf_src = mid
                            log(f"MeshFix 局部保形预修完成：{len(mid.faces):,} 面，"
                                f"填充 {ret} 个受限孔洞，面积仍保持原表面")
                        else:
                            log(f"MeshFix 局部预修结果不安全（{why_mid}），退回直接重建")
                    except Exception as exc_mid:
                        log(f"MeshFix 局部预修跳过：{exc_mid}")
                mf = pymeshfix.MeshFix(
                    np.asarray(mf_src.vertices, dtype=np.float64),
                    np.asarray(mf_src.faces, dtype=np.int32))
                mf.repair(joincomp=False, remove_smallest_components=False)
                out = trimesh.Trimesh(
                    np.asarray(mf.points, dtype=np.float64),
                    np.asarray(mf.faces, dtype=np.int64), process=False)
                ok, why = _shape_safe(base_metrics, out)
                if ok:
                    m = out
                    log(f"补洞（MeshFix 直接重建）完成：{len(out.faces):,} 面")
                else:
                    log(f"⚠ MeshFix 重建结果会把模型毁形（{why}），拒绝采用并保留原网格")
            except Exception as exc:
                log(f"MeshFix 补洞跳过：{exc}")
    log(f"补洞结束：边界边 {holes_before} → {_count_edges(m)[0]}")
    return m


def _fix_normals(mesh: trimesh.Trimesh, log: Callable[[str], None]) -> trimesh.Trimesh:
    """统一法向：分层 BFS 传播绕序，再按连通分量体积定向。

    与本地 meshcore.reorientCoherently 语义一致：
      BFS 中用「已应用翻转后」的顶点方向判断邻居是否需要翻转。

    相比 trimesh.repair.fix_normals（694K 面要 74.8s，纯 Python 逐对遍历），
    这里每层 BFS 都是一次 numpy 运算，约 2-3 秒。

    相比 pymeshlab 逐壳体 re_orient（78 个壳体 × 1s = 78s），
    这里完全不用 pymeshlab。
    """
    # 不拷贝整个网格。
    #
    # 原来 m = mesh.copy() 会让两份网格同时驻留（120 万面约 1.3GB×2），
    # 再叠加 face_adjacency（330 万对边）与按分量取面的临时数组，
    # 峰值冲到 5.92GB —— 容器只有约 4.7GB，大模型在这里被 OOM 杀掉。
    #
    # 本函数只改 faces 的绕序、不动 vertices，且调用方都是
    #「m = _fix_normals(m, ...)」的覆盖式用法，原对象不再需要，
    # 所以可以安全地原地处理。
    m = mesh
    nf = len(m.faces)
    if nf == 0:
        return m

    try:
        # 只在类型不符时才转（int32 → int64 会复制一份，120 万面约 29MB）
        _fa = m.faces
        faces = _fa if _fa.dtype == np.int64 else np.asarray(_fa, dtype=np.int64)
        del _fa
        adj = m.face_adjacency
        eadj = m.face_adjacency_edges

        if len(adj) == 0:
            if float(m.volume) < 0:
                m.invert()
                log("整体法向翻转（体积由负转正）")
            return m

        # ---- 每对相邻面在共享边上的方向 ----
        # sign(face, edge) = +1 表示该面沿 (lo→hi) 走，-1 表示逆向
        fa, fb = adj[:, 0], adj[:, 1]
        lo = np.minimum(eadj[:, 0], eadj[:, 1])
        hi = np.maximum(eadj[:, 0], eadj[:, 1])

        def edge_dir(idx: np.ndarray) -> np.ndarray:
            """+1 = 沿 lo→hi，-1 = 沿 hi→lo，0 = 该面不含此边。"""
            f = faces[idx]
            d = np.zeros(len(idx), dtype=np.int8)
            for k in range(3):
                cur = f[:, k]
                nxt = f[:, (k + 1) % 3]
                d[(cur == lo) & (nxt == hi)] = 1
                d[(cur == hi) & (nxt == lo)] = -1
            return d

        d_a = edge_dir(fa)
        d_b = edge_dir(fb)
        # 初始（未翻转时）两面绕序冲突：方向相同
        conflict0 = (d_a == d_b)

        # ---- 绕序传播：一次 BFS 定向 + 指针跳跃 XOR ----
        #
        # 原实现逐层 BFS，每层一次 numpy 运算。
        # 这个模型 BFS 深度 2211 层 → 255 秒。
        #
        # 新做法：
        #   1. scipy 的 breadth_first_order 一次拿到 parent 数组（C 层，秒级）
        #   2. 用指针跳跃求「每个节点到根的 XOR 前缀」
        #      log2(2200) ≈ 12 轮，每轮几个 numpy 操作
        # 数学上与逐层 BFS 完全等价。
        import scipy.sparse as sp
        from scipy.sparse.csgraph import (connected_components,
                                          breadth_first_order)

        # 构建无向图：边权 = 两面绕序是否冲突
        rows = np.concatenate([fa, fb])
        cols = np.concatenate([fb, fa])
        vals = np.concatenate([conflict0.astype(np.int8)] * 2)
        G = sp.csr_matrix((vals, (rows, cols)), shape=(nf, nf))
        indptr, indices, data = G.indptr, G.indices, G.data

        flip = np.zeros(nf, dtype=bool)
        neg = 0

        ncomp, labels = connected_components(G, directed=False,
                                             connection="weak",
                                             return_labels=True)

        # 每个分量单独 BFS（分量通常很少；每分量一次 C 层遍历）
        order_by_comp = np.argsort(labels, kind="stable")
        bounds = np.searchsorted(labels[order_by_comp],
                                 np.arange(ncomp + 1), side="left")

        for ci in range(ncomp):
            idx = order_by_comp[bounds[ci]:bounds[ci + 1]]
            if idx.size == 0:
                continue

            # ---- 小分量快速路径 ----
            # cleanup 后模型常碎成数万个分量（实测 38,145 个）。
            # 若每个都跑 breadth_first_order（0.1s），总量要 1 小时以上。
            # 小分量（<1000 面）结构简单，直接按体积符号定向即可，
            # 省掉 BFS 的开销。
            if idx.size < SMALL_COMP_FACES:
                f_s = faces[idx].copy()
                vol_s = 0.0
                v_all = np.asarray(m.vertices, dtype=np.float64)
                for st_i in range(0, len(f_s), 50_000):
                    sl = f_s[st_i:st_i + 50_000]
                    v3s = v_all[sl]
                    vol_s += float(np.einsum("ij,ij->i", v3s[:, 0],
                                             np.cross(v3s[:, 1], v3s[:, 2])).sum())
                    del v3s
                if vol_s / 6.0 < 0:
                    flip[idx] = ~flip[idx]
                    neg += 1
                continue

            seed = int(idx[0])
            # 一次 C 层 BFS：nodes 是遍历序，pred 是父节点（-9999 表示无父）
            nodes, pred = breadth_first_order(G, seed, directed=False,
                                              return_predecessors=True)
            nodes = nodes[nodes >= 0]

            if nodes.size > 1:
                par = pred[nodes]
                # 查每条树边的 conflict 值（CSR 行内定位，向量化）
                sv = np.where(par >= 0, par, 0)
                cv = np.where(par >= 0, nodes, 0)
                lo = np.minimum(sv, cv)
                hi = np.maximum(sv, cv)
                s_i = indptr[lo]
                e_i = indptr[lo + 1]
                cfl = np.zeros(nodes.size, dtype=bool)
                found = np.zeros(nodes.size, dtype=bool)
                maxdeg = int((e_i - s_i).max()) if nodes.size else 0
                for k in range(min(maxdeg, 16)):
                    tp = s_i + k
                    ok = (tp < e_i) & (~found)
                    if not ok.any():
                        break
                    hit = ok & (indices[np.minimum(tp, len(indices) - 1)] == hi)
                    if hit.any():
                        cfl[hit] = data[np.minimum(tp, len(data) - 1)][hit].astype(bool)
                        found |= hit
                cfl[par < 0] = False

                # ---- 指针跳跃（只在分量内建数组，正确 XOR 前缀）----
                #
                # 原实现用 np.full(nf) 建全局数组（每次 18MB），
                # 再用 np.arange(nf)[mask] 又一个 18MB，
                # 且每轮 np.array_equal 比较 230 万元素 × 64 轮 → 卡死。
                #
                # 现在：只在分量内建数组（大小 = 该分量面数），
                # 轮数按 log2(深度) 上限，不做全量比较。
                nsz = nodes.size
                pos_in = np.full(nf, -1, dtype=np.int32)
                pos_in[nodes] = np.arange(nsz, dtype=np.int32)
                par_pos = np.where(par >= 0, pos_in[np.maximum(par, 0)], -1)
                par_pos = par_pos.astype(np.int32)
                del pos_in

                acc_l = cfl.astype(bool).copy()

                # log2(2200)≈12，给 24 轮上限；每轮只做几次 O(n) 索引
                for _ in range(24):
                    live = par_pos >= 0
                    if not live.any():
                        break
                    pidx = np.maximum(par_pos, 0)
                    acc_new = acc_l ^ np.where(live, acc_l[pidx], False)
                    par_new = np.where(live, par_pos[pidx], -1).astype(np.int32)
                    acc_l = acc_new
                    par_pos = par_new
                    del pidx, acc_new, par_new, live

                flip[nodes] = acc_l
                del par_pos, acc_l

            # ---- 该分量按体积符号定向 ----
            f = faces[idx].copy()
            local = flip[idx]
            if local.any():
                f[local] = f[local][:, ::-1]
            # 体积按批次算，避免大分量（210 万面）一次性生成
            # 55MB 的 cross 中间数组 + einsum 临时数组导致内存/缓存压力。
            vol = 0.0
            CH = 200_000
            for st_i in range(0, len(f), CH):
                sl = f[st_i:st_i + CH]
                v3 = np.asarray(m.vertices, dtype=np.float64)[sl]
                cr = np.cross(v3[:, 1], v3[:, 2])
                vol += float(np.einsum("ij,ij->i", v3[:, 0], cr).sum())
                del v3, cr
            vol /= 6.0
            if vol < 0:
                flip[idx] = ~flip[idx]
                neg += 1

        new_faces = faces.copy()
        if flip.any():
            new_faces[flip] = faces[flip][:, ::-1]
        m.faces = new_faces

        # ---- 绕序一致性报告（零额外开销）----
        #
        # 应用 flip 后，每条边的冲突状态 = conflict0 XOR flip[a] XOR flip[b]。
        # 直接用开头算好的 conflict0 与 flip 数组即可，
        # 不必重新遍历边（那样在 230 万面上要数分钟）。
        try:
            final_conf = conflict0 ^ flip[fa] ^ flip[fb]
            nbad2 = int(final_conf.sum())
            pct = nbad2 / max(1, len(conflict0)) * 100
            log(f"绕序一致性：{nbad2} 处冲突 / {len(conflict0):,} 对（{pct:.3f}%）")
            del final_conf
        except Exception as exc:
            log(f"绕序一致性检查跳过：{exc}")

        # ---- 二次校正：已合并进上面的按分量体积定向，不再调 split() ----
        #
        # 历史：这里原本调 m.split(only_watertight=False) 再按壳体翻正，
        # 理由是「split 的口径比面邻接分量更细」。
        # 但 split() 在 45 万碎片的模型上要 98 秒，
        # 且它抛异常时还会回落 trimesh.repair.fix_normals（再 400 秒）。
        # 实测上面的「按面邻接分量 + 体积符号」已经能让整体法向正确，
        # 因此去掉这一步。

        log(f"统一法向（分层 BFS）：{ncomp} 个分量，{neg} 个整体翻转")

    except Exception as exc:
        # 回落是最后手段：trimesh 的 fix_normals 在大网格上极慢
        # （246 万面实测 400 秒），必须让这条路径显眼，否则会被当成
        # 「算法本来就慢」而掩盖真正 bug（此前 name 'G' 未定义就是这样
        # 藏了很久，表现为每次都要 260 秒）。
        import traceback as _tb
        log(f"⚠ 向量化定向失败，回退 trimesh（会非常慢）：{exc}")
        print(f"[mesh_repair] WARN _fix_normals 回落 trimesh: "
              f"{type(exc).__name__}: {exc}", flush=True)
        print(_tb.format_exc()[-800:], flush=True)
        try:
            trimesh.repair.fix_normals(m, multibody=True)
        except Exception as exc2:
            log(f"trimesh 回落也失败：{exc2}")

    return m


def _expand_ranges(starts: np.ndarray, lens: np.ndarray) -> np.ndarray:
    """把 (start, len) 列表展开成连续索引数组（向量化）。"""
    total = int(lens.sum())
    out = np.empty(total, dtype=np.int64)
    pos = 0
    for i in range(len(starts)):
        n = int(lens[i])
        if n:
            out[pos:pos + n] = np.arange(starts[i], starts[i] + n)
            pos += n
    return out


def _remove_small_bodies(mesh: trimesh.Trimesh, opts: Dict, log: Callable[[str], None]) -> trimesh.Trimesh:
    m = mesh.copy()
    try:
        bodies = int(m.body_count)
    except Exception:
        bodies = 1
    if bodies <= 1 and not opts.get("keep_largest_only"):
        return m
    # split 很贵（1.3M 面约 2.5s 且吃内存），只有确实多壳体时才做
    try:
        parts = m.split(only_watertight=False)
    except Exception:
        parts = [m]
    if len(parts) <= 1:
        return m
    if opts.get("keep_largest_only"):
        parts.sort(key=lambda p: len(p.faces), reverse=True)
        m = parts[0]
        log(f"仅保留最大壳体：剩余 {len(parts[0].faces):,} 面")
        return m
    ratio = float(opts.get("min_body_ratio") or 0.001)
    max_faces = max(len(p.faces) for p in parts)
    keep = [p for p in parts if len(p.faces) >= max_faces * ratio]
    if not keep:
        keep = [max(parts, key=lambda p: len(p.faces))]
    if len(keep) != len(parts):
        log(f"移除 {len(parts) - len(keep)} 个碎片壳体（阈值 {ratio:.1%}）")
        m = trimesh.util.concatenate(keep)
    return m


def _severity(mesh: trimesh.Trimesh) -> Dict[str, float]:
    """量化「碎裂程度」，用于判断是否值得走体素重建。

    补洞算法对「少量缺面」有效，对「碎裂成上百块」无效。
    这两个指标能把两类问题区分开：

      loop_len_max   最大边界环的边长数 —— 真孔洞通常很长（几十~几百）
      parts          连通分量数        —— 碎裂模型会有几十上百个
    """
    out = {"boundary": 0, "nonmanifold": 0, "parts": 1, "loop_len_max": 0,
           "loop_span_ratio": 0.0, "faces": len(mesh.faces)}
    try:
        # 用 int64 编码替代 np.unique(axis=0)：268 万面 8.4s → 约 1.5s
        uni, cnt = _unique_edges_fast(mesh.edges_sorted, len(mesh.vertices))
        out["boundary"] = int((cnt == 1).sum())
        out["nonmanifold"] = int((cnt > 2).sum())
        bnd = uni[cnt == 1]
    except Exception:
        return out

    try:
        # parts 用 face_adjacency + 并查集（比 trimesh.split 快，且不吃内存）。
        # trimesh.split() 在碎裂模型上会构造 45 万个 Trimesh 对象，要 100 秒；
        # 这里只要连通分量个数，用并查集一次扫描即可。
        out["parts"] = _count_components_fast(mesh)
    except Exception:
        try:
            out["parts"] = len(mesh.split(only_watertight=False))
        except Exception:
            pass

    if len(bnd):
        # 只用「边界顶点集合的几何跨度」判断洞的大小，不做完整环遍历。
        #
        # 原实现对 45 万个碎块做纯 Python DFS，实测 101 秒；
        # 而这里只需要「最大洞占直径的比例」这一个数字用来判碎裂，
        # 用全体边界顶点的包围盒跨度做上界估计完全够用（保守但不误判）。
        try:
            bv = np.unique(bnd.ravel())
            pts = np.asarray(mesh.vertices)[bv]
            span = float(np.linalg.norm(pts.max(axis=0) - pts.min(axis=0)))
            diag = float(np.linalg.norm(mesh.extents)) or 1.0
            out["loop_span_ratio"] = span / diag
            out["loop_len_max"] = int(len(bnd))   # 近似：边界边数
        except Exception:
            pass
    return out


def _count_components_fast(mesh: trimesh.Trimesh) -> int:
    """连通分量个数（并查集），比 trimesh.split() 快两个数量级。

    trimesh.split() 会为每个分量构造独立的 Trimesh 对象；
    碎裂模型有几十万分量时，光是对象创建就要上百秒。
    这里只需要「有几个分量」这一个数字。
    """
    nf = len(mesh.faces)
    if nf == 0:
        return 0
    try:
        adj = mesh.face_adjacency
    except Exception:
        return 1
    if len(adj) == 0:
        return nf

    # 全向量化并查集：每轮把所有边「指向更小根」，直到收敛。
    # 335 万条边、268 万面，通常 3-5 轮收敛，每轮都是 numpy 操作。
    parent = np.arange(nf, dtype=np.int64)
    a = adj[:, 0].astype(np.int64)
    b = adj[:, 1].astype(np.int64)

    for _ in range(64):
        # 压缩：每个节点指向邻居中的较小值
        pa, pb = parent[a], parent[b]
        lo = np.minimum(pa, pb)
        # 用 np.minimum.at 把较小根广播回去（等价于 union by min）
        newp = parent.copy()
        np.minimum.at(newp, pa, lo)
        np.minimum.at(newp, pb, lo)
        if np.array_equal(newp, parent):
            break
        parent = newp

    # 再做一轮路径压缩，确保每个点指向最终根
    for _ in range(8):
        pp = parent[parent]
        if np.array_equal(pp, parent):
            break
        parent = pp
    return int(len(np.unique(parent)))


def _should_voxel_fallback(mesh: trimesh.Trimesh, sev: Dict[str, float],
                           log: Callable[[str], None]) -> bool:
    """判断是否该走体素重建。

    判定为「碎裂几何」的特征（实测那个 OBJ 全中）：
      · 连通分量 > 8            → 碎成很多块
      · 或 非流形边 > 面数/2000 → 大量拓扑垃圾
      · 且 最大洞跨度很小（< 直径 5%）→ 说明不是真孔洞，是碎片缝隙
    """
    parts = sev.get("parts", 1)
    nonman = sev.get("nonmanifold", 0)
    span = sev.get("loop_span_ratio", 0.0)
    # sev 来自「修复前」的模型，面数也要用同一个来源，否则阈值不可比
    nf = max(int(sev.get("faces") or 0), len(mesh.faces), 1)

    fragmented = parts > 8
    trashy = nonman > nf / 2000.0
    small_holes = span < 0.05

    if (fragmented or trashy) and small_holes:
        log(f"判定为碎裂几何：{parts} 块、{nonman} 非流形边、"
            f"最大洞跨度仅 {span*100:.2f}% 直径 → 建议体素重建")
        return True
    return False


def _voxel_rebuild_auto(mesh: trimesh.Trimesh, opts: Dict,
                        log: Callable[[str], None]) -> trimesh.Trimesh:
    """兼容入口：使用连续隐式曲面重建（不再走粗二值体素）。"""
    return _voxel_remesh(mesh, opts, log)


def _voxel_remesh(mesh: trimesh.Trimesh, opts: Dict, log: Callable[[str], None]) -> trimesh.Trimesh:
    """保细节隐式重建：连续距离场 + 可信切平面外推 + 零等值面。

    旧实现用固定 div≤320 的二值占据 marching cubes，必然产生格子台阶；
    现委托 implicit_rebuild，不再使用二值占据直接描边。
    """
    try:
        from implicit_rebuild import implicit_rebuild
        out = implicit_rebuild(mesh, opts, log)
        if out is None or len(out.faces) == 0:
            raise RepairError("隐式重建结果为空")
        out.metadata["rebuild_engine"] = "continuous_implicit_mls_sdf"
        log(f"保细节隐式重建完成：{len(out.faces):,} 面")
        return out
    except Exception as exc:
        log(f"保细节隐式重建失败：{type(exc).__name__}: {exc}")
        raise RepairError(f"保细节隐式重建失败：{exc}") from exc


def _decimate(mesh: trimesh.Trimesh, target: int, log: Callable[[str], None]) -> trimesh.Trimesh:
    if target <= 0 or len(mesh.faces) <= target:
        return mesh
    if HAS_MESHLAB:
        try:
            out = _ml_filter(mesh, "meshing_decimation_quadric_edge_collapse",
                             targetfacenum=int(target), preservetopology=True, autoclean=True)
            log(f"减面：{len(mesh.faces):,} → {len(out.faces):,}")
            return out
        except Exception as exc:
            log(f"减面失败（跳过）：{exc}")
    return mesh


def _smooth(mesh: trimesh.Trimesh, iters: int, log: Callable[[str], None]) -> trimesh.Trimesh:
    if iters <= 0:
        return mesh
    if HAS_MESHLAB:
        try:
            out = _ml_filter(mesh, "apply_coord_laplacian_smoothing", stepsmoothnum=int(iters))
            log(f"平滑 {iters} 次完成")
            return out
        except Exception as exc:
            log(f"平滑失败（跳过）：{exc}")
    return mesh


def _ensure_unique_float32_vertices(mesh: trimesh.Trimesh, log=None) -> trimesh.Trimesh:
    """让拓扑上不同的顶点在 STL float32 序列化后仍不重合。

    MeshLab/补洞会在双精度坐标里产生极近但独立的薄壁顶点；若直接 export_stl，
    转 float32 后它们坐标相同，重载会塌成数十万假非流形边。对仅在 float32
    才会碰撞的顶点，沿固定单位方向做对称的亚微米级序号偏移（相对模型对角线
    5e-6），不改变连接关系、面积/体积在数值误差内。"""
    v = np.asarray(mesh.vertices, dtype=np.float64)
    nv = len(v)
    if nv == 0:
        return mesh
    v32 = np.ascontiguousarray(v, dtype=np.float32)
    _, inv, counts = np.unique(v32, axis=0, return_inverse=True, return_counts=True)
    inv = inv.reshape(-1)
    dup_idx = np.flatnonzero(counts[inv] > 1)
    if len(dup_idx) == 0:
        return mesh
    diag = float(np.linalg.norm(np.ptp(v, axis=0)))
    eps = max(diag * 5e-6, float(np.finfo(np.float32).eps) * max(1.0, float(np.abs(v).max())) * 8.0)
    direction = np.array([0.2672612419, 0.5345224838, 0.8017837257], dtype=np.float64)
    # 同一 float32 碰撞组内编号 0..count-1，对称展开，保持原中心近似不变。
    group = inv[dup_idx]
    order = np.argsort(group, kind="stable")
    sorted_idx = dup_idx[order]
    sorted_group = group[order]
    starts = np.r_[0, np.flatnonzero(np.diff(sorted_group) != 0) + 1]
    # 用每个位置所属组起点计算 rank（无需稀疏 dictionary）
    group_start_pos = np.zeros(len(sorted_idx), dtype=np.int64)
    for a, b in zip(starts, np.r_[starts[1:], len(sorted_idx)]):
        group_start_pos[a:b] = a
    rank = np.arange(len(sorted_idx), dtype=np.float64) - group_start_pos
    gcount = counts[sorted_group].astype(np.float64)
    offsets = (rank - (gcount - 1.0) / 2.0) * eps
    v2 = v.copy()
    v2[sorted_idx] += offsets[:, None] * direction[None, :]
    out = trimesh.Trimesh(vertices=v2, faces=np.asarray(mesh.faces, dtype=np.int64), process=False)
    if log:
        log(f"float32 坐标保护：{len(dup_idx):,} 个薄壁/重合顶点沿固定方向做 {eps:.3g}mm 级对称偏移，保持流形")
    return out


def repair(path: str, filename: str, options: Optional[Dict] = None,
           progress: Optional[Callable[[int, str], None]] = None) -> Dict:
    """完整修复流程（从文件读，避免调用方把整个文件再读进内存）。

    超大模型（超过 PREVIEW_MAX_FACES）会先自动减面到 200 万面以内再修复，
    否则 1000 万面模型会直接吃满内存。
    """
    opts = dict(DEFAULT_OPTIONS)
    if options:
        for k, v in options.items():
            # 注意：这里原本只接受「DEFAULT_OPTIONS 里已有的键」，
            # 导致 worker 传入的 mem_cap_gb 被静默丢弃 —— 自动减面永远不触发。
            # 现在放行所有非空键，白名单只用于防脏数据。
            if v is not None:
                opts[k] = v

    logs: List[str] = []
    t0 = time.time()

    def log(msg: str) -> None:
        logs.append(msg)

    def step(pct: int, msg: str) -> None:
        if progress:
            progress(pct, msg)

    step(3, "解析文件")
    # 关键：在建 trimesh 之前就按预算抽稀。
    #
    # 767 万面模型（茶壶）实测：_load_binary_stl 只要 1.88G，
    # 但 trimesh 会把顶点转 float64，随后 _weld 峰值冲到 4.4G，
    # 而容器可用约 4.7G —— 稍有余量就被 OOM，用户只看到「修复失败」。
    #
    # 在 float32 零拷贝视图阶段抽稀（276MB 量级），内存代价可忽略。
    _pre_cap = 0
    try:
        _mem = float(opts.get("mem_cap_gb") or 0)
        if _mem > 0:
            # 用与 auto_decimate_to_budget 一致的系数
            _pre_cap = int(max(0.0, _mem * 0.92 - 0.18) / MEM_GB_PER_FACE)
            _pre_cap = max(200_000, _pre_cap)
    except Exception:
        _pre_cap = 0
    mesh = None
    fmt = "STL"
    # 千万面级：Python 读取整份三角汤前，先用 MeshLab 原生直读+保拓扑减面。
    # 只在已知二进制 STL 面数 > 600 万且预算给出目标时启用；中小模型完全不变。
    _use_native = False
    # 202 隔离测试（容器12GiB）实测：9,578,512 面/511MB 原生直读峰值约9.2GiB，
    # 175.6s 修复为2,078,756面水密球。生产211容器只有9GiB，直接启用会OOM，
    # 因此必须按本进程 cgroup 上限准入：>=11GiB才允许原生直读超600万面。
    if HAS_MESHLAB and path.lower().endswith(".stl") and _pre_cap > 0:
        try:
            with open(path, "rb") as _hf:
                _head = _hf.read(84)
            if len(_head) == 84:
                _nraw = int(struct.unpack("<I", _head[80:84])[0])
                _size_raw = os.path.getsize(path)
                if _nraw > 6_000_000 and _size_raw == 84 + 50 * _nraw:
                    _target = min(int(_pre_cap), MAX_REPAIR_FACES)
                    if _nraw > _target:
                        _limit_gb = _container_mem_limit_gb()
                        _ok, _need_gb, _usable_gb, _why = _native_preload_allowed(_nraw, _limit_gb)
                        if not _ok:
                            log(f"特大 STL {_nraw:,} 面；原生直读预算 {_need_gb:.2f}GB > "
                                f"可用 {_usable_gb:.2f}GB（容器上限 {_limit_gb:.1f}GB，{_why}），"
                                "拒绝在低内存容器全量载入以免拖垮主机")
                            raise RepairError(
                                f"模型 {_nraw:,} 面原生直读估算需 {_need_gb:.2f}GB，"
                                f"当前容器可安全使用 {_usable_gb:.2f}GB（上限 {_limit_gb:.1f}GB）；"
                                "请先安全减面到约500万面以内，或提高容器内存/配置 STLREPAIR_NATIVE_PRELOAD")
                        log(f"检测到特大 STL：{_nraw:,} 面；采用原生直读避免 Python 全量三角汤")
                        _native = _native_preload_stl(path, _target, log)
                        if _native is not None and len(_native.faces) > 0:
                            mesh, fmt = _native, "STL"
                            _use_native = True
        except RepairError:
            raise
        except Exception as _nexc:
            log(f"原生预载检查跳过：{type(_nexc).__name__}: {_nexc}")
    if not _use_native:
        with open(path, "rb") as f:
            _raw = f.read()
        mesh, fmt = load_mesh(_raw, filename, pre_max_faces=_pre_cap, defer_weld=True)
        del _raw
    # 先走保形管线（与浏览器本地模式同一套语义）。它只接受「水密、无非流形、
    # 绕序一致、面积/包围盒没有爆炸」的结果；失败则回退到旧管线 + 安全阀。
    _smart_mesh = None
    _smart_input_faces = -1
    _can_smart = (
        # 不按绝对面数设上限：是否可运行由资源预算/选项决定，保形候选失败会自然回退。
        not mesh.metadata.get("pre_decimated_from")
        and not opts.get("voxel_remesh")
        and not int(opts.get("smooth_iters") or 0)
        and not int(opts.get("decimate_to") or 0)
        and opts.get("fill_holes", True)
        and opts.get("merge_vertices", True)
    )
    if _can_smart:
        try:
            from smart_repair import try_smart_repair
            _smart = try_smart_repair(mesh, log, opts, progress)
        except Exception as _sexc:
            log(f"保形修复模块异常，回退旧管线：{type(_sexc).__name__}: {_sexc}")
            _smart = None
        if _smart is not None:
            mesh = _smart["before"]
            _smart_mesh = _smart["mesh"]
            _smart_input_faces = len(mesh.faces)
        else:
            mesh = _weld(mesh)
    else:
        mesh = _weld(mesh)
    if mesh.metadata.get("pre_decimated_from"):
        log(f"载入前预抽稀：{mesh.metadata['pre_decimated_from']:,} → "
            f"{len(mesh.faces):,} 面（每 {mesh.metadata['pre_step']} 面取 1，"
            f"避免载入阶段内存溢出）")
    mesh = convert_quads_to_tris(mesh)
    log(f"载入 {fmt}：{len(mesh.vertices):,} 顶点 / {len(mesh.faces):,} 面")
    # 不可丢零件保护：除待修复的最大主体外，原始闭合、绕向一致、正体积的
    # 独立实体先原样留存。候选清理/减面/重建若丢失它们，验收前直接补回；
    # 只有用户显式选择“只保留最大壳体”时才跳过保护。
    protected_parts = []
    if not opts.get("keep_largest_only"):
        try:
            from part_guard import extract_protected_parts
            protected_parts = extract_protected_parts(mesh)
            if protected_parts:
                log("零件保护：登记 " + str(len(protected_parts)) + " 个独立原始零件（"
                    + "、".join(f"{p['faces']}面/{p['volume']:.3g}mm³" for p in protected_parts)
                    + "），候选不得丢失")
        except Exception as _pe:
            log(f"零件保护登记跳过：{type(_pe).__name__}: {_pe}")

    # 超大模型：先减面到可处理规模，否则内存直接爆。
    #
    # 判断依据从「固定面数阈值」改为「内存预算」：
    #   268 万面虽然 < MAX_REPAIR_FACES(4M)，但估算峰值 6.09GB
    #   已超过 MEM_HARD_CAP_GB(6)，会跑到中途 OOM。
    #   所以先按可用内存反推可处理面数，超了就减面。
    mem_cap = float(opts.get("mem_cap_gb") or 0)
    original_faces = len(mesh.faces)
    user_decimate = int(opts.get("decimate_to") or 0)
    _dec_warn = ""      # 减面引入的问题，稍后写入建议

    # 用户显式填了「减面到 N」就按用户说的做，不再被内存自动减面覆盖。
    #
    # 原来的顺序是「先按内存自动减到 70 万，再 _decimate 到 100 万」，
    # 第二步发现面数已经小于 100 万就直接跳过 ——
    # 用户填的数字完全没生效，这正是"输入 1000000 无效"的原因。
    if user_decimate > 0:
        if len(mesh.faces) > user_decimate:
            log(f"按用户指定减面到 {user_decimate:,} 面"
                f"（当前 {len(mesh.faces):,} 面）")
            # 优先用 quadric 边坍缩（保拓扑），它不会把薄壁两侧合并；
            # 聚类减面虽然快，但会把薄壁压成「4 面共享边」，
            # 导致后续无论如何清理都会开洞（实测减面到 100 万面后
            # 出现 1382 条非流形边，且无法在不破坏水密的前提下消除）。
            done = False
            if HAS_MESHLAB:
                try:
                    _t = time.time()
                    cand = _ml_filter(
                        mesh, "meshing_decimation_quadric_edge_collapse",
                        targetfacenum=int(user_decimate),
                        preservetopology=True,
                        autoclean=True)
                    _cb, _cn = _count_edges(cand)
                    # 判据：quadric 不能「制造」新的非流形边。
                    #
                    # 不能要求 _cn <= 50 —— 薄壁模型（如本用户的夏蝶）
                    # 原始就有 34 万条非流形边，quadric 减面后仍是 34 万
                    # （它只是保留了原有缺陷，没制造新的）。
                    # 原来的绝对阈值让它永远不达标，于是退回聚类减面 ——
                    # 而聚类会把薄壁压成 12 万条新非流形边、碎成 15 万壳体，
                    # 比 quadric 差得多。
                    _orig_b, _orig_n = _count_edges(mesh)
                    _no_worse = _cn <= max(50, int(_orig_n * 1.05))
                    if _no_worse and len(cand.faces) <= user_decimate * 1.1:
                        mesh = cand
                        done = True
                        log(f"quadric 保拓扑减面完成：{len(mesh.faces):,} 面 "
                            f"非流形 {_cn}（原 {_orig_n}，未恶化）"
                            f"（{time.time()-_t:.1f}s）")
                    else:
                        log(f"quadric 减面后非流形 {_cn}（原 {_orig_n}）"
                            f"反而恶化，改用聚类减面")
                except Exception as exc:
                    log(f"quadric 减面跳过：{exc}")
            if not done:
                mesh = preview_mesh(mesh, user_decimate)
        else:
            log(f"当前 {len(mesh.faces):,} 面已不超过指定的 "
                f"{user_decimate:,} 面，跳过减面")
        # 用户目标若仍超内存预算，再补一次安全减面
        if mem_cap > 0:
            mesh = auto_decimate_to_budget(mesh, mem_cap, log)
    elif mem_cap > 0:
        mesh = auto_decimate_to_budget(mesh, mem_cap, log)
    if len(mesh.faces) > MAX_REPAIR_FACES:
        try:
            mesh = preview_mesh(mesh, MAX_REPAIR_FACES)
            log(f"模型过大，先自动减面：{original_faces:,} → {len(mesh.faces):,} 面")
        except Exception as exc:
            raise RepairError(f"模型 {original_faces:,} 面过大且自动减面失败：{exc}")

    # 减面/自动预算改动了保形管线的输入拓扑时，不能直接采用旧的保形输出。
    if _smart_mesh is not None and len(mesh.faces) != _smart_input_faces:
        log("保形修复结果与减面后的网格不一致，回退旧管线")
        _smart_mesh = None

    # 通用短路：自动/手动减面后若拓扑仍是水密流形（边界0、非流形0），
    # 说明减面本身已保形成功。此时绝不能再进入旧清理链——它会删“退化面/小壳体”
    # 把一个封闭网格重新开洞。建群.obj 实测：减面后 240 万面边界0非流形0，
    # 旧链却删退化面再补洞，最终留下12条边界被判失败。
    # 只当用户没有要求体素/平滑等额外重建操作时直接采用保形结果。
    if (_smart_mesh is None and HAS_MESHLAB and len(mesh.faces) != original_faces
            and not opts.get("voxel_remesh") and not int(opts.get("smooth_iters") or 0)):
        try:
            _pb, _pn = _count_edges(mesh)
            if _pb == 0 and _pn == 0:
                log("减面后拓扑保持水密流形：跳过会删面开洞的破坏性清理，直接交付保形结果")
                _smart_mesh = mesh
                _smart_input_faces = len(mesh.faces)
        except Exception as _pe:
            log(f"减面后保形短路检查跳过：{type(_pe).__name__}: {_pe}")

    # ---- 减面后的拓扑状况（仅记录，不做删面修复）----
    #
    # 实测结论：
    #   · 减面后出现的上千条「>2 面共边」来自原始模型的薄壁结构，
    #     聚类减面只是把它们暴露出来，不是减面「制造」的。
    #   · 任何「删面」策略（MeshLab 的 repair_non_manifold_edges、
    #     我们自己的 _purge）都会把薄壁另一侧删露，变成孔洞：
    #     实测删 782 面 → 新增 914 条边界，越修越坏。
    #   · quadric 保拓扑减面在「目标面数 = 当前面数」时等于没减，无效。
    #   · MeshFix 能修但要 11 分钟，不能放进在线流程。
    #
    # 所以这里只记录状况；真正的兜底由后续 _cleanup / _fill_holes /
    # _fix_normals 完成（它们已带「删面不得新增边界」的保护）。
    if HAS_MESHLAB and len(mesh.faces) != original_faces:
        try:
            _b0, _n0 = _count_edges(mesh)
            log(f"减面后：{len(mesh.faces):,} 面，"
                f"边界 {_b0} 非流形 {_n0}"
                + (f"（薄壁结构，交由后续清理处理）" if _n0 else ""))
            # ---- 减面破坏薄壁拓扑时，自动回退到原精度 ----
            #
            # 实测：这个模型有 1372 条「4 面共享边」，是薄壁两侧各两个面。
            # 聚类减面把两侧顶点合并后，这些面变成「同顶点集重合对」。
            # 删任何一侧都会让另一侧裸露成孔洞（实测 0 → 1250 条边界），
            # 也就是「减面后无法同时满足水密和无非流形边」。
            #
            # 与其交付一个带 1381 条非流形边的模型（切片软件会报错），
            # 不如回退到原精度——用户至少拿到一个真正能打印的文件。
            if _n0 > 50:
                # 减面破坏了薄壁拓扑。不能重新解析文件回退（222 万面
                # 再解析一次会和现有网格叠加，直接 OOM —— 实测进程被
                # 内核杀掉，连 traceback 都来不及打）。
                #
                # 所以如实记录，并写进建议让用户决定。
                log(f"⚠ 减面后仍有 {_n0} 条非流形边（薄壁被合并）")
                _dec_warn = (
                    f"本模型减面后出现 {_n0} 条非流形边（薄壁结构被合并），"
                    f"已尽力清理。若切片软件报错，请取消「减面到」重跑。"
                )
            elif _n0 > 0:
                # 少量非流形边（<50）：用 MeshLab 的 re_orient 前的
                # 小规模修补处理掉，不影响水密。
                log(f"减面后残留 {_n0} 条非流形边，尝试精确修补")
                try:
                    fixed = _purge_nonmanifold_edges(mesh, log, rounds=3)
                    _fb, _fn = _count_edges(fixed)
                    if _fb == 0 and _fn < _n0:
                        mesh = fixed
                        log(f"  修补成功：非流形 {_n0} → {_fn}")
                    else:
                        log(f"  修补会开洞（边界 {_fb}），保留原样")
                except Exception as exc:
                    log(f"  修补跳过：{exc}")
        except Exception as exc:
            log(f"减面后检查跳过：{exc}")

    # 诊断统计：大网格降级为浅层。
    #
    # deep=True 会调 body_count（内部等价 split()），650 万面、数十万
    # 分量时直接吃满内存 —— 实测它让整个 repair() 在 _cleanup 阶段
    # 就涨到 9GB 被 OOM 杀掉，而这只是「统计」。
    # 浅层统计已经包含水密/孔洞/非流形/体积等用户关心的指标。
    _deep = len(mesh.faces) <= 2_000_000
    if not _deep:
        log(f"网格 {len(mesh.faces):,} 面较大，诊断用浅层统计"
            f"（跳过壳体计数，避免内存溢出）")
    before = stats(mesh, deep=_deep)

    step(15, "清理重复与退化")
    # ---- 逐步释放：大网格时每步都要显式回收 ----
    #
    # 650 万面实测：每步单独跑只要 2.6~3.0G，但在 repair() 串起来时
    # 因为旧对象迟迟不释放，会一路涨到 9GB 被 OOM 杀掉。
    # 关键是每次「m 被覆盖」之后，旧对象要立刻回收。
    import gc as _gc

    if _smart_mesh is not None:
        # 保形管线已经完成补洞/绕序/碎片清理；不要再让旧的扇形封口或
        # _strip_degenerate 碰它（会重新撕开细长支撑面）。
        m = _smart_mesh
        closed_after_normals = False
    else:
        _prev = mesh
        m = _cleanup(mesh, opts, log)
        del _prev
        _gc.collect()

        step(30, "补洞")
        _prev = m
        m = _fill_holes(m, opts, log)
        del _prev
        _gc.collect()

        step(50, "修复法向")
        _prev = m
        m = _fix_normals(m, log)
        del _prev
        _gc.collect()

        step(62, "清理碎片壳体")
        _prev = m
        m = _remove_small_bodies(m, opts, log)
        del _prev
        _gc.collect()
        step(68, "清理封口产生的退化面")
        # 收尾：清退化面 → 若因此露出小缺口就再封口，最多 3 轮
        closed_after_normals = False
        for _ in range(3):
            m = _strip_degenerate(m, log)
            if m.is_watertight or _count_edges(m)[0] == 0:
                break
            if not opts.get("fill_holes", True):
                break
            try:
                m = _fan_fill_holes(m, max_edges=max(int(opts.get("max_hole_edges") or 10000), 100000), log=log)
                closed_after_normals = True
            except Exception as exc:
                log(f"收尾补洞跳过：{exc}")
                break
        m = _strip_degenerate(m, log)

        # 收尾补洞生成的新面绕序是随手定的，必须再修一次法向，
        # 否则「法向一致」会在最后一步被破坏（实测 True → False）。
        if closed_after_normals:
            step(70, "复修法向")
            m = _fix_normals(m, log)

    # 碎裂几何诊断：只诊断、只提示，**不自动重建**。
    #
    # 体素重建（voxelize → fill → marching cubes）确实能把这个模型
    # 变成封闭网格，但它会把曲面细节磨平成体素棱面 ——
    # 对铭文、薄壁、锐边这类特征是不可逆的损失。
    # 所以这一步只给出建议，是否重建由用户自己勾选决定。
    voxel_advice: Dict[str, Any] = {}
    if _count_edges(m)[0] and not opts.get("voxel_remesh"):
        sev_after = _severity(m)
        # 判定「碎裂」要用**修复前**的形态：
        # 修复过程会顺手合并碎块、清非流形边（156 块 → 1 块、158 → 0），
        # 用修复后的指标判定就永远不达标，建议永远不出现。
        sev = _severity(mesh)
        log(f"常规修复后仍不封闭：{sev_after['boundary']} 边界边、"
            f"{sev_after['nonmanifold']} 非流形边、{sev_after['parts']} 块"
            f"（原始 {sev['parts']} 块 / {sev['nonmanifold']} 非流形边）")

        if _should_voxel_fallback(m, sev, log):
            voxel_advice = {
                "kind": "voxel_suggest",
                "parts": sev["parts"],
                "nonmanifold": sev["nonmanifold"],
                "boundary": sev_after["boundary"],
                "message": (
                    f"该模型碎裂严重（原始 {sev['parts']} 个碎片、"
                    f"{sev['nonmanifold']} 条非流形边），"
                    f"补洞后仍残留 {sev_after['boundary']} 条边界边，"
                    f"常规补洞无法封闭。"
                    f"可勾选「保细节隐式重建」再修一次：它保留可信表面，"
                    f"在缺口处用邻域切平面连续外推并生成光滑水密曲面，"
                    f"不再产生粗体素台阶；极小纹理仍可能被平滑，请在预览确认。"
                ),
            }
            log("已生成保细节隐式重建建议（未自动执行，需用户勾选）")

    if _count_edges(m)[0]:
        log(f"收尾后仍有 {_count_edges(m)[0]} 条边界边")
    if opts.get("voxel_remesh"):
        step(74, "连续隐式重建")
        m = _voxel_remesh(m, opts, log)
    if opts.get("smooth_iters", 0):
        step(78, "平滑")
        m = _smooth(m, int(opts["smooth_iters"]), log)
    if False and opts.get("decimate_to"):
        # 已在载入阶段按用户目标减面，这里不再重复
        step(84, "减面")
        m = _decimate(m, int(opts["decimate_to"]), log)

    # 所有路线交付前统一校验：丢失的原始闭合实体原样并回（不经过加密、
    # 减面、平滑），保证零件数量、几何与体积不被任何候选静默牺牲。
    if protected_parts:
        from part_guard import restore_protected_parts
        m, _restored = restore_protected_parts(m, protected_parts, log)

    # STL 只存 float32：在统计/导出前保护薄壁顶点，确保重载后的拓扑与内存一致。
    m = _ensure_unique_float32_vertices(m, log)
    m.remove_unreferenced_vertices()
    after = stats(m, deep=(len(m.faces) <= 2_000_000))
    # 最终几何安全验收：任何修复路线都不得把模型改成另一形状。
    _shape_err = None
    try:
        if before.get("area", 0) > 0:
            _ar = float(after.get("area", 0)) / float(before["area"])
            if not (0.80 <= _ar <= 1.25):
                _shape_err = f"面积保留率 {_ar:.3f}（允许0.80–1.25）"
        if not _shape_err:
            for _i, _ax in enumerate("xyz"):
                _b0 = float((before.get("bbox") or [0, 0, 0])[_i])
                _b1 = float((after.get("bbox") or [0, 0, 0])[_i])
                if _b0 > 1e-9:
                    _rr = _b1 / _b0
                    if _rr < 0.50 or _rr > 1.25:
                        _shape_err = f"{_ax} 尺寸保留率 {_rr:.3f}（允许0.50–1.25）"
                        break
    except Exception as _exc:
        _shape_err = f"验收异常 {type(_exc).__name__}"
    if _shape_err:
        log(f"⚠ 最终几何验收失败：{_shape_err}；拒绝交付毁形结果")
        raise RepairError(f"几何验收失败：{_shape_err}，结果已拒绝，请保留原模型或使用安全减面后重试")
    step(92, "导出")

    # OBJ 导出对大模型很贵（字符串拼接 + 数倍内存），交给下载接口按需生成
    stl_bytes = export_stl(m)
    obj_bytes = export_obj(m) if len(m.faces) <= 300_000 else b""
    preview = preview_stl(m, PREVIEW_MAX_FACES) if len(m.faces) <= 1_500_000 else stl_bytes

    elapsed = round(time.time() - t0, 2)
    log(f"完成，用时 {elapsed}s")
    step(100, "完成")

    return {
        "format": fmt,
        "before": before,
        "after": after,
        "defects_before": defects(before),
        "defects_after": defects(after),
        "logs": logs,
        "elapsed": elapsed,
        "stl": stl_bytes,
        "obj": obj_bytes,
        "preview": preview,
        "fixed": bool(after.get("watertight") and not before.get("watertight")) or (
            before.get("boundary_edges", 0) > 0 and after.get("boundary_edges", 0) == 0),
        # 修复建议（不自动执行）：目前只有「体素重建」一种
        "advice": voxel_advice or None,
    }


# --------------------------------------------------------------------------
# 导出
# --------------------------------------------------------------------------

def apply_transform(mesh: trimesh.Trimesh, scale=(1.0, 1.0, 1.0),
                    rotate_deg=(0.0, 0.0, 0.0),
                    translate=(0.0, 0.0, 0.0),
                    pivot: str = "center",
                    target_size=None,
                    drop_to_ground: bool = False) -> trimesh.Trimesh:
    """按 XYZ 缩放 / 旋转 / 平移，返回新网格。

    两种调用方式：

    1) 传统方式（给倍率）
       scale=(sx, sy, sz)  三轴缩放系数

    2) 网页用的方式（给目标世界尺寸，推荐）
       target_size=(tx, ty, tz)  目标「旋转后」的世界包围盒尺寸（mm）
       这时 scale 被忽略，内部按下面的算法反解倍率：
         a. 先只旋转，量出旋转后的世界包围盒 worldSize
         b. 世界轴倍率 = target / worldSize
         c. 轴置换回模型自身轴 → 应用到顶点
       这样「输入 200 就是世界 X 跨度 200」，与前端预览完全一致。

    参数
    ----
    pivot            : center / min / origin（缩放旋转的基准点）
    target_size      : (tx,ty,tz) 目标世界尺寸；给了就忽略 scale
    drop_to_ground   : 变换后把底面压到 z=0（Z 是高低方向）

    顺序：先缩放 → 再旋转 → 最后平移。
    """
    m = mesh.copy()
    verts = np.asarray(m.vertices, dtype=np.float64)
    faces = np.asarray(m.faces, dtype=np.int64)

    if pivot == "min":
        base = verts.min(axis=0)
    elif pivot == "origin":
        base = np.zeros(3, dtype=np.float64)
    else:
        base = (verts.min(axis=0) + verts.max(axis=0)) / 2.0

    rx, ry, rz = (np.deg2rad(float(a)) for a in rotate_deg)

    def rot_matrix() -> np.ndarray:
        """与 three.js Euler('XYZ') 一致的旋转矩阵。"""
        cx, sx_ = np.cos(rx), np.sin(rx)
        cy, sy_ = np.cos(ry), np.sin(ry)
        cz, sz_ = np.cos(rz), np.sin(rz)

        Rx = np.array([[1, 0, 0],
                       [0, cx, -sx_],
                       [0, sx_, cx]], dtype=np.float64)
        Ry = np.array([[cy, 0, sy_],
                       [0, 1, 0],
                       [-sy_, 0, cy]], dtype=np.float64)
        Rz = np.array([[cz, -sz_, 0],
                       [sz_, cz, 0],
                       [0, 0, 1]], dtype=np.float64)
        return Rx @ Ry @ Rz

    R = rot_matrix()

    local = verts - base
    shift = base + np.asarray([float(t) for t in translate], dtype=np.float64)

    def bake(sc3: np.ndarray) -> np.ndarray:
        """按给定自身轴倍率烘焙顶点（缩放→旋转→平移）。"""
        return (local * sc3) @ R.T + shift

    if target_size is not None:
        target = np.asarray([max(float(v), 1e-6) for v in target_size],
                            dtype=np.float64)

        # 初值：按「旋转后世界包围盒」反解
        rotated_only = local @ R.T
        world_size = np.maximum(
            rotated_only.max(axis=0) - rotated_only.min(axis=0), 1e-9)
        world_ratio = target / world_size

        world_of_self = []
        for i in range(3):
            col = np.abs(R[:, i])
            world_of_self.append(int(np.argmax(col)))
        self_of_world = [0, 0, 0]
        for i in range(3):
            self_of_world[world_of_self[i]] = i

        sc = np.array([world_ratio[self_of_world[i]] for i in range(3)],
                      dtype=np.float64)

        # 迭代修正：非 90° 旋转时初值有偏差，用实测包围盒逐步逼近。
        #
        # 必须限幅，否则会发散：若某轴被压到接近 0，err = target/cur 会爆炸，
        # 下一轮 cur 更小，正反馈直接把倍率推到天文数字
        # （实测出现过导出 0 × 274841 × 274841）。
        def _err_of(sc3):
            b = bake(sc3)
            cur = np.maximum(b.max(axis=0) - b.min(axis=0), 1e-9)
            return np.abs(target / cur - 1.0).max()

        is_odd_angle = np.any(
            np.abs(np.mod(np.asarray(rotate_deg, dtype=np.float64), 90.0)) > 1e-6)
        if is_odd_angle:
            best_sc = sc.copy()
            best_err = _err_of(sc)

            for _ in range(25):
                if best_err < 5e-3:
                    break

                b = bake(sc)
                cur = np.maximum(b.max(axis=0) - b.min(axis=0), 1e-9)
                err = target / cur

                # 限幅放宽到 [0.5, 2]，收敛更稳（太窄会在目标附近来回跳）
                err = np.clip(err, 0.5, 2.0)
                cand = np.clip(sc * err, 1e-4, 1e4)

                cand_err = _err_of(cand)
                if cand_err < best_err - 1e-9:
                    best_sc, best_err = cand.copy(), cand_err
                    sc = cand
                else:
                    # 已经不改进：回退并用阻尼减半步长再试一次
                    cand2 = np.clip(sc * (1.0 + (err - 1.0) * 0.3), 1e-4, 1e4)
                    cand2_err = _err_of(cand2)
                    if cand2_err < best_err - 1e-9:
                        best_sc, best_err = cand2.copy(), cand2_err
                        sc = cand2
                    else:
                        break

            sc = best_sc
    else:
        sc = np.asarray([float(v) for v in scale], dtype=np.float64)

    if np.any(sc <= 0):
        raise RepairError("缩放系数必须大于 0")

    v = bake(sc)

    # 贴地
    if drop_to_ground:
        # Z 才是高低方向：把最低点压到 z = 0
        v[:, 2] -= v[:, 2].min()

    out = trimesh.Trimesh(vertices=v, faces=faces, process=False)
    try:
        out.fix_normals()
    except Exception:
        pass
    return out


def export_stl(mesh: trimesh.Trimesh) -> bytes:
    return trimesh.exchange.stl.export_stl(mesh)


def export_obj(mesh: trimesh.Trimesh) -> bytes:
    m = mesh.copy()
    m.merge_vertices()
    data = m.export(file_type="obj")
    if isinstance(data, str):
        data = data.encode("utf-8")
    return data


def _cluster_decimate(m: trimesh.Trimesh, max_faces: int) -> trimesh.Trimesh:
    """聚类减面：体素网格 + 顶点合并的纯 numpy 实现。

    为什么不用 pymeshlab：
      它的 meshing_decimation_clustering 要把整个模型序列化进 MeshLab
      再取回来，268 万面光这一来一回就 5.8 秒；而且输出面数与 threshold
      不是线性关系，原实现为了逼近目标要迭代 6 轮 = 18.7 秒。

    这里直接用 numpy 做同样的事：
      ① 把顶点按体素边长 snap 到网格
      ② 同一体素内的顶点合并成重心
      ③ 去掉退化三角形

    这是「聚类减面」的标准做法，与 MeshLab 的 clustering decimation
    算法一致（都是体素聚类），只是省掉了数据往返。
    耗时约 2-3 秒，且可重复。
    """
    nf = len(m.faces)
    if nf <= max_faces or nf == 0:
        return m

    try:
        v = np.asarray(m.vertices, dtype=np.float64)
        f = np.asarray(m.faces, dtype=np.int64)
        diag = float(np.linalg.norm(m.extents)) or 1.0

        # 体素边长与目标面数的关系：面数 ≈ (面积 / 边长²)
        # 用模型表面积反推一个合理的起点，再二分微调
        try:
            area = float(m.area)
        except Exception:
            area = diag * diag

        def voxelize(edge: float) -> np.ndarray:
            """按给定体素边长聚类，返回新的面数组。"""
            key = np.floor(v / edge).astype(np.int64)
            # 三轴打包成 int64 键（20 位/轴，安全范围 ±524288）
            BITS, LIMIT = 20, (1 << 19)
            kx = np.clip(key[:, 0], -LIMIT + 1, LIMIT - 1)
            ky = np.clip(key[:, 1], -LIMIT + 1, LIMIT - 1)
            kz = np.clip(key[:, 2], -LIMIT + 1, LIMIT - 1)
            packed = (((kx + LIMIT) << 40) | ((ky + LIMIT) << 20) | (kz + LIMIT))
            _, inv = np.unique(packed, return_inverse=True)
            return inv.astype(np.int64)

        # 二分搜体素边长：边长越大 → 面数越少
        lo = diag * 1e-5      # 很细 → 面数最多
        hi = diag * 1.0       # 很粗 → 面数最少
        best_inv, best_faces = None, None

        for _ in range(12):
            mid = (lo + hi) * 0.5
            inv = voxelize(mid)
            nff = inv[f]
            keep = ((nff[:, 0] != nff[:, 1]) &
                    (nff[:, 1] != nff[:, 2]) &
                    (nff[:, 0] != nff[:, 2]))
            cnt = int(keep.sum())
            if best_faces is None or abs(cnt - max_faces) < abs(best_faces - max_faces):
                best_inv, best_faces = inv, cnt
            if cnt > max_faces:
                lo = mid          # 需要更粗
            else:
                hi = mid          # 需要更细
            if 0.85 * max_faces <= cnt <= 1.15 * max_faces:
                break

        if best_inv is None:
            return m

        # 用最优的 inv 重建网格
        inv = best_inv
        nv = int(inv.max()) + 1
        newv = np.zeros((nv, 3), dtype=np.float64)
        cntv = np.bincount(inv, minlength=nv).astype(np.float64)
        cntv[cntv == 0] = 1.0
        for ax in range(3):
            newv[:, ax] = np.bincount(inv, weights=v[:, ax], minlength=nv) / cntv

        nff = inv[f]
        keep = ((nff[:, 0] != nff[:, 1]) &
                (nff[:, 1] != nff[:, 2]) &
                (nff[:, 0] != nff[:, 2]))
        nff = nff[keep]

        out = trimesh.Trimesh(vertices=newv, faces=nff, process=False)
        out.remove_unreferenced_vertices()
        if len(out.faces) > max_faces * 3:
            # 意外超了这么多，说明二分没收敛好，退回 MeshLab
            raise RuntimeError(f"numpy 减面未收敛（{len(out.faces):,} > {max_faces*3:,}）")
        return out
    except Exception:
        # 退回原来的 MeshLab 实现
        return _cluster_decimate_meshlab(m, max_faces)


def _cluster_decimate_meshlab(m: trimesh.Trimesh, max_faces: int) -> trimesh.Trimesh:
    """MeshLab 版聚类减面（numpy 版失败时的兜底）。"""
    import math
    if len(m.faces) <= max_faces:
        return m
    thr = math.sqrt(1.45 / max_faces)
    best = None
    best_err = float("inf")
    for i in range(4):
        try:
            out = _ml_filter(m, "meshing_decimation_clustering",
                             threshold=pymeshlab.PercentageValue(float(thr * 100.0)))
        except Exception:
            break
        n = len(out.faces)
        if n <= 0:
            break
        err = abs(n - max_faces)
        if err < best_err:
            best, best_err = (n, out), err
        if 0.75 * max_faces <= n <= 1.25 * max_faces:
            break
        thr = max(1e-6, min(0.5, thr * math.sqrt(n / max_faces)))
    if best is not None and 0 < best[0] <= max_faces * 2:
        return best[1]
    return m


# 实测标定的内存系数（GB / 面）。
#
# 原值 2.2e-6 严重低估：268 万面按它算只要 6.09GB，
# 但实测在 6GB 上限下跑到 68% 就 OOM；
# 而减面到 60 万面（573K）能完整跑完（186 秒）。
# 真实开销主要来自非流形边的邻接表，拓扑越烂系数越高。
# 内存系数（GB / 面），实测标定。
#
# 方法：独立进程跑完整 repair()，读 ru_maxrss 峰值。
#   300,960 面 → 1.85 GB
#   515,074 面 → 2.03 GB
#   815,910 面 → 3.02 GB
#   1,181,413 面 → 约 4.2 GB
#
# 拟合得 ≈ 3.5e-6 GB/面。
#
# 历史教训：早先因 268 万面 OOM 就把系数从 2.2e-6 一路调到 8e-6，
# 结果 6GB 预算只能处理 72.7 万面 —— 过度保守，
# 用户填 90 万面也会被判超限强行减面。
# 3.5e-6 是在向量化优化（_weld/BFS 法向）之后重新测的，与当前代码匹配。
# 每面内存系数（GB/面）。
#
# 2026-12-10 重新标定：222 万面全精度修复实测被 cgroup 在
# anon-rss 5.8GB 处 OOM 杀掉，即 5.8 / 2,229,608 ≈ 2.6e-6。
# 取 2.8e-6 留 8% 余量。
#
# 历史值 1.45e-6 是按「各阶段单步峰值」测的（load 1.84G / cleanup 1.87G /
# fill 2.20G / fix_normals 3.28G / remove_bodies 3.87G），
# 但实际运行时前一步的对象不会立刻归还，真实峰值远高于单步值 ——
# 于是 222 万面被判定「只要 3.2GB」而放行，跑到中途 OOM。
MEM_GB_PER_FACE = 2.8e-6

# 系数来源（268 万面全精度实测，容器限 6.5GB）：
#   load+weld     1.84 GB
#   _cleanup      1.87 GB
#   _fill_holes   2.20 GB
#   _fix_normals  3.28 GB
#   _remove_bodies 3.87 GB
#   → (3.87 - 0.15) / 2,687,519 ≈ 1.38e-6
# 取 1.45e-6 留约 5% 余量。
#
# 历史：早先 268 万面 OOM 就把系数调到 8e-6（估 21.7GB），
# 导致 268 万面被砍到 62 万面 —— 白白丢 77% 细节。
# 那次 OOM 的真实原因是 _weld/_fix_normals 的实现低效，
# 向量化之后峰值降到 3.87GB，系数应同步下调。


def faces_for_memory_budget(budget_gb: float) -> int:
    """按内存预算反推「本次能安全处理多少面」。

    估算：峰值 ≈ 0.18 + faces * MEM_GB_PER_FACE
    反解：faces ≈ (budget - 0.18) / MEM_GB_PER_FACE

    6GB 预算 → 约 72.7 万面，与实测「60 万面能跑通」吻合。
    """
    if budget_gb <= 0:
        return 0
    usable = max(0.0, budget_gb - 0.18)
    return int(usable / MEM_GB_PER_FACE)


def auto_decimate_to_budget(mesh: trimesh.Trimesh, budget_gb: float,
                            log: Callable[[str], None]) -> trimesh.Trimesh:
    """若当前面数超出内存预算，自动减面到可处理规模。

    返回可能被减面后的网格；未超标时原样返回。
    """
    nf = len(mesh.faces)
    safe_faces = faces_for_memory_budget(budget_gb)
    if safe_faces <= 0 or nf <= safe_faces:
        return mesh

    # 估算当前峰值，给用户看清楚为什么减
    # 注意：这里必须用同一个 MEM_GB_PER_FACE，否则日志数字和判定依据会打架
    # （曾出现「估算 2.1GB」却「判定超过 5.2GB 上限」的矛盾日志）
    cur_gb = 0.18 + nf * MEM_GB_PER_FACE
    log(f"内存预算 {budget_gb:.1f}GB，本模型 {nf:,} 面估算需 {cur_gb:.1f}GB，"
        f"超出可处理上限 {safe_faces:,} 面 → 自动减面")

    try:
        out = preview_mesh(mesh, max_faces=safe_faces)
        # 聚类减面按体素粒度，实际结果常高于目标（实测 211 万目标 → 只到 247 万）。
        # 若仍超预算，用二次减面逼近。
        if len(out.faces) > safe_faces * 1.15:
            log(f"首次减面 {len(out.faces):,} 面仍超预算，二次减面")
            out2 = preview_mesh(out, max_faces=int(safe_faces * 0.85))
            if len(out2.faces) < len(out.faces):
                out = out2

        if len(out.faces) < nf:
            log(f"自动减面完成：{nf:,} → {len(out.faces):,} 面"
                f"（估算峰值降至 {0.18 + len(out.faces) * MEM_GB_PER_FACE:.1f}GB）")
            return out
    except Exception as exc:
        log(f"自动减面失败：{exc}")
    return mesh


def preview_mesh(mesh: trimesh.Trimesh, max_faces: int = PREVIEW_MAX_FACES,
                 quadric: bool = False) -> trimesh.Trimesh:
    """预览用网格。

    默认走聚类减面（392 万面 7.4s）；quadric=True 时用四边形误差度量，
    保形更好但慢一个数量级（同规模 60s），只在特别在意画质时开。
    """
    m = mesh
    if len(m.faces) <= max_faces:
        return m
    if not HAS_MESHLAB:
        return m
    if quadric:
        try:
            return _ml_filter(m, "meshing_decimation_quadric_edge_collapse",
                              targetfacenum=int(max_faces), preservetopology=False, autoclean=True)
        except Exception:
            pass
    return _cluster_decimate(m, max_faces)


def preview_stl(mesh: trimesh.Trimesh, max_faces: int = PREVIEW_MAX_FACES) -> bytes:
    return trimesh.exchange.stl.export_stl(preview_mesh(mesh, max_faces))


BIN_MAGIC = b"MGR1"


def geometry_binary(mesh: trimesh.Trimesh, max_faces: int = PREVIEW_FULL_FACES,
                    allow_decimate: bool = True) -> bytes:
    """紧凑二进制几何：magic(4) nFaces(u32) nLines(u32) 后接 float32 坐标。
    比 JSON 快一个数量级，前端零解析成本（直接建 BufferAttribute）。

    allow_decimate=False 时若面数超限会直接抛错——给后台线程用，
    因为 pymeshlab 减面不能在任意线程里跑（会 segfault）。
    """
    if not allow_decimate and len(mesh.faces) > max_faces:
        raise RepairError(f"面数 {len(mesh.faces):,} 超过 {max_faces:,}，需在主线程减面")
    m = preview_mesh(mesh, max_faces)
    pos = np.ascontiguousarray(np.asarray(m.vertices, dtype=np.float32)[np.asarray(m.faces)],
                               dtype=np.float32)
    try:
        bnd = _boundary_edges(m)
        lines = np.ascontiguousarray(np.asarray(m.vertices, dtype=np.float32)[bnd], dtype=np.float32)
    except Exception:
        lines = np.zeros((0, 2, 3), dtype=np.float32)
    header = BIN_MAGIC + struct.pack("<II", pos.size // 9, lines.size // 6)
    return header + pos.tobytes() + lines.tobytes()


def geometry_json(mesh: trimesh.Trimesh, max_faces: int = PREVIEW_MAX_FACES) -> Dict:
    """兼容旧接口的 JSON 版本（小模型用）。"""
    m = preview_mesh(mesh, max_faces)
    pos = np.asarray(m.vertices, dtype=np.float32)[np.asarray(m.faces)].reshape(-1).tolist()
    try:
        bnd = _boundary_edges(m)
        lines = np.asarray(m.vertices, dtype=np.float32)[bnd].reshape(-1).tolist()
    except Exception:
        lines = []
    return {"positions": pos, "boundary": lines, "faces": int(len(m.faces)),
            "simplified": bool(len(m.faces) < len(mesh.faces))}
