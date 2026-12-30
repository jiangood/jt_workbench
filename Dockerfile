# jt_workbench 后台服务（Rust jt-server）：提醒邮件定时任务 + 认证配置中心 API + APK 托管
FROM rust:1-bookworm AS builder

WORKDIR /src
COPY rust/Cargo.toml rust/Cargo.lock ./
COPY rust/crates ./crates
COPY rust/server ./server
RUN cargo build --release --locked -p jt-server

FROM debian:bookworm-slim

ENV TZ=Asia/Shanghai \
    SYS_DATA_DIR=/data

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends tzdata ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime \
    && echo $TZ > /etc/timezone

COPY --from=builder /src/target/release/jt-server /usr/local/bin/jt-server

RUN mkdir -p /data
VOLUME ["/data"]
EXPOSE 8080

CMD ["jt-server", "run"]
