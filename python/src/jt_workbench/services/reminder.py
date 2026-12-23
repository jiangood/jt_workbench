from __future__ import annotations

import base64
import calendar
import json
import re
import smtplib
import socket
import ssl
import threading
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from email.message import EmailMessage
from email.utils import formataddr
from typing import Any
from urllib.parse import unquote, urlparse
from zoneinfo import ZoneInfo

from lunar_python import Solar

from jt_workbench.errors import BusinessException
from jt_workbench.netdisk_paths import (
    LEGACY_REMINDERS_SIDECAR,
    PREVIOUS_REMINDERS_SIDECAR,
    REMINDERS_SIDECAR,
)
from jt_workbench.services import object_storage
from jt_workbench.util import read_json_file, write_json_atomic

SHANGHAI = ZoneInfo("Asia/Shanghai")
DEFAULT_LOOKAHEAD_DAYS = 400
PREVIEW_LOOKAHEAD_DAYS = 366 * 5
WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
DEFAULT_TIME = (9, 0)

SCAN_LOCK = threading.Lock()

MAIL_PROVIDERS: dict[str, dict[str, Any]] = {
    "qq": {"host": "smtp.qq.com", "port": 465, "ssl": True, "starttls": False},
    "exmail": {"host": "smtp.exmail.qq.com", "port": 465, "ssl": True, "starttls": False},
    "163": {"host": "smtp.163.com", "port": 465, "ssl": True, "starttls": False},
    "126": {"host": "smtp.126.com", "port": 465, "ssl": True, "starttls": False},
    "outlook": {"host": "smtp.office365.com", "port": 587, "ssl": False, "starttls": True},
    "gmail": {"host": "smtp.gmail.com", "port": 587, "ssl": False, "starttls": True},
    "aliyun": {"host": "smtp.qiye.aliyun.com", "port": 465, "ssl": True, "starttls": False},
}


@dataclass
class Reminder:
    id: str = ""
    title: str | None = None
    description: str | None = None
    type: str | None = None
    lunar: bool = False
    lunar_month: int | None = None
    lunar_day: int | None = None
    lunar_leap: bool = False
    remind_offsets: int | None = None
    remind_offsets_json: str | None = None
    remind_at: str | None = None
    event_date: date | None = None
    enabled: bool = True
    created_at: int | None = None
    updated_at: int | None = None


def normalize_type(value: str | None) -> str:
    return (value or "").strip().lower()


def parse_offsets_json(raw: str | None) -> list[int]:
    result: list[int] = []
    if raw:
        for part in str(raw).split(","):
            try:
                value = int(part.strip())
            except ValueError:
                continue
            if value >= 0 and value not in result:
                result.append(value)
    return result


def offsets_of(row: Reminder | dict) -> list[int]:
    if isinstance(row, dict):
        raw = row.get("remindOffsetsJson")
        single = row.get("remindOffsets")
    else:
        raw = row.remind_offsets_json
        single = row.remind_offsets
    offsets = parse_offsets_json(raw)
    if not offsets and single is not None:
        try:
            offsets = [max(0, int(single))]
        except (TypeError, ValueError):
            offsets = [0]
    if not offsets:
        offsets = [0]
    return offsets


def _parse_date(value: Any) -> date | None:
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    text = str(value).strip()
    if not text:
        return None
    try:
        return date.fromisoformat(text[:10])
    except ValueError:
        return None


def _to_int(value: Any) -> int | None:
    if value is None or value == "":
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def parse_reminder(data: dict) -> Reminder:
    lunar = bool(data.get("lunar"))
    kind = normalize_type(data.get("type"))
    if lunar:
        kind = "yearly"
    offsets = offsets_of(data)
    offsets_json = ",".join(str(v) for v in offsets)
    remind_at = normalize_time(data.get("remindAt")) or "09:00"
    return Reminder(
        id=str(data.get("id") or ""),
        title=str(data.get("title") or "").strip() or None,
        description=str(data.get("description") or "").strip() or None,
        type=kind or None,
        lunar=lunar,
        lunar_month=_to_int(data.get("lunarMonth")) if lunar else None,
        lunar_day=_to_int(data.get("lunarDay")) if lunar else None,
        lunar_leap=bool(data.get("lunarLeap")) if lunar else False,
        remind_offsets=max(offsets) if offsets else 0,
        remind_offsets_json=offsets_json,
        remind_at=_normalize_remind_at(remind_at),
        event_date=None if lunar else _parse_date(data.get("eventDate")),
        enabled=True if data.get("enabled") is None else bool(data.get("enabled")),
        created_at=_to_int(data.get("createdAt")),
        updated_at=_to_int(data.get("updatedAt")),
    )


def _lunar_of(day: date):
    return Solar.fromYmd(day.year, day.month, day.day).getLunar()


def _clamp_day(anchor: date, day: date) -> int:
    return min(anchor.day, calendar.monthrange(day.year, day.month)[1])


def matches(row: Reminder, day: date) -> bool:
    if row is None or day is None:
        return False
    if bool(row.lunar):
        if normalize_type(row.type) != "yearly":
            return False
        month = row.lunar_month
        lunar_day = row.lunar_day
        if month is None or lunar_day is None:
            return False
        want_month = -int(month) if bool(row.lunar_leap) else int(month)
        try:
            lunar = _lunar_of(day)
            return int(lunar.getMonth()) == want_month and int(lunar.getDay()) == int(lunar_day)
        except Exception:
            return False
    anchor = row.event_date
    if anchor is None or day < anchor:
        return False
    kind = normalize_type(row.type)
    if kind == "":
        return day == anchor
    if kind == "daily":
        return True
    if kind == "weekly":
        return (day - anchor).days % 7 == 0
    if kind == "monthly":
        return day.day == _clamp_day(anchor, day)
    if kind == "yearly":
        return day.month == anchor.month and day.day == _clamp_day(anchor, day)
    return False


def next_occurrence(row: Reminder, start: date, lookahead_days: int = DEFAULT_LOOKAHEAD_DAYS) -> date | None:
    if row is None or start is None:
        return None
    anchor = row.event_date
    if anchor is not None and anchor > start + timedelta(days=lookahead_days):
        return anchor
    limit = start + timedelta(days=max(0, lookahead_days))
    current = start
    while current <= limit:
        if matches(row, current):
            return current
        current += timedelta(days=1)
    return None


def due_occurrence(row: Reminder, today: date, offsets: list[int]) -> date | None:
    for offset in offsets:
        candidate = today + timedelta(days=max(0, int(offset)))
        if matches(row, candidate):
            return candidate
    return None


def preview_occurrences(payload: dict) -> list[dict]:
    lunar = bool(payload.get("lunar"))
    row = parse_reminder(payload)
    row.lunar = lunar
    row.type = "yearly" if lunar else (str(payload.get("type") or "").strip() or None)
    row.event_date = None if lunar else _parse_date(payload.get("eventDate"))
    row.lunar_month = _to_int(payload.get("lunarMonth")) if lunar else None
    row.lunar_day = _to_int(payload.get("lunarDay")) if lunar else None
    row.lunar_leap = bool(payload.get("lunarLeap")) and lunar
    if lunar and (row.lunar_month is None or row.lunar_day is None):
        return []
    if not lunar and row.event_date is None:
        return []
    today = datetime.now(SHANGHAI).date()
    cursor = today
    result: list[dict] = []
    for _ in range(3):
        next_day = next_occurrence(row, cursor, PREVIEW_LOOKAHEAD_DAYS)
        if next_day is None:
            break
        item = {
            "date": next_day.isoformat(),
            "weekday": WEEKDAYS[next_day.weekday()],
            "days": (next_day - today).days,
        }
        if lunar:
            try:
                lunar_day = _lunar_of(next_day)
                item["lunar"] = f"{lunar_day.getMonthInChinese()}月{lunar_day.getDayInChinese()}"
            except Exception:
                pass
        result.append(item)
        cursor = next_day + timedelta(days=1)
    return result


def _normalize_remind_at(value: str | None) -> str | None:
    text = (value or "").strip()
    if not text:
        return "09:00"
    return text if re.match(r"^([01]\d|2[0-3]):[0-5]\d$", text) else None


def normalize_time(value: str | None) -> str | None:
    return _normalize_remind_at(value)


def _parse_time(value: str | None) -> tuple[int, int]:
    text = (value or "").strip()
    if not text:
        return DEFAULT_TIME
    try:
        hour, minute = text.split(":", 1)
        return int(hour), int(minute)
    except Exception:
        return DEFAULT_TIME


def _escape(value: str | None) -> str:
    if value is None:
        return ""
    return (
        str(value)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def _repeat_label(kind: str | None) -> str:
    if not kind or not kind.strip():
        return "单次"
    return {"daily": "每天", "weekly": "每周", "monthly": "每月", "yearly": "每年"}.get(
        kind.lower(), kind
    )


def _offset_label(offsets: list[int]) -> str:
    leads = sorted({o for o in offsets if o > 0}, reverse=True)
    if not leads:
        return "当天提醒"
    text = "提前 " + "/".join(str(v) for v in leads)
    return text + (" 天 + 当天" if 0 in offsets else " 天")


def _build_html(row: Reminder, occurrence: date, today: date, offsets: list[int]) -> str:
    parts = [f"<p><strong>{_escape(row.title)}</strong></p>"]
    if row.description and row.description.strip():
        parts.append(f"<p>{_escape(row.description)}</p>")
    days = (occurrence - today).days
    when = f"还有 {days} 天" if days > 0 else ("就是今天" if days == 0 else f"已过 {-days} 天")
    parts.append(f"<p>事件日期：{occurrence.isoformat()}（{when}）</p>")
    parts.append(f"<p style='color:#666'>{_repeat_label(row.type)} · {_offset_label(offsets)}</p>")
    parts.append("<p style='color:#999;font-size:12px'>— 个人工作台</p>")
    return "".join(parts)


def _recipients(settings) -> list[str]:
    value = settings.get("email.default-to")
    if isinstance(value, str):
        return [p.strip() for p in value.replace(";", ",").split(",") if p.strip()]
    if isinstance(value, (list, tuple)):
        return [str(p).strip() for p in value if str(p).strip()]
    return []


def _mail_config(settings) -> dict[str, Any]:
    username = (settings.get_string("email.username") or "").strip()
    password = (settings.get_string("email.password") or "").strip()
    if not username:
        raise BusinessException("未配置发件邮箱（SMTP_USERNAME / email.username）")
    if not password:
        raise BusinessException("未配置邮箱授权码（SMTP_PASSWORD / email.password）")
    host = (settings.get_string("email.host") or "").strip()
    if host:
        try:
            port = int(settings.get("email.port") or 465)
        except (TypeError, ValueError):
            port = 465
        ssl_flag = settings.get_bool("email.ssl") if settings.get("email.ssl") is not None else port == 465
        starttls = settings.get_bool("email.starttls") if settings.get("email.starttls") is not None else False
        provider = {"host": host, "port": port, "ssl": ssl_flag, "starttls": starttls}
    else:
        code = (settings.get_string("email.provider") or "").strip().lower()
        provider = MAIL_PROVIDERS.get(code)
        if provider is None:
            raise BusinessException("未配置邮箱类型（SMTP_HOST 或 email.provider）")
    return {
        "provider": provider,
        "username": username,
        "password": password,
        "from_name": (settings.get_string("email.from-name") or "").strip() or None,
        "default_to": _recipients(settings),
        "proxy": (settings.get_string("email.proxy") or "").strip() or None,
    }


def is_mail_configured(settings) -> bool:
    try:
        cfg = _mail_config(settings)
        return bool(cfg["default_to"] or cfg["username"])
    except Exception:
        return False



def _proxy_socket(proxy_url: str, target_host: str, target_port: int, timeout: float) -> socket.socket:
    parsed = urlparse(proxy_url if "://" in proxy_url else "http://" + proxy_url)
    scheme = (parsed.scheme or "http").lower()
    proxy_host = parsed.hostname
    if not proxy_host:
        raise BusinessException("邮件代理地址不正确")
    proxy_port = parsed.port or (1080 if scheme.startswith("socks") else 8080)
    sock = socket.create_connection((proxy_host, proxy_port), timeout=timeout)
    try:
        if scheme.startswith("socks"):
            username = unquote(parsed.username) if parsed.username else None
            password = unquote(parsed.password) if parsed.password else None
            if username and password:
                sock.sendall(b"\x05\x02\x00\x02")
                reply = sock.recv(2)
                if len(reply) < 2 or reply[1] != 2:
                    raise BusinessException("SOCKS5 代理认证方式协商失败")
                user_b = username.encode("utf-8")
                pass_b = password.encode("utf-8")
                sock.sendall(b"\x01" + bytes([len(user_b)]) + user_b + bytes([len(pass_b)]) + pass_b)
                auth_reply = sock.recv(2)
                if len(auth_reply) < 2 or auth_reply[1] != 0:
                    raise BusinessException("SOCKS5 代理认证失败")
            else:
                sock.sendall(b"\x05\x01\x00")
                reply = sock.recv(2)
                if len(reply) < 2 or reply[1] != 0:
                    raise BusinessException("SOCKS5 代理不支持无认证连接")
            host_b = target_host.encode("idna")
            sock.sendall(b"\x05\x01\x00\x03" + bytes([len(host_b)]) + host_b + target_port.to_bytes(2, "big"))
            head = sock.recv(4)
            if len(head) < 4 or head[1] != 0:
                raise BusinessException("SOCKS5 代理连接目标 SMTP 失败")
            addr_type = head[3]
            if addr_type == 1:
                sock.recv(6)
            elif addr_type == 3:
                length = sock.recv(1)
                if length:
                    sock.recv(length[0] + 2)
            elif addr_type == 4:
                sock.recv(18)
            return sock
        headers = [
            f"CONNECT {target_host}:{target_port} HTTP/1.1",
            f"Host: {target_host}:{target_port}",
        ]
        if parsed.username is not None:
            user = unquote(parsed.username)
            pwd = unquote(parsed.password or "")
            token = base64.b64encode(f"{user}:{pwd}".encode("utf-8")).decode("ascii")
            headers.append(f"Proxy-Authorization: Basic {token}")
        sock.sendall(("\r\n".join(headers) + "\r\n\r\n").encode("ascii"))
        response = b""
        while b"\r\n\r\n" not in response:
            chunk = sock.recv(4096)
            if not chunk:
                break
            response += chunk
            if len(response) > 64 * 1024:
                break
        status_line = response.split(b"\r\n", 1)[0].decode("ascii", errors="replace")
        parts = status_line.split()
        if len(parts) < 2 or not parts[1].startswith("2"):
            raise BusinessException(f"HTTP 代理连接失败: {status_line}")
        return sock
    except Exception:
        try:
            sock.close()
        except Exception:
            pass
        raise


def _smtp_connection(host: str, port: int, ssl_flag: bool, starttls: bool, username: str, password: str, proxy_url: str | None = None):
    timeout = 10
    if not proxy_url:
        if ssl_flag:
            conn = smtplib.SMTP_SSL(host, port, timeout=timeout, context=ssl.create_default_context())
        else:
            conn = smtplib.SMTP(host, port, timeout=timeout)
    else:
        sock = _proxy_socket(proxy_url, host, port, timeout)
        if ssl_flag:
            sock = ssl.create_default_context().wrap_socket(sock, server_hostname=host)
        conn = smtplib.SMTP(timeout=timeout)
        conn.sock = sock
        conn.file = None
        code, message = conn.getreply()
        if code != 220:
            raise smtplib.SMTPConnectError(code, message)
    if starttls:
        conn.starttls(context=ssl.create_default_context())
    conn.login(username, password)
    return conn


def send_mail(settings, subject: str, html: str, to: list[str] | None = None) -> None:
    cfg = _mail_config(settings)
    recipients = [str(v).strip() for v in (to or []) if str(v).strip()] or cfg["default_to"]
    if not recipients:
        recipients = [cfg["username"]]
    if not (subject or "").strip():
        raise BusinessException("邮件主题不能为空")
    if not (html or "").strip():
        raise BusinessException("邮件内容不能为空")
    provider = cfg["provider"]
    message = EmailMessage()
    from_name = cfg["from_name"]
    message["From"] = formataddr((from_name, cfg["username"])) if from_name else cfg["username"]
    message["To"] = ", ".join(recipients)
    message["Subject"] = subject
    message.set_content(html, subtype="html")
    conn = None
    try:
        conn = _smtp_connection(
            provider["host"],
            int(provider["port"]),
            bool(provider.get("ssl")),
            bool(provider.get("starttls")),
            cfg["username"],
            cfg["password"],
            cfg.get("proxy"),
        )
        conn.send_message(message, to_addrs=recipients)
    except BusinessException:
        raise
    except Exception as exc:
        raise BusinessException(f"邮件发送失败：{exc}") from exc
    finally:
        if conn is not None:
            try:
                conn.quit()
            except Exception:
                try:
                    conn.close()
                except Exception:
                    pass


def _state_path(settings):
    return settings.data_dir / "reminder-state.json"


def load_state(settings) -> dict[str, Any]:
    data = read_json_file(_state_path(settings))
    if not isinstance(data, dict) or not isinstance(data.get("sent"), dict):
        return {"sent": {}}
    return data


def save_state(settings, state: dict[str, Any]) -> None:
    write_json_atomic(_state_path(settings), state, private=True)


def _read_remote_items(settings) -> tuple[list[dict], dict[str, Any]]:
    key = f"{object_storage.KEY_PREFIX}{settings.reminder_sidecar}"
    candidates = [key]
    if settings.reminder_sidecar == REMINDERS_SIDECAR:
        candidates.extend(
            [
                f"{object_storage.KEY_PREFIX}{PREVIOUS_REMINDERS_SIDECAR}",
                f"{object_storage.KEY_PREFIX}{LEGACY_REMINDERS_SIDECAR}",
            ]
        )
    for candidate in candidates:
        if object_storage.object_exists(settings, candidate):
            key = candidate
            break
    raw = object_storage.read_object(settings, key)
    data = json.loads(raw.decode("utf-8"))
    if isinstance(data, list):
        items = data
    elif isinstance(data, dict):
        items = data.get("items") or data.get("reminders") or data.get("content") or []
    else:
        items = []
    return [item for item in items if isinstance(item, dict)], data if isinstance(data, dict) else {}


def scan(settings, logger=None) -> str:
    if not SCAN_LOCK.acquire(blocking=False):
        return "扫描正在进行，跳过本轮"
    try:
        try:
            raw_items, _ = _read_remote_items(settings)
        except Exception as exc:
            return f"读取网盘提醒失败：{exc}"
        rows = [parse_reminder(item) for item in raw_items]
        enabled = [row for row in rows if row.enabled]
        if not enabled:
            return "没有启用的提醒"
        if not is_mail_configured(settings):
            return "邮件通道未配置，跳过提醒扫描"
        now_local = datetime.now(SHANGHAI)
        today = now_local.date()
        state = load_state(settings)
        sent_map = state.setdefault("sent", {})
        sent = failed = skipped = 0
        for row in enabled:
            offsets = offsets_of(row)
            occurrence = due_occurrence(row, today, offsets)
            if occurrence is None:
                skipped += 1
                continue
            hour, minute = _parse_time(row.remind_at)
            if (now_local.hour, now_local.minute) < (hour, minute):
                skipped += 1
                continue
            today_key = today.isoformat()
            if sent_map.get(row.id) == today_key:
                skipped += 1
                continue
            try:
                send_mail(
                    settings,
                    f"【提醒】{row.title or ''}",
                    _build_html(row, occurrence, today, offsets),
                )
                sent_map[row.id] = today_key
                save_state(settings, state)
                sent += 1
            except Exception as exc:
                failed += 1
                if logger is not None:
                    logger.warning("提醒发送失败 id=%s title=%s error=%s", row.id, row.title, exc)
        message = f"扫描 {len(enabled)} 条，发送 {sent} 封，失败 {failed} 封，跳过 {skipped} 条"
        if logger is not None:
            logger.info(message)
        return message
    finally:
        SCAN_LOCK.release()


def client_item_from_row(row: dict[str, Any]) -> dict[str, Any]:
    """把旧服务端 Reminder 行转换为客户端 sidecar item 格式。"""
    lunar = bool(row.get("lunar"))
    raw_type = row.get("type")
    kind = "yearly" if lunar else (str(raw_type).strip() if raw_type and str(raw_type).strip() else "")
    offsets = offsets_of(
        {
            "remindOffsetsJson": row.get("remind_offsets_json"),
            "remindOffsets": row.get("remind_offsets"),
        }
    )
    created = _ms(row.get("create_time"))
    updated = _ms(row.get("update_time")) or created
    event = _parse_date(row.get("event_date"))
    return {
        "id": str(row.get("id") or ""),
        "title": str(row.get("title") or "").strip(),
        "description": str(row.get("description") or "").strip(),
        "type": kind,
        "lunar": lunar,
        "lunarMonth": _to_int(row.get("lunar_month")) if lunar else None,
        "lunarDay": _to_int(row.get("lunar_day")) if lunar else None,
        "lunarLeap": bool(row.get("lunar_leap")) if lunar else False,
        "remindOffsets": max(offsets),
        "remindOffsetsJson": ",".join(str(v) for v in offsets),
        "remindAt": _normalize_remind_at(row.get("remind_at")) or "09:00",
        "eventDate": event.isoformat() if event else None,
        "enabled": True if row.get("enabled") is None else bool(row.get("enabled")),
        "createdAt": created or int(time.time() * 1000),
        "updatedAt": updated or int(time.time() * 1000),
    }


def _ms(value: Any) -> int | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        try:
            return int(value.timestamp() * 1000)
        except Exception:
            return None
    if isinstance(value, (int, float)):
        return int(value)
    text = str(value).strip()
    if not text:
        return None
    try:
        return int(float(text))
    except ValueError:
        pass
    try:
        return int(datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp() * 1000)
    except Exception:
        return None
