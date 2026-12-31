use crate::baidu::BaiduRemote;
use crate::{log_info, log_warn};
use jt_zsxq::{BoxFuture, Host};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// jt-server 侧的 ZSXQ Host 实现：本地缓存落在 `/data/zsxq-cache/`，网盘读写走百度授权。
pub struct ServerZsxqHost {
    baidu: Arc<BaiduRemote>,
    cache_root: PathBuf,
}

impl ServerZsxqHost {
    pub fn new(data_dir: &Path, baidu: Arc<BaiduRemote>) -> Self {
        Self {
            baidu,
            cache_root: data_dir.join("zsxq-cache"),
        }
    }
}

impl Host for ServerZsxqHost {
    fn data_dir(&self) -> Result<PathBuf, String> {
        fs::create_dir_all(&self.cache_root)
            .map_err(|e| format!("创建知识星球缓存目录失败：{e}"))?;
        Ok(self.cache_root.clone())
    }

    fn baidu_authorized(&self) -> bool {
        self.baidu.authorized()
    }

    fn cloud_read<'a>(&'a self, rel: &'a str) -> BoxFuture<'a, Result<Option<Vec<u8>>, String>> {
        Box::pin(async move { self.baidu.read_bytes(rel).await })
    }

    fn cloud_write<'a>(&'a self, rel: &'a str, bytes: &'a [u8]) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move { self.baidu.write_bytes(rel, bytes).await })
    }

    fn cloud_delete<'a>(&'a self, rel: &'a str) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move { self.baidu.delete_paths(&[rel.to_string()]).await })
    }

    fn emit(&self, payload: Value) {
        if let Some(message) = payload
            .get("message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            log_info!("知识星球同步：{message}");
        }
    }
}

/// 执行一轮知识星球增量同步（与客户端共用 `jt-zsxq` 核心逻辑）。
pub async fn run_sync(data_dir: &Path, baidu: Arc<BaiduRemote>) -> String {
    let host = ServerZsxqHost::new(data_dir, baidu);
    match jt_zsxq::sync(&host, false).await {
        Ok(value) => {
            let status = value
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("UNKNOWN");
            let message = value
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("知识星球同步结束");
            let cloud_error = value
                .get("cloudError")
                .and_then(Value::as_str)
                .map(str::to_string);
            if let Some(warning) = cloud_error {
                log_warn!("知识星球同步（{status}）：{message}（{warning}）");
                format!("{status}：{message}（{warning}）")
            } else {
                log_info!("知识星球同步（{status}）：{message}");
                format!("{status}：{message}")
            }
        }
        Err(err) => {
            log_warn!("知识星球同步失败：{err}");
            format!("FAILED：{err}")
        }
    }
}
