#!/usr/bin/env bash
# 安装/更新 stl-repair 的 systemd 服务（含定时清理），并启动
set -euo pipefail
KEY="~/.ssh/id_rsa"
HOST="user@deploy-host"
SSH=(ssh -i "$KEY" -p 22022 -o StrictHostKeyChecking=no "$HOST")
UNIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/deploy"

echo "==> 同步代码"
"${SSH[@]}" "mkdir -p /opt/stl-repair/app/static /etc/systemd/system"
scp -i "$KEY" -P 22022 -o StrictHostKeyChecking=no \
  server/app.py server/mesh_repair.py server/task_runner.py server/repair_worker.py \
  server/dedup.py server/progress.py \
  "$HOST:/opt/stl-repair/app/" >/dev/null
scp -i "$KEY" -P 22022 -o StrictHostKeyChecking=no \
  server/static/index.html server/static/app.js server/static/app.css \
  server/static/meshcore.js server/static/meshparse.js server/static/repair-worker.js \
  "$HOST:/opt/stl-repair/app/static/" >/dev/null

echo "==> 同步 systemd unit"
WINUNIT="$(cygpath -w "$UNIT_DIR/stl-repair.service" 2>/dev/null || echo "$UNIT_DIR/stl-repair.service")"
scp -i "$KEY" -P 22022 -o StrictHostKeyChecking=no \
  "$WINUNIT" \
  "$HOST:/etc/systemd/system/stl-repair.service" >/dev/null

echo "==> 重启服务"
"${SSH[@]}" bash -s <<'EOS'
set -e
systemctl daemon-reload
systemctl enable stl-repair >/dev/null 2>&1 || true
systemctl restart stl-repair
for i in $(seq 1 60); do
  curl -sS -m 2 http://127.0.0.1:8095/api/health >/dev/null 2>&1 && break
  sleep 0.5
done
systemctl is-active stl-repair
curl -sS -m 5 http://127.0.0.1:8095/api/health
echo
EOS
