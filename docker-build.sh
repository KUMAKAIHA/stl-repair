# 构建并推送多架构镜像到 Docker Hub
#
# 用法：
#   ./docker-build.sh                    # 只构建本地镜像
#   ./docker-build.sh --push             # 构建并推送 :latest + :<version>
#   VERSION=1.1.0 ./docker-build.sh --push
#
# 需要在目标机器上先 docker login（目标机上已登录 registry）
set -euo pipefail

VERSION="${VERSION:-1.1.0}"
IMAGE="${IMAGE:-kumakaiha/stl-repair}"
PUSH=0
[ "${1:-}" = "--push" ] && PUSH=1

cd "$(dirname "${BASH_SOURCE[0]}")"

echo "==> 构建 ${IMAGE}:${VERSION}"
docker build \
  --build-arg PIP_INDEX="${PIP_INDEX:-https://mirrors.aliyun.com/pypi/simple/}" \
  -t "${IMAGE}:${VERSION}" \
  -t "${IMAGE}:latest" \
  .

echo "==> 镜像大小"
docker images "${IMAGE}" --format 'table {{.Repository}}:{{.Tag}}\t{{.Size}}'

if [ "$PUSH" -eq 1 ]; then
  echo "==> 推送到 Docker Hub"
  docker push "${IMAGE}:${VERSION}"
  docker push "${IMAGE}:latest"
  echo "完成：https://hub.docker.com/r/${IMAGE}"
fi
