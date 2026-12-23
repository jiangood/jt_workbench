from __future__ import annotations


class WorkerError(Exception):
    """可预期的业务/配置/网络错误。"""


# 兼容旧服务中的异常名称
BusinessException = WorkerError
