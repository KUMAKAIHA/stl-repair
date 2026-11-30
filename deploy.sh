#!/usr/bin/env bash
# 把本地 stlrepair/ 同步到部署服务器（代码 + 前端 + vendor 检查）
# 用法: ./deploy.sh
set -euo pipefail

KEY="~/.ssh/id_rsa"
HOST="user@deploy-host"
PORT="22022"
REMOTE="/opt/stl-repair"
LOCAL="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

SSH=(ssh -i "$KEY" -p "$PORT" -o StrictHostKeyChecking=no "$HOST")
SCP=(scp -i "$KEY" -P "$PORT" -o StrictHostKeyChecking=no)

echo "==> 语法检查"
python - <<'PY'
import ast
for f in ("server/app.py", "server/mesh_repair.py",
          "server/task_runner.py", "server/repair_worker.py"):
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
  "$HOST:$REMOTE/app/"
"${SCP[@]}" server/static/index.html server/static/app.js server/static/app.css \
  server/static/meshcore.js server/static/meshparse.js server/static/repair-worker.js \
  "$HOST:$REMOTE/app/static/"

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
