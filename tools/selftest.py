#!/usr/bin/env python3
"""全 API 自检：上传 → 诊断 → 修复（异步+轮询）→ 下载 → 复检。

用法：BASE=http://127.0.0.1:8095 python3 tools/selftest.py [testdata目录]
"""
import json
import os
import struct
import sys
import time
import urllib.request as R
from urllib.error import HTTPError

BASE = os.environ.get("BASE", "http://127.0.0.1:8095")
DATA = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "testdata")

ok = bad = 0


def check(name, cond, info=""):
    global ok, bad
    if cond:
        ok += 1
        print(f"  ✅ {name} {info}")
    else:
        bad += 1
        print(f"  ❌ {name} {info}")
    return cond


def req(path, data=None, ctype=None, timeout=1800):
    r = R.Request(BASE + path, data=data, method="POST" if data else "GET")
    if ctype:
        r.add_header("Content-Type", ctype)
    try:
        with R.urlopen(r, timeout=timeout) as resp:
            return resp.status, resp.read()
    except HTTPError as e:
        return e.code, e.read()


def jreq(path, **kw):
    code, body = req(path, **kw)
    try:
        return code, json.loads(body or b"{}")
    except Exception:
        return code, {}


def upload(path):
    b = "----self" + str(int(time.time() * 1000))
    body = (f"--{b}\r\nContent-Disposition: form-data; name=\"file\"; "
            f"filename=\"{os.path.basename(path)}\"\r\n"
            f"Content-Type: application/octet-stream\r\n\r\n").encode() + \
        open(path, "rb").read() + f"\r\n--{b}--\r\n".encode()
    return jreq("/api/upload", data=body,
                ctype=f"multipart/form-data; boundary={b}")


def repair_and_wait(job_id, opts="{}", timeout=1800):
    """提交并轮询到完成。返回最终 status 响应。"""
    b = "----self" + str(int(time.time() * 1000))
    body = (f"--{b}\r\nContent-Disposition: form-data; name=\"options\"\r\n\r\n"
            f"{opts}\r\n--{b}--\r\n").encode()
    code, acc = jreq(f"/api/repair/{job_id}", data=body,
                     ctype=f"multipart/form-data; boundary={b}")
    if code != 200:
        return {"_http": code, "_body": acc}
    if acc.get("status") == "repaired":
        return acc
    t0 = time.time()
    while time.time() - t0 < timeout:
        code, s = jreq(f"/api/repair/{job_id}/status")
        if code != 200:
            return {"_http": code, "_body": s}
        if s.get("status") == "repaired":
            return s
        if s.get("status") == "failed" or s.get("worker_state") == "error":
            return s
        time.sleep(0.5)
    return {"_timeout": True}


print("=== 健康检查 ===")
code, h = jreq("/api/health")
check("health", code == 200 and h.get("ok"), json.dumps(h.get("pool", {}), ensure_ascii=False))
check("upload limit 1GB", h.get("max_upload_mb") == 1024, f"{h.get('max_upload_mb')}MB")
check("worker pool", h.get("pool", {}).get("workers", 0) >= 2,
      f"workers={h.get('pool', {}).get('workers')}")

print("\n=== 逐文件用例 ===")
for name in sorted(os.listdir(DATA)):
    p = os.path.join(DATA, name)
    if not os.path.isfile(p) or name.startswith("huge"):
        continue
    print(f"\n-- {name}")
    code, meta = upload(p)
    if code != 200:
        check("上传", False, f"HTTP {code} {meta}")
        continue
    check("上传", True, f"{meta['before']['faces']:,} 面")
    jid = meta["id"]

    s = repair_and_wait(jid)
    if not check("修复", s.get("status") == "repaired",
                 f"HTTP {s.get('_http')} {s.get('error', '')[:80]}"):
        continue
    a, b4 = s["after"], s["before"]
    check("输出水密", a["watertight"], f"孔洞 {b4['holes']}→{a['holes']}")
    check("无残留边界", a["boundary_edges"] == 0, f"边界边 {a['boundary_edges']}")
    check("无退化面", a["degenerate_faces"] == 0, f"{a['degenerate_faces']} 个")

    for fmt in ("stl", "obj"):
        code, data = req(f"/api/download/{jid}?fmt={fmt}")
        good = code == 200 and len(data) > 0
        if fmt == "stl" and good:
            n = struct.unpack("<I", data[80:84])[0]
            good = len(data) == 84 + n * 50
        check(f"下载 {fmt.upper()}", good, f"{len(data)}B")

    for w in ("before", "after"):
        code, data = req(f"/api/geometry/{jid}?which={w}")
        good = code == 200
        if good:
            nf, nl = struct.unpack("<II", data[4:12])
            good = 12 + nf * 36 + nl * 24 == len(data)
        check(f"几何 {w}", good, f"{len(data)}B")

    code, logs = jreq(f"/api/logs/{jid}")
    check("日志", code == 200 and len(logs.get("logs", [])) > 0, f"{len(logs.get('logs', []))} 行")

print("\n=== 错误处理 ===")
code, _ = jreq("/api/job/deadbeef")
check("未知任务 404", code == 404, f"HTTP {code}")
code, m = upload(os.path.join(DATA, "boxes.obj"))
if code == 200:
    code, _ = req(f"/api/download/{m['id']}?fmt=stl")
    check("未修复就下载 409", code == 409, f"HTTP {code}")
    s = repair_and_wait(m["id"])
    code, _ = req(f"/api/download/{m['id']}?fmt=stp")
    check("非法 fmt 400", code == 400, f"HTTP {code}")

print(f"\n== 通过 {ok} / 失败 {bad} ==")
sys.exit(0 if bad == 0 else 1)
