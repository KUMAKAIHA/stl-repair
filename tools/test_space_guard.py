"""验证磁盘不足时上传被提前拒绝（HTTP 507），而不是传完才发现。"""
import os
import subprocess
import sys

HOST = "http://127.0.0.1:8095"
BIG = "/tmp/guard_test.bin"


def main():
    df = subprocess.run(["df", "-B1", "/"], capture_output=True, text=True).stdout
    free_gb = int(df.split("\n")[1].split()[3]) / 1024 ** 3
    print(f"当前可用 {free_gb:.1f} GB")

    mb = 800
    print(f"造 {mb}MB 测试文件…")
    with open(BIG, "wb") as f:
        chunk = os.urandom(1024 * 1024)
        for _ in range(mb):
            f.write(chunk)

    # 800MB × 4.5 = 3.6GB，加上 5GB 余量 = 8.6GB > 可用 → 应拒绝
    print(f"预期需要 {mb * 4.5 / 1024:.1f}GB + 5GB 余量 = {mb * 4.5 / 1024 + 5:.1f}GB")
    print("上传中…")
    r = subprocess.run(
        ["curl", "-sS", "-m", "300", "-o", "/tmp/guard_resp.json",
         "-w", "%{http_code}",
         "-F", f"file=@{BIG};filename=guard.stl", f"{HOST}/api/upload"],
        capture_output=True, text=True)
    print("  HTTP:", r.stdout)
    try:
        print("  响应:", open("/tmp/guard_resp.json").read()[:250])
    except Exception as e:
        print("  读响应失败:", e)

    os.remove(BIG)
    return 0


if __name__ == "__main__":
    sys.exit(main())
