#!/usr/bin/env python3
"""生成边界用例：
  - solid_header.stl : 二进制 STL，但 80 字节 header 以 "solid" 开头（常见误判陷阱）
  - textured.obj     : 带 vt / vn / usemtl 的四边形 OBJ
纯标准库，无依赖。
"""
import os
import struct

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "testdata")
os.makedirs(OUT, exist_ok=True)


def box_tris(a=10.0):
    # 立方体 12 个三角面，外向法向
    v = [(0, 0, 0), (a, 0, 0), (a, a, 0), (0, a, 0),
         (0, 0, a), (a, 0, a), (a, a, a), (0, a, a)]
    quads = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4),
             (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]
    tris = []
    for q in quads:
        p0, p1, p2, p3 = (v[i] for i in q)
        tris.append((p0, p1, p2))
        tris.append((p0, p2, p3))
    return tris


def main():
    tris = box_tris()
    with open(os.path.join(OUT, "solid_header.stl"), "wb") as f:
        f.write(b"solid exported by SomeCAD".ljust(80, b" "))
        f.write(struct.pack("<I", len(tris)))
        for t in tris:
            f.write(struct.pack("<3f", 0, 0, 1))
            for p in t:
                f.write(struct.pack("<3f", *p))
            f.write(struct.pack("<H", 0))

    with open(os.path.join(OUT, "textured.obj"), "w", encoding="utf-8") as f:
        f.write("# textured quad obj\nmtllib none.mtl\n"
                "o Part\n"
                "v 0 0 0\nv 2 0 0\nv 2 2 0\nv 0 2 0\n"
                "vt 0 0\nvt 1 0\nvt 1 1\nvt 0 1\n"
                "vn 0 0 1\nusemtl red\n"
                "f 1/1/1 2/2/1 3/3/1 4/4/1\n")

    for n in ("solid_header.stl", "textured.obj"):
        p = os.path.join(OUT, n)
        print(f"{n:20s} {os.path.getsize(p):>8,} B")


if __name__ == "__main__":
    main()
