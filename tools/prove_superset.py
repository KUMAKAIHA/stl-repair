#!/usr/bin/env python3
"""服务器严格超集差分验证（默认连接 202 测试机，不碰 211 生产）。

对每个模型：
  1. 用服务器内置的同一份本地 repair-worker.js（Node CLI）得到本地结果；
  2. 通过真实 HTTP /api/upload → /api/repair → /api/download 得到服务器结果；
  3. 从导出的 STL 重新精确统计并比较统一几何评分。

断言：只要本地成功（闭合、无非流形、通过形状闸门），服务器也必须成功，
且服务器评分 <= 本地评分（数值容差 1e-6）。本地失败而服务器成功，证明服务器
覆盖了本地盲区；两边都失败则记录失败，不冒充通过。
"""
from __future__ import annotations
import argparse, json, os, subprocess, sys, tempfile, time, urllib.request, urllib.parse, uuid
from pathlib import Path
import trimesh

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'server'))
import geometry_eval as ge

DEFAULT_BASE = 'http://192.168.100.202:8095'


def upload(base: str, path: Path) -> dict:
    data = path.read_bytes(); boundary = '----proof' + uuid.uuid4().hex
    parts = [f'--{boundary}\r\n'.encode(), f'Content-Disposition: form-data; name="file"; filename="{path.name}"\r\n'.encode(),
             b'Content-Type: application/octet-stream\r\n\r\n', data, f'\r\n--{boundary}--\r\n'.encode()]
    req = urllib.request.Request(base + '/api/upload', data=b''.join(parts),
                                 headers={'Content-Type': f'multipart/form-data; boundary={boundary}'})
    with urllib.request.urlopen(req, timeout=180) as r:
        return json.load(r)


def server_repair(base: str, path: Path, timeout_s=360) -> tuple[Path, dict, dict]:
    meta = upload(base, path); jid = meta['id']
    body = urllib.parse.urlencode({'options': '{}'}).encode()
    req = urllib.request.Request(f'{base}/api/repair/{jid}', data=body,
                                 headers={'Content-Type': 'application/x-www-form-urlencoded'})
    with urllib.request.urlopen(req, timeout=30) as r:
        acc = json.load(r)
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        with urllib.request.urlopen(f'{base}/api/repair/{jid}/status', timeout=30) as r:
            st = json.load(r)
        if st.get('status') == 'repaired' or st.get('worker_state') == 'done':
            break
        if st.get('status') == 'failed' or st.get('worker_state') == 'error':
            raise RuntimeError(st.get('error') or 'server failed')
        time.sleep(1.5)
    else:
        raise TimeoutError('server repair timeout')
    fd, out = tempfile.mkstemp(suffix='_server.stl', prefix='proof_')
    os.close(fd)
    with urllib.request.urlopen(f'{base}/api/download/{jid}?fmt=stl', timeout=180) as r:
        Path(out).write_bytes(r.read())
    return Path(out), st, meta


def report(path: Path) -> dict:
    m = trimesh.load(str(path), filetype='stl', process=True, force='mesh')
    return ge.geometry_report(m)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default=DEFAULT_BASE)
    ap.add_argument('--inputs', nargs='+', required=True)
    ap.add_argument('--json-out')
    args = ap.parse_args()
    node = os.environ.get('NODE_BIN', 'node')
    cli = ROOT / 'server' / 'js' / 'repair_cli.mjs'
    results = []
    for inp in map(Path, args.inputs):
        base_rep = report(inp); row = {'name': inp.name}
        with tempfile.TemporaryDirectory(prefix='proof_suite_') as td:
            local_out = Path(td) / 'local.stl'
            t0 = time.time()
            cp = subprocess.run([node, str(cli), str(inp), str(local_out)], capture_output=True, text=True, timeout=240)
            row['local_seconds'] = round(time.time() - t0, 2)
            local_ok = cp.returncode == 0 and local_out.exists() and local_out.stat().st_size > 84
            row['local_ran'] = local_ok
            if local_ok:
                lr = report(local_out); lg, lreasons = ge.geometry_gate(base_rep, lr)
                row['local'] = {k: (round(float(v), 5) if isinstance(v, (float, int)) and k != 'faces' else v)
                                for k, v in lr.items() if k != 'ext'}
                row['local']['closed'] = lr['closed']; row['local']['gate_ok'] = lg
                row['local_score'] = round(float(ge.geometry_score(base_rep, lr)), 8)
                local_success = bool(lr['closed'] and lg)
            else:
                row['local_error'] = (cp.stderr or cp.stdout or '')[-240:]; local_success = False
            srv_out, st, meta = server_repair(args.base, inp)
            row['server_seconds'] = round(float(st.get('repair_seconds') or 0), 2)
            sr = report(srv_out); sg, sreasons = ge.geometry_gate(base_rep, sr)
            row['server'] = {k: (round(float(v), 5) if isinstance(v, (float, int)) and k != 'faces' else v)
                             for k, v in sr.items() if k != 'ext'}
            row['server']['closed'] = sr['closed']; row['server']['gate_ok'] = sg
            row['server_score'] = round(float(ge.geometry_score(base_rep, sr)), 8)
            row['server_job'] = meta.get('id'); row['server_path'] = st.get('after', {}).get('path')
            if local_success:
                row['verdict'] = 'PASS_SUPERSET' if (sr['closed'] and sg and row['server_score'] <= row['local_score'] + 1e-6) else 'FAIL_SUPERSET'
            else:
                row['verdict'] = 'SERVER_EXTRA' if (sr['closed'] and sg) else ('LOCAL_PARTIAL' if local_ok else 'BOTH_FAIL')
            os.unlink(srv_out)
        results.append(row)
        print(f"{row['name']:<20} {row['verdict']:<15} local={row['local_score'] if local_ok else 'fail'} server={row['server_score']} jobs={row['server_job']}")
    passed = all(r['verdict'] in ('PASS_SUPERSET', 'SERVER_EXTRA') for r in results)
    summary = {'base': args.base, 'all_pass': passed, 'results': results}
    if args.json_out:
        Path(args.json_out).write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding='utf-8')
    print('ALL_PASS' if passed else 'HAS_NONPASS')
    return 0 if passed else 1

if __name__ == '__main__':
    raise SystemExit(main())
