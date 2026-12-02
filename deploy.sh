#!/usr/bin/env bash
# 把本地代码同步到已部署的服务器（含 systemd 服务）
#
# 用法：
#   DEPLOY_HOST=user@server DEPLOY_KEY=~/.ssh/id_rsa ./deploy.sh
#
# 所有连接信息都通过环境变量提供，仓库里不保存任何主机名、IP、密钥路径。
set -euo pipefail

: "${DEPLOY_HOST:?请设置 DEPLOY_HOST，例如 DEPLOY_HOST=user@192.0.2.10}"
DEPLOY_KEY="${DEPLOY_KEY:-}"
DEPLOY_PORT="${DEPLOY_PORT:-22}"
REMOTE="${DEPLOY_REMOTE:-/opt/stl-repair}"
LOCAL="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

SSH_OPTS=(-p "$DEPLOY_PORT" -o StrictHostKeyChecking=accept-new)
SCP_OPTS=(-P "$DEPLOY_PORT" -o StrictHostKeyChecking=accept-new)
if [ -n "$DEPLOY_KEY" ]; then
  SSH_OPTS+=(-i "$DEPLOY_KEY")
  SCP_OPTS+=(-i "$DEPLOY_KEY")
fi
SSH=(ssh "${SSH_OPTS[@]}" "$DEPLOY_HOST")
SCP=(scp "${SCP_OPTS[@]}")

echo "==> 语法检查"
python - <<'PY'
import ast
for f in ("server/app.py", "server/mesh_repair.py",
          "server/task_runner.py", "server/repair_worker.py",
          "server/dedup.py", "server/progress.py"):
    ast.parse(open(f, encoding="utf-8").read())
print("python ok")
PY
for f in server/static/app.js server/static/meshcore.js \
         server/static/meshparse.js server/static/repair-worker.js; do
  node --check "$f"
done
echo "js ok"

echo "==> 同步代码"
"${SSH[@]}" "mkdir -p $REMOTE/app/static/vendor/addons/controls \
  $REMOTE/app/static/vendor/addons/loaders $REMOTE/data/jobs"
"${SCP[@]}" server/app.py server/mesh_repair.py server/task_runner.py server/repair_worker.py \
  server/dedup.py server/progress.py \
  "$DEPLOY_HOST:$REMOTE/app/"
"${SCP[@]}" server/static/index.html server/static/app.js server/static/app.css \
  server/static/meshcore.js server/static/meshparse.js server/static/repair-worker.js \
  "$DEPLOY_HOST:$REMOTE/app/static/"

echo "==> 校验前端 vendor 与本地模块"
"${SSH[@]}" "ls $REMOTE/app/static/vendor/three.module.js \
  $REMOTE/app/static/vendor/three.core.js \
  $REMOTE/app/static/vendor/addons/controls/OrbitControls.js \
  $REMOTE/app/static/vendor/addons/loaders/STLLoader.js >/dev/null && echo vendor-ok"
"${SSH[@]}" "ls $REMOTE/app/static/meshcore.js $REMOTE/app/static/meshparse.js \
  $REMOTE/app/static/repair-worker.js >/dev/null && echo local-modules-ok"

echo "==> 重启服务"
"${SSH[@]}" "systemctl restart stl-repair; for i in \$(seq 1 40); do
  curl -sS -m 2 http://127.0.0.1:8095/api/health >/dev/null 2>&1 && break; sleep 0.5; done
  systemctl is-active stl-repair
  curl -sS -m 5 http://127.0.0.1:8095/api/health; echo"
