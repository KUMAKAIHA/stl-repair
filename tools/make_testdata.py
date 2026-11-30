#!/usr/bin/env python3
"""生成测试模型：健康体、破洞体、翻面体、碎壳体、OBJ（四边形/多对象）。"""
import os
import struct

import numpy as np

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "testdata")
os.makedirs(OUT, exist_ok=True)


def write_binary_stl(path, tris):
    tris = np.asarray(tris, dtype=np.float64)
    n = len(tris)
    with open(path, "wb") as f:
        f.write(b"test model".ljust(80, b"\x00"))
        f.write(struct.pack("<I", n))
        for t in tris:
            f.write(struct.pack("<3f", 0, 0, 1))
            for v in t:
                f.write(struct.pack("<3f", *v))
            f.write(struct.pack("<H", 0))


def write_ascii_stl(path, tris):
    with open(path, "w", encoding="ascii") as f:
        f.write("solid test\n")
        for t in tris:
            f.write(" facet normal 0 0 1\n  outer loop\n")
            for v in t:
                f.write(f"   vertex {v[0]:.6f} {v[1]:.6f} {v[2]:.6f}\n")
            f.write("  endloop\n endfacet\n")
        f.write("endsolid test\n")


def icosphere(n=4, scale=30.0):
    """正常二十面体细分球。"""
    t = (1.0 + 5 ** 0.5) / 2.0
    verts = [(-1, t, 0), (1, t, 0), (-1, -t, 0), (1, -t, 0),
             (0, -1, t), (0, 1, t), (0, -1, -t), (0, 1, -t),
             (t, 0, -1), (t, 0, 1), (-t, 0, -1), (-t, 0, 1)]
    faces = [(0, 11, 5), (0, 5, 1), (0, 1, 7), (0, 7, 10), (0, 10, 11),
             (1, 5, 9), (5, 11, 4), (11, 10, 2), (10, 7, 6), (7, 1, 8),
             (3, 9, 4), (3, 4, 2), (3, 2, 6), (3, 6, 8), (3, 8, 9),
             (4, 9, 5), (2, 4, 11), (6, 2, 10), (8, 6, 7), (9, 8, 1)]
    verts = [np.array(v, dtype=np.float64) / np.linalg.norm(v) for v in verts]
    tris = [np.array([[verts[a], verts[b], verts[c]]]) for a, b, c in faces]
    for _ in range(n):
        new = []
        for tri in tris:
            a, b, c = tri[0]
            ab = (a + b) / 2; ab /= np.linalg.norm(ab)
            bc = (b + c) / 2; bc /= np.linalg.norm(bc)
            ca = (c + a) / 2; ca /= np.linalg.norm(ca)
            new += [np.array([[a, ab, ca]]), np.array([[b, bc, ab]]),
                    np.array([[c, ca, bc]]), np.array([[ab, bc, ca]])]
        tris = new
    out = np.concatenate(tris, axis=0) * scale
    return out


def punch_holes(tris, frac_remove=0.06, seed=1):
    rng = np.random.default_rng(seed)
    keep = rng.random(len(tris)) > frac_remove
    return tris[keep]


def flip_some(tris, frac=0.15, seed=2):
    rng = np.random.default_rng(seed)
    idx = rng.random(len(tris)) < frac
    out = tris.copy()
    out[idx] = out[idx][:, [0, 2, 1]]
    return out


def add_junk(tris, n_dup=40, n_stray=10, seed=3):
    rng = np.random.default_rng(seed)
    parts = [tris, tris[:n_dup]]
    for _ in range(n_stray):
        c = np.array([rng.uniform(-60, 60), rng.uniform(-60, 60), rng.uniform(-60, 60)])
        parts.append(np.array([[c, c + [0.4, 0, 0], c + [0, 0.4, 0]]]))
    return np.concatenate(parts, axis=0)


def main():
    base = icosphere(4, 30.0)
    write_binary_stl(os.path.join(OUT, "healthy.stl"), base)
    write_ascii_stl(os.path.join(OUT, "healthy_ascii.stl"), base)
    write_binary_stl(os.path.join(OUT, "holey.stl"), punch_holes(base, 0.05))
    write_binary_stl(os.path.join(OUT, "messy.stl"), add_junk(flip_some(punch_holes(base, 0.04))))
    write_binary_stl(os.path.join(OUT, "flipped.stl"), flip_some(base, 0.25))

    # OBJ：四边形 + 多对象 + 负索引
    lines = ["# test obj", "mtllib none.mtl"]
    def cube(off, tag):
        vs = [(0,0,0),(1,0,0),(1,1,0),(0,1,0),(0,0,1),(1,0,1),(1,1,1),(0,1,1)]
        out = [f"o {tag}"]
        for v in vs:
            out.append(f"v {v[0]+off[0]:.4f} {v[1]+off[1]:.4f} {v[2]+off[2]:.4f}")
        first = off[3]           # 该立方体第 1 个顶点的全局序号（从 1 开始）
        quads = [(1,4,3,2),(5,6,7,8),(1,2,6,5),(2,3,7,6),(3,4,8,7),(4,1,5,8)]
        for q in quads:
            out.append("f " + " ".join(str(first + i - 1) for i in q))
        return out
    lines += cube((0, 0, 0, 1), "BlockA")
    lines += cube((3, 0, 0, 9), "BlockB")
    # 负索引：新加一块小三角片，用它自己的最后 5 个顶点（负索引写法）
    lines.append("o Patch")
    for v in [(6, 0, 0), (7, 0, 0), (7, 1, 0), (6, 0, 1), (7, 1, 1)]:
        lines.append(f"v {v[0]} {v[1]} {v[2]}")
    lines.append("# 负索引（-5 = 该对象第一个顶点）")
    lines.append("f -5 -4 -3")
    lines.append("f -5 -3 -1")
    with open(os.path.join(OUT, "boxes.obj"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")

    # 纯四边形 OBJ（无负索引），用于验证四边形三角化
    quad = ["# quad test", "o Quad"]
    for v in [(0, 0, 0), (2, 0, 0), (2, 2, 0), (0, 2, 0)]:
        quad.append(f"v {v[0]} {v[1]} {v[2]}")
    quad.append("f 1 2 3 4")
    with open(os.path.join(OUT, "quad.obj"), "w", encoding="utf-8") as f:
        f.write("\n".join(quad) + "\n")

    # OBJ: 三角面 + hole
    tri = punch_holes(base, 0.05)
    with open(os.path.join(OUT, "holey.obj"), "w", encoding="utf-8") as f:
        f.write("# hole test\n")
        used = {}
        for t in tri:
            ids = []
            for v in t:
                k = tuple(np.round(v, 6))
                if k not in used:
                    used[k] = len(used) + 1
                    f.write(f"v {k[0]:.6f} {k[1]:.6f} {k[2]:.6f}\n")
                ids.append(used[k])
            f.write(f"f {ids[0]} {ids[1]} {ids[2]}\n")

    for f in sorted(os.listdir(OUT)):
        p = os.path.join(OUT, f)
        print(f"{f:22s} {os.path.getsize(p):>10,} B")


if __name__ == "__main__":
    main()
