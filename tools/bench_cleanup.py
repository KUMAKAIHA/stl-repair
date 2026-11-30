"""清理效率实测：造 200 个假任务目录，测清理耗时。

这个脚本只在服务器上跑（会写 /opt/stl-repair/data/jobs）。
"""
import json
import os
import shutil
import subprocess
import sys
import time

JOBS = "/opt/stl-repair/data/jobs"
HOST = "http://127.0.0.1:8095"


def du_tree(path):
    n = 0
    for root, _d, files in os.walk(path):
        for f in files:
            try:
                n += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return n


def make_fake_jobs(count, files_per=3, mb_per=2):
    os.makedirs(JOBS, exist_ok=True)
    made = 0
    for i in range(count):
        d = os.path.join(JOBS, f"fake{i:04d}")
        if os.path.exists(d):
            continue
        os.makedirs(d, exist_ok=True)
        for k in range(files_per):
            with open(os.path.join(d, f"blob{k}.bin"), "wb") as f:
                f.write(b"x" * (mb_per * 1024 * 1024))
        with open(os.path.join(d, "meta.json"), "w") as f:
            json.dump({"id": f"fake{i:04d}", "status": "uploaded", "sha": "deadbeef"}, f)
        made += 1
    return made


def bench(label):
    t0 = time.time()
    out = subprocess.run(["curl", "-sS", "-m", "120", "-X", "POST",
                          f"{HOST}/api/admin/cleanup"],
                         capture_output=True, text=True).stdout
    dt = time.time() - t0
    print(f"  {label}: {dt * 1000:.0f} ms   {out.strip()[:110]}")
    return dt


def main():
    before = len(os.listdir(JOBS)) if os.path.isdir(JOBS) else 0
    print(f"当前 {before} 个真实任务目录")

    n = make_fake_jobs(200)
    print(f"造了 {n} 个假任务目录（每个 6MB）")
    print(f"目录总体积 {du_tree(JOBS) / 1048576:.0f} MB")

    bench("第 1 次清理（冷缓存）")
    bench("第 2 次清理（热缓存）")

    for i in range(200):
        shutil.rmtree(os.path.join(JOBS, f"fake{i:04d}"), ignore_errors=True)
    print(f"清掉假目录，剩 {len(os.listdir(JOBS))} 个")
    return 0


if __name__ == "__main__":
    sys.exit(main())
