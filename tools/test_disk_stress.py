"""压力测试：模拟真实使用节奏，看磁盘会不会被撑爆。

场景：3 个大模型（92MB）+ 若干小模型，每个都修复一次，
验证 TTL / 数量 / 容量 / 磁盘余量四重清理能否扛住。
"""
import json
import os
import shutil
import subprocess
import sys
import time

HOST = "http://127.0.0.1:8095"
JOBS = "/opt/stl-repair/data/jobs"
BIG = "/tmp/tiger2.stl"


def df_free_gb():
    out = subprocess.run(["df", "-B1", "/"], capture_output=True, text=True).stdout
    return int(out.split("\n")[1].split()[3]) / 1024 ** 3


def jobs_size_mb():
    n = 0
    for root, _d, files in os.walk(JOBS):
        for f in files:
            try:
                n += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return n / 1048576


def upload(path):
    out = subprocess.run(
        ["curl", "-sS", "-m", "900", "-F", f"file=@{path}", f"{HOST}/api/upload"],
        capture_output=True, text=True).stdout
    try:
        return json.loads(out)
    except Exception:
        return {"error": out[:200]}


def repair_and_wait(jid, limit=400):
    subprocess.run(["curl", "-sS", "-m", "60", "-X", "POST", "-F", "options={}",
                    f"{HOST}/api/repair/{jid}"], capture_output=True)
    for _ in range(limit):
        s = json.loads(subprocess.run(
            ["curl", "-sS", f"{HOST}/api/repair/{jid}/status"],
            capture_output=True, text=True).stdout)
        if s.get("status") in ("repaired", "failed"):
            return s.get("status")
        time.sleep(2)
    return "timeout"


def main():
    print(f"起始: 磁盘可用 {df_free_gb():.1f} GB, 任务目录 {jobs_size_mb():.0f} MB, "
          f"{len(os.listdir(JOBS))} 个任务")
    print()

    # 造 3 个"不同"的大模型（改一个字节让哈希不同）
    variants = []
    base = open(BIG, "rb").read(2048)
    for i in range(3):
        p = f"/tmp/vari{i}.stl"
        data = bytearray(open(BIG, "rb").read())
        data[0] = 0x41 + i          # 改文件头，内容哈希不同
        open(p, "wb").write(data)
        variants.append(p)
        print(f"  变体 {i}: {p} ({len(data) / 1048576:.0f} MB)")

    print("\n依次上传 + 修复 3 个大模型：")
    for i, p in enumerate(variants):
        m = upload(p)
        if "error" in m:
            print(f"  [{i}] 上传被拒: {m['error'][:120]}")
            continue
        jid = m["id"]
        st = repair_and_wait(jid)
        print(f"  [{i}] id={jid[:8]}… reused={m.get('reused', False)} 修复={st}  "
              f"磁盘={df_free_gb():.1f}GB  任务目录={jobs_size_mb():.0f}MB")
        os.remove(p)

    print(f"\n结束: 磁盘可用 {df_free_gb():.1f} GB, 任务目录 {jobs_size_mb():.0f} MB, "
          f"{len(os.listdir(JOBS))} 个任务")
    return 0


if __name__ == "__main__":
    sys.exit(main())
