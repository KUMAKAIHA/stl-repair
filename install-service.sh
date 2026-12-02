#!/usr/bin/env bash
# 安装 / 更新 stl-repair 的 systemd 服务（含定时清理），并启动
#
# 用法（在目标服务器上执行，或远程执行）：
#   远程：DEPLOY_HOST=user@server DEPLOY_KEY=~/.ssh/id_rsa ./install-service.sh
#   本机：sudo bash install-service.sh
#
# 所有连接信息都通过环境变量提供，仓库里不保存任何主机名、IP、密钥路径。
set -euo pipefail

KEY="${DEPLOY_KEY:-}"
HOST="${DEPLOY_HOST:-}"
PORT="${DEPLOY_PORT:-22}"
UNIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/deploy"

run_here() {
  # 本机安装：直接复制文件
  local root_dir
  root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  local app_dir="${APP_DIR:-/opt/stl-repair}"
  mkdir -p "$app_dir/app/static/vendor/addons/controls" "$app_dir/app/static/vendor/addons/loaders" \
           "$app_dir/data/jobs" /etc/systemd/system
  cp "$root_dir/server/app.py" "$root_dir/server/mesh_repair.py" \
     "$root_dir/server/task_runner.py" "$root_dir/server/repair_worker.py" \
     "$root_dir/server/dedup.py" "$root_dir/server/progress.py" "$app_dir/app/"
  cp "$root_dir/server/static/index.html" "$root_dir/server/static/app.js" \
     "$root_dir/server/static/app.css" "$root_dir/server/static/meshcore.js" \
     "$root_dir/server/static/meshparse.js" "$root_dir/server/static/repair-worker.js" \
     "$app_dir/app/static/"
  cp "$UNIT_DIR/stl-repair.service" "$UNIT_DIR/stl-repair-clean.service" \
     "$UNIT_DIR/stl-repair-clean.timer" /etc/systemd/system/
  systemctl daemon-reload
  systemctl enable --now stl-repair stl-repair-clean.timer
  systemctl is-active stl-repair
}

if [ -z "$HOST" ]; then
  echo "==> 本机安装"
  run_here
  exit 0
fi

SSH_OPTS=(-p "$PORT" -o StrictHostKeyChecking=accept-new)
if [ -n "$KEY" ]; then SSH_OPTS+=(-i "$KEY"); fi
SSH=(ssh "${SSH_OPTS[@]}" "$HOST")
SCP_OPTS=(-P "$PORT" -o StrictHostKeyChecking=accept-new)
if [ -n "$KEY" ]; then SCP_OPTS+=(-i "$KEY"); fi
SCP=(scp "${SCP_OPTS[@]}")
REMOTE="${DEPLOY_REMOTE:-/opt/stl-repair}"

echo "==> 同步代码"
"${SSH[@]}" "mkdir -p $REMOTE/app/static $REMOTE/app/static/vendor/addons/controls \
  $REMOTE/app/static/vendor/addons/loaders /etc/systemd/system $REMOTE/data/jobs"
"${SCP[@]}" server/app.py server/mesh_repair.py server/task_runner.py server/repair_worker.py \
  server/dedup.py server/progress.py "$HOST:$REMOTE/app/"
"${SCP[@]}" server/static/index.html server/static/app.js server/static/app.css \
  server/static/meshcore.js server/static/meshparse.js server/static/repair-worker.js \
  "$HOST:$REMOTE/app/static/"
"${SCP[@]}" deploy/stl-repair.service deploy/stl-repair-clean.service \
  deploy/stl-repair-clean.timer "$HOST:/etc/systemd/system/"

echo "==> 启用服务"
"${SSH[@]}" "systemctl daemon-reload; systemctl enable --now stl-repair stl-repair-clean.timer; \
  systemctl is-active stl-repair"
