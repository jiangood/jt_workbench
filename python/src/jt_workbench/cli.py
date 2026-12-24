from __future__ import annotations

import argparse
import json
import logging
import signal
import sys
import time

import httpx

from jt_workbench import __version__
from jt_workbench.config import (
    load_settings,
    save_baidu_token,
)
from jt_workbench import debug_http
from jt_workbench.models import init_database
from jt_workbench.scheduler import JOBS, Scheduler, execute_job, resolve_job
from jt_workbench.services import baidu_pan
from jt_workbench.services import migration as migration_service
from jt_workbench.services import reminder as reminder_service
from jt_workbench.util import read_json_file

logger = logging.getLogger("jt_workbench")


def _setup_logging(level: str | None = None) -> None:
    text = (level or "INFO").upper()
    logging.basicConfig(
        level=getattr(logging, text, logging.INFO),
        format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
        stream=sys.stdout,
    )
    root = logging.getLogger()
    if debug_http.RUNTIME.logs not in root.handlers:
        root.addHandler(debug_http.RUNTIME.logs)
    # httpx 的 INFO 日志会输出完整 URL（含百度 access_token），降级为 WARNING。
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)


def _device_auth(settings) -> int:
    cfg = baidu_pan.BaiduConfig.from_settings(settings)
    missing = cfg.missing()
    if missing:
        print("百度网盘配置不完整，请先设置环境变量或配置文件：" + "、".join(missing))
        return 1
    auth_base = "https://openapi.baidu.com"
    with httpx.Client(timeout=30.0, follow_redirects=True) as client:
        resp = client.get(
            f"{auth_base}/oauth/2.0/device/code",
            params={
                "response_type": "device_code",
                "client_id": cfg.app_key,
                "scope": baidu_pan.OAUTH_SCOPE,
            },
        )
        try:
            payload = resp.json()
        except ValueError:
            payload = {}
        device_code = str(payload.get("device_code") or "").strip()
        user_code = str(payload.get("user_code") or "").strip()
        if resp.status_code >= 400 or not device_code or not user_code:
            print("获取设备码失败：" + (payload.get("error_description") or payload.get("error") or f"HTTP {resp.status_code}"))
            return 1
        verification_url = str(payload.get("verification_url") or "https://openapi.baidu.com/device").strip()
        qrcode_url = str(payload.get("qrcode_url") or "").strip()
        auth_url = f"{verification_url}?display=mobile&code={user_code}"
        expires_in = int(payload.get("expires_in") or 300)
        interval = max(3, int(payload.get("interval") or 5))
        print("请在浏览器或百度 App 中打开以下地址完成授权：")
        print(f"  {auth_url}")
        if qrcode_url:
            print(f"二维码：{qrcode_url}")
        print(f"用户码：{user_code}（{expires_in} 秒内有效）")
        deadline = time.time() + expires_in
        while time.time() < deadline:
            time.sleep(interval)
            poll = client.get(
                f"{auth_base}/oauth/2.0/token",
                params={
                    "grant_type": "device_token",
                    "code": device_code,
                    "client_id": cfg.app_key,
                    "client_secret": cfg.secret_key,
                },
            )
            try:
                data = poll.json()
            except ValueError:
                data = {}
            access_token = str(data.get("access_token") or "").strip()
            if access_token:
                try:
                    token_expires = int(data.get("expires_in") or 2592000)
                except (TypeError, ValueError):
                    token_expires = 2592000
                save_baidu_token(
                    settings,
                    {
                        "app_key": cfg.app_key,
                        "access_token": access_token,
                        "refresh_token": data.get("refresh_token"),
                        "expires_at": time.time() + token_expires,
                        "scope": data.get("scope"),
                        "authorized_paths": data.get("authorized_paths") or [],
                        "updated_at": time.time(),
                        "revoked": False,
                    },
                )
                print("百度网盘授权成功，令牌已保存到 " + str(settings.token_path))
                return 0
            err = str(data.get("error_description") or data.get("error") or "").strip()
            lower = err.lower()
            if not err or any(word in lower for word in ("pending", "slow", "wait", "未授权")):
                continue
            print("授权失败：" + err)
            return 1
    print("授权已过期，请重新执行 auth")
    return 1


def _print_status(settings) -> dict:
    baidu = baidu_pan.BaiduBackend(settings)
    try:
        baidu_status = baidu.status()
    except Exception as exc:
        baidu_status = {"configured": False, "authorized": False, "error": str(exc)}
    flags = read_json_file(settings.data_dir / "migration-state.json") or {}
    data = {
        "version": __version__,
        "dataDir": str(settings.data_dir),
        "dbPath": str(settings.db_path),
        "configPath": str(settings.config_path),
        "tokenPath": str(settings.token_path),
        "legacyDbPath": str(settings.legacy_db_path),
        "legacyDbExists": settings.legacy_db_path.is_file(),
        "baidu": {
            "configured": bool(baidu_status.get("configured")),
            "authorized": bool(baidu_status.get("authorized")),
            "appName": baidu_status.get("appName"),
            "rootPath": baidu_status.get("rootPath"),
            "missing": baidu_status.get("missing") or [],
            "error": baidu_status.get("error"),
        },
        "migration": flags,
        "jobs": {
            name: {"label": job.label, "minutes": list(job.minutes), "hours": list(job.hours) if job.hours else None}
            for name, job in JOBS.items()
        },
    }
    print(json.dumps(data, ensure_ascii=False, indent=2))
    return data


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="jt-worker", description="jt_workbench 后台任务 worker")
    parser.add_argument("--data-dir", help="数据目录（默认 /data 或 SYS_DATA_DIR）")
    parser.add_argument("--log-level", default="INFO")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("run", help="常驻运行定时任务调度器")
    once = sub.add_parser("run-once", help="立即执行一次指定任务")
    once.add_argument("job", help="任务名：" + " / ".join(JOBS))
    migrate = sub.add_parser("migrate", help="从旧 open-admin 数据库迁移数据到网盘")
    migrate.add_argument("--force", action="store_true", help="忽略已完成标记重新迁移")
    zsxq = sub.add_parser("zsxq", help="手动执行知识星球任务")
    zsxq.add_argument("action", choices=["sync", "comments", "backfill"])
    sub.add_parser("status", help="输出配置与数据状态")
    sub.add_parser("auth", help="百度网盘设备码授权")
    sub.add_parser("send-test-mail", help="发送一封测试提醒邮件")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    _setup_logging(args.log_level)
    settings = load_settings(args.data_dir)
    init_database(settings)

    if args.command == "status":
        _print_status(settings)
        return 0
    if args.command == "auth":
        return _device_auth(settings)
    if args.command == "migrate":
        result = migration_service.migrate_legacy(settings, logger, force=args.force)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1 if result.get("errors") else 0
    if args.command == "send-test-mail":
        try:
            reminder_service.send_mail(
                settings,
                "【提醒】邮件通道测试",
                "<p>这是一封来自个人工作台的测试邮件。</p>"
                "<p style='color:#999;font-size:12px'>收到这封邮件说明提醒通道可用。</p>",
            )
            print("测试邮件已发送")
            return 0
        except Exception as exc:
            print("测试邮件发送失败：" + str(exc))
            return 1
    if args.command in ("run-once", "zsxq"):
        mapping = {
            "sync": "zsxqSync",
            "comments": "zsxqCommentBackfill",
            "backfill": "zsxqBackfill",
        }
        job_name = mapping.get(args.action, "zsxqSync") if args.command == "zsxq" else args.job
        try:
            job = resolve_job(job_name)
        except KeyError as exc:
            print(str(exc))
            return 2
        migration_service.migrate_legacy_auto(settings, logger)
        message = execute_job(settings, job, logger)
        print(message)
        return 1 if message.startswith("执行异常") else 0
    if args.command == "run":
        debug_http.start_debug_server(settings, logger)
        debug_http.RUNTIME.migration_running = True
        debug_http.RUNTIME.migration_started_at = time.time()
        try:
            migration_service.migrate_legacy_auto(settings, logger)
        finally:
            debug_http.RUNTIME.migration_running = False
            debug_http.RUNTIME.migration_finished_at = time.time()
        scheduler = Scheduler(settings, logger)

        def _handle_signal(_signum, _frame):
            logger.info("收到停止信号，正在退出…")
            scheduler.stop()

        signal.signal(signal.SIGTERM, _handle_signal)
        signal.signal(signal.SIGINT, _handle_signal)
        scheduler.run_forever()
        return 0
    parser.print_help()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
