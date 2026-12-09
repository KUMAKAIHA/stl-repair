# syntax=docker/dockerfile:1

# ---------- 阶段 1：构建 Python 依赖轮子 ----------
FROM python:3.12-slim-bookworm AS wheels

ARG PIP_INDEX=https://mirrors.aliyun.com/pypi/simple/
ENV PIP_INDEX_URL=${PIP_INDEX} \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential gcc g++ \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt /tmp/requirements.txt
# --retries/--timeout：阿里云 mirror 偶发读超时会让整个构建白跑十几分钟，
# 加大重试次数和单次超时；--prefer-binary 优先拿预编译 wheel，省编译时间。
RUN pip wheel --wheel-dir /wheels -r /tmp/requirements.txt \
        --retries 10 --timeout 120 --prefer-binary

# ---------- 阶段 2：运行镜像 ----------
FROM python:3.12-slim-bookworm AS runtime

LABEL org.opencontainers.image.title="STL/OBJ Mesh Repair" \
      org.opencontainers.image.description="Dual-mode STL/OBJ mesh repair: browser-local (WASM/JS) or server-side (MeshLab + MeshFix)" \
      org.opencontainers.image.source="https://github.com/kumakaiha/stl-repair" \
      org.opencontainers.image.documentation="https://github.com/kumakaiha/stl-repair/blob/main/docs/INSTALL.md" \
      org.opencontainers.image.licenses="MIT"

# ========== 可调参数（全部可用 -e 覆盖） ==========
# 上传与容量
ENV STLREPAIR_MAX_UPLOAD=1073741824 \
    STLREPAIR_MAX_BYTES=32212254720 \
    STLREPAIR_MIN_FREE=5368709120 \
# 文件保留时长与任务数
    STLREPAIR_TTL=21600 \
    STLREPAIR_MAX_JOBS=200 \
# 并行度与内存
    STLREPAIR_WORKERS=3 \
    STLREPAIR_MEM_BUDGET_GB=10 \
    STLREPAIR_MEM_RESERVE_GB=3.5 \
    STLREPAIR_MEM_HARD_CAP_GB=13 \
    STLREPAIR_MAX_QUEUE=40 \
    STLREPAIR_TASKS_PER_CHILD=25 \
# 数据目录
    STLREPAIR_DATA=/data \
# Python
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

# pymeshlab 需要 libGL/libOpenGL/libGLU（headless 也要，它链接了 OpenGL）；
# curl 供 healthcheck 用
RUN apt-get update && apt-get install -y --no-install-recommends \
        libgl1 libopengl0 libglu1-mesa libgomp1 libxrender1 libxext6 curl \
    && rm -rf /var/lib/apt/lists/*

COPY --from=wheels /wheels /wheels
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --no-index --find-links=/wheels -r /tmp/requirements.txt \
    && rm -rf /wheels /tmp/requirements.txt

WORKDIR /app
COPY server/ /app/

# 非 root 运行；/data 需要可写
RUN useradd -m -u 10001 -s /usr/sbin/nologin stlrepair \
    && mkdir -p /data/jobs \
    && chown -R stlrepair:stlrepair /data /app

USER stlrepair

EXPOSE 8095

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8095/api/health || exit 1

# 单 Web 进程：修复任务本身在子进程池里并行，多 worker 会各自起池、内存翻倍
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8095", \
     "--workers", "1", "--proxy-headers", "--forwarded-allow-ips", "*"]
