#!/usr/bin/env bash
# 把本地测试模型同步到部署机器的 /tmp/testdata（供服务器侧 e2e 使用）
#
# 用法：
#   DEPLOY_HOST=user@server DEPLOY_KEY=~/.ssh/id_rsa ./sync-testdata.sh
set -euo pipefail

: "${DEPLOY_HOST:?请设置 DEPLOY_HOST，例如 DEPLOY_HOST=user@192.0.2.10}"
KEY="${DEPLOY_KEY:-}"
PORT="${DEPLOY_PORT:-22}"

SSH_OPTS=(-p "$PORT" -o StrictHostKeyChecking=accept-new)
SCP_OPTS=(-P "$PORT" -o StrictHostKeyChecking=accept-new)
if [ -n "$KEY" ]; then
  SSH_OPTS+=(-i "$KEY")
  SCP_OPTS+=(-i "$KEY")
fi

ssh "${SSH_OPTS[@]}" "$DEPLOY_HOST" "mkdir -p /tmp/testdata"
for f in "$(dirname "$0")"/testdata/*; do
  [ -f "$f" ] || continue
  scp "${SCP_OPTS[@]}" "$f" "$DEPLOY_HOST:/tmp/testdata/" >/dev/null
done
ssh "${SSH_OPTS[@]}" "$DEPLOY_HOST" "ls /tmp/testdata | wc -l"
