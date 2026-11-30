#!/usr/bin/env bash
# 把本地测试模型同步到部署服务器 的 /tmp/testdata（供服务器侧 e2e 使用）
set -euo pipefail
KEY="~/.ssh/id_rsa"
HOST="user@deploy-host"
ssh -i "$KEY" -p 22022 -o StrictHostKeyChecking=no "$HOST" "mkdir -p /tmp/testdata"
for f in "$(dirname "$0")"/testdata/*; do
  scp -i "$KEY" -P 22022 -o StrictHostKeyChecking=no "$f" "$HOST:/tmp/testdata/" >/dev/null
done
ssh -i "$KEY" -p 22022 -o StrictHostKeyChecking=no "$HOST" "ls /tmp/testdata | wc -l"
