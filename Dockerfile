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
    OPEN_ADMIN_PROFILE=prod \
    JT_WEB_DIST=/app/static

COPY python/pyproject.toml ./python/
COPY python/src ./python/src
RUN pip install --no-cache-dir ./python

# 非代码资源（配置与菜单）统一放在 resources/ 下
COPY resources ./resources
COPY --from=build-frontend /build/dist ./static

RUN mkdir -p /data && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone
VOLUME ["/data"]
EXPOSE 8080

CMD ["uvicorn", "jt_workbench.main:build_app", "--factory", "--host", "0.0.0.0", "--port", "8080"]
