#!/usr/bin/env python3
"""将 jt_workbench 旧 H2 数据库迁移到 Python 的后端数据库（SQLite / MySQL）。

用法示例：
  # 1) 直接从 H2 文件导出 CSV（需本机有 java 与 h2 jar）并导入 SQLite
  python python/scripts/migrate_h2.py \
      --h2-db /data/db/jt-workbench \
      --h2-jar /opt/h2/h2-2.4.240.jar \
      --target-url sqlite:////data/open-admin.db

  # 2) 使用已导出的 CSV 目录导入
  python python/scripts/migrate_h2.py --export-dir ./h2-export --target-url sqlite:////data/open-admin.db

脚本会在导入前调用 open-admin / jt_workbench 的模型建表，逐表按目标列名匹配并转换类型；
未识别或已下线的旧表（music 等）会被跳过。执行前请务必备份目标数据库。
"""
from __future__ import annotations

import argparse
import csv
import subprocess
import sys
from datetime import date, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from sqlalchemy import Date, DateTime, Boolean, Integer, BigInteger, Float, Numeric, delete, insert  # noqa: E402

from open_admin import Base as OpenAdminBase  # noqa: E402
from open_admin.database import make_engine  # noqa: E402
from jt_workbench import models as jt_models  # noqa: E402, F401

SKIP_TABLES = {
    "music",
    "sys_browser_fingerprint",
    "sys_session",
    "sys_job_log",
    # 已下线功能的遗留表（资讯 / RSS / TTS 合成），当前代码不再读取
    "book_tts_task",
    "news_block_word",
    "news_item",
    "news_source",
    "rss_item",
    "tts_work_job",
    "tts_work_segment",
}

TABLE_ALIASES = {
    "sys_file": {
        "file_origin_name": "origin_name",
        "file_object_name": "object_name",
        "file_suffix": "suffix",
        "file_size": "size",
    },
    "user": {"sys_user": "sys_user"},
}

COLUMN_ALIASES = {
    "sys_file": {
        "file_origin_name": "origin_name",
        "file_object_name": "object_name",
        "file_suffix": "suffix",
        "file_size": "size",
    },
    "stock_watch": {"group_name": "tag"},
}

IGNORED_COLUMNS = {
    "note": {"content_html"},
    "book": {"source_type", "source_ref"},
    "stock_watch": {"group_name"},
}


def run_h2_export(h2_db: str, h2_jar: str, out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    url = f"jdbc:h2:file:{h2_db};MODE=MySQL;ACCESS_MODE_DATA=r"
    shell = [
        "java",
        "-cp",
        h2_jar,
        "org.h2.tools.Shell",
        "-url",
        url,
        "-user",
        "sa",
        "-password",
        "",
        "-sql",
    ]
    listing = subprocess.run(
        shell + [
            "SELECT LOWER(table_name) FROM information_schema.tables WHERE table_schema='PUBLIC' ORDER BY table_name"
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    tables: list[str] = []
    for line in listing.stdout.splitlines():
        name = line.strip()
        if not name or name.lower() in ("lower(table_name)", "table_name") or "|" in name:
            continue
        if name.isidentifier():
            tables.append(name.lower())
    if not tables:
        raise SystemExit("未从 H2 中读取到任何表，请检查 --h2-db 与 --h2-jar")
    for table in tables:
        if table in SKIP_TABLES:
            continue
        csv_path = (out_dir / f"{table}.csv").resolve()
        sql = (
            f"CALL CSVWRITE('{str(csv_path).replace(chr(39), chr(39) * 2)}', "
            f"'SELECT * FROM {table.upper()}', 'charset=UTF-8')"
        )
        subprocess.run(shell + [sql], check=True, capture_output=True, text=True)
        print(f"exported {table} -> {csv_path.name}")
    print(f"H2 导出完成：{out_dir}（{len(tables)} 张表）")


def _parse_value(raw: str | None, column):
    if raw is None or raw == "" or raw.upper() == "NULL":
        return None
    col_type = column.type
    text_value = raw
    if isinstance(col_type, Boolean):
        lower = text_value.strip().lower()
        if lower in ("1", "true", "t", "yes", "y"):
            return True
        if lower in ("0", "false", "f", "no", "n"):
            return False
        return None
    if isinstance(col_type, (Integer, BigInteger)):
        try:
            return int(float(text_value))
        except ValueError:
            return None
    if isinstance(col_type, (Float, Numeric)):
        try:
            return float(text_value)
        except ValueError:
            return None
    if isinstance(col_type, DateTime):
        for pattern in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S.%f", "%Y-%m-%dT%H:%M:%S"):
            try:
                return datetime.strptime(text_value.strip(), pattern)
            except ValueError:
                continue
        try:
            return datetime.fromisoformat(text_value.strip())
        except ValueError:
            return None
    if isinstance(col_type, Date):
        try:
            return date.fromisoformat(text_value.strip()[:10])
        except ValueError:
            return None
    return text_value


def _read_csv(path: Path) -> tuple[list[str], list[dict[str, str]]]:
    with path.open("r", encoding="utf-8-sig", newline="") as fh:
        reader = csv.DictReader(fh)
        headers = [h.split(".")[-1].strip().strip('"').lower() for h in (reader.fieldnames or [])]
        rows = []
        for raw in reader:
            normalized = {}
            for key, value in raw.items():
                if key is None:
                    continue
                normalized[key.split(".")[-1].strip().strip('"').lower()] = value
            rows.append(normalized)
        return headers, rows


def import_csv_dir(export_dir: Path, target_url: str) -> None:
    engine = make_engine(target_url)
    OpenAdminBase.metadata.create_all(engine)
    metadata = OpenAdminBase.metadata
    summary: list[tuple[str, int, str]] = []

    with engine.begin() as conn:
        for csv_path in sorted(export_dir.glob("*.csv")):
            table_name = csv_path.stem.lower()
            if table_name in SKIP_TABLES or table_name.startswith("sys_old"):
                continue
            table = metadata.tables.get(table_name)
            if table is None:
                summary.append((table_name, 0, "跳过（目标无此表）"))
                continue
            headers, rows = _read_csv(csv_path)
            aliases = COLUMN_ALIASES.get(table_name, {})
            ignored = IGNORED_COLUMNS.get(table_name, set())
            target_cols = set(table.columns.keys())
            mapping: dict[str, str] = {}
            for header in headers:
                if header in ignored and header not in target_cols:
                    continue
                target_name = aliases.get(header, header)
                if target_name in target_cols:
                    mapping[header] = target_name
            if not mapping:
                summary.append((table_name, 0, "跳过（无匹配列）"))
                continue
            # 业务表直接覆盖；框架表在空库上覆盖种子数据
            if table_name not in ("sys_user", "sys_role", "sys_org", "sys_dict_type", "sys_dict_item"):
                conn.execute(delete(table))
            else:
                conn.execute(delete(table))
            converted: list[dict] = []
            for raw in rows:
                item = {}
                for source_col, target_col in mapping.items():
                    raw_value = raw.get(source_col)
                    item[target_col] = _parse_value(raw_value, table.columns[target_col])
                if table_name == "sys_file":
                    # 兼容旧数据只有 file_* 列或空状态
                    if not item.get("suffix") and item.get("origin_name") and "." in str(item["origin_name"]):
                        item["suffix"] = str(item["origin_name"]).rsplit(".", 1)[-1][:20]
                    if not item.get("status"):
                        item["status"] = "IN_USE"
                if table_name == "stock_watch" and "group_name" in headers:
                    if not item.get("tag"):
                        item["tag"] = raw.get("group_name")
                if table_name == "book" and isinstance(item.get("cover_url"), str) and item["cover_url"].startswith("/admin/book/"):
                    item["cover_url"] = "/api/book/" + item["cover_url"][len("/admin/book/"):]
                if any(v is not None for v in item.values()):
                    converted.append(item)
            if converted:
                conn.execute(insert(table), converted)
            summary.append((table_name, len(converted), "OK"))

        for table_name in ("sys_user_role", "sys_user_data_perm"):
            table = metadata.tables.get(table_name)
            csv_path = export_dir / f"{table_name}.csv"
            if table is not None and csv_path.is_file():
                headers, rows = _read_csv(csv_path)
                if all(col in headers for col in table.columns.keys()):
                    conn.execute(delete(table))
                    data = [{col: rows_item.get(col) for col in table.columns.keys()} for rows_item in rows]
                    if data:
                        conn.execute(insert(table), data)

    print("\n迁移汇总：")
    for name, count, status in summary:
        print(f"  {name:<24} {count:>6} 条  {status}")


def main() -> None:
    parser = argparse.ArgumentParser(description="jt_workbench H2 -> Python 数据库迁移")
    parser.add_argument("--h2-db", help="H2 文件库路径（不带 .mv.db 后缀）")
    parser.add_argument("--h2-jar", help="H2 JDBC jar 路径")
    parser.add_argument("--export-dir", help="已导出的 CSV 目录（与 --h2-db 二选一）")
    parser.add_argument("--target-url", required=True, help="目标数据库 URL，如 sqlite:////data/open-admin.db 或 mysql+pymysql://...")
    args = parser.parse_args()

    if args.export_dir:
        export_dir = Path(args.export_dir).resolve()
    elif args.h2_db and args.h2_jar:
        export_dir = Path(args.h2_db).resolve().parent / "h2-export"
        run_h2_export(args.h2_db, args.h2_jar, export_dir)
    else:
        parser.error("需要提供 --export-dir，或同时提供 --h2-db 与 --h2-jar")
    if not export_dir.is_dir():
        raise SystemExit(f"导出目录不存在：{export_dir}")
    import_csv_dir(export_dir, args.target_url)
    print("\n迁移完成。请启动 Python 后端并执行登录/文件/知识星球等冒烟检查。")


if __name__ == "__main__":
    main()
