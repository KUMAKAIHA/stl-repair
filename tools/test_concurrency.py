#!/usr/bin/env python3
"""并发与排队测试：验证进程池的并行能力。

用法：
  BASE=http://127.0.0.1:8095 python tools/test_concurrency.py
  BASE=... python tools/test_concurrency.py --big   # 用 2 个大模型（需先上传）
"""
import json
import os
import sys
import time
import urllib.request as R
from urllib.error import HTTPError

BASE = os.environ.get("BASE", "http://127.0.0.1:8095")
DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "testdata")
ok = bad = 0


def check(name, cond, info=""):
    global ok, bad
    if cond:
        ok += 1
        print(f"  ✅ {name} {info}")
    else:
        bad += 1
        print(f"  ❌ {name} {info}")


def jreq(path, data=None, ctype=None, timeout=600):
    r = R.Request(BASE + path, data=data, method="POST" if data else "GET")
    if ctype:
        r.add_header("Content-Type", ctype)
    try:
        with R.urlopen(r, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except Exception:
            return e.code, {}


def upload(path):
    b = "----conc" + str(int(time.time() * 1000))
    body = (f"--{b}\r\nContent-Disposition: form-data; name=\"file\"; "
            f"filename=\"{os.path.basename(path)}\"\r\n"
            f"Content-Type: application/octet-stream\r\n\r\n").encode() + \
        open(path, "rb").read() + f"\r\n--{b}--\r\n".encode()
    return jreq("/api/upload", body, f"multipart/form-data; boundary={b}")


def submit(jid):
    b = "----conc" + str(int(time.time() * 1000))
    body = (f"--{b}\r\nContent-Disposition: form-data; name=\"options\"\r\n\r\n"
            f"{{}}\r\n--{b}--\r\n").encode()
    return jreq(f"/api/repair/{jid}", body, f"multipart/form-data; boundary={b}")


def wait_all(ids, timeout=1200):
    t0 = time.time()
    done, peak = {}, 0
    while len(done) < len(ids) and time.time() - t0 < timeout:
        code, snap = jreq("/api/pool")
        if code == 200:
            peak = max(peak, snap.get("running", 0))
        for j in ids:
            if j in done:
                continue
            code, s = jreq(f"/api/repair/{j}/status")
            if s.get("status") in ("repaired", "failed"):
                done[j] = s
        time.sleep(0.3)
    return done, peak, time.time() - t0


def main():
    print("=== 池配置 ===")
    code, h = jreq("/api/health")
    pool = h.get("pool", {})
    print(f"  workers={pool.get('workers')} mem_budget={pool.get('mem_budget_gb')}G "
          f"queue_limit={pool.get('queue_limit')} "
          f"mem_avail={pool.get('mem_available_gb')}G")
    check("worker 数 ≥ 2", pool.get("workers", 0) >= 2, f"{pool.get('workers')}")
    check("支持排队", pool.get("queue_limit", 0) > 0, f"{pool.get('queue_limit')}")

    print("\n=== 3 个小任务同时提交：应 3 路并行 ===")
    jobs = []
    for name in ("messy.stl", "holey.stl", "flipped.stl"):
        p = os.path.join(DATA, name)
        if not os.path.exists(p):
            continue
        code, m = upload(p)
        if code != 200:
            print(f"  跳过 {name}: {m}")
            continue
        jobs.append(m["id"])
    if not jobs:
        print("  没有测试文件")
        return 1

    positions = []
    for j in jobs:
        code, acc = submit(j)
        positions.append(acc.get("queue_position"))
        check("提交 accepted", code == 200 and acc.get("status") in ("accepted", "repaired"),
              str(acc.get("status")))
    check("有空位时排队位次都为 1", all(p in (1, None) for p in positions), str(positions))

    done, peak, wall = wait_all(jobs)
    check("全部完成", len(done) == len(jobs), f"{len(done)}/{len(jobs)}")
    check("峰值并发 = 任务数", peak >= min(len(jobs), pool.get("workers", 1)), f"{peak} 路")
    srv = sum((s.get("repair_seconds") or 0) for s in done.values())
    print(f"  串行估计 {srv:.1f}s → 并行墙钟 {wall:.1f}s")
    check("并行不劣于串行", wall <= srv + 8, f"{wall:.1f}s vs {srv:.1f}s")

    print("\n=== 重复提交同一任务应幂等 ===")
    j0 = jobs[0]
    code, a1 = submit(j0)
    code2, a2 = submit(j0)
    check("重复提交不报错", code == 200 and code2 == 200, f"{code}/{code2}")

    print(f"\n== 通过 {ok} / 失败 {bad} ==")
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
