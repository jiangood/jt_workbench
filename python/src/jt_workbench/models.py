from __future__ import annotations

from datetime import datetime

from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    DateTime,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    create_engine,
    event,
)
from sqlalchemy.orm import DeclarativeBase, sessionmaker

from jt_workbench.util import uuid7


class Base(DeclarativeBase):
    pass


class AuditMixin:
    id = Column(String(36), primary_key=True, default=uuid7)
    create_user = Column(String(36), nullable=True)
    create_time = Column(DateTime, nullable=True)
    update_user = Column(String(36), nullable=True)
    update_time = Column(DateTime, nullable=True)


class WorkerState(Base):
    __tablename__ = "worker_state"

    state_key = Column(String(255), primary_key=True)
    state_value = Column(Text, nullable=True)
    update_time = Column(DateTime, nullable=True, default=datetime.now)


class ZsxqGroup(AuditMixin, Base):
    __tablename__ = "zsxq_group"

    name = Column(String(1024), nullable=True)
    introduction = Column(String(2048), nullable=True)
    owner_id = Column(String(255), nullable=True)
    owner = Column(String(255), nullable=True)
    logo = Column(String(1024), nullable=True)
    member_count = Column(Integer, nullable=True)
    enabled = Column(Boolean, nullable=True, default=True)


class ZsxqColumn(AuditMixin, Base):
    __tablename__ = "zsxq_column"

    column_id = Column(String(255), unique=True, nullable=True)
    group_id = Column(String(255), nullable=True)
    name = Column(String(512), nullable=True)
    description = Column(String(2048), nullable=True)
    cover_url = Column(String(2048), nullable=True)
    topics_count = Column(Integer, nullable=True)
    sync_cursor = Column(String(255), nullable=True)
    last_sync_at = Column(BigInteger, nullable=True)


class ZsxqTopic(AuditMixin, Base):
    __tablename__ = "zsxq_topic"
    __table_args__ = (
        Index("idx_zsxq_topic_home", "column_id", "visible", "last_comment_time"),
    )

    digest = Column(String(1900), nullable=True)
    author = Column(String(255), nullable=True)
    author_id = Column(String(255), nullable=True)
    last_comment_time = Column(String(255), nullable=True)
    comment_count = Column(Integer, nullable=True)
    has_owner_comment = Column(Boolean, nullable=True, default=False)
    comment_synced_at = Column(BigInteger, nullable=True)
    attach = Column(String(4096), nullable=True)
    images = Column(Text, nullable=True)
    image_synced_at = Column(BigInteger, nullable=True)
    image_fail_count = Column(Integer, nullable=True, default=0)
    file_synced_at = Column(BigInteger, nullable=True)
    file_fail_count = Column(Integer, nullable=True, default=0)
    cover = Column(String(2048), nullable=True)
    visible = Column(Boolean, nullable=True, default=True)
    deleted = Column(Boolean, nullable=True, default=False)
    deleted_at = Column(BigInteger, nullable=True)
    delete_checked_at = Column(BigInteger, nullable=True)
    topic_id = Column(String(255), nullable=True)
    topic_uid = Column(String(128), nullable=True)
    digested = Column(Boolean, nullable=True, default=False)
    group_id = Column(String(255), nullable=True)
    column_id = Column(String(255), nullable=True)
    article_title = Column(String(1024), nullable=True)
    article_url = Column(String(1024), nullable=True)
    article_content = Column(Text, nullable=True)
    article_synced_at = Column(BigInteger, nullable=True)
    article_fail_count = Column(Integer, nullable=True, default=0)
    source_create_time = Column(String(255), nullable=True)
    likes_count = Column(Integer, nullable=True)
    type = Column(String(255), nullable=True)
    answered = Column(Boolean, nullable=True)
    questionee = Column(String(255), nullable=True)
    questionee_id = Column(String(255), nullable=True)
    question_text = Column(Text, nullable=True)
    answer_owner = Column(String(255), nullable=True)
    answer_owner_id = Column(String(255), nullable=True)
    answer_text = Column(Text, nullable=True)


class ZsxqFile(AuditMixin, Base):
    __tablename__ = "zsxq_file"
    __table_args__ = (
        Index("idx_zsxq_file_topic", "topic_id"),
        Index("idx_zsxq_file_group", "group_id"),
        UniqueConstraint("file_id", name="uk_zsxq_file_file_id"),
    )

    topic_id = Column(String(64), nullable=True)
    group_id = Column(String(64), nullable=True)
    file_id = Column(String(64), nullable=True)
    name = Column(String(1024), nullable=True)
    file_size = Column(BigInteger, nullable=True)
    content_type = Column(String(200), nullable=True)
    s3_key = Column(String(1024), nullable=True)
    fail_count = Column(Integer, nullable=True, default=0)
    source_create_time = Column(String(40), nullable=True)


class ZsxqJobState(Base):
    __tablename__ = "zsxq_job_state"

    state_key = Column(String(255), primary_key=True)
    long_value = Column(BigInteger, nullable=True)


class ZsxqSyncState(Base):
    __tablename__ = "zsxq_sync_state"

    group_id = Column(String(255), primary_key=True)
    cursor_value = Column(String(1024), nullable=True)
    last_sync_at = Column(BigInteger, nullable=True)


class ZsxqComment(Base):
    __tablename__ = "zsxq_comment"

    id = Column(String(32), primary_key=True)
    topic_id = Column(String(64), nullable=True, index=True)
    comment_id = Column(String(64), nullable=False)
    group_id = Column(String(64), nullable=True)
    parent_comment_id = Column(String(64), nullable=True)
    author = Column(String(200), nullable=True)
    reply_to = Column(String(200), nullable=True)
    text = Column(Text, nullable=True)
    images = Column(Text, nullable=True)
    source_create_time = Column(String(40), nullable=True)
    create_time = Column(DateTime, nullable=True)
    update_time = Column(DateTime, nullable=True)


ZSXQ_TABLES = (
    "zsxq_group",
    "zsxq_column",
    "zsxq_topic",
    "zsxq_file",
    "zsxq_job_state",
    "zsxq_sync_state",
    "zsxq_comment",
)


_ADDED_COLUMNS = {
    "zsxq_topic": (
        ("deleted", "BOOLEAN DEFAULT 0"),
        ("deleted_at", "BIGINT"),
        ("delete_checked_at", "BIGINT"),
    ),
}


def _ensure_sqlite_columns(engine) -> None:
    """兼容旧 worker 数据库：create_all 不会给已有表补列，这里按需 ALTER TABLE。"""
    with engine.begin() as conn:
        for table, columns in _ADDED_COLUMNS.items():
            existing = {
                str(row[1])
                for row in conn.exec_driver_sql(f'PRAGMA table_info("{table}")').fetchall()
            }
            if not existing:
                continue
            for name, ddl in columns:
                if name not in existing:
                    conn.exec_driver_sql(f'ALTER TABLE "{table}" ADD COLUMN "{name}" {ddl}')


def init_database(settings):
    engine = create_engine(
        f"sqlite:///{settings.db_path}",
        future=True,
        connect_args={"check_same_thread": False, "timeout": 30},
    )

    @event.listens_for(engine, "connect")
    def _pragmas(dbapi_connection, _record):  # noqa: ANN001
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA busy_timeout=30000")
        finally:
            cursor.close()

    settings.db_path.parent.mkdir(parents=True, exist_ok=True)
    Base.metadata.create_all(engine)
    _ensure_sqlite_columns(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    settings.session_factory = factory
    return engine, factory
