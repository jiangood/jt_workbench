# jt_workbench 后台服务（Rust jt-server）：提醒邮件定时任务 + 认证配置中心 API + 音乐搜索下载 API（musicdl + 内置 go-music-dl）
FROM rust:1-bookworm AS builder

WORKDIR /src
COPY rust/Cargo.toml rust/Cargo.lock ./
COPY rust/crates ./crates
COPY rust/server ./server
RUN cargo build --release --locked -p jt-server

# 构建 go-music-dl CLI/Web 二进制，供 jt-server 在同一容器内托管启动
FROM golang:1.25-bookworm AS musicdl-builder
ARG GOMUSICDL_VERSION=v1.1.13
ENV CGO_ENABLED=0
RUN git clone --depth 1 --branch "${GOMUSICDL_VERSION}" https://github.com/guohuiyuan/go-music-dl.git /src \
    && cd /src \
    && mkdir -p /out \
    && go build -trimpath -ldflags "-s -w" -o /out/music-dl ./cmd/music-dl \
    && /out/music-dl --help >/dev/null

FROM debian:bookworm-slim

ARG MUSICDL_VERSION=2.14.2
ENV TZ=Asia/Shanghai \
    SYS_DATA_DIR=/data

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends tzdata ca-certificates python3 python3-pip \
    && rm -rf /var/lib/apt/lists/* \
    && pip3 install --no-cache-dir --break-system-packages "musicdl==${MUSICDL_VERSION}" \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime \
    && echo $TZ > /etc/timezone

COPY --from=builder /src/target/release/jt-server /usr/local/bin/jt-server
COPY --from=musicdl-builder /out/music-dl /usr/local/bin/music-dl

RUN mkdir -p /data
VOLUME ["/data"]
EXPOSE 8080

CMD ["jt-server", "run"]
