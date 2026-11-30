# 安装脚本：从零在一台 Debian/Ubuntu 主机上装好本工具
#   bash deploy/install.sh
# 依赖：python3 (+venv)、systemd、node/npm（仅用于取 three.js 前端 vendor）
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/stl-repair}"
PORT="${PORT:-8095}"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "==> 目录 $APP_DIR"
mkdir -p "$APP_DIR/app/static/vendor/addons/controls" "$APP_DIR/app/static/vendor/addons/loaders" "$APP_DIR/data/jobs"

echo "==> Python venv"
if [ ! -x "$APP_DIR/venv/bin/python" ]; then
  python3 -m venv "$APP_DIR/venv"
fi
"$APP_DIR/venv/bin/pip" install -q --upgrade pip
"$APP_DIR/venv/bin/pip" install -q \
  fastapi "uvicorn[standard]" python-multipart \
  trimesh numpy scipy pymeshlab pymeshfix manifold3d scikit-image charset-normalizer

# pymeshlab 需要 libOpenGL（否则部分 filter 加载失败）
if command -v apt-get >/dev/null; then
  apt-get install -y -qq libopengl0 libglu1-mesa >/dev/null 2>&1 || true
fi

echo "==> 系统库（pymeshlab 需要 libOpenGL）"
if command -v apt-get >/dev/null; then
  apt-get install -y -qq libopengl0 libglu1-mesa >/dev/null 2>&1 || true
fi

echo "==> 应用代码"
cp "$SRC/server/app.py" "$SRC/server/mesh_repair.py" \
   "$SRC/server/task_runner.py" "$SRC/server/repair_worker.py" \
   "$SRC/server/dedup.py" "$SRC/server/progress.py" "$APP_DIR/app/"
cp "$SRC/server/static/index.html" "$SRC/server/static/app.js" "$SRC/server/static/app.css" \
   "$SRC/server/static/meshcore.js" "$SRC/server/static/meshparse.js" \
   "$SRC/server/static/repair-worker.js" "$APP_DIR/app/static/"

echo "==> three.js vendor"
V="$APP_DIR/app/static/vendor"
if [ ! -f "$V/three.module.js" ]; then
  TMP=$(mktemp -d)
  ( cd "$TMP" && npm pack three@0.180.0 >/dev/null 2>&1 && tar xzf three-0.180.0.tgz )
  cp "$TMP/package/build/three.module.js" "$TMP/package/build/three.core.js" "$V/"
  cp "$TMP/package/examples/jsm/controls/OrbitControls.js" "$V/addons/controls/"
  cp "$TMP/package/examples/jsm/loaders/STLLoader.js" "$V/addons/loaders/"
  rm -rf "$TMP"
fi

echo "==> systemd"
sed "s|/opt/stl-repair|$APP_DIR|g; s|--port 8095|--port $PORT|" \
  "$SRC/deploy/stl-repair.service" > /etc/systemd/system/stl-repair.service
cp "$SRC/deploy/stl-repair-clean.service" /etc/systemd/system/
cp "$SRC/deploy/stl-repair-clean.timer" /etc/systemd/system/
systemctl enable --now stl-repair-clean.timer >/dev/null 2>&1 || true
systemctl daemon-reload
systemctl enable stl-repair
systemctl restart stl-repair

echo "==> 等待启动"
for i in $(seq 1 30); do
  curl -sS -m 2 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -sS "http://127.0.0.1:$PORT/api/health"; echo
echo "✅ 完成：http://<本机IP>:$PORT/"
