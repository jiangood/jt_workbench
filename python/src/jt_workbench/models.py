from __future__ import annotations

from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    Date,
    DateTime,
    Float,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)

from open_admin import AuditMixin, Base


class Book(AuditMixin, Base):
    __tablename__ = "book"

    isbn = Column(String(255), nullable=True)
    title = Column(String(255), nullable=True)
    author = Column(String(255), nullable=True)
    summary = Column(Text, nullable=True)
    publisher = Column(String(255), nullable=True)
    pub_year = Column(String(255), nullable=True)
    cover_url = Column(String(1024), nullable=True)
    format = Column(String(255), nullable=True)
    status = Column(String(255), nullable=True)
    progress = Column(Integer, nullable=True)
    read_minutes = Column(Integer, nullable=True)
    category = Column(String(255), nullable=True)
    rating = Column(String(255), nullable=True)
    r2_key = Column(String(1024), nullable=True)
    filename = Column(String(1024), nullable=True)
    fmt = Column(String(255), nullable=True)
    size = Column(BigInteger, nullable=True)
    source_created_at = Column(BigInteger, nullable=True)
    douban_id = Column(String(255), nullable=True)
    douban_url = Column(String(1024), nullable=True)
    finished_at = Column(BigInteger, nullable=True)
    last_read_at = Column(BigInteger, nullable=True)
    read_cfi = Column(Text, nullable=True)
    read_cfi_version = Column(Text, nullable=True)
    read_chapter = Column(String(1024), nullable=True)


class Music(AuditMixin, Base):
    __tablename__ = "music"

    title = Column(String(512), nullable=True)
    artist = Column(String(512), nullable=True)
    album = Column(String(512), nullable=True)
    duration = Column(Integer, nullable=True)
    format = Column(String(32), nullable=True)
    r2_key = Column(String(1024), nullable=True)
    filename = Column(String(1024), nullable=True)
    size = Column(BigInteger, nullable=True)


class MusicLyric(AuditMixin, Base):
    __tablename__ = "music_lyric"
    __table_args__ = (
        UniqueConstraint("music_id", name="uk_music_lyric_music"),
    )

    music_id = Column(String(36), nullable=False)
    lrc_key = Column(String(1024), nullable=True)
    filename = Column(String(255), nullable=True)
    size = Column(BigInteger, nullable=True)


class Note(AuditMixin, Base):
    __tablename__ = "note"

    title = Column(String(255), nullable=True)
    content = Column(Text, nullable=True)
    attachments = Column(Text, nullable=True)
    folder_id = Column(String(255), nullable=True)
    read_state = Column(Integer, nullable=True, default=0)
    category = Column(Integer, nullable=True)
    source_type = Column(String(255), nullable=True)
    source_topic_id = Column(String(255), nullable=True)
    source_url = Column(String(1024), nullable=True)
    encrypted = Column(Boolean, nullable=True, default=False)
    encrypted_data = Column(Text, nullable=True)


class NoteFolder(AuditMixin, Base):
    __tablename__ = "note_folder"

    name = Column(String(255), nullable=True)
    parent_id = Column(String(255), nullable=True)
    seq = Column(Integer, nullable=True)


class NoteState(AuditMixin, Base):
    """笔记状态：加星与回收站（独立表，便于存量库无迁移升级）。"""

    __tablename__ = "note_state"

    note_id = Column(String(36), unique=True, nullable=False)
    starred = Column(Boolean, nullable=True, default=False)
    deleted_at = Column(DateTime, nullable=True)


class Reminder(AuditMixin, Base):
    __tablename__ = "reminder"

    title = Column(String(255), nullable=True)
    description = Column(Text, nullable=True)
    type = Column(String(255), nullable=True)
    lunar = Column(Boolean, nullable=True)
    lunar_month = Column(Integer, nullable=True)
    lunar_day = Column(Integer, nullable=True)
    lunar_leap = Column(Boolean, nullable=True)
    remind_offsets = Column(Integer, nullable=True)
    remind_offsets_json = Column(String(255), nullable=True)
    remind_at = Column(String(255), nullable=True)
    event_date = Column(Date, nullable=True)
    last_sent_at = Column(BigInteger, nullable=True)
    last_error = Column(Text, nullable=True)
    enabled = Column(Boolean, nullable=True, default=True)


class StockWatch(AuditMixin, Base):
    __tablename__ = "stock_watch"

    code = Column(String(255), nullable=True)
    name = Column(String(255), nullable=True)
    tag = Column(String(512), nullable=True)
    controlling_shareholder = Column(String(255), nullable=True)
    actual_controller = Column(String(255), nullable=True)
    entry_price = Column(Float, nullable=True)
    heavy_price = Column(Float, nullable=True)
    tp1 = Column(Float, nullable=True)
    tp2 = Column(Float, nullable=True)
    year_init = Column(Float, nullable=True)
    dividend_yield = Column(Float, nullable=True)
    prev_chg = Column(Float, nullable=True)
    upd_date = Column(String(255), nullable=True)
    enabled = Column(Boolean, nullable=True, default=True)


class ShortKlineCache(Base):
    __tablename__ = "short_kline_cache"

    symbol = Column(String(32), primary_key=True)
    fetched_at = Column(BigInteger, nullable=True)
    payload = Column(Text, nullable=True)


class ShortTrade(AuditMixin, Base):
    __tablename__ = "short_trade"

    code = Column(String(255), nullable=True)
    name = Column(String(255), nullable=True)
    signal_date = Column(String(255), nullable=True)
    limit_price = Column(Float, nullable=True)
    start_price = Column(Float, nullable=True)
    prev_low = Column(Float, nullable=True)
    status = Column(String(255), nullable=True, default="WATCHING")
    source = Column(String(255), nullable=True, default="MANUAL")
    note = Column(Text, nullable=True)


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
