#!/usr/bin/env python3
"""并行验证：同时提交 N 个任务，观察真实并发度、内存与耗时。

用法：
  python tools/watch_pool.py --jobs id1,id2,id3 --submit
  python tools/watch_pool.py --jobs id1,id2 --no-submit   # 只观察已在跑的任务
"""
import argparse
import json
import sys
import time
import urllib.request as R
from urllib.error import HTTPError, URLError

BASE = "http://127.0.0.1:8095"


def get(path, timeout=60):
    try:
        with R.urlopen(BASE + path, timeout=timeout) as r:
            return json.loads(r.read() or b"{}")
    except HTTPError as e:
        try:
            return json.loads(e.read() or b"{}")
        except Exception:
            return {}
    except URLError:
        return {"_offline": True}


def post(path, timeout=180):
    req = R.Request(BASE + path, data=b"", method="POST")
    try:
        with R.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b"{}")
    except HTTPError as e:
        try:
            return json.loads(e.read() or b"{}")
        except Exception:
            return {}
    except URLError:
        return {"_offline": True}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--jobs", required=True, help="逗号分隔的 job id")
    ap.add_argument("--submit", action="store_true")
    ap.add_argument("--timeout", type=int, default=1800)
    ap.add_argument("--interval", type=float, default=3.0)
    args = ap.parse_args()

    ids = [j.strip() for j in args.jobs.split(",") if j.strip()]
    h = get("/api/health")
    p0 = h.get("pool", {})
    print(f"池: workers={p0.get('workers')} eff={p0.get('effective_workers')} "
          f"mem_budget={p0.get('mem_budget_gb')}G avail={p0.get('mem_available_gb')}G")

    if args.submit:
        print("\n--- 同时提交 ---")
        for j in ids:
            r = post(f"/api/repair/{j}")
            print(f"  {j[:8]} {r.get('status')} pos={r.get('queue_position')} "
                  f"mem={r.get('mem_gb')}G")

    print("\n--- 采样 ---")
    t0 = time.time()
    peak_run, peak_mem, offline = 0, 0.0, 0
    done, last = {}, -999
    while True:
        snap = get("/api/pool")
        if snap.get("_offline"):
            offline += 1
            print(f"  t+{time.time()-t0:6.1f}s  服务暂不可达（第 {offline} 次）")
            if offline > 20:
                print("  服务持续不可达，退出")
                return 2
            time.sleep(3)
            continue
        offline = 0
        peak_run = max(peak_run, snap.get("running", 0))
        peak_mem = max(peak_mem, snap.get("mem_used_gb", 0))
        el = time.time() - t0
        if el - last >= 6 or el < 3:
            print(f"  t+{el:6.1f}s  running={snap.get('running')} "
                  f"queued={snap.get('queued')} "
                  f"mem={snap.get('mem_used_gb')}/{snap.get('mem_budget_gb')}G")
            last = el
        for j in ids:
            if j in done:
                continue
            s = get(f"/api/repair/{j}/status")
            if s.get("status") == "repaired":
                done[j] = s
        if len(done) == len(ids):
            break
        if time.time() - t0 > args.timeout:
            print("  超时退出")
            break
        time.sleep(args.interval)

    total = time.time() - t0
    print(f"\n峰值并发 {peak_run} 路，峰值内存 {peak_mem:.1f}G")
    print(f"{'job':10s} {'状态':10s} {'服务端':>9s} {'面数':>11s}  水密")
    srv = []
    for j in ids:
        s = done.get(j) or get(f"/api/repair/{j}/status")
        a = s.get("after") or {}
        secs = s.get("repair_seconds") or 0
        srv.append(secs)
        print(f"{j[:8]:10s} {str(s.get('status')):10s} {secs:>8.1f}s "
              f"{a.get('faces', 0):>11,}  {a.get('watertight')}")
    serial = sum(srv)
    print(f"\n串行估计 {serial:.1f}s → 并行墙钟 {total:.1f}s，加速 "
          f"{(serial / total if total else 0):.2f}×")
    return 0


if __name__ == "__main__":
    sys.exit(main())
