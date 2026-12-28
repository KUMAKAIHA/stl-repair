"""API 模式功能组回归脚本（只在测试服务器运行）。

用法：python tools/api_audit.py http://192.168.100.202:8095 [--keep]
会创建独立测试任务，完成上传/诊断/修复/进度/预览/下载/变换/缓存/错误契约检查。
默认结束后调用 cleanup?all=true 清空该测试实例任务；生产实例不要运行写测试。
"""
from __future__ import annotations

import io
import json
import math
import struct
import sys
import time

import requests
import trimesh

BASE = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "http://192.168.100.202:8095"
KEEP = "--keep" in sys.argv
RESULTS = []


def check(group, name, ok, detail=""):
    RESULTS.append((group, name, bool(ok), str(detail)))
    print(("PASS" if ok else "FAIL") + f" [{group}] {name}" + (f": {detail}" if detail else ""), flush=True)
    return bool(ok)


def upload(name, data, expect=200, mime="application/octet-stream"):
    r = requests.post(BASE + "/api/upload", files={"file": (name, data, mime)}, timeout=120)
    check("upload", f"{name} -> {expect}", r.status_code == expect, f"got {r.status_code} {r.text[:100]!r}")
    return r


def submit(jid, opts=None, form=True, expect=200):
    kw = {"data": {"options": json.dumps(opts or {}, ensure_ascii=False)}} if form else {"json": opts or {}}
    r = requests.post(BASE + f"/api/repair/{jid}", timeout=30, **kw)
    check("repair", f"submit options={opts or {}} -> {expect}", r.status_code == expect, f"got {r.status_code} {r.text[:100]!r}")
    return r


def wait_done(jid, timeout=120):
    seen = []
    t0 = time.time()
    while time.time() - t0 < timeout:
        s = requests.get(BASE + f"/api/repair/{jid}/status", timeout=20).json()
        p = s.get("progress")
        if p and (not seen or seen[-1] != (p.get("pct"), p.get("stage"))):
            seen.append((p.get("pct"), p.get("stage")))
            print(f"  progress {p.get('pct')}% {p.get('stage')} elapsed={p.get('elapsed')}", flush=True)
        if s.get("status") in ("repaired", "failed") or s.get("worker_state") in ("done", "error"):
            return s, seen
        time.sleep(0.35)
    return s, seen


def decode_bin(data):
    assert data[:4] == b"MGR1"
    nf, nl = struct.unpack("<II", data[4:12])
    return nf, nl, len(data), 12 + nf * 9 * 4 + nl * 6 * 4


def main():
    root = __file__.replace("\\", "/").rsplit("/tools/", 1)[0] + "/tools/testdata/"
    healthy = open(root + "healthy.stl", "rb").read()
    holey = open(root + "holey.stl", "rb").read()

    # 这是独立测试实例的回归：先清理上次残留，确保“上传/未修复/复用”断言
    # 不受旧任务状态影响；生产实例禁止运行此写测试。
    requests.post(BASE + "/api/admin/cleanup?all=true", timeout=30)
    r = requests.get(BASE + "/api/health", timeout=15)
    h = r.json()
    check("health", "GET /api/health", r.status_code == 200 and h.get("ok") is True
          and h.get("meshlab") and h.get("meshfix"), f"version-pool workers={h.get('pool',{}).get('workers')}")
    check("health", "pool budget fields", all(k in h.get("pool", {}) for k in ("workers", "effective_workers", "mem_budget_gb", "running", "queued")), str(list(h.get("pool", {}).keys())))
    rp = requests.get(BASE + "/api/pool", timeout=15)
    check("health", "GET /api/pool", rp.status_code == 200 and "running" in rp.json(), rp.text[:100])
    ro = requests.get(BASE + "/openapi.json", timeout=15)
    paths = ro.json().get("paths", {}) if ro.status_code == 200 else {}
    required = ["/api/health", "/api/upload", "/api/repair/{job_id}", "/api/repair/{job_id}/status",
                "/api/job/{job_id}", "/api/logs/{job_id}", "/api/download/{job_id}",
                "/api/geometry/{job_id}", "/api/pool", "/api/admin/cleanup"]
    check("discovery", "OpenAPI exposes core routes", all(p in paths for p in required), f"{len(paths)} paths")
    rd = requests.get(BASE + "/api/docs", timeout=15)
    check("discovery", "Swagger UI /api/docs", rd.status_code == 200 and "swagger" in rd.text.lower(), f"got {rd.status_code}")
    r404 = requests.get(BASE + "/api/not-a-route", timeout=15)
    check("discovery", "unknown route JSON 404", r404.status_code == 404 and "application/json" in r404.headers.get("content-type", ""), str(r404.status_code))

    # ---- upload / diagnosis group ----
    upload("empty.stl", b"", expect=400)
    upload("notes.txt", b"plain text, not a mesh", expect=400)
    upload("garbage.stl", b"this is not a mesh", expect=400)
    r = upload("api_healthy.stl", healthy)
    if r.status_code != 200:
        return
    meta = r.json(); jid = meta["id"]
    check("upload", "diagnosis fields", meta.get("before", {}).get("watertight") is True
          and meta.get("before", {}).get("bodies") == 1 and isinstance(meta.get("defects_before"), list), str(meta.get("defects_before")))
    r2 = upload("api_healthy.stl", healthy).json()
    check("upload", "content-hash reuse", r2.get("id") == jid and r2.get("reused") is True, f"reuse_count={r2.get('reuse_count')}")

    # job/status/preview before repair
    rj = requests.get(BASE + f"/api/job/{jid}", timeout=15)
    check("job", "GET /api/job metadata", rj.status_code == 200 and rj.json().get("id") == jid and "logs" not in rj.json(), f"status={rj.json().get('status')}")
    rs = requests.get(BASE + f"/api/repair/{jid}/status", timeout=15).json()
    check("job", "uploaded status", rs.get("status") == "uploaded", str(rs.get("status")))
    for fmt, expect in [("bin", 200), ("json", 200)]:
        rg = requests.get(BASE + f"/api/geometry/{jid}?which=before&lod=low&fmt={fmt}", timeout=30)
        if fmt == "bin" and rg.status_code == 200:
            nf, nl, got, exp = decode_bin(rg.content)
            check("preview", "geometry before bin framing", nf == 5120 and got == exp, f"faces={nf} lines={nl} bytes={got}/{exp}")
        elif fmt == "json":
            check("preview", "geometry before json framing", rg.status_code == 200 and len(rg.json().get("positions", [])) == nf * 9, f"got {rg.status_code}")
        else:
            check("preview", f"geometry before {fmt}", rg.status_code == expect, f"got {rg.status_code}")
    ra = requests.get(BASE + f"/api/geometry/{jid}?which=after", timeout=15)
    check("preview", "after geometry 409 before repaired", ra.status_code == 409, str(ra.status_code))
    rp = requests.get(BASE + f"/api/preview/{jid}?which=before", timeout=15)
    check("preview", "legacy /api/preview honest status", rp.status_code in (200, 404, 410), str(rp.status_code))
    for query in ("which=middle", "fmt=xml", "lod=middle"):
        rg = requests.get(BASE + f"/api/geometry/{jid}?{query}", timeout=15)
        check("validation", f"geometry bad params {query} ->400", rg.status_code == 400, str(rg.status_code))

    # ---- options validation / repair / progress ----
    rbad = requests.post(BASE + f"/api/repair/{jid}", data={"options": "{broken"}, timeout=15)
    check("validation", "malformed options JSON rejected 400/422", rbad.status_code in (400, 422), f"got {rbad.status_code}")
    rbad2 = requests.post(BASE + f"/api/repair/{jid}", data={"options": "[1,2,3]"}, timeout=15)
    check("validation", "non-object options rejected 400", rbad2.status_code == 400, f"got {rbad2.status_code}")
    submit("not-a-job", {}, expect=404)
    # healthy model: fast repair
    submit(jid, {}, form=True)
    final, seen = wait_done(jid, 90)
    check("repair", "healthy repair completes", final.get("status") == "repaired" and final.get("after", {}).get("watertight") is True,
          f"faces={final.get('after',{}).get('faces')} sec={final.get('repair_seconds')}")
    check("progress", "terminal progress reaches 100% / 完成", bool(final.get("progress")) and final["progress"].get("pct") == 100 and final["progress"].get("stage") == "完成", str(final.get("progress")))
    rcol = requests.post(BASE + f"/api/repair/{jid}/collect", timeout=15)
    check("job", "POST /collect compatibility equals status", rcol.status_code == 200 and rcol.json().get("status") == "repaired", str(rcol.status_code))
    rl = requests.get(BASE + f"/api/logs/{jid}", timeout=15)
    check("job", "logs returned after done", rl.status_code == 200 and len(rl.json().get("logs", [])) > 0, f"{len(rl.json().get('logs', []))} lines")
    rj2 = requests.get(BASE + f"/api/job/{jid}", timeout=15).json()
    check("job", "job metadata settled", rj2.get("status") == "repaired" and rj2.get("after", {}).get("faces") == 5120, str(rj2.get("status")))

    # ---- repaired previews ----
    for lod in ("low", "full"):
        rg = requests.get(BASE + f"/api/geometry/{jid}?which=after&lod={lod}&fmt=bin", timeout=60)
        if rg.status_code == 200:
            nf, nl, got, exp = decode_bin(rg.content)
            check("preview", f"geometry after {lod}", nf > 0 and got == exp, f"faces={nf} bytes={got}/{exp}")
        else:
            check("preview", f"geometry after {lod}", False, str(rg.status_code))
    # after changing options status must not remain stale 'repaired'
    submit(jid, {"smooth_iters": 1}, form=True)
    rst = requests.get(BASE + f"/api/repair/{jid}/status", timeout=15).json()
    check("cache", "new options invalidate old status", rst.get("status") in ("queued", "uploaded") or rst.get("worker_state") in ("queued", "running"), f"status={rst.get('status')} ws={rst.get('worker_state')}")
    old_prog = rst.get("progress")
    check("cache", "old progress not inherited on requeue", not (old_prog and old_prog.get("pct") == 100 and rst.get("status") != "repaired"), str(old_prog))
    final2, _ = wait_done(jid, 90)
    check("cache", "changed-options repair completes", final2.get("status") == "repaired", str(final2.get("status")))

    # ---- export group (healthy result unchanged) ----
    for fmt in ("stl", "obj"):
        rr = requests.get(BASE + f"/api/download/{jid}?fmt={fmt}&which=after", timeout=30)
        ok = rr.status_code == 200 and len(rr.content) > 100
        if ok:
            try:
                m = trimesh.load(io.BytesIO(rr.content), file_type=fmt, force="mesh", process=True)
                ok = len(m.faces) > 0 and m.is_watertight
                detail = f"bytes={len(rr.content)} faces={len(m.faces)} watertight={m.is_watertight}"
            except Exception as e:
                ok, detail = False, type(e).__name__ + ": " + str(e)
        else:
            detail = f"HTTP {rr.status_code}"
        check("export", f"download after {fmt}", ok, detail)
    # before OBJ should be a real OBJ regardless original upload format
    rb = requests.get(BASE + f"/api/download/{jid}?fmt=obj&which=before", timeout=30)
    looks_obj = rb.content.lstrip()[:1] in (b"v", b"#", b"o", b"g") and b"\n" in rb.content
    check("export", "which=before fmt=obj converts original STL to OBJ", rb.status_code == 200 and looks_obj, f"got {rb.status_code}, head={rb.content[:24]!r}")
    # transform: target world bbox + rotation + drop
    rt = requests.get(BASE + f"/api/download/{jid}?fmt=stl&target_size=90,60,30&rotate=0,90,0&drop=1&which=before", timeout=60)
    if rt.status_code == 200:
        mt = trimesh.load(io.BytesIO(rt.content), file_type="stl", force="mesh", process=True)
        ext = [float(x) for x in mt.extents]
        check("export", "target_size+rotate+drop result", abs(ext[0]-90) < 0.05 and abs(ext[1]-60) < 0.05 and abs(ext[2]-30) < 0.05 and abs(float(mt.bounds[0][2])) < 0.05, f"ext={ext} minZ={mt.bounds[0][2]}")
    else:
        check("export", "target_size+rotate+drop result", False, f"HTTP {rt.status_code}")
    for query in ("fmt=stl&target_size=1,2", "fmt=stl&target_size=1,0,2", "fmt=glb", "fmt=stl&rotate=a,b,c"):
        rr = requests.get(BASE + f"/api/download/{jid}?{query}", timeout=20)
        check("validation", f"download bad params {query} ->400", rr.status_code == 400, str(rr.status_code))
    rw = requests.get(BASE + f"/api/download/{jid}?which=middle", timeout=20)
    check("validation", "download bad which rejected 400", rw.status_code == 400, str(rw.status_code))
    # OBJ upload: both before and after can be exported as STL or OBJ
    robj = upload("api_holey.obj", open(root + "holey.obj", "rb").read())
    if robj.status_code == 200:
        oid = robj.json()["id"]
        for fmt in ("obj", "stl"):
            rr = requests.get(BASE + f"/api/download/{oid}?fmt={fmt}&which=before", timeout=30)
            check("export", f"OBJ original which=before fmt={fmt}", rr.status_code == 200 and len(rr.content) > 100 and rr.content.lstrip()[:1] not in (b"MGR1",), f"bytes={len(rr.content)}")
    for path in (f"/api/job/nope", f"/api/logs/nope", f"/api/download/nope", f"/api/geometry/nope"):
        rr = requests.get(BASE + path, timeout=15)
        check("errors", f"unknown job {path} ->404 JSON", rr.status_code == 404 and "application/json" in rr.headers.get("content-type", ""), str(rr.status_code))

    if not KEEP:
        rc = requests.post(BASE + "/api/admin/cleanup?all=true", timeout=30)
        check("maintenance", "cleanup all on test host", rc.status_code == 200, rc.text[:160])
        h2 = requests.get(BASE + "/api/health", timeout=15).json()
        check("maintenance", "health after cleanup", h2.get("ok") is True and h2.get("jobs") == 0, f"jobs={h2.get('jobs')}")
    bad = [x for x in RESULTS if not x[2]]
    print(f"\nSUMMARY total={len(RESULTS)} pass={len(RESULTS)-len(bad)} fail={len(bad)}")
    for g, n, _, d in bad:
        print(f"  FAIL [{g}] {n}: {d}")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
