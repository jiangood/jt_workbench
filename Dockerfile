# jt_workbench 后台任务 worker（无 Web/无 API/无端口）
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TZ=Asia/Shanghai \
    SYS_DATA_DIR=/data

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime \
    && echo $TZ > /etc/timezone

COPY python/pyproject.toml ./python/
COPY python/src ./python/src
RUN pip install --no-cache-dir ./python

RUN mkdir -p /data
VOLUME ["/data"]

CMD ["jt-worker", "run"]
