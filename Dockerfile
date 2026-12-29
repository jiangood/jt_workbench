# jt_workbench 后台服务（Rust jt-server）：提醒邮件定时任务 + 认证配置中心 API + 音乐搜索下载 API（musicdl）
FROM rust:1-bookworm AS builder

WORKDIR /src
COPY rust/Cargo.toml rust/Cargo.lock ./
COPY rust/crates ./crates
COPY rust/server ./server
RUN cargo build --release --locked -p jt-server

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

RUN mkdir -p /data
VOLUME ["/data"]
EXPOSE 8080

CMD ["jt-server", "run"]
