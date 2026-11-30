#!/usr/bin/env python3
"""生成大模型测试用例（默认不随仓库提供）。

用法：
  python tools/make_huge.py                    # 1.3M 面（63MB）
  python tools/make_huge.py out.stl 8          # 指定输出与细分级别（8 ≈ 1.31M 面）
  python tools/make_huge.py out.stl 9          # 9 ≈ 5.2M 面
"""
import os
import sys

import trimesh


def main():
    args = sys.argv[1:]
    out = args[0] if args else os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "testdata", "huge_1.3m.stl")
    subdiv = int(args[1]) if len(args) > 1 else 8
    os.makedirs(os.path.dirname(out), exist_ok=True)
    m = trimesh.creation.icosphere(subdivisions=subdiv)
    m.apply_scale(60)                                # 直径 120mm
    data = trimesh.exchange.stl.export_stl(m)
    with open(out, "wb") as f:
        f.write(data)
    print(f"{out}  {len(m.faces):,} faces  {len(data)/1e6:.1f} MB")


if __name__ == "__main__":
    main()
