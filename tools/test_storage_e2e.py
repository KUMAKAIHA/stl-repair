"""综合验收：清理规则 / 重复上传 / 磁盘保护 全流程。

这个脚本在服务器上跑，会真实上传和修复。
"""
import json
import os
import subprocess
import sys
import time

HOST = "http://127.0.0.1:8095"
JOBS = "/opt/stl-repair/data/jobs"
SMALL = "/tmp/testdata/holey.stl"
BIG = "/tmp/tiger2.stl"


def du_tree(path):
    n = 0
    cnt = 0
    for root, _d, files in os.walk(path):
        for f in files:
            cnt += 1
            try:
                n += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return n, cnt


def upload(path):
    out = subprocess.run(
        ["curl", "-sS", "-m", "900", "-F", f"file=@{path}", f"{HOST}/api/upload"],
        capture_output=True, text=True).stdout
    try:
        return json.loads(out)
    except Exception:
        return {"error": out[:200]}


def api(path, method="GET", form=None):
    cmd = ["curl", "-sS", "-m", "600", "-X", method]
    for k, v in (form or {}).items():
        cmd += ["-F", f"{k}={v}"]
    cmd.append(f"{HOST}{path}")
    return subprocess.run(cmd, capture_output=True, text=True).stdout


def main():
    print("=" * 60)
    print("1. 重复上传：同一文件传 5 次，应只占一份空间")
    print("=" * 60)
    ids = []
    for i in range(1, 6):
        m = upload(SMALL)
        if "error" in m:
            print(f"  第 {i} 次失败: {m['error']}")
            continue
        ids.append(m["id"])
        print(f"  第 {i} 次: id={m['id'][:8]}… reused={m.get('reused', False)} "
              f"count={m.get('reuse_count', 0)}")
    print(f"  → 得到 {len(set(ids))} 个不同 id（应为 1）")

    print()
    print("=" * 60)
    print("2. 磁盘占用：单任务现在多大")
    print("=" * 60)
    m = upload(BIG)
    if "error" in m:
        print("  大模型上传失败:", m["error"])
    else:
        jid = m["id"]
        print(f"  id={jid[:8]}… reused={m.get('reused', False)}")
        api(f"/api/repair/{jid}", "POST", {"options": "{}"})
        for _ in range(300):
            s = json.loads(api(f"/api/repair/{jid}/status"))
            if s.get("status") in ("repaired", "failed"):
                break
            time.sleep(2)
        d = os.path.join(JOBS, jid)
        size, cnt = du_tree(d)
        print(f"  → {cnt} 个文件, {size / 1048576:.0f} MB")
        for f in sorted(os.listdir(d)):
            p = os.path.join(d, f)
            print(f"     {os.path.getsize(p) / 1048576:7.1f} MB  {f}")

    print()
    print("=" * 60)
    print("3. 清理效率")
    print("=" * 60)
    t0 = time.time()
    r = json.loads(api("/api/admin/cleanup", "POST"))
    print(f"  耗时 {(time.time() - t0) * 1000:.0f} ms")
    print(f"  {r}")

    print()
    print("=" * 60)
    print("4. 最终状态")
    print("=" * 60)
    df = subprocess.run(["df", "-h", "/"], capture_output=True, text=True).stdout.split("\n")[1]
    print("  磁盘:", df)
    print("  任务数:", len(os.listdir(JOBS)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
