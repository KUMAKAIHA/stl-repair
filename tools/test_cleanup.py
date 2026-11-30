"""验证清理规则：TTL / 数量上限 / 总容量 / 磁盘余量。

直接对 app 模块的常量打补丁，模拟各种触发条件。
"""
import os
import shutil
import sys
import time

BASE = '/opt/stl-repair'
sys.path.insert(0, f'{BASE}/app')
os.environ.setdefault('STLREPAIR_DATA', f'{BASE}/data')

import app as A  # noqa: E402

JOBS = A.DATA / 'jobs'


def mkjob(name, size_kb=64, age_hours=0):
    d = JOBS / name
    d.mkdir(parents=True, exist_ok=True)
    (d / 'meta.json').write_text('{}')
    (d / 'blob.bin').write_bytes(b'x' * (size_kb * 1024))
    if age_hours:
        ts = time.time() - age_hours * 3600
        os.utime(d, (ts, ts))


def reset():
    for d in JOBS.iterdir() if JOBS.exists() else []:
        if d.is_dir():
            shutil.rmtree(d, ignore_errors=True)


print('=== 1. TTL 清理 ===')
reset()
for i in range(4):
    mkjob(f'old{i}', 64, age_hours=8)
for i in range(3):
    mkjob(f'new{i}', 64, age_hours=0)
print('  before:', len(list(JOBS.iterdir())), 'dirs')
A.JOB_TTL = 6 * 3600
r = A.cleanup_old_jobs()
print('  cleanup:', r)
left = sorted(p.name for p in JOBS.iterdir())
print('  after :', len(left), left)
assert len(left) == 3 and all(n.startswith('new') for n in left), 'TTL 清理不正确'

print('\n=== 2. 数量上限 ===')
reset()
for i in range(8):
    mkjob(f'j{i}', 16, age_hours=-i * 0.01)  # 依次略新
A.JOB_TTL = 6 * 3600
A.JOB_MAX_COUNT = 3
A.JOB_MAX_BYTES = 10 ** 12
A.DISK_MIN_FREE = 0
r = A.cleanup_old_jobs()
print('  cleanup:', r)
left = sorted(p.name for p in JOBS.iterdir())
print('  after :', len(left), left)
assert len(left) == 3, f'数量上限清理不正确，剩 {len(left)}'

print('\n=== 3. 总容量上限 ===')
reset()
for i in range(6):
    mkjob(f'k{i}', 100, age_hours=-i * 0.01)   # 每个 100KB
A.JOB_MAX_COUNT = 100
A.JOB_MAX_BYTES = 250 * 1024                # 只允许约 2.5 个
r = A.cleanup_old_jobs()
print('  cleanup:', r)
left = list(JOBS.iterdir())
total = sum(sum(f.stat().st_size for f in p.iterdir()) for p in left)
print(f'  after : {len(left)} dirs, {total/1024:.0f} KB')
assert total <= 250 * 1024, f'总容量仍超限 {total}'

print('\n=== 4. 磁盘余量过低（模拟）===')
reset()
for i in range(3):
    mkjob(f'm{i}', 32, age_hours=-i * 0.01)
A.JOB_MAX_COUNT = 100
A.JOB_MAX_BYTES = 10 ** 12
A.DISK_MIN_FREE = 10 ** 18   # 不可能达到 → 必须一路删到只剩 1 个
r = A.cleanup_old_jobs()
print('  cleanup:', r)
left = list(JOBS.iterdir())
print('  after :', len(left))
assert len(left) <= 1, f'磁盘强制清理不正确，剩 {len(left)}'

print('\n=== 5. 全清接口 ===')
reset()
for i in range(4):
    mkjob(f'n{i}', 32)
r = A.cleanup_all()
print('  cleanup_all:', r)
print('  after :', len(list(JOBS.iterdir())))
assert len(list(JOBS.iterdir())) == 0

reset()
print('\n✅ 清理规则全部通过')
