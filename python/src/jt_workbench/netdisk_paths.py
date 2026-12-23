"""百度网盘中统一的 JSON 应用数据目录与旧路径兼容常量。"""

CLOUD_DATA_ROOT = "工作台数据"

NOTES_INDEX = f"{CLOUD_DATA_ROOT}/笔记/index.json"
BOOK_PROGRESS = f"{CLOUD_DATA_ROOT}/书籍/book-progress.json"
REMINDERS_SIDECAR = f"{CLOUD_DATA_ROOT}/提醒/reminders.json"
STOCKS_SIDECAR = f"{CLOUD_DATA_ROOT}/鱼池/stocks.json"

ZSXQ_FOLDER = f"{CLOUD_DATA_ROOT}/知识星球"
ZSXQ_CONFIG = f"{ZSXQ_FOLDER}/config.json"
ZSXQ_META = f"{ZSXQ_FOLDER}/meta.json"
ZSXQ_TOPICS_PREFIX = f"{ZSXQ_FOLDER}/topics/"

LEGACY_NOTES_INDEX = "笔记/.jt/index.json"
LEGACY_BOOK_PROGRESS = "书籍/.jt/book-progress.json"
LEGACY_REMINDERS_SIDECAR = "提醒/.jt/reminders.json"
LEGACY_STOCKS_SIDECAR = "鱼池/.jt/stocks.json"
LEGACY_ZSXQ_FOLDER = "知识星球/.jt"
LEGACY_ZSXQ_CONFIG = f"{LEGACY_ZSXQ_FOLDER}/config.json"
LEGACY_ZSXQ_META = f"{LEGACY_ZSXQ_FOLDER}/meta.json"
LEGACY_ZSXQ_TOPICS_PREFIX = f"{LEGACY_ZSXQ_FOLDER}/topics/"
