#!/usr/bin/env python3
"""验证重复上传是否复用同一个任务目录（不新建、不重复占盘）。"""
import json
import os
import subprocess
import sys

HOST = "http://127.0.0.1:8095"
FILE = "/tmp/testdata/messy.stl"
JOBS = "/opt/stl-repair/data/jobs"


def du(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return total


def upload():
    out = subprocess.run(
        ["curl", "-sS", "-m", "180", "-F", f"file=@{FILE}", f"{HOST}/api/upload"],
        capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def main():
    before_dirs = sorted(os.listdir(JOBS)) if os.path.isdir(JOBS) else []
    before_size = du(JOBS) if os.path.isdir(JOBS) else 0
    print(f"上传前: {len(before_dirs)} 个任务, {before_size / 1048576:.1f} MB")

    ids = []
    for i in range(1, 4):
        m = upload()
        ids.append(m["id"])
        print(f"  第 {i} 次: id={m['id']}  reused={m.get('reused', False)}  "
              f"reuse_count={m.get('reuse_count', 0)}")

    after_dirs = sorted(os.listdir(JOBS)) if os.path.isdir(JOBS) else []
    after_size = du(JOBS) if os.path.isdir(JOBS) else 0
    print(f"\n上传后: {len(after_dirs)} 个任务, {after_size / 1048576:.1f} MB")

    ok = (len(set(ids)) == 1)
    print(f"\n三次拿到同一个 id: {ok}  ({len(set(ids))} 个不同 id)")
    print(f"目录数变化: {len(before_dirs)} → {len(after_dirs)}  "
          f"({'未新建 ✅' if len(after_dirs) <= len(before_dirs) else '新建了 ❌'})")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
