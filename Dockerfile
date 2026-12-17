# ===================================================================
# jt_workbench 多阶段 Docker 构建（Python 后端 + 前端 dist）
# ===================================================================
FROM node:24 AS build-frontend
WORKDIR /build
COPY web/package.json web/package-lock.json ./
RUN npm ci --registry=https://registry.npmmirror.com
COPY web/ ./
RUN npm run build

FROM python:3.11-slim
WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TZ=Asia/Shanghai \
    OPEN_ADMIN_DATA_DIR=/data \
    OPEN_ADMIN_HOST=0.0.0.0 \
    OPEN_ADMIN_PORT=8080 \
    OPEN_ADMIN_ALLOWED_ORIGINS=https://jt.soulsoup.cn,https://tauri.localhost \
    OPEN_ADMIN_SESSION_COOKIE_SAME_SITE=none \
    OPEN_ADMIN_SESSION_COOKIE_SECURE=true \
    OPEN_ADMIN_MAX_UPLOAD_MB=100 \
    OPEN_ADMIN_MAX_SESSIONS=10 \
    OPEN_ADMIN_ALLOW_UPLOAD=doc,docx,xls,xlsx,ppt,pptx,pdf,zip,rar,7z,epub,csv,md,json,txt,log,mp3,m4a,mp4,wav,png,jpg,jpeg,webp,gif \
    JT_WEB_DIST=/app/static

COPY python/pyproject.toml ./python/
COPY python/src ./python/src
RUN pip install --no-cache-dir ./python

COPY --from=build-frontend /build/dist ./static

RUN mkdir -p /data && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone
VOLUME ["/data"]
EXPOSE 8080

CMD ["uvicorn", "jt_workbench.main:build_app", "--factory", "--host", "0.0.0.0", "--port", "8080"]
