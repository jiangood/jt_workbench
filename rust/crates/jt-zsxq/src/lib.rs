//! Shared ZSXQ (知识星球) sync core used by both the desktop/mobile client and jt-server.
//! All network / netdisk / local cache interaction is provided by the [`Host`] implementation.

use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use aes::Aes128;
use base64::Engine;
use md5::{Digest as Md5Digest, Md5};
use regex::Regex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::{Digest as Sha1Digest, Sha1};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 宿主环境抽象：客户端与 jt-server 分别实现本地缓存目录、百度网盘读写和进度输出。
pub trait Host: Send + Sync {
    /// 应用数据根目录（本 crate 会在其下创建 `zsxq/` 子目录）。
    fn data_dir(&self) -> Result<PathBuf, String>;
    fn baidu_authorized(&self) -> bool;
    fn cloud_read<'a>(&'a self, rel: &'a str) -> BoxFuture<'a, Result<Option<Vec<u8>>, String>>;
    fn cloud_write<'a>(&'a self, rel: &'a str, bytes: &'a [u8]) -> BoxFuture<'a, Result<(), String>>;
    fn cloud_delete<'a>(&'a self, rel: &'a str) -> BoxFuture<'a, Result<(), String>>;
    fn emit(&self, payload: Value);
}

const WECHAT_APPID: &str = "wxa8d63c1238079ec4";

fn client_builder(user_agent: &str) -> reqwest::ClientBuilder {
    let builder = Client::builder().user_agent(user_agent);
    #[cfg(target_os = "android")]
    let builder = builder.tls_certs_only(
        webpki_root_certs::TLS_SERVER_ROOT_CERTS
            .iter()
            .filter_map(|cert| reqwest::Certificate::from_der(cert.as_ref()).ok()),
    );
    builder
}

pub const BASE_URL: &str = "https://api.zsxq.com";
pub const WEB_ORIGIN: &str = "https://wx.zsxq.com";
/// 知识星球 App 端接口版本，普通接口（星球/话题/评论/专栏/附件）统一使用 App authorization token。
pub const APP_VERSION: &str = "2.83.0";
pub const APP_UA: &str = "xiaomiquan/2.83.0 SDK/1.0.0";
pub const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
/// 网页端 /v3 登录接口专用版本号与浏览器请求头（仅扫码登录换取 Token 时使用）。
pub const V3_X_VERSION: &str = "3.28.0";
pub const QR_BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
pub const QR_SEC_CH_UA: &str = "\"Not.A/Brand\";v=\"24\", \"Chromium\";v=\"158\"";
pub const QR_ACCEPT_LANGUAGE: &str = "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7";
/// 网页端登录接口写入的 access token Cookie 名。
pub const ACCESS_TOKEN_COOKIE: &str = "zsxq_access_token";
/// 网页端登录接口使用的 RSA 公钥（PKCS#1 v1.5 加密临时 AES Key）。
pub const LOGIN_PUBLIC_KEY: &str = "-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArbJvWdwi4w96rNjQQQTs
qzMefjZVP5CrZ+5vNj/qG5zefzqZa9o87pAWzH3MG/HW+0k9DzHv33cxIk4yQcy6
NJb/QuDCLYUoCjkoefa6rienCTruyYNFhFt/JCCTNd2UecS914cbr+5YKp81mPGj
QuVBwu8akI7NVZLKe+vufhn0/sNeWzmn4v/kKWwsrWy1q+8LfKGidFiNMJtRDTHG
kRDOKW8M8sIgNowp1ot/m00QB65j1B/rqAsTLod0bSe0W++v5SEkNh+XrEO9/d+c
zsDOeUL+NqhO6+EPjwJVxHn0PnvgaNKQ51OpniNV9WLtEyjv/A674zot2zA9VEX/
MwIDAQAB
-----END PUBLIC KEY-----";
pub const TOPICS_PER_PAGE: usize = 20;
pub const COMMENTS_PER_PAGE: usize = 30;
pub const MAX_COMMENT_PAGES: usize = 30;
pub const HEAD_PAGES: usize = 2;
/// 两次普通知识星球请求之间的最小间隔（含随机抖动），统一在 ApiClient 内节流。
pub const REQUEST_INTERVAL_SECS: u64 = 10;
pub const COLUMN_SYNC_INTERVAL_MS: i64 = 24 * 60 * 60 * 1000;
pub const RISK_COOLDOWN_BASE_MINUTES: i64 = 240;
pub const IMAGE_PREFIX: &str = "https://images.zsxq.com/";
pub const PLACEHOLDER_IMAGE_SHA1: &str = "46a1f8916c2500691001b7441710d9771e40c024";
pub const PLACEHOLDER_IMAGE_SIZE: usize = 1734;
pub const MEDIA_LINK_PREFIX: &str = "/__jtmedia__/";
pub const CLOUD_CONFIG_PATH: &str = ".db/知识星球/config.json";
pub const CLOUD_META_PATH: &str = ".db/知识星球/meta.json";
pub const CLOUD_TOPICS_PREFIX: &str = ".db/知识星球/topics/";
pub const PREVIOUS_CLOUD_CONFIG_PATH: &str = "工作台数据/知识星球/config.json";
pub const PREVIOUS_CLOUD_META_PATH: &str = "工作台数据/知识星球/meta.json";
pub const PREVIOUS_CLOUD_TOPICS_PREFIX: &str = "工作台数据/知识星球/topics/";
pub const LEGACY_CLOUD_CONFIG_PATH: &str = "知识星球/.jt/config.json";
pub const LEGACY_CLOUD_META_PATH: &str = "知识星球/.jt/meta.json";
pub const LEGACY_CLOUD_TOPICS_PREFIX: &str = "知识星球/.jt/topics/";
pub const CLOUD_IMAGE_PREFIX: &str = "知识星球图片/";
pub const MAX_TOPIC_IMAGES: usize = 30;
pub const MAX_ARTICLE_IMAGES: usize = 120;

pub static SYNC_RUNNING: AtomicBool = AtomicBool::new(false);
pub static SYNC_CANCEL: AtomicBool = AtomicBool::new(false);
pub static STORE_LOCK: OnceLock<std::sync::Mutex<()>> = OnceLock::new();
pub static IMAGE_CLIENT: OnceLock<Client> = OnceLock::new();

pub fn store_lock() -> &'static std::sync::Mutex<()> {
    STORE_LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

pub struct SyncGuard;

impl Drop for SyncGuard {
    fn drop(&mut self) {
        SYNC_RUNNING.store(false, Ordering::SeqCst);
    }
}

pub fn try_start_sync() -> Option<SyncGuard> {
    if SYNC_RUNNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        SYNC_CANCEL.store(false, Ordering::SeqCst);
        Some(SyncGuard)
    } else {
        None
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn jitter_fraction() -> f64 {
    (now_ms().rem_euclid(1000)) as f64 / 1000.0 * 0.2
}

pub fn check_cancelled() -> Result<(), SyncError> {
    if SYNC_CANCEL.load(Ordering::SeqCst) {
        Err(SyncError::cancelled())
    } else {
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ZsxqConfig {
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub cookie: String,
    #[serde(default)]
    pub updated_at: i64,
}

impl ZsxqConfig {
    pub fn effective_token(&self) -> String {
        let token = self.token.trim();
        if !token.is_empty() {
            return token.to_string();
        }
        // 兼容旧版本写入的 Cookie 配置：从中提取 zsxq_access_token。
        extract_access_token(self.cookie.trim())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub introduction: String,
    #[serde(default)]
    pub owner_id: String,
    #[serde(default)]
    pub owner: String,
    #[serde(default)]
    pub logo: String,
    #[serde(default)]
    pub member_count: i64,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

pub fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    #[serde(default)]
    pub column_id: String,
    #[serde(default)]
    pub group_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub cover_url: String,
    #[serde(default)]
    pub topics_count: i64,
    #[serde(default)]
    pub last_sync_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TopicFile {
    #[serde(default)]
    pub file_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub size: i64,
    #[serde(default)]
    pub content_type: String,
    #[serde(default)]
    pub source_create_time: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    #[serde(default)]
    pub comment_id: String,
    #[serde(default)]
    pub parent_comment_id: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub reply_to: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub images: Vec<String>,
    #[serde(default)]
    pub source_create_time: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Topic {
    #[serde(default)]
    pub topic_id: String,
    #[serde(default)]
    pub group_id: String,
    #[serde(default)]
    pub column_id: Option<String>,
    #[serde(default)]
    pub digest: String,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub author_id: Option<String>,
    #[serde(default)]
    pub last_comment_time: Option<String>,
    #[serde(default)]
    pub comment_count: i64,
    #[serde(default)]
    pub has_owner_comment: bool,
    #[serde(default)]
    pub comment_synced_at: Option<i64>,
    #[serde(default)]
    pub images: Vec<String>,
    #[serde(default)]
    pub image_synced_at: Option<i64>,
    #[serde(default)]
    pub cover: Option<String>,
    #[serde(default = "default_true")]
    pub visible: bool,
    #[serde(default)]
    pub deleted: bool,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    #[serde(default)]
    pub topic_uid: Option<String>,
    #[serde(default)]
    pub digested: bool,
    #[serde(default)]
    pub article_title: Option<String>,
    #[serde(default)]
    pub article_url: Option<String>,
    #[serde(default)]
    pub article_content: Option<String>,
    #[serde(default)]
    pub article_synced_at: Option<i64>,
    #[serde(default)]
    pub source_create_time: String,
    #[serde(default)]
    pub likes_count: i64,
    #[serde(default, rename = "type")]
    pub topic_type: Option<String>,
    #[serde(default)]
    pub answered: Option<bool>,
    #[serde(default)]
    pub questionee: Option<String>,
    #[serde(default)]
    pub questionee_id: Option<String>,
    #[serde(default)]
    pub question_text: Option<String>,
    #[serde(default)]
    pub answer_owner: Option<String>,
    #[serde(default)]
    pub answer_owner_id: Option<String>,
    #[serde(default)]
    pub answer_text: Option<String>,
    #[serde(default)]
    pub files: Vec<TopicFile>,
    #[serde(default)]
    pub comments: Vec<Comment>,
    #[serde(default)]
    pub update_time: i64,
}

impl Topic {
    pub fn new(topic_id: &str, group_id: &str) -> Self {
        Self {
            topic_id: topic_id.to_string(),
            group_id: group_id.to_string(),
            visible: true,
            update_time: now_ms(),
            ..Default::default()
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ZsxqMeta {
    #[serde(default)]
    pub groups: Vec<Group>,
    #[serde(default)]
    pub columns: Vec<Column>,
    #[serde(default)]
    pub cursors: BTreeMap<String, String>,
    #[serde(default)]
    pub topic_counts: BTreeMap<String, usize>,
    #[serde(default)]
    pub columns_last_ok: i64,
    #[serde(default)]
    pub last_sync_at: i64,
    #[serde(default)]
    pub last_sync_message: String,
    #[serde(default)]
    pub risk_until: i64,
    #[serde(default)]
    pub risk_strikes: i64,
    #[serde(default)]
    pub topic_files: BTreeMap<String, BTreeMap<String, TopicFileStamp>>,
    #[serde(default)]
    pub topic_layout_version: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicFileStamp {
    #[serde(default)]
    pub sha1: String,
    #[serde(default)]
    pub size: u64,
}

pub fn stamp_for_bytes(bytes: &[u8]) -> TopicFileStamp {
    TopicFileStamp {
        sha1: sha1_bytes(bytes),
        size: bytes.len() as u64,
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LocalTopicFiles {
    #[serde(default)]
    pub groups: BTreeMap<String, BTreeMap<String, TopicFileStamp>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicIndexEntry {
    #[serde(default)]
    pub topic_id: String,
    #[serde(default)]
    pub group_id: String,
    #[serde(default)]
    pub column_id: Option<String>,
    #[serde(default)]
    pub digest: String,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub author_id: Option<String>,
    #[serde(default)]
    pub last_comment_time: Option<String>,
    #[serde(default)]
    pub comment_count: i64,
    #[serde(default)]
    pub has_owner_comment: bool,
    #[serde(default)]
    pub images: Vec<String>,
    #[serde(default)]
    pub cover: Option<String>,
    #[serde(default = "default_true")]
    pub visible: bool,
    #[serde(default)]
    pub deleted: bool,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    #[serde(default)]
    pub topic_uid: Option<String>,
    #[serde(default)]
    pub digested: bool,
    #[serde(default)]
    pub article_title: Option<String>,
    #[serde(default)]
    pub article_url: Option<String>,
    #[serde(default)]
    pub has_article_content: bool,
    #[serde(default)]
    pub source_create_time: String,
    #[serde(default)]
    pub likes_count: i64,
    #[serde(default, rename = "type")]
    pub topic_type: Option<String>,
    #[serde(default)]
    pub answered: Option<bool>,
    #[serde(default)]
    pub questionee: Option<String>,
    #[serde(default)]
    pub questionee_id: Option<String>,
    #[serde(default)]
    pub question_text: Option<String>,
    #[serde(default)]
    pub answer_owner: Option<String>,
    #[serde(default)]
    pub answer_owner_id: Option<String>,
    #[serde(default)]
    pub answer_text: Option<String>,
    #[serde(default)]
    pub file_count: usize,
    #[serde(default)]
    pub update_time: i64,
}

pub fn topic_search_text(topic: &Topic) -> String {
    let article_text = topic
        .article_content
        .as_deref()
        .map(strip_html)
        .unwrap_or_default();
    let text = format!(
        "{}\n{}\n{}",
        topic.digest,
        topic.article_title.clone().unwrap_or_default(),
        article_text
    )
    .to_lowercase();
    truncate_chars(&text, 12000)
}

impl TopicIndexEntry {
    pub fn from_topic(topic: &Topic) -> Self {
        Self {
            topic_id: topic.topic_id.clone(),
            group_id: topic.group_id.clone(),
            column_id: topic.column_id.clone(),
            digest: topic.digest.clone(),
            author: topic.author.clone(),
            author_id: topic.author_id.clone(),
            last_comment_time: topic.last_comment_time.clone(),
            comment_count: topic.comment_count,
            has_owner_comment: topic.has_owner_comment,
            images: topic.images.clone(),
            cover: topic.cover.clone(),
            visible: topic.visible,
            deleted: topic.deleted,
            deleted_at: topic.deleted_at,
            topic_uid: topic.topic_uid.clone(),
            digested: topic.digested,
            article_title: topic.article_title.clone(),
            article_url: topic.article_url.clone(),
            has_article_content: topic
                .article_content
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false),
            source_create_time: topic.source_create_time.clone(),
            likes_count: topic.likes_count,
            topic_type: topic.topic_type.clone(),
            answered: topic.answered,
            questionee: topic.questionee.clone(),
            questionee_id: topic.questionee_id.clone(),
            question_text: topic.question_text.clone(),
            answer_owner: topic.answer_owner.clone(),
            answer_owner_id: topic.answer_owner_id.clone(),
            answer_text: topic.answer_text.clone(),
            file_count: topic.files.len(),
            update_time: topic.update_time,
        }
    }

    pub fn to_value(&self, group: Option<&Group>) -> Value {
        let mut value = serde_json::to_value(self).unwrap_or_else(|_| json!({}));
        if let Some(obj) = value.as_object_mut() {
            obj.insert(
                "groupName".into(),
                json!(group.map(|g| g.name.clone()).unwrap_or_default()),
            );
            obj.insert(
                "groupOwner".into(),
                json!(group.map(|g| g.owner.clone()).unwrap_or_default()),
            );
            obj.remove("searchText");
        }
        value
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GroupIndexFile {
    #[serde(default)]
    pub topics: BTreeMap<String, TopicIndexEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SearchFile {
    #[serde(default)]
    pub texts: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct SyncError {
    pub code: i64,
    pub message: String,
    pub cancelled: bool,
}

impl SyncError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            cancelled: false,
        }
    }

    pub fn cancelled() -> Self {
        Self {
            code: -2,
            message: "已取消同步".into(),
            cancelled: true,
        }
    }

    pub fn is_risk(&self) -> bool {
        !self.cancelled && matches!(self.code, 1059 | 40001 | 429)
    }
}

impl From<ZsxqApiError> for SyncError {
    fn from(value: ZsxqApiError) -> Self {
        Self {
            code: value.code,
            message: value.message,
            cancelled: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ZsxqApiError {
    pub code: i64,
    pub message: String,
}

impl ZsxqApiError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

pub fn zsxq_dir(host: &dyn Host) -> Result<PathBuf, String> {
    let dir = host.data_dir()?.join("zsxq");
    fs::create_dir_all(&dir).map_err(|e| format!("创建知识星球数据目录失败：{e}"))?;
    Ok(dir)
}

pub fn config_path(host: &dyn Host) -> Result<PathBuf, String> {
    Ok(zsxq_dir(host)?.join("config.json"))
}

pub fn meta_path(host: &dyn Host) -> Result<PathBuf, String> {
    Ok(zsxq_dir(host)?.join("meta.json"))
}

pub fn topics_dir(host: &dyn Host) -> Result<PathBuf, String> {
    let dir = zsxq_dir(host)?.join("topics");
    fs::create_dir_all(&dir).map_err(|e| format!("创建知识星球缓存目录失败：{e}"))?;
    Ok(dir)
}

pub fn images_dir(host: &dyn Host) -> Result<PathBuf, String> {
    let dir = zsxq_dir(host)?.join("media").join("images");
    fs::create_dir_all(&dir).map_err(|e| format!("创建知识星球媒体目录失败：{e}"))?;
    Ok(dir)
}

pub fn files_cache_dir(host: &dyn Host) -> Result<PathBuf, String> {
    let dir = zsxq_dir(host)?.join("media").join("files");
    fs::create_dir_all(&dir).map_err(|e| format!("创建知识星球附件目录失败：{e}"))?;
    Ok(dir)
}

pub fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let tmp = path.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        now_ms()
    ));
    fs::write(&tmp, bytes).map_err(|e| format!("写入文件失败：{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存文件失败：{e}")
    })
}

pub fn load_config(host: &dyn Host) -> Result<ZsxqConfig, String> {
    let path = config_path(host)?;
    if !path.is_file() {
        return Ok(ZsxqConfig::default());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取知识星球配置失败：{e}"))?;
    serde_json::from_str::<ZsxqConfig>(&raw).map_err(|e| format!("知识星球配置格式错误：{e}"))
}

pub fn load_token(host: &dyn Host) -> Result<String, String> {
    Ok(load_config(host)?.effective_token())
}

pub fn baidu_authorized(host: &dyn Host) -> bool {
    host.baidu_authorized()
}

pub async fn cloud_read(host: &dyn Host, rel: &str) -> Result<Option<Vec<u8>>, String> {
    host.cloud_read(rel).await
}

pub async fn cloud_write(host: &dyn Host, rel: &str, bytes: &[u8]) -> Result<(), String> {
    host.cloud_write(rel, bytes).await
}

pub async fn cloud_read_migrated(
    host: &dyn Host,
    rel: &str,
    legacy_paths: &[&str],
) -> Result<Option<Vec<u8>>, String> {
    if let Some(bytes) = cloud_read(host, rel).await? {
        return Ok(Some(bytes));
    }
    for legacy in legacy_paths {
        let Some(bytes) = cloud_read(host, legacy).await? else {
            continue;
        };
        let _ = cloud_write(host, rel, &bytes).await;
        return Ok(Some(bytes));
    }
    Ok(None)
}

pub async fn cloud_delete(host: &dyn Host, rel: &str) -> Result<(), String> {
    host.cloud_delete(rel).await
}

pub async fn cloud_delete_legacy(host: &dyn Host, rel: &str) {
    let _ = host.cloud_delete(rel).await;
}

pub fn save_local_config(host: &dyn Host, token: &str, updated_at: i64) -> Result<(), String> {
    let old = load_token(host).unwrap_or_default();
    let cfg = ZsxqConfig {
        token: token.trim().to_string(),
        cookie: String::new(),
        updated_at: if updated_at > 0 { updated_at } else { now_ms() },
    };
    let path = config_path(host)?;
    save_json(host, path, &cfg)?;
    if old != cfg.token {
        let mut meta = load_meta(host)?;
        meta.risk_until = 0;
        meta.risk_strikes = 0;
        save_meta(host, &meta)?;
    }
    Ok(())
}

pub fn cloud_topic_path(group_id: &str) -> String {
    format!("{CLOUD_TOPICS_PREFIX}{}.json", group_key(group_id))
}

pub fn cloud_month_topic_path(group_id: &str, month: &str) -> String {
    format!(
        "{CLOUD_TOPICS_PREFIX}{}/{}.json",
        group_key(group_id),
        month_key_filter(month)
    )
}

pub fn month_key_filter(month: &str) -> String {
    let cleaned: String = month
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned.len() > 32 {
        "unknown".to_string()
    } else {
        cleaned
    }
}

pub fn previous_cloud_topic_path(group_id: &str) -> String {
    format!("{PREVIOUS_CLOUD_TOPICS_PREFIX}{}.json", group_key(group_id))
}

pub fn legacy_cloud_topic_path(group_id: &str) -> String {
    format!("{LEGACY_CLOUD_TOPICS_PREFIX}{}.json", group_key(group_id))
}

pub fn image_manifest_path(host: &dyn Host) -> Result<PathBuf, String> {
    Ok(zsxq_dir(host)?.join("media").join("cloud-images.json"))
}

pub fn load_pushed_images(host: &dyn Host) -> HashSet<String> {
    let Ok(path) = image_manifest_path(host) else {
        return HashSet::new();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return HashSet::new();
    };
    serde_json::from_str::<Vec<String>>(&raw)
        .map(|list| list.into_iter().collect())
        .unwrap_or_default()
}

pub fn save_pushed_images(host: &dyn Host, images: &HashSet<String>) -> Result<(), String> {
    let path = image_manifest_path(host)?;
    let mut list: Vec<String> = images.iter().cloned().collect();
    list.sort();
    let raw = serde_json::to_vec(&list).map_err(|e| format!("序列化图片清单失败：{e}"))?;
    write_private(&path, &raw)
}

pub fn union_comments(a: Vec<Comment>, b: Vec<Comment>) -> Vec<Comment> {
    let mut map: BTreeMap<String, Comment> = BTreeMap::new();
    for comment in a.into_iter().chain(b.into_iter()) {
        if comment.comment_id.is_empty() {
            continue;
        }
        map.insert(comment.comment_id.clone(), comment);
    }
    let mut list: Vec<Comment> = map.into_values().collect();
    list.sort_by(|x, y| {
        x.source_create_time
            .cmp(&y.source_create_time)
            .then_with(|| x.comment_id.cmp(&y.comment_id))
    });
    list
}

pub fn union_files(a: Vec<TopicFile>, b: Vec<TopicFile>) -> Vec<TopicFile> {
    let mut map: BTreeMap<String, TopicFile> = BTreeMap::new();
    for file in a.into_iter().chain(b.into_iter()) {
        if file.file_id.is_empty() {
            continue;
        }
        map.insert(file.file_id.clone(), file);
    }
    map.into_values().collect()
}

pub fn mark_topic_deleted(topic: &mut Topic) {
    let ts = now_ms();
    topic.deleted = true;
    if topic.deleted_at.is_none() {
        topic.deleted_at = Some(ts);
    }
    topic.update_time = ts;
}

pub fn merge_topic(local: Topic, remote: Topic) -> Topic {
    let (newer, older) = if remote.update_time >= local.update_time {
        (remote, local)
    } else {
        (local, remote)
    };
    let mut merged = newer;
    merged.visible = merged.visible && older.visible;
    let deleted = merged.deleted || older.deleted;
    if deleted {
        merged.deleted_at = match (merged.deleted_at, older.deleted_at) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
    } else {
        merged.deleted_at = None;
    }
    merged.deleted = deleted;
    merged.comments = union_comments(older.comments, merged.comments);
    merged.files = union_files(older.files, merged.files);
    for key in older.images {
        if !merged.images.contains(&key) {
            merged.images.push(key);
        }
    }
    if merged.cover.is_none() {
        merged.cover = older.cover;
    }
    if merged
        .article_content
        .as_deref()
        .map(|s| s.trim().is_empty())
        .unwrap_or(true)
    {
        merged.article_content = older.article_content;
    }
    if merged.article_title.is_none() {
        merged.article_title = older.article_title;
    }
    if merged.column_id.is_none() {
        merged.column_id = older.column_id;
    }
    if merged.author.is_none() {
        merged.author = older.author;
    }
    if merged.author_id.is_none() {
        merged.author_id = older.author_id;
    }
    if merged.digest.trim().is_empty() {
        merged.digest = older.digest;
    }
    merged
}

pub fn merge_topics_into(
    local: &mut BTreeMap<String, Topic>,
    remote: BTreeMap<String, Topic>,
) -> usize {
    let mut updated = 0usize;
    for (tid, mut remote_topic) in remote {
        if remote_topic.topic_id.is_empty() {
            remote_topic.topic_id = tid.clone();
        }
        remote_topic.topic_id = tid.clone();
        match local.get(&tid).cloned() {
            Some(local_topic) => {
                let merged = merge_topic(local_topic.clone(), remote_topic);
                if merged != local_topic {
                    local.insert(tid, merged);
                    updated += 1;
                }
            }
            None => {
                local.insert(tid, remote_topic);
                updated += 1;
            }
        }
    }
    updated
}

pub fn merge_meta(local: &mut ZsxqMeta, remote: ZsxqMeta) {
    for group in remote.groups {
        if group.id.trim().is_empty() {
            continue;
        }
        if let Some(existing) = local.groups.iter_mut().find(|g| g.id == group.id) {
            *existing = group;
        } else {
            local.groups.push(group);
        }
    }
    for column in remote.columns {
        if column.column_id.trim().is_empty() {
            continue;
        }
        if let Some(existing) = local
            .columns
            .iter_mut()
            .find(|c| c.column_id == column.column_id)
        {
            *existing = column;
        } else {
            local.columns.push(column);
        }
    }
    for (gid, cursor) in remote.cursors {
        if !cursor.trim().is_empty() {
            local.cursors.insert(gid, cursor);
        }
    }
    local.columns_last_ok = local.columns_last_ok.max(remote.columns_last_ok);
    if remote.last_sync_at > local.last_sync_at
        || (remote.last_sync_at == local.last_sync_at && !remote.last_sync_message.trim().is_empty())
    {
        local.last_sync_message = remote.last_sync_message;
    }
    local.last_sync_at = local.last_sync_at.max(remote.last_sync_at);
    if remote.risk_until > local.risk_until {
        local.risk_until = remote.risk_until;
        local.risk_strikes = remote.risk_strikes;
    } else if remote.risk_until == local.risk_until {
        local.risk_strikes = local.risk_strikes.max(remote.risk_strikes);
    }
}

pub async fn cloud_read_legacy_topic_file(
    host: &dyn Host,
    group_id: &str,
) -> Result<Option<Vec<u8>>, String> {
    for rel in [
        cloud_topic_path(group_id),
        previous_cloud_topic_path(group_id),
        legacy_cloud_topic_path(group_id),
    ] {
        if let Some(bytes) = cloud_read(host, &rel).await? {
            return Ok(Some(bytes));
        }
    }
    Ok(None)
}

pub async fn cloud_upload_month(
    host: &dyn Host,
    group_id: &str,
    month: &str,
) -> Result<TopicFileStamp, String> {
    let month = month_key_filter(month);
    let path = month_topic_path(host, group_id, &month)?;
    if !path.is_file() {
        return Err(format!("本机缺少话题月份文件：{group_id}/{month}"));
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取本机帖子数据失败：{e}"))?;
    let stamp = stamp_for_bytes(&bytes);
    cloud_write(host, &cloud_month_topic_path(group_id, &month), &bytes).await?;
    set_local_stamp(host, group_id, &month, stamp.clone())?;
    Ok(stamp)
}

pub fn set_manifest_stamp(meta: &mut ZsxqMeta, group_id: &str, month: &str, stamp: TopicFileStamp) {
    meta.topic_files
        .entry(group_id.to_string())
        .or_default()
        .insert(month_key_filter(month), stamp);
}

pub fn apply_downloaded_month(
    host: &dyn Host,
    group_id: &str,
    month: &str,
    bytes: &[u8],
) -> Result<(TopicFileStamp, usize), String> {
    let topics = parse_topics_bytes(bytes)?;
    let count = topics.len();
    let stamp = write_month_bundle_raw(host, group_id, month, bytes, &topics)?;
    Ok((stamp, count))
}

pub async fn cloud_pull_inner(host: &dyn Host) -> Result<Value, String> {
    if !baidu_authorized(host) {
        return Ok(json!({"available": false, "skipped": true}));
    }
    let mut config_changed = false;
    let mut errors: Vec<String> = Vec::new();
    match cloud_read_migrated(
        host,
        CLOUD_CONFIG_PATH,
        &[PREVIOUS_CLOUD_CONFIG_PATH, LEGACY_CLOUD_CONFIG_PATH],
    )
    .await
    {
        Ok(Some(bytes)) => {
            match serde_json::from_slice::<ZsxqConfig>(&bytes) {
                Ok(remote) => {
                    let remote_token = remote.effective_token();
                    let local = load_config(host).unwrap_or_default();
                    let local_token = local.effective_token();
                    if !remote_token.is_empty() {
                        if remote_token != local_token {
                            if local_token.is_empty() || remote.updated_at >= local.updated_at {
                                save_local_config(host, &remote_token, remote.updated_at)?;
                                config_changed = true;
                            } else {
                                let payload = json!({
                                    "token": local_token,
                                    "updatedAt": local.updated_at,
                                });
                                if let Ok(bytes) = serde_json::to_vec(&payload) {
                                    if let Err(err) = cloud_write(host, CLOUD_CONFIG_PATH, &bytes).await {
                                        errors.push(format!("上传本机较新 Token 失败：{err}"));
                                    }
                                }
                            }
                        }
                    } else if !local_token.is_empty() && local.updated_at > remote.updated_at {
                        let payload = json!({
                            "token": local_token,
                            "updatedAt": local.updated_at,
                        });
                        if let Ok(bytes) = serde_json::to_vec(&payload) {
                            let _ = cloud_write(host, CLOUD_CONFIG_PATH, &bytes).await;
                        }
                    }
                }
                Err(err) => errors.push(format!("网盘 Token 配置格式错误：{err}")),
            }
        }
        Ok(None) => {
            let local = load_token(host).unwrap_or_default();
            if !local.is_empty() {
                let payload = json!({"token": local, "updatedAt": now_ms()});
                let bytes = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
                if let Err(err) = cloud_write(host, CLOUD_CONFIG_PATH, &bytes).await {
                    errors.push(format!("上传 Token 到网盘失败：{err}"));
                }
            }
        }
        Err(err) => errors.push(format!("读取网盘 Token 配置失败：{err}")),
    }

    let mut updated_topics = 0usize;
    let mut pulled_groups = 0usize;
    let mut downloaded_months = 0usize;
    let mut meta = load_meta(host)?;
    let meta_failed;
    let remote_meta: Option<ZsxqMeta> = match cloud_read_migrated(
        host,
        CLOUD_META_PATH,
        &[PREVIOUS_CLOUD_META_PATH, LEGACY_CLOUD_META_PATH],
    )
    .await
    {
        Ok(Some(bytes)) => match serde_json::from_slice::<ZsxqMeta>(&bytes) {
            Ok(parsed) => {
                meta_failed = false;
                Some(parsed)
            }
            Err(err) => {
                errors.push(format!("网盘元数据格式错误：{err}"));
                meta_failed = true;
                None
            }
        },
        Ok(None) => {
            meta_failed = false;
            None
        }
        Err(err) => {
            errors.push(format!("读取网盘元数据失败：{err}"));
            meta_failed = true;
            None
        }
    };

    let mut group_ids = collect_group_ids(&meta);
    if let Some(remote) = &remote_meta {
        for gid in collect_group_ids(remote) {
            if !group_ids.contains(&gid) {
                group_ids.push(gid);
            }
        }
    }
    for gid in &group_ids {
        if let Err(err) = ensure_group_ready(host, gid) {
            errors.push(format!("迁移本机旧版话题数据失败：{err}"));
        }
    }
    meta = load_meta(host)?;
    let remote_topic_files = remote_meta
        .as_ref()
        .map(|value| value.topic_files.clone())
        .unwrap_or_default();
    let remote_layout_authoritative = remote_meta
        .as_ref()
        .map(|value| value.topic_layout_version >= 2)
        .unwrap_or(false)
        || !remote_topic_files.is_empty();
    let previous_manifest = meta.topic_files.clone();
    let mut pending_uploads: Vec<(String, String)> = Vec::new();

    if !meta_failed {
        for gid in &group_ids {
            if gid.trim().is_empty() {
                continue;
            }
            let local_months = list_topic_months(host, gid)?;
            let remote_months = remote_topic_files.get(gid).cloned().unwrap_or_default();
            let known_months = meta.topic_files.get(gid).cloned().unwrap_or_default();
            let mut group_pulled = false;

            if remote_months.is_empty() {
                if remote_layout_authoritative {
                    if !known_months.is_empty() {
                        // 网盘已按新布局清空该星球数据，同步删除本机缓存，避免再次回传。
                        if let Ok(dir) = group_topics_dir(host, gid) {
                            let _ = fs::remove_dir_all(dir);
                        }
                        if let Ok(path) = legacy_topic_file_path(host, gid) {
                            let _ = fs::remove_file(path);
                        }
                        if let Ok(dir) = group_index_dir(host, gid) {
                            let _ = fs::remove_dir_all(dir);
                        }
                        if let Ok(path) = index_dir(host).map(|dir| dir.join(format!("{}.json", group_key(gid)))) {
                            let _ = fs::remove_file(path);
                        }
                        if let Ok(dir) = group_search_dir(host, gid) {
                            let _ = fs::remove_dir_all(dir);
                        }
                        let _ = remove_local_group_stamps(host, gid);
                        meta.topic_counts.remove(gid);
                        meta.topic_files.remove(gid);
                        cache_clear();
                    }
                } else {
                    match cloud_read_legacy_topic_file(host, gid).await {
                        Ok(Some(legacy_bytes)) => match parse_topics_bytes(&legacy_bytes) {
                            Ok(remote_topics) => {
                                let mut by_month: BTreeMap<String, BTreeMap<String, Topic>> =
                                    BTreeMap::new();
                                for (tid, topic) in remote_topics {
                                    let month = topic_month_key(&topic);
                                    by_month.entry(month).or_default().insert(tid, topic);
                                }
                                for (month, remote_map) in by_month {
                                    let path = month_topic_path(host, gid, &month)?;
                                    let existed = path.is_file();
                                    let mut local_map = if existed {
                                        load_month_topics_uncached(host, gid, &month)?
                                    } else {
                                        BTreeMap::new()
                                    };
                                    let changed = merge_topics_into(&mut local_map, remote_map);
                                    if changed > 0 || !existed {
                                        write_month_bundle(host, gid, &month, &local_map)?;
                                    }
                                    if changed > 0 {
                                        updated_topics += changed;
                                        group_pulled = true;
                                    }
                                }
                            }
                            Err(err) => errors.push(format!("网盘话题文件格式错误：{err}")),
                        },
                        Ok(None) => {}
                        Err(err) => errors.push(format!("读取网盘话题失败：{err}")),
                    }
                    for month in list_topic_months(host, gid)? {
                        pending_uploads.push((gid.clone(), month));
                    }
                }
            } else {
                let mut months: Vec<String> = remote_months.keys().cloned().collect();
                for month in &local_months {
                    if !months.contains(month) {
                        months.push(month.clone());
                    }
                }
                months.sort();
                for month in months {
                    let remote_stamp = remote_months.get(&month).cloned();
                    let known_stamp = known_months.get(&month).cloned();
                    let path = month_topic_path(host, gid, &month)?;
                    let local_exists = path.is_file();
                    let local_stamp = if local_exists {
                        local_stamp_for_month(host, gid, &month)?
                    } else {
                        None
                    };
                    match (remote_stamp, local_stamp) {
                        (Some(rs), Some(ls)) => {
                            if rs == ls {
                                set_manifest_stamp(&mut meta, gid, &month, rs);
                            } else {
                                let local_dirty = known_stamp.as_ref() != Some(&ls);
                                let remote_changed = known_stamp.as_ref() != Some(&rs);
                                if remote_changed && !local_dirty {
                                    match cloud_read(host, &cloud_month_topic_path(gid, &month)).await {
                                        Ok(Some(bytes)) => {
                                            match apply_downloaded_month(host, gid, &month, &bytes) {
                                                Ok((stamp, count)) => {
                                                    updated_topics += count;
                                                    downloaded_months += 1;
                                                    group_pulled = true;
                                                    set_manifest_stamp(&mut meta, gid, &month, stamp);
                                                }
                                                Err(err) => errors.push(format!(
                                                    "网盘话题月份文件格式错误（{gid}/{month}）：{err}"
                                                )),
                                            }
                                        }
                                        Ok(None) => errors.push(format!(
                                            "网盘缺少话题月份文件（{gid}/{month}）"
                                        )),
                                        Err(err) => errors.push(format!(
                                            "读取网盘话题月份失败（{gid}/{month}）：{err}"
                                        )),
                                    }
                                } else if remote_changed && local_dirty {
                                    match cloud_read(host, &cloud_month_topic_path(gid, &month)).await {
                                        Ok(Some(bytes)) => match parse_topics_bytes(&bytes) {
                                            Ok(remote_topics) => {
                                                let mut local_map =
                                                    load_month_topics_uncached(host, gid, &month)?;
                                                let changed = merge_topics_into(&mut local_map, remote_topics);
                                                if changed > 0 {
                                                    write_month_bundle(host, gid, &month, &local_map)?;
                                                    updated_topics += changed;
                                                    group_pulled = true;
                                                }
                                                set_manifest_stamp(&mut meta, gid, &month, rs);
                                            }
                                            Err(err) => errors.push(format!(
                                                "网盘话题月份文件格式错误（{gid}/{month}）：{err}"
                                            )),
                                        },
                                        Ok(None) => errors.push(format!(
                                            "网盘缺少话题月份文件（{gid}/{month}）"
                                        )),
                                        Err(err) => errors.push(format!(
                                            "读取网盘话题月份失败（{gid}/{month}）：{err}"
                                        )),
                                    }
                                } else if local_dirty {
                                    // 本机有未同步修改，保留本地文件，等待同步/推送时上传。
                                }
                            }
                        }
                        (Some(rs), None) => {
                            match cloud_read(host, &cloud_month_topic_path(gid, &month)).await {
                                Ok(Some(bytes)) => match apply_downloaded_month(host, gid, &month, &bytes) {
                                    Ok((stamp, count)) => {
                                        updated_topics += count;
                                        downloaded_months += 1;
                                        group_pulled = true;
                                        set_manifest_stamp(&mut meta, gid, &month, stamp);
                                        let _ = rs;
                                    }
                                    Err(err) => errors.push(format!(
                                        "网盘话题月份文件格式错误（{gid}/{month}）：{err}"
                                    )),
                                },
                                Ok(None) => errors.push(format!(
                                    "网盘缺少话题月份文件（{gid}/{month}）"
                                )),
                                Err(err) => errors.push(format!(
                                    "读取网盘话题月份失败（{gid}/{month}）：{err}"
                                )),
                            }
                        }
                        (None, Some(_)) => {
                            if known_stamp.is_some() {
                                // 网盘清单已移除该月份（例如另一设备清空数据），同步清理本机缓存。
                                if let Ok(path) = month_topic_path(host, gid, &month) {
                                    let _ = fs::remove_file(path);
                                }
                                if let Ok(path) = month_index_path(host, gid, &month) {
                                    let _ = fs::remove_file(path);
                                }
                                if let Ok(path) = month_search_path(host, gid, &month) {
                                    let _ = fs::remove_file(path);
                                }
                                let _ = remove_local_month_stamp(host, gid, &month);
                                cache_clear();
                            } else {
                                // 本机新增月份尚未推送到网盘，等待同步时上传。
                            }
                        }
                        (None, None) => {}
                    }
                }
            }
            if group_pulled {
                pulled_groups += 1;
            }
        }
    }

    let mut uploaded_months = 0usize;
    let mut rollback_stamps: Vec<(String, String, Option<TopicFileStamp>)> = Vec::new();
    for (gid, month) in pending_uploads {
        let old_stamp = previous_manifest
            .get(&gid)
            .and_then(|months| months.get(&month))
            .cloned();
        match cloud_upload_month(host, &gid, &month).await {
            Ok(stamp) => {
                set_manifest_stamp(&mut meta, &gid, &month, stamp);
                rollback_stamps.push((gid, month, old_stamp));
                uploaded_months += 1;
            }
            Err(err) => errors.push(format!("上传网盘话题月份失败（{gid}/{month}）：{err}")),
        }
    }

    if let Some(remote) = remote_meta {
        let remote_layout_version = remote.topic_layout_version;
        merge_meta(&mut meta, remote);
        if remote_layout_authoritative || uploaded_months > 0 {
            meta.topic_layout_version = remote_layout_version.max(2);
        }
        for gid in &group_ids {
            let local_months = list_topic_months(host, gid)?;
            if local_months.is_empty() {
                meta.topic_counts.remove(gid);
                continue;
            }
            let mut total = 0usize;
            for month in local_months {
                let path = month_index_path(host, gid, &month)?;
                if let Ok(raw) = fs::read(&path) {
                    if let Ok(file) = serde_json::from_slice::<GroupIndexFile>(&raw) {
                        total += file.topics.len();
                        continue;
                    }
                }
                total += load_month_topics_uncached(host, gid, &month)?.len();
            }
            meta.topic_counts.insert(gid.clone(), total);
        }
        save_meta(host, &meta)?;
        if uploaded_months > 0 {
            let meta_bytes = serde_json::to_vec(&meta).map_err(|e| format!("序列化元数据失败：{e}"))?;
            if let Err(err) = cloud_write(host, CLOUD_META_PATH, &meta_bytes).await {
                errors.push(format!("上传网盘元数据失败：{err}"));
                for (gid, month, old_stamp) in rollback_stamps {
                    match old_stamp {
                        Some(stamp) => set_manifest_stamp(&mut meta, &gid, &month, stamp),
                        None => {
                            if let Some(months) = meta.topic_files.get_mut(&gid) {
                                months.remove(&month);
                            }
                        }
                    }
                }
                let _ = save_meta(host, &meta);
            }
        }
        if updated_topics > 0 || uploaded_months > 0 {
            emit_progress(
                host,
                json!({
                    "stage": "cloud",
                    "message": format!(
                        "已从网盘同步：{} 条话题（{} 个星球，下载 {} 个月份，上传 {} 个月份）",
                        updated_topics, pulled_groups, downloaded_months, uploaded_months
                    ),
                }),
            );
        }
    } else if uploaded_months > 0 {
        meta.topic_layout_version = 2;
        let meta_bytes = serde_json::to_vec(&meta).map_err(|e| format!("序列化元数据失败：{e}"))?;
        if let Err(err) = cloud_write(host, CLOUD_META_PATH, &meta_bytes).await {
            errors.push(format!("上传网盘元数据失败：{err}"));
            for (gid, month, old_stamp) in rollback_stamps {
                match old_stamp {
                    Some(stamp) => set_manifest_stamp(&mut meta, &gid, &month, stamp),
                    None => {
                        if let Some(months) = meta.topic_files.get_mut(&gid) {
                            months.remove(&month);
                        }
                    }
                }
            }
            let _ = save_meta(host, &meta);
        } else {
            save_meta(host, &meta)?;
        }
    } else {
        save_meta(host, &meta)?;
    }

    let message = if updated_topics > 0 || uploaded_months > 0 || config_changed {
        format!(
            "已从网盘同步{}：更新 {} 条话题{}{}",
            if config_changed { " Token 与数据" } else { "数据" },
            updated_topics,
            if pulled_groups > 0 { format!("（{} 个星球）", pulled_groups) } else { String::new() },
            if uploaded_months > 0 { format!("，上传 {} 个月份", uploaded_months) } else { String::new() }
        )
    } else if errors.is_empty() {
        "网盘数据已是最新".to_string()
    } else {
        format!("网盘同步部分失败：{}", errors.join("；"))
    };
    Ok(json!({
        "available": true,
        "configChanged": config_changed,
        "updatedTopics": updated_topics,
        "downloadedMonths": downloaded_months,
        "uploadedMonths": uploaded_months,
        "groups": pulled_groups,
        "errors": errors,
        "message": message,
    }))
}

pub async fn cloud_push_group(host: &dyn Host, group_id: &str) -> Result<bool, String> {
    let gid = group_id.trim();
    if gid.is_empty() {
        return Ok(false);
    }
    ensure_group_ready(host, gid)?;
    let local_months = list_topic_months(host, gid)?;
    if local_months.is_empty() {
        return Ok(false);
    }
    let mut meta = load_meta(host)?;
    let known_months = meta.topic_files.get(gid).cloned().unwrap_or_default();
    let mut uploaded = 0usize;
    for month in local_months {
        let Some(stamp) = local_stamp_for_month(host, gid, &month)? else {
            continue;
        };
        if known_months.get(&month) == Some(&stamp) {
            continue;
        }
        let stamp = cloud_upload_month(host, gid, &month).await?;
        set_manifest_stamp(&mut meta, gid, &month, stamp);
        uploaded += 1;
    }
    if uploaded > 0 {
        meta.topic_layout_version = 2;
        save_meta(host, &meta)?;
    }
    Ok(true)
}

pub async fn cloud_push_inner(host: &dyn Host, include_images: bool) -> Result<Value, String> {
    if !baidu_authorized(host) {
        return Ok(json!({"available": false, "skipped": true}));
    }
    let initial_meta = load_meta(host)?;
    let group_ids = collect_group_ids(&initial_meta);
    let mut migrated = false;
    for gid in &group_ids {
        if let Ok(Some(_)) = migrate_legacy_group_file(host, gid) {
            migrated = true;
        }
        ensure_group_ready(host, gid)?;
    }
    let mut meta = if migrated {
        load_meta(host)?
    } else {
        initial_meta
    };
    let mut groups_uploaded = 0usize;
    let mut months_uploaded = 0usize;
    for gid in group_ids {
        let local_months = list_topic_months(host, &gid)?;
        if local_months.is_empty() {
            continue;
        }
        groups_uploaded += 1;
        let known_months = meta.topic_files.get(&gid).cloned().unwrap_or_default();
        for month in local_months {
            let Some(stamp) = local_stamp_for_month(host, &gid, &month)? else {
                continue;
            };
            if known_months.get(&month) == Some(&stamp) {
                continue;
            }
            let stamp = cloud_upload_month(host, &gid, &month).await?;
            set_manifest_stamp(&mut meta, &gid, &month, stamp);
            months_uploaded += 1;
        }
    }
    meta.topic_layout_version = 2;
    let meta_bytes = serde_json::to_vec(&meta).map_err(|e| format!("序列化元数据失败：{e}"))?;
    cloud_write(host, CLOUD_META_PATH, &meta_bytes).await?;
    save_meta(host, &meta)?;
    let mut images_uploaded = 0usize;
    if include_images {
        let mut pushed = load_pushed_images(host);
        let dir = images_dir(host)?;
        let mut names: Vec<String> = Vec::new();
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                if let Some(name) = path.file_name().map(|n| n.to_string_lossy().to_string()) {
                    if !name.starts_with('.') && !pushed.contains(&name) {
                        names.push(name);
                    }
                }
            }
        }
        names.sort();
        for name in names {
            let path = dir.join(&name);
            let bytes = match fs::read(&path) {
                Ok(data) if !data.is_empty() => data,
                _ => continue,
            };
            cloud_write(host, &format!("{CLOUD_IMAGE_PREFIX}{name}"), &bytes).await?;
            pushed.insert(name);
            images_uploaded += 1;
            if images_uploaded % 10 == 0 {
                let _ = save_pushed_images(host, &pushed);
            }
        }
        if images_uploaded > 0 {
            save_pushed_images(host, &pushed)?;
        }
    }
    Ok(json!({
        "available": true,
        "groups": groups_uploaded,
        "months": months_uploaded,
        "images": images_uploaded,
    }))
}

pub async fn cloud_push_all(host: &dyn Host, include_images: bool) -> Value {
    match cloud_push_inner(host, include_images).await {
        Ok(value) => value,
        Err(err) => json!({"available": true, "error": err}),
    }
}

pub async fn cloud_push_meta(host: &dyn Host) -> Value {
    if !baidu_authorized(host) {
        return json!({"available": false, "skipped": true});
    }
    let result = load_meta(host).and_then(|mut meta| {
        meta.topic_layout_version = 2;
        let bytes = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
        save_meta(host, &meta)?;
        Ok(bytes)
    });
    match result {
        Ok(bytes) => match cloud_write(host, CLOUD_META_PATH, &bytes).await {
            Ok(()) => json!({"available": true}),
            Err(err) => json!({"available": true, "error": err}),
        },
        Err(err) => json!({"available": true, "error": err}),
    }
}

pub fn attach_cloud_warning(value: &mut Value, push: Value) {
    let Some(err) = push.get("error").and_then(|v| v.as_str()) else {
        return;
    };
    let warning = format!("网盘同步失败：{err}");
    if let Some(obj) = value.as_object_mut() {
        obj.insert("cloudError".into(), json!(warning));
        if let Some(message) = obj.get("message").and_then(|v| v.as_str()).map(|s| s.to_string()) {
            obj.insert("message".into(), json!(format!("{message}；{warning}")));
        }
    }
}

pub fn load_meta(host: &dyn Host) -> Result<ZsxqMeta, String> {
    let path = meta_path(host)?;
    if !path.is_file() {
        return Ok(ZsxqMeta::default());
    }
    let raw = match fs::read_to_string(&path) {
        Ok(value) => value,
        Err(_) => return Ok(ZsxqMeta::default()),
    };
    let mut meta = serde_json::from_str::<ZsxqMeta>(&raw).unwrap_or_default();
    for group in &mut meta.groups {
        if group.id.is_empty() {
            group.id = group.name.clone();
        }
    }
    Ok(meta)
}

pub fn save_json<T: Serialize>(host: &dyn Host, path: PathBuf, value: &T) -> Result<(), String> {
    let raw = serde_json::to_vec(value).map_err(|e| format!("序列化数据失败：{e}"))?;
    let _ = host;
    write_private(&path, &raw)
}

pub fn save_meta(host: &dyn Host, meta: &ZsxqMeta) -> Result<(), String> {
    let _guard = store_lock().lock().map_err(|_| "知识星球存储锁异常".to_string())?;
    save_json(host, meta_path(host)?, meta)
}

pub fn group_key(group_id: &str) -> String {
    let cleaned: String = group_id
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned.len() > 80 {
        format!("g{}", sha1_hex(group_id))
    } else {
        cleaned
    }
}

pub fn legacy_topic_file_path(host: &dyn Host, group_id: &str) -> Result<PathBuf, String> {
    Ok(topics_dir(host)?.join(format!("{}.json", group_key(group_id))))
}

pub fn group_topics_dir(host: &dyn Host, group_id: &str) -> Result<PathBuf, String> {
    Ok(topics_dir(host)?.join(group_key(group_id)))
}

pub fn month_topic_path(host: &dyn Host, group_id: &str, month: &str) -> Result<PathBuf, String> {
    Ok(group_topics_dir(host, group_id)?.join(format!("{}.json", month_key_filter(month))))
}

pub fn index_dir(host: &dyn Host) -> Result<PathBuf, String> {
    let dir = zsxq_dir(host)?.join("index");
    fs::create_dir_all(&dir).map_err(|e| format!("创建知识星球索引目录失败：{e}"))?;
    Ok(dir)
}

pub fn group_index_dir(host: &dyn Host, group_id: &str) -> Result<PathBuf, String> {
    Ok(index_dir(host)?.join(group_key(group_id)))
}

pub fn month_index_path(host: &dyn Host, group_id: &str, month: &str) -> Result<PathBuf, String> {
    Ok(group_index_dir(host, group_id)?.join(format!("{}.json", month_key_filter(month))))
}

pub fn search_dir(host: &dyn Host) -> Result<PathBuf, String> {
    let dir = zsxq_dir(host)?.join("search");
    fs::create_dir_all(&dir).map_err(|e| format!("创建知识星球搜索目录失败：{e}"))?;
    Ok(dir)
}

pub fn group_search_dir(host: &dyn Host, group_id: &str) -> Result<PathBuf, String> {
    Ok(search_dir(host)?.join(group_key(group_id)))
}

pub fn month_search_path(host: &dyn Host, group_id: &str, month: &str) -> Result<PathBuf, String> {
    Ok(group_search_dir(host, group_id)?.join(format!("{}.json", month_key_filter(month))))
}

pub fn local_topic_files_path(host: &dyn Host) -> Result<PathBuf, String> {
    Ok(zsxq_dir(host)?.join("topic-files.json"))
}

pub fn is_month_key(raw: &str) -> bool {
    if raw == "unknown" {
        return true;
    }
    let bytes = raw.as_bytes();
    if bytes.len() != 7 || bytes[4] != b'-' {
        return false;
    }
    if !bytes[0..4].iter().all(|b| b.is_ascii_digit())
        || !bytes[5..7].iter().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    let month: u32 = raw[5..7].parse().unwrap_or(0);
    (1..=12).contains(&month)
}

pub fn normalize_month_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() < 7 {
        return None;
    }
    let candidate = &trimmed[..7];
    if is_month_key(candidate) && candidate != "unknown" {
        Some(candidate.to_string())
    } else {
        None
    }
}

pub fn topic_month_from_time(source_create_time: &str, update_time: i64) -> String {
    if let Some(month) = normalize_month_key(source_create_time) {
        return month;
    }
    if update_time > 0 {
        if let Some(dt) = chrono::DateTime::from_timestamp_millis(update_time) {
            if let Some(tz) = chrono::FixedOffset::east_opt(8 * 3600) {
                return dt.with_timezone(&tz).format("%Y-%m").to_string();
            }
        }
    }
    "unknown".to_string()
}

pub fn topic_month_key(topic: &Topic) -> String {
    topic_month_from_time(&topic.source_create_time, topic.update_time)
}

pub fn list_topic_months(host: &dyn Host, group_id: &str) -> Result<Vec<String>, String> {
    let dir = group_topics_dir(host, group_id)?;
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut months: Vec<String> = Vec::new();
    let entries = fs::read_dir(&dir).map_err(|e| format!("读取知识星球月份目录失败：{e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if path.extension().and_then(|v| v.to_str()) != Some("json") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|v| v.to_str()) else {
            continue;
        };
        if is_month_key(stem) {
            months.push(stem.to_string());
        }
    }
    months.sort();
    months.dedup();
    Ok(months)
}

#[derive(Default)]
pub struct ZsxqCache {
    pub group_indexes: HashMap<String, Arc<BTreeMap<String, TopicIndexEntry>>>,
    pub group_search: HashMap<String, Arc<BTreeMap<String, String>>>,
    pub months: HashMap<(String, String), Arc<BTreeMap<String, Topic>>>,
    pub month_order: Vec<(String, String)>,
}

pub fn zsxq_cache() -> &'static Mutex<ZsxqCache> {
    static CACHE: OnceLock<Mutex<ZsxqCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(ZsxqCache::default()))
}

pub fn cache_clear() {
    if let Ok(mut cache) = zsxq_cache().lock() {
        cache.group_indexes.clear();
        cache.group_search.clear();
        cache.months.clear();
        cache.month_order.clear();
    }
}

pub fn parse_topics_bytes(bytes: &[u8]) -> Result<BTreeMap<String, Topic>, String> {
    let value: Value = serde_json::from_slice(bytes).map_err(|e| format!("解析帖子数据失败：{e}"))?;
    let list = value
        .get("topics")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let mut out = BTreeMap::new();
    for (key, item) in list {
        if let Ok(topic) = serde_json::from_value::<Topic>(item) {
            let id = if topic.topic_id.is_empty() {
                key
            } else {
                topic.topic_id.clone()
            };
            let mut topic = topic;
            topic.topic_id = id.clone();
            out.insert(id, topic);
        }
    }
    Ok(out)
}

pub fn load_month_topics_uncached(
    host: &dyn Host,
    group_id: &str,
    month: &str,
) -> Result<BTreeMap<String, Topic>, String> {
    let path = month_topic_path(host, group_id, month)?;
    if !path.is_file() {
        return Ok(BTreeMap::new());
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取知识星球帖子缓存失败：{e}"))?;
    parse_topics_bytes(&bytes)
}

pub fn load_month_topics_cached(
    host: &dyn Host,
    group_id: &str,
    month: &str,
) -> Result<Arc<BTreeMap<String, Topic>>, String> {
    let key = (group_id.to_string(), month_key_filter(month));
    {
        if let Ok(cache) = zsxq_cache().lock() {
            if let Some(found) = cache.months.get(&key) {
                return Ok(found.clone());
            }
        }
    }
    let loaded = Arc::new(load_month_topics_uncached(host, group_id, &key.1)?);
    if let Ok(mut cache) = zsxq_cache().lock() {
        cache.months.insert(key.clone(), loaded.clone());
        cache.month_order.retain(|item| item != &key);
        cache.month_order.push(key);
        while cache.month_order.len() > 3 {
            let old = cache.month_order.remove(0);
            cache.months.remove(&old);
        }
    }
    Ok(loaded)
}

pub fn load_local_topic_files(host: &dyn Host) -> Result<LocalTopicFiles, String> {
    let path = local_topic_files_path(host)?;
    if !path.is_file() {
        return Ok(LocalTopicFiles::default());
    }
    let bytes = match fs::read(&path) {
        Ok(value) => value,
        Err(_) => return Ok(LocalTopicFiles::default()),
    };
    Ok(serde_json::from_slice::<LocalTopicFiles>(&bytes).unwrap_or_default())
}

pub fn save_local_topic_files(host: &dyn Host, state: &LocalTopicFiles) -> Result<(), String> {
    let raw = serde_json::to_vec(state).map_err(|e| format!("序列化本地话题清单失败：{e}"))?;
    write_private(&local_topic_files_path(host)?, &raw)
}

pub fn local_stamp_for_month(
    host: &dyn Host,
    group_id: &str,
    month: &str,
) -> Result<Option<TopicFileStamp>, String> {
    let month = month_key_filter(month);
    let mut state = load_local_topic_files(host)?;
    if let Some(stamp) = state
        .groups
        .get(group_id)
        .and_then(|months| months.get(&month))
    {
        return Ok(Some(stamp.clone()));
    }
    let path = month_topic_path(host, group_id, &month)?;
    if !path.is_file() {
        return Ok(None);
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取知识星球帖子缓存失败：{e}"))?;
    let stamp = stamp_for_bytes(&bytes);
    state
        .groups
        .entry(group_id.to_string())
        .or_default()
        .insert(month, stamp.clone());
    save_local_topic_files(host, &state)?;
    Ok(Some(stamp))
}

pub fn set_local_stamp(
    host: &dyn Host,
    group_id: &str,
    month: &str,
    stamp: TopicFileStamp,
) -> Result<(), String> {
    let month = month_key_filter(month);
    let mut state = load_local_topic_files(host)?;
    state
        .groups
        .entry(group_id.to_string())
        .or_default()
        .insert(month, stamp);
    save_local_topic_files(host, &state)
}

pub fn remove_local_group_stamps(host: &dyn Host, group_id: &str) -> Result<(), String> {
    let mut state = load_local_topic_files(host)?;
    if state.groups.remove(group_id).is_some() {
        save_local_topic_files(host, &state)?;
    }
    Ok(())
}

pub fn remove_local_month_stamp(
    host: &dyn Host,
    group_id: &str,
    month: &str,
) -> Result<(), String> {
    let month = month_key_filter(month);
    let mut state = load_local_topic_files(host)?;
    let mut changed = false;
    if let Some(months) = state.groups.get_mut(group_id) {
        if months.remove(&month).is_some() {
            changed = true;
        }
        if months.is_empty() {
            state.groups.remove(group_id);
        }
    }
    if changed {
        save_local_topic_files(host, &state)?;
    }
    Ok(())
}

pub fn build_month_index_and_search(
    topics: &BTreeMap<String, Topic>,
) -> (GroupIndexFile, SearchFile) {
    let mut index = BTreeMap::new();
    let mut texts = BTreeMap::new();
    for (id, topic) in topics {
        let mut entry = TopicIndexEntry::from_topic(topic);
        if entry.topic_id.is_empty() {
            entry.topic_id = id.clone();
        }
        index.insert(id.clone(), entry);
        texts.insert(id.clone(), topic_search_text(topic));
    }
    (
        GroupIndexFile { topics: index },
        SearchFile { texts },
    )
}

pub fn write_month_index_files(
    host: &dyn Host,
    group_id: &str,
    month: &str,
    topics: &BTreeMap<String, Topic>,
) -> Result<(), String> {
    let (index, search) = build_month_index_and_search(topics);
    let index_raw =
        serde_json::to_vec(&index).map_err(|e| format!("序列化帖子索引失败：{e}"))?;
    write_private(&month_index_path(host, group_id, month)?, &index_raw)?;
    let search_raw =
        serde_json::to_vec(&search).map_err(|e| format!("序列化帖子搜索索引失败：{e}"))?;
    write_private(&month_search_path(host, group_id, month)?, &search_raw)?;
    Ok(())
}

pub fn write_month_bundle_raw(
    host: &dyn Host,
    group_id: &str,
    month: &str,
    raw: &[u8],
    topics: &BTreeMap<String, Topic>,
) -> Result<TopicFileStamp, String> {
    let month = month_key_filter(month);
    write_private(&month_topic_path(host, group_id, &month)?, raw)?;
    write_month_index_files(host, group_id, &month, topics)?;
    let stamp = stamp_for_bytes(raw);
    set_local_stamp(host, group_id, &month, stamp.clone())?;
    cache_clear();
    Ok(stamp)
}

pub fn write_month_bundle(
    host: &dyn Host,
    group_id: &str,
    month: &str,
    topics: &BTreeMap<String, Topic>,
) -> Result<TopicFileStamp, String> {
    let payload = json!({"topics": topics});
    let raw = serde_json::to_vec(&payload).map_err(|e| format!("序列化帖子失败：{e}"))?;
    write_month_bundle_raw(host, group_id, month, &raw, topics)
}

pub fn count_group_topics_from_months(host: &dyn Host, group_id: &str) -> Result<usize, String> {
    let mut total = 0usize;
    for month in list_topic_months(host, group_id)? {
        let path = month_index_path(host, group_id, &month)?;
        if let Ok(raw) = fs::read(&path) {
            if let Ok(file) = serde_json::from_slice::<GroupIndexFile>(&raw) {
                total += file.topics.len();
                continue;
            }
        }
        total += load_month_topics_uncached(host, group_id, &month)?.len();
    }
    Ok(total)
}

pub fn migrate_legacy_group_file(host: &dyn Host, group_id: &str) -> Result<Option<usize>, String> {
    let legacy = legacy_topic_file_path(host, group_id)?;
    if !legacy.is_file() {
        return Ok(None);
    }
    let bytes = fs::read(&legacy).map_err(|e| format!("读取旧版帖子缓存失败：{e}"))?;
    let topics = parse_topics_bytes(&bytes)?;
    if topics.is_empty() {
        let _ = fs::remove_file(&legacy);
        let _ = fs::remove_file(index_dir(host)?.join(format!("{}.json", group_key(group_id))));
        return Ok(Some(0));
    }
    let mut by_month: BTreeMap<String, BTreeMap<String, Topic>> = BTreeMap::new();
    for (tid, topic) in topics {
        let month = topic_month_key(&topic);
        by_month.entry(month).or_default().insert(tid, topic);
    }
    for (month, incoming) in by_month {
        let mut existing = load_month_topics_uncached(host, group_id, &month)?;
        let had_existing = !existing.is_empty();
        let mut changed = false;
        for (tid, mut topic) in incoming {
            if topic.topic_id.is_empty() {
                topic.topic_id = tid.clone();
            }
            if let Some(old) = existing.get(&tid).cloned() {
                let merged = merge_topic(old.clone(), topic);
                if merged != old {
                    existing.insert(tid, merged);
                    changed = true;
                }
            } else {
                existing.insert(tid, topic);
                changed = true;
            }
        }
        if changed || !had_existing {
            write_month_bundle(host, group_id, &month, &existing)?;
        }
    }
    let total = count_group_topics_from_months(host, group_id)?;
    let mut meta = load_meta(host)?;
    meta.topic_counts.insert(group_id.to_string(), total);
    save_meta(host, &meta)?;
    let _ = fs::remove_file(&legacy);
    let _ = fs::remove_file(index_dir(host)?.join(format!("{}.json", group_key(group_id))));
    cache_clear();
    Ok(Some(total))
}

pub fn ensure_group_ready(host: &dyn Host, group_id: &str) -> Result<(), String> {
    let legacy = legacy_topic_file_path(host, group_id)?;
    if legacy.is_file() {
        migrate_legacy_group_file(host, group_id)?;
    }
    let months = list_topic_months(host, group_id)?;
    if months.is_empty() {
        return Ok(());
    }
    let mut state = load_local_topic_files(host)?;
    let mut state_changed = false;
    let mut wrote_index = false;
    for month in &months {
        let has_stamp = state
            .groups
            .get(group_id)
            .map(|items| items.contains_key(month))
            .unwrap_or(false);
        if !has_stamp {
            let path = month_topic_path(host, group_id, month)?;
            let bytes = fs::read(&path).map_err(|e| format!("读取知识星球帖子缓存失败：{e}"))?;
            state
                .groups
                .entry(group_id.to_string())
                .or_default()
                .insert(month.clone(), stamp_for_bytes(&bytes));
            state_changed = true;
        }
        let index_path = month_index_path(host, group_id, month)?;
        let search_path = month_search_path(host, group_id, month)?;
        if !index_path.is_file() || !search_path.is_file() {
            let topics = load_month_topics_uncached(host, group_id, month)?;
            write_month_index_files(host, group_id, month, &topics)?;
            wrote_index = true;
        }
    }
    if state_changed {
        save_local_topic_files(host, &state)?;
    }
    if wrote_index {
        cache_clear();
    }
    Ok(())
}

pub fn load_group_topics(host: &dyn Host, group_id: &str) -> Result<BTreeMap<String, Topic>, String> {
    ensure_group_ready(host, group_id)?;
    let mut out = BTreeMap::new();
    for month in list_topic_months(host, group_id)? {
        let month_topics = load_month_topics_uncached(host, group_id, &month)?;
        for (id, topic) in month_topics {
            out.insert(id, topic);
        }
    }
    Ok(out)
}

pub fn load_group_index(
    host: &dyn Host,
    group_id: &str,
) -> Result<Arc<BTreeMap<String, TopicIndexEntry>>, String> {
    {
        if let Ok(cache) = zsxq_cache().lock() {
            if let Some(found) = cache.group_indexes.get(group_id) {
                return Ok(found.clone());
            }
        }
    }
    ensure_group_ready(host, group_id)?;
    let mut all: BTreeMap<String, TopicIndexEntry> = BTreeMap::new();
    for month in list_topic_months(host, group_id)? {
        let path = month_index_path(host, group_id, &month)?;
        let mut loaded = false;
        if let Ok(raw) = fs::read(&path) {
            if let Ok(mut file) = serde_json::from_slice::<GroupIndexFile>(&raw) {
                for (id, entry) in file.topics.iter_mut() {
                    if entry.topic_id.is_empty() {
                        entry.topic_id = id.clone();
                    }
                }
                all.extend(file.topics);
                loaded = true;
            }
        }
        if !loaded {
            let topics = load_month_topics_uncached(host, group_id, &month)?;
            let (file, _) = build_month_index_and_search(&topics);
            for (id, entry) in file.topics.iter() {
                all.insert(id.clone(), entry.clone());
            }
            let _ = write_month_index_files(host, group_id, &month, &topics);
        }
    }
    let out = Arc::new(all);
    if let Ok(mut cache) = zsxq_cache().lock() {
        cache.group_indexes.insert(group_id.to_string(), out.clone());
    }
    Ok(out)
}

pub fn load_group_search(
    host: &dyn Host,
    group_id: &str,
) -> Result<Arc<BTreeMap<String, String>>, String> {
    {
        if let Ok(cache) = zsxq_cache().lock() {
            if let Some(found) = cache.group_search.get(group_id) {
                return Ok(found.clone());
            }
        }
    }
    ensure_group_ready(host, group_id)?;
    let mut all: BTreeMap<String, String> = BTreeMap::new();
    for month in list_topic_months(host, group_id)? {
        let path = month_search_path(host, group_id, &month)?;
        let mut loaded = false;
        if let Ok(raw) = fs::read(&path) {
            if let Ok(file) = serde_json::from_slice::<SearchFile>(&raw) {
                all.extend(file.texts);
                loaded = true;
            }
        }
        if !loaded {
            let topics = load_month_topics_uncached(host, group_id, &month)?;
            let (_, search) = build_month_index_and_search(&topics);
            all.extend(search.texts);
            let _ = write_month_index_files(host, group_id, &month, &topics);
        }
    }
    let out = Arc::new(all);
    if let Ok(mut cache) = zsxq_cache().lock() {
        cache.group_search.insert(group_id.to_string(), out.clone());
    }
    Ok(out)
}

/// 每处理完一个主题立即落盘并更新元数据，避免同步中途取消/风控导致当前页进度丢失。
pub fn save_topic_checkpoint(
    host: &dyn Host,
    meta: &mut ZsxqMeta,
    group_id: &str,
    topic: &Topic,
    total_count: usize,
) -> Result<(), String> {
    let tid = topic.topic_id.trim();
    if tid.is_empty() {
        return Ok(());
    }
    let month = topic_month_key(topic);
    let mut saved = topic.clone();
    saved.topic_id = tid.to_string();
    let mut month_topics = load_month_topics_uncached(host, group_id, &month)?;
    month_topics.insert(tid.to_string(), saved);
    write_month_bundle(host, group_id, &month, &month_topics)?;
    meta.topic_counts.insert(group_id.to_string(), total_count);
    save_meta(host, meta)
}

pub fn save_single_topic(
    host: &dyn Host,
    meta: &mut ZsxqMeta,
    group_id: &str,
    topic: Topic,
    is_new: bool,
) -> Result<(), String> {
    let current = meta.topic_counts.get(group_id).copied().unwrap_or(0);
    let total = current.saturating_add(usize::from(is_new));
    save_topic_checkpoint(host, meta, group_id, &topic, total)
}

pub fn collect_group_ids(meta: &ZsxqMeta) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for group in &meta.groups {
        if !group.id.trim().is_empty() && seen.insert(group.id.trim().to_string()) {
            out.push(group.id.trim().to_string());
        }
    }
    for gid in meta
        .topic_counts
        .keys()
        .chain(meta.cursors.keys())
        .chain(meta.topic_files.keys())
    {
        if !gid.trim().is_empty() && seen.insert(gid.trim().to_string()) {
            out.push(gid.trim().to_string());
        }
    }
    for column in &meta.columns {
        if !column.group_id.trim().is_empty() && seen.insert(column.group_id.trim().to_string()) {
            out.push(column.group_id.trim().to_string());
        }
    }
    out
}

pub fn find_topic(host: &dyn Host, meta: &ZsxqMeta, topic_id: &str) -> Result<Option<(String, Topic)>, String> {
    for gid in collect_group_ids(meta) {
        if gid.trim().is_empty() {
            continue;
        }
        let index = load_group_index(host, &gid)?;
        let Some(entry) = index.get(topic_id) else {
            continue;
        };
        let month = topic_month_from_time(&entry.source_create_time, entry.update_time);
        let topics = load_month_topics_cached(host, &gid, &month)?;
        if let Some(topic) = topics.get(topic_id) {
            return Ok(Some((gid, topic.clone())));
        }
        for other in list_topic_months(host, &gid)? {
            if other == month {
                continue;
            }
            let topics = load_month_topics_cached(host, &gid, &other)?;
            if let Some(topic) = topics.get(topic_id) {
                return Ok(Some((gid, topic.clone())));
            }
        }
    }
    Ok(None)
}

pub fn find_group<'a>(meta: &'a ZsxqMeta, group_id: &str) -> Option<&'a Group> {
    meta.groups.iter().find(|g| g.id == group_id)
}

pub fn active_group_ids(meta: &ZsxqMeta) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for group in &meta.groups {
        if group.enabled && !group.id.is_empty() && seen.insert(group.id.clone()) {
            out.push(group.id.clone());
        }
    }
    out
}

// ---------------- helpers ----------------

pub fn sha1_bytes(data: &[u8]) -> String {
    let mut hasher = Sha1::new();
    Sha1Digest::update(&mut hasher, data);
    hex::encode(Sha1Digest::finalize(hasher))
}

pub fn sha1_hex(input: &str) -> String {
    sha1_bytes(input.as_bytes())
}

pub fn extract_access_token(cookie: &str) -> String {
    for part in cookie.split(';') {
        let item = part.trim();
        if let Some((key, value)) = item.split_once('=') {
            if key.trim() == "zsxq_access_token" {
                return value.trim().to_string();
            }
        }
    }
    String::new()
}

pub fn normalize_token(raw: &str) -> String {
    let raw = raw.trim();
    let from_cookie = extract_access_token(raw);
    if !from_cookie.is_empty() {
        return from_cookie;
    }
    raw.strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .map(str::trim)
        .unwrap_or(raw)
        .to_string()
}

pub fn md5_hex(input: &str) -> String {
    let mut hasher = Md5::new();
    Md5Digest::update(&mut hasher, input.as_bytes());
    hex::encode(Md5Digest::finalize(hasher))
}

pub fn device_id_for_token(token: &str) -> String {
    let digest = md5_hex(&format!("jt-workbench-zsxq:{token}"));
    format!(
        "{}-{}-{}-{}-{}",
        &digest[0..9],
        &digest[9..13],
        &digest[13..17],
        &digest[17..21],
        &digest[21..32]
    )
}

pub fn zsxq_uuid() -> String {
    let hex32: String = uuid::Uuid::new_v4().simple().to_string();
    format!(
        "{}-{}-{}-{}-{}",
        &hex32[0..9],
        &hex32[9..13],
        &hex32[13..17],
        &hex32[17..21],
        &hex32[21..32]
    )
}

pub fn aduid_path(host: &dyn Host) -> Result<PathBuf, String> {
    Ok(zsxq_dir(host)?.join("aduid"))
}

/// 与网页端 localStorage `XAduid` 一致：持久的随机设备标识，而不是由 Token 推导。
pub fn load_or_create_aduid(host: &dyn Host) -> String {
    if let Ok(path) = aduid_path(host) {
        if let Ok(raw) = fs::read_to_string(&path) {
            let value = raw.trim();
            if !value.is_empty() {
                return value.to_string();
            }
        }
        let value = zsxq_uuid();
        let _ = write_private(&path, value.as_bytes());
        return value;
    }
    zsxq_uuid()
}

pub fn zsxq_request_id() -> String {
    zsxq_uuid()
}

/// 与网页端一致：SHA1(完整 URL + " " + 秒级时间戳 + " " + x-request-id) 的小写十六进制。
pub fn zsxq_signature(url: &str, timestamp: &str, request_id: &str) -> String {
    sha1_hex(&format!("{url} {timestamp} {request_id}"))
}

pub fn cookie_value_from_set_cookie(header: &str, name: &str) -> Option<String> {
    let first = header.split(';').next()?.trim();
    let (key, value) = first.split_once('=')?;
    if key.trim() == name {
        let cleaned = value.trim().trim_matches('"');
        if !cleaned.is_empty() {
            return Some(cleaned.to_string());
        }
    }
    None
}

pub fn random_aes_secret() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("生成随机密钥失败：{e}"))?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(encoded[..16].to_string())
}

pub fn rsa_encrypt_login_key(secret: &str) -> Result<String, String> {
    use rsa::pkcs8::DecodePublicKey;
    use rsa::{Pkcs1v15Encrypt, RsaPublicKey};
    let public_key = RsaPublicKey::from_public_key_pem(LOGIN_PUBLIC_KEY)
        .map_err(|e| format!("加载知识星球登录公钥失败：{e}"))?;
    let mut rng = rand_core::OsRng;
    let encrypted = public_key
        .encrypt(&mut rng, Pkcs1v15Encrypt, secret.as_bytes())
        .map_err(|e| format!("加密登录密钥失败：{e}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(encrypted))
}

pub fn aes_cbc_encrypt_base64(plain: &[u8], key: &[u8], iv: &[u8]) -> Result<String, String> {
    if key.len() != 16 || iv.len() != 16 {
        return Err("登录加密密钥长度错误".into());
    }
    let cipher = Aes128::new_from_slice(key).map_err(|_| "初始化登录加密器失败".to_string())?;
    let pad_len = 16 - (plain.len() % 16);
    let mut data = Vec::with_capacity(plain.len() + pad_len);
    data.extend_from_slice(plain);
    data.resize(plain.len() + pad_len, pad_len as u8);
    let mut prev = [0u8; 16];
    prev.copy_from_slice(iv);
    let mut out = Vec::with_capacity(data.len());
    for chunk in data.chunks_exact(16) {
        let mut block = [0u8; 16];
        for i in 0..16 {
            block[i] = chunk[i] ^ prev[i];
        }
        let mut block_obj = aes::Block::clone_from_slice(&block);
        cipher.encrypt_block(&mut block_obj);
        out.extend_from_slice(&block_obj);
        prev.copy_from_slice(&block_obj);
    }
    Ok(base64::engine::general_purpose::STANDARD.encode(out))
}

pub fn aes_cbc_decrypt_base64(text: &str, key: &[u8], iv: &[u8]) -> Result<Vec<u8>, String> {
    if key.len() != 16 || iv.len() != 16 {
        return Err("登录解密密钥长度错误".into());
    }
    let cipher = Aes128::new_from_slice(key).map_err(|_| "初始化登录解密器失败".to_string())?;
    let data = base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .map_err(|e| format!("解析登录响应失败：{e}"))?;
    if data.is_empty() || data.len() % 16 != 0 {
        return Err("登录响应密文长度错误".into());
    }
    let mut prev = [0u8; 16];
    prev.copy_from_slice(iv);
    let mut out = Vec::with_capacity(data.len());
    for chunk in data.chunks_exact(16) {
        let mut block_obj = aes::Block::clone_from_slice(chunk);
        cipher.decrypt_block(&mut block_obj);
        for i in 0..16 {
            out.push(block_obj[i] ^ prev[i]);
        }
        prev.copy_from_slice(chunk);
    }
    let pad_len = *out.last().ok_or_else(|| "登录响应内容为空".to_string())? as usize;
    if pad_len == 0 || pad_len > 16 || pad_len > out.len() {
        return Err("登录响应填充校验失败".into());
    }
    let target = out.len() - pad_len;
    if out[target..].iter().any(|value| *value as usize != pad_len) {
        return Err("登录响应填充校验失败".into());
    }
    out.truncate(target);
    Ok(out)
}

/// 与网页端 /load 页面一致：用微信授权 code 调用加密的 `POST /v3/access_tokens` 换取 access token。
pub async fn exchange_wechat_login_code(
    host: &dyn Host,
    code: &str,
) -> Result<(String, Option<String>), String> {
    let url = format!("{BASE_URL}/v3/access_tokens");
    let key = random_aes_secret()?;
    let iv = random_aes_secret()?;
    let x_key = rsa_encrypt_login_key(&key)?;
    let x_iv = base64::engine::general_purpose::STANDARD.encode(iv.as_bytes());
    let payload = json!({
        "req_data": {
            "client": "DWeb",
            "wechat": {
                "auth": {
                    "appid": WECHAT_APPID,
                    "code": code,
                }
            }
        }
    });
    let plain = serde_json::to_vec(&payload)
        .map_err(|e| format!("序列化知识星球登录参数失败：{e}"))?;
    let body = aes_cbc_encrypt_base64(&plain, key.as_bytes(), iv.as_bytes())?;
    let timestamp = (now_ms() / 1000).to_string();
    let request_id = zsxq_request_id();
    let signature = zsxq_signature(&url, &timestamp, &request_id);
    let adduid = load_or_create_aduid(host);
    let client = client_builder(QR_BROWSER_UA)
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("创建知识星球登录客户端失败：{e}"))?;
    let response = client
        .post(&url)
        .header("Accept", "application/json, text/plain, */*")
        .header("Accept-Language", QR_ACCEPT_LANGUAGE)
        .header("Content-Type", "text/plain")
        .header("User-Agent", QR_BROWSER_UA)
        .header("Origin", WEB_ORIGIN)
        .header("Referer", format!("{WEB_ORIGIN}/"))
        .header("sec-ch-ua", QR_SEC_CH_UA)
        .header("sec-ch-ua-mobile", "?0")
        .header("sec-ch-ua-platform", "\"Windows\"")
        .header("sec-fetch-dest", "empty")
        .header("sec-fetch-mode", "cors")
        .header("sec-fetch-site", "same-site")
        .header("priority", "u=1, i")
        .header("x-request-id", &request_id)
        .header("x-version", V3_X_VERSION)
        .header("x-aduid", &adduid)
        .header("x-timestamp", &timestamp)
        .header("x-signature", &signature)
        .header("x-key", &x_key)
        .header("x-iv", &x_iv)
        .body(body)
        .send()
        .await
        .map_err(|e| format!("知识星球登录请求失败：{e}"))?;
    let status = response.status();
    let mut token = String::new();
    for value in response.headers().get_all("set-cookie") {
        if let Ok(raw) = value.to_str() {
            if let Some(found) = cookie_value_from_set_cookie(raw, ACCESS_TOKEN_COOKIE) {
                token = found;
            }
        }
    }
    let text = response
        .text()
        .await
        .map_err(|e| format!("读取知识星球登录响应失败：{e}"))?;
    let decoded = match aes_cbc_decrypt_base64(&text, key.as_bytes(), iv.as_bytes()) {
        Ok(bytes) => String::from_utf8(bytes)
            .map_err(|e| format!("知识星球登录响应编码错误：{e}"))?,
        Err(decrypt_err) => {
            if let Ok(value) = serde_json::from_str::<Value>(&text) {
                value.to_string()
            } else {
                return Err(format!(
                    "知识星球登录响应解析失败（HTTP {}）：{decrypt_err}",
                    status.as_u16()
                ));
            }
        }
    };
    let data: Value = serde_json::from_str(&decoded)
        .map_err(|e| format!("知识星球登录响应解析失败（HTTP {}）：{e}", status.as_u16()))?;
    if data.get("succeeded").and_then(Value::as_bool) != Some(true) {
        let code = data
            .get("code")
            .and_then(Value::as_i64)
            .unwrap_or(status.as_u16() as i64);
        let info = json_text(&data, "info");
        let error = json_text(&data, "error");
        let message = if !info.is_empty() {
            info
        } else if !error.is_empty() {
            error
        } else {
            format!("知识星球登录失败（code={code}）")
        };
        return Err(message);
    }
    if token.is_empty() {
        for pointer in [
            "/resp_data/access_token",
            "/resp_data/token",
            "/access_token",
            "/token",
        ] {
            if let Some(value) = data.pointer(pointer).and_then(Value::as_str) {
                let cleaned = value.trim();
                if !cleaned.is_empty() {
                    token = cleaned.to_string();
                    break;
                }
            }
        }
    }
    if token.is_empty() {
        return Err("知识星球登录成功，但响应中未返回 access_token".into());
    }
    let user_name = data
        .pointer("/resp_data/user/name")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok((token, user_name))
}

/// 把科学计数法字符串按十进制位精确展开为整数串，不经过 f64，避免超过 2^53 的 Long ID 丢精度。
pub fn expand_scientific_integer(text: &str) -> Option<String> {
    let (mantissa, exp_part) = text.split_once(['e', 'E'])?;
    let exponent: i32 = exp_part.trim_start_matches('+').parse().ok()?;
    let (int_part, frac_part) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    if int_part.is_empty()
        || !int_part.chars().all(|c| c.is_ascii_digit())
        || !frac_part.chars().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    let digits = format!("{int_part}{frac_part}");
    let digits = digits.trim_start_matches('0');
    if digits.is_empty() {
        return Some("0".to_string());
    }
    let point = int_part.len() as i32 + exponent;
    let len = digits.len() as i32;
    if point <= 0 {
        return Some("0".to_string());
    }
    if point >= len {
        return Some(format!("{digits}{}", "0".repeat((point - len) as usize)));
    }
    let split = point as usize;
    Some(format!("{}.{}", &digits[..split], &digits[split..]))
}

pub fn normalize_id(raw: &str) -> String {
    let text = raw.trim();
    if text.is_empty() {
        return String::new();
    }
    let scientific = Regex::new(r"^[0-9]+(\.[0-9]+)?[eE]\+?[0-9]+$").unwrap();
    if scientific.is_match(text) {
        if let Some(expanded) = expand_scientific_integer(text) {
            return expanded;
        }
    }
    text.to_string()
}

pub fn json_text(value: &Value, key: &str) -> String {
    match value.get(key) {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

pub fn value_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

pub fn value_id(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => normalize_id(s),
        Some(Value::Number(n)) => {
            if let Some(u) = n.as_u64() {
                u.to_string()
            } else if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(f) = n.as_f64() {
                normalize_id(&format!("{f}"))
            } else {
                normalize_id(&n.to_string())
            }
        }
        _ => String::new(),
    }
}

pub fn nested<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = value;
    for key in path {
        current = current.get(*key)?;
    }
    Some(current)
}

pub fn nested_text(value: &Value, path: &[&str]) -> String {
    nested(value, path)
        .and_then(|v| match v {
            Value::String(s) => Some(s.trim().to_string()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        })
        .unwrap_or_default()
}

pub fn nested_id(value: &Value, path: &[&str]) -> String {
    value_id(nested(value, path))
}

pub fn truncate_chars(value: &str, limit: usize) -> String {
    if value.chars().count() <= limit {
        value.to_string()
    } else {
        value.chars().take(limit).collect()
    }
}

pub fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub fn escape_attr(value: &str) -> String {
    escape_html(value).replace('"', "&quot;").replace('\'', "&#39;")
}

pub fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

pub fn decode_entities(input: &str) -> String {
    let re = Regex::new(r"(?i)&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);").unwrap();
    re.replace_all(input, |caps: &regex::Captures| {
        let entity = &caps[1];
        if !entity.starts_with('#') {
            return match entity.to_ascii_lowercase().as_str() {
                "amp" => "&".to_string(),
                "lt" => "<".to_string(),
                "gt" => ">".to_string(),
                "quot" => "\"".to_string(),
                "apos" => "'".to_string(),
                "nbsp" => " ".to_string(),
                _ => format!("&{entity};"),
            };
        }
        let (radix, digits) = if entity[1..2].eq_ignore_ascii_case("x") {
            (16, &entity[2..])
        } else {
            (10, &entity[1..])
        };
        match u32::from_str_radix(digits, radix).ok().and_then(char::from_u32) {
            Some(ch) => ch.to_string(),
            None => format!("&{entity};"),
        }
    })
    .into_owned()
}

pub fn decode_attr(value: &str) -> String {
    let normalized = value.replace('+', "%2B");
    decode_entities(&percent_decode(&normalized))
}

pub fn rich_token_html(attrs_source: &str, inner: Option<&str>) -> String {
    let attr_re =
        Regex::new(r#"([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?"#).unwrap();
    let mut attrs: HashMap<String, String> = HashMap::new();
    for caps in attr_re.captures_iter(attrs_source) {
        let name = caps[1].to_ascii_lowercase();
        let val = caps
            .get(2)
            .or_else(|| caps.get(3))
            .or_else(|| caps.get(4))
            .map(|m| m.as_str().to_string())
            .unwrap_or_default();
        attrs.entry(name).or_insert(val);
    }
    let get_attr = |names: &[&str]| -> String {
        for name in names {
            if let Some(val) = attrs.get(*name) {
                if !val.is_empty() {
                    return val.clone();
                }
            }
        }
        String::new()
    };
    let title = decode_attr(&get_attr(&["title", "name", "text", "value"]));
    let body = decode_entities(inner.unwrap_or("")).trim().to_string();
    let label = if !title.trim().is_empty() {
        title.trim().to_string()
    } else {
        body
    };
    let href_raw = decode_attr(&get_attr(&["href", "url"]));
    let href_raw = href_raw.trim();
    let href = if href_raw.to_ascii_lowercase().starts_with("http://")
        || href_raw.to_ascii_lowercase().starts_with("https://")
    {
        href_raw.to_string()
    } else if let Some(rest) = href_raw.strip_prefix("//") {
        format!("https://{rest}")
    } else {
        String::new()
    };
    if !href.is_empty() {
        let text = if label.is_empty() { href.clone() } else { label };
        format!(
            "<a href=\"{}\" target=\"_blank\" rel=\"noreferrer noopener\">{}</a>",
            escape_attr(&href),
            escape_html(&text)
        )
    } else if !label.is_empty() {
        escape_html(&label)
    } else {
        String::new()
    }
}

pub fn rich_to_html(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let rich_re = Regex::new(r#"(?is)<e\b([^>]*?)(?:/\s*>|>([\s\S]*?)</e\s*>)"#).unwrap();
    let mut out = String::new();
    let mut cursor = 0usize;
    for caps in rich_re.captures_iter(raw) {
        let whole = caps.get(0).unwrap();
        let before = &raw[cursor..whole.start()];
        out.push_str(&escape_html(before));
        let attrs = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let inner = caps.get(2).map(|m| m.as_str());
        out.push_str(&rich_token_html(attrs, inner));
        cursor = whole.end();
    }
    let rest = &raw[cursor..];
    let lower = rest.to_ascii_lowercase();
    let mut handled_tail = false;
    if let Some(unfinished) = lower.rfind("<e") {
        let next_char = rest[unfinished + 2..].chars().next();
        let is_unfinished = next_char
            .map(|c| !c.is_alphanumeric() && c != '_')
            .unwrap_or(true);
        if is_unfinished {
            out.push_str(&escape_html(&rest[..unfinished]));
            let tail = &rest[unfinished..];
            if let Some(close) = tail.find('>') {
                let attrs = &tail[2..close];
                let inner = &tail[close + 1..];
                out.push_str(&rich_token_html(attrs, Some(inner)));
            } else {
                out.push_str(&rich_token_html(&tail[2..], None));
            }
            handled_tail = true;
        }
    }
    if !handled_tail {
        out.push_str(&escape_html(rest));
    }
    out.replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "<br/>")
}

pub fn strip_html(value: &str) -> String {
    let tag_re = Regex::new(r"<[^>]*>").unwrap();
    let replaced = tag_re.replace_all(value, " ");
    let decoded = decode_entities(&replaced);
    let space_re = Regex::new(r"\s+").unwrap();
    space_re.replace_all(decoded.trim(), " ").to_string()
}

pub fn topic_author(topic: &Value) -> String {
    let q_owner = nested_text(topic, &["question", "owner", "name"]);
    if !q_owner.is_empty() {
        return q_owner;
    }
    let talk_owner = nested_text(topic, &["talk", "owner", "name"]);
    if !talk_owner.is_empty() {
        return talk_owner;
    }
    nested_text(topic, &["owner", "name"])
}

pub fn topic_author_id(topic: &Value) -> String {
    let q = nested_id(topic, &["question", "owner", "user_id"]);
    if !q.is_empty() {
        return q;
    }
    let talk = nested_id(topic, &["talk", "owner", "user_id"]);
    if !talk.is_empty() {
        return talk;
    }
    nested_id(topic, &["owner", "user_id"])
}

pub fn article_of(topic: &Value) -> Option<&Value> {
    if let Some(article) = topic.get("article").filter(|v| v.is_object()) {
        return Some(article);
    }
    topic
        .get("talk")
        .and_then(|v| v.get("article"))
        .filter(|v| v.is_object())
}

pub fn article_title(topic: &Value) -> String {
    let from_article = article_of(topic)
        .map(|a| json_text(a, "title"))
        .unwrap_or_default();
    if !from_article.is_empty() {
        return from_article;
    }
    let from_article = article_of(topic)
        .map(|a| json_text(a, "article_title"))
        .unwrap_or_default();
    if !from_article.is_empty() {
        return from_article;
    }
    let from_talk = nested_text(topic, &["talk", "title"]);
    if !from_talk.is_empty() {
        return from_talk;
    }
    json_text(topic, "title")
}

pub fn article_url(topic: &Value) -> String {
    let article = match article_of(topic) {
        Some(a) => a,
        None => return String::new(),
    };
    let mut url = json_text(article, "article_url");
    if url.is_empty() {
        url = json_text(article, "inline_article_url");
    }
    if url.is_empty() {
        return String::new();
    }
    if url.starts_with("//") {
        return format!("https:{url}");
    }
    if url.starts_with("articles.zsxq.com") || url.starts_with("file.zsxq.com") {
        return format!("https://{url}");
    }
    url
}

pub fn article_content_raw(topic: &Value) -> String {
    let from_article = article_of(topic)
        .map(|a| {
            let content = json_text(a, "content");
            if !content.is_empty() {
                content
            } else {
                json_text(a, "article_content")
            }
        })
        .unwrap_or_default();
    if !from_article.is_empty() {
        return from_article;
    }
    let direct = json_text(topic, "content");
    if !direct.is_empty() {
        return direct;
    }
    nested_text(topic, &["talk", "content"])
}

pub fn talk_text(topic: &Value) -> String {
    nested_text(topic, &["talk", "text"])
}

pub fn topic_digest(topic: &Value) -> String {
    let talk = talk_text(topic);
    if !talk.is_empty() {
        return truncate_chars(&talk, 1900);
    }
    let topic_type = json_text(topic, "type");
    if topic_type.eq_ignore_ascii_case("q&a") {
        let qa = nested_text(topic, &["question", "text"]);
        let ans = nested_text(topic, &["answer", "text"]);
        let combined = [qa, ans]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if !combined.is_empty() {
            return truncate_chars(&combined, 1900);
        }
    }
    let title = article_title(topic);
    let summary = article_of(topic)
        .map(|a| json_text(a, "summary"))
        .unwrap_or_default();
    let body = if !summary.is_empty() {
        summary
    } else {
        let content = article_content_raw(topic);
        let direct = json_text(topic, "content");
        strip_html(if !content.is_empty() { &content } else { &direct })
    };
    if !title.is_empty() || !body.is_empty() {
        let combined = [title, body]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        return truncate_chars(combined.trim(), 1900);
    }
    String::new()
}

pub fn column_article_title(topic: &Value) -> String {
    let title = article_title(topic);
    let text = talk_text(topic);
    if text.is_empty() {
        return title;
    }
    let truncated = title.ends_with("...") || title.ends_with('…');
    if !title.is_empty() && !truncated {
        return title;
    }
    let first = Regex::new(r"[\r\n]+")
        .unwrap()
        .split(&text)
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if first.is_empty() || first.chars().count() > 40 {
        return title;
    }
    first
}

pub fn first_image_url(image: &Value) -> String {
    for key in ["original", "large", "thumbnail"] {
        if let Some(url) = image
            .get(key)
            .and_then(|v| v.get("url"))
            .and_then(|v| v.as_str())
        {
            let url = url.trim();
            if url.starts_with(IMAGE_PREFIX) {
                return url.to_string();
            }
        }
    }
    String::new()
}

pub fn image_urls_in(value: Option<&Value>, out: &mut Vec<String>, limit: usize) {
    let Some(images) = value.and_then(|v| v.as_array()) else {
        return;
    };
    for image in images {
        if out.len() >= limit {
            return;
        }
        if !image.is_object() {
            continue;
        }
        let url = first_image_url(image);
        if !url.is_empty() && !out.contains(&url) {
            out.push(url);
        }
    }
}

pub fn topic_image_urls(topic: &Value) -> Vec<String> {
    let mut urls = Vec::new();
    image_urls_in(nested(topic, &["talk", "images"]), &mut urls, MAX_TOPIC_IMAGES);
    image_urls_in(
        nested(topic, &["question", "images"]),
        &mut urls,
        MAX_TOPIC_IMAGES,
    );
    image_urls_in(
        nested(topic, &["answer", "images"]),
        &mut urls,
        MAX_TOPIC_IMAGES,
    );
    urls
}

pub fn talk_image_urls(topic: &Value) -> Vec<String> {
    let mut urls = Vec::new();
    image_urls_in(nested(topic, &["talk", "images"]), &mut urls, MAX_TOPIC_IMAGES);
    urls
}

pub fn comment_image_urls(comment: &Value) -> Vec<String> {
    let mut urls = Vec::new();
    image_urls_in(comment.get("images"), &mut urls, 20);
    urls
}

pub fn guess_content_type(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    let ext = lower.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    let mime = match ext {
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "rar" => "application/vnd.rar",
        "7z" => "application/x-7z-compressed",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "txt" | "log" => "text/plain;charset=UTF-8",
        "md" => "text/markdown;charset=UTF-8",
        "csv" => "text/csv;charset=UTF-8",
        "json" => "application/json",
        "epub" => "application/epub+zip",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "mp4" => "video/mp4",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "application/octet-stream",
    };
    mime.to_string()
}

pub fn talk_files(topic: &Value) -> Vec<TopicFile> {
    let Some(files) = nested(topic, &["talk", "files"]).and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for remote in files {
        if out.len() >= 100 {
            break;
        }
        let file_id = json_text(remote, "file_id");
        if file_id.is_empty() || !seen.insert(file_id.clone()) {
            continue;
        }
        let name = {
            let raw = json_text(remote, "name");
            if raw.is_empty() {
                file_id.clone()
            } else {
                raw
            }
        };
        let size = remote
            .get("size")
            .and_then(|v| v.as_i64().or_else(|| v.as_u64().map(|u| u as i64)))
            .unwrap_or(0);
        let content_type = guess_content_type(&name);
        out.push(TopicFile {
            file_id,
            name,
            size,
            content_type,
            source_create_time: json_text(remote, "create_time"),
        });
    }
    out
}

pub fn merge_talk_files(existing: &[TopicFile], remote: &Value) -> Vec<TopicFile> {
    let mut merged: Vec<TopicFile> = existing.to_vec();
    let mut index: HashMap<String, usize> = merged
        .iter()
        .enumerate()
        .map(|(i, f)| (f.file_id.clone(), i))
        .collect();
    for file in talk_files(remote) {
        if let Some(&pos) = index.get(&file.file_id) {
            let current = &mut merged[pos];
            current.name = file.name;
            current.size = file.size;
            current.source_create_time = file.source_create_time;
            if current.content_type.is_empty() {
                current.content_type = file.content_type;
            }
        } else {
            index.insert(file.file_id.clone(), merged.len());
            merged.push(file);
        }
    }
    merged
}

// ---------------- media ----------------

pub fn image_client() -> &'static Client {
    IMAGE_CLIENT.get_or_init(|| {
        client_builder(BROWSER_UA)
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_default()
    })
}

pub fn image_ext_from_magic(data: &[u8]) -> Option<&'static str> {
    if data.len() < 12 {
        return None;
    }
    if data.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("jpg")
    } else if data.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("png")
    } else if data.starts_with(b"GIF8") {
        Some("gif")
    } else if &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

pub fn is_placeholder_image(data: &[u8]) -> bool {
    data.len() == PLACEHOLDER_IMAGE_SIZE && sha1_bytes(data) == PLACEHOLDER_IMAGE_SHA1
}

pub async fn store_image(url: &str, images_dir: &Path) -> Option<String> {
    let url = url.trim();
    if !url.starts_with(IMAGE_PREFIX) {
        return None;
    }
    let digest = sha1_hex(url);
    for ext in ["jpg", "png", "webp", "gif"] {
        let name = format!("{digest}.{ext}");
        let path = images_dir.join(&name);
        if let Ok(meta) = fs::metadata(&path) {
            if meta.len() > 0 {
                if meta.len() == PLACEHOLDER_IMAGE_SIZE as u64 {
                    if let Ok(existing) = fs::read(&path) {
                        if is_placeholder_image(&existing) {
                            let _ = fs::remove_file(&path);
                        } else {
                            return Some(name);
                        }
                    }
                } else {
                    return Some(name);
                }
            }
        }
    }
    let response = image_client()
        .get(url)
        .header("Referer", format!("{WEB_ORIGIN}/"))
        .header("User-Agent", BROWSER_UA)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let data = response.bytes().await.ok()?;
    if data.is_empty() || data.len() > 25 * 1024 * 1024 || is_placeholder_image(&data) {
        return None;
    }
    let ext = image_ext_from_magic(&data)?;
    let name = format!("{digest}.{ext}");
    let path = images_dir.join(&name);
    if let Err(err) = write_private(&path, &data) {
        let _ = err;
        return None;
    }
    Some(name)
}

pub async fn store_image_list(urls: &[String], images_dir: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for url in urls {
        if map.contains_key(url) {
            continue;
        }
        if let Some(key) = store_image(url, images_dir).await {
            map.insert(url.clone(), key);
        }
    }
    map
}

pub async fn rewrite_remote_images(html: &str, images_dir: &Path) -> String {
    let re = Regex::new(r#"(?i)src\s*=\s*["']((?:https?:)?//images\.zsxq\.com/[^"']+)["']"#).unwrap();
    let mut urls: Vec<String> = Vec::new();
    for caps in re.captures_iter(html) {
        let raw = decode_entities(caps[1].trim());
        let url = if let Some(rest) = raw.strip_prefix("//") {
            format!("https://{rest}")
        } else {
            raw
        };
        if url.starts_with(IMAGE_PREFIX)
            && urls.len() < MAX_ARTICLE_IMAGES
            && !urls.contains(&url)
        {
            urls.push(url);
        }
    }
    if urls.is_empty() {
        return html.to_string();
    }
    let keys = store_image_list(&urls, images_dir).await;
    let mut cursor = 0usize;
    let mut out = String::new();
    for caps in re.captures_iter(html) {
        let whole = caps.get(0).unwrap();
        let raw = decode_entities(caps.get(1).map(|m| m.as_str()).unwrap_or("").trim());
        let url = if let Some(rest) = raw.strip_prefix("//") {
            format!("https://{rest}")
        } else {
            raw
        };
        out.push_str(&html[cursor..whole.start()]);
        if let Some(key) = keys.get(&url) {
            out.push_str(&format!("src=\"{MEDIA_LINK_PREFIX}{key}\""));
        } else {
            out.push_str(whole.as_str());
        }
        cursor = whole.end();
    }
    out.push_str(&html[cursor..]);
    out
}

pub async fn prepare_article_content(topic: &Value, talk_keys: &[String], images_dir: &Path) -> String {
    let raw = article_content_raw(topic);
    if !raw.is_empty() {
        return rewrite_remote_images(&raw, images_dir).await;
    }
    let text = talk_text(topic);
    let mut parts: Vec<String> = Vec::new();
    if !text.is_empty() {
        parts.push(rich_to_html(&text));
    }
    for key in talk_keys.iter().take(20) {
        parts.push(format!(
            "<p><img src=\"{MEDIA_LINK_PREFIX}{}\" alt=\"图片\"/></p>",
            escape_attr(key)
        ));
    }
    parts.join("")
}

// ---------------- API client ----------------

pub struct ApiClient {
    pub token: String,
    pub device_id: String,
    pub retry_count: u32,
    pub retry_pause_secs: u64,
    pub total_risk_retries: u32,
    pub last_request_at: Option<tokio::time::Instant>,
    pub client: Client,
}

impl ApiClient {
    pub fn new(token: &str) -> Result<Self, ZsxqApiError> {
        let token = normalize_token(token);
        if token.is_empty() {
            return Err(ZsxqApiError::new(401, "未配置知识星球 Token，无法鉴权知识星球请求"));
        }
        let client = client_builder(APP_UA)
            .timeout(Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| ZsxqApiError::new(0, format!("创建请求客户端失败：{e}")))?;
        Ok(Self {
            device_id: device_id_for_token(&token),
            token,
            retry_count: 3,
            retry_pause_secs: 3,
            total_risk_retries: 0,
            last_request_at: None,
            client,
        })
    }

    pub async fn pace(&mut self) {
        if let Some(last) = self.last_request_at {
            let min = Duration::from_secs(REQUEST_INTERVAL_SECS);
            let elapsed = last.elapsed();
            if elapsed < min {
                let mut wait = min - elapsed;
                wait += Duration::from_secs_f64(jitter_fraction() * REQUEST_INTERVAL_SECS as f64);
                tokio::time::sleep(wait).await;
            }
        }
        self.last_request_at = Some(tokio::time::Instant::now());
    }

    pub async fn request(&mut self, path: &str, query: &[(String, String)]) -> Result<Value, ZsxqApiError> {
        let url = format!("{BASE_URL}{path}");
        let mut attempt = 0u32;
        let mut risk_attempt = 0u32;
        loop {
            self.pace().await;
            let request = self
                .client
                .get(&url)
                .query(query)
                .header("Accept", "application/json, text/plain, */*")
                .header("Accept-Language", "zh-CN")
                .header("authorization", &self.token)
                .header("x-request-id", zsxq_request_id())
                .header("x-version", APP_VERSION)
                .header("x-aduid", &self.device_id);
            let response = match request.send().await {
                Ok(resp) => resp,
                Err(err) => {
                    if attempt < 2 {
                        attempt += 1;
                        tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
                        continue;
                    }
                    return Err(ZsxqApiError::new(
                        0,
                        format!("知识星球网络请求失败：{err}"),
                    ));
                }
            };
            let status = response.status();
            let status_code = status.as_u16() as i64;
            if status.is_server_error() && attempt < 3 {
                attempt += 1;
                tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
                continue;
            }
            if status_code == 429 && risk_attempt < self.retry_count {
                risk_attempt += 1;
                self.total_risk_retries += 1;
                let delay = self.retry_pause_secs * (1u64 << (risk_attempt - 1));
                tokio::time::sleep(Duration::from_secs(delay)).await;
                continue;
            }
            let text = match response.text().await {
                Ok(value) => value,
                Err(err) => {
                    return Err(ZsxqApiError::new(
                        status_code,
                        format!("读取知识星球响应失败：{err}"),
                    ));
                }
            };
            let data: Value = match serde_json::from_str(&text) {
                Ok(value) => value,
                Err(_) => {
                    return Err(ZsxqApiError::new(
                        status_code,
                        format!("知识星球响应解析失败（HTTP {status_code}）"),
                    ));
                }
            };
            if data.get("succeeded").and_then(|v| v.as_bool()).unwrap_or(false) {
                return Ok(data
                    .get("resp_data")
                    .cloned()
                    .unwrap_or_else(|| json!({})));
            }
            let code = data
                .get("code")
                .and_then(|v| v.as_i64())
                .unwrap_or(status_code);
            let info = json_text(&data, "info");
            let error = json_text(&data, "error");
            let message = if !info.is_empty() {
                info
            } else if !error.is_empty() && error != "内部错误" && error != "error" {
                error
            } else {
                format!("知识星球接口错误（code={code}）")
            };
            if matches!(code, 1059 | 40001)
                && risk_attempt < self.retry_count
                && self.total_risk_retries < 20
            {
                risk_attempt += 1;
                self.total_risk_retries += 1;
                let delay = self.retry_pause_secs * (1u64 << (risk_attempt - 1));
                tokio::time::sleep(Duration::from_secs(delay)).await;
                continue;
            }
            return Err(ZsxqApiError::new(code, message));
        }
    }

    pub async fn groups(&mut self) -> Result<Vec<Value>, ZsxqApiError> {
        let data = self.request("/v2/groups", &[]).await?;
        Ok(data
            .get("groups")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default())
    }

    pub async fn topics(&mut self, group_id: &str, end_time: Option<&str>) -> Result<Vec<Value>, ZsxqApiError> {
        let mut query = vec![
            ("scope".to_string(), "all".to_string()),
            ("count".to_string(), TOPICS_PER_PAGE.to_string()),
        ];
        if let Some(end) = end_time.filter(|s| !s.trim().is_empty()) {
            query.push(("end_time".to_string(), end.to_string()));
        }
        let data = self
            .request(&format!("/v2/groups/{}/topics", group_id.trim()), &query)
            .await?;
        Ok(data
            .get("topics")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default())
    }

    pub async fn topic_detail(&mut self, topic_id: &str) -> Result<Option<Value>, ZsxqApiError> {
        let data = self
            .request(&format!("/v2/topics/{}", topic_id.trim()), &[])
            .await?;
        Ok(data.get("topic").cloned())
    }

    pub async fn comments(
        &mut self,
        topic_id: &str,
        end_time: Option<&str>,
    ) -> Result<Value, ZsxqApiError> {
        let mut query = vec![
            ("sort_type".to_string(), "by_create_time".to_string()),
            ("sort".to_string(), "desc".to_string()),
            ("count".to_string(), COMMENTS_PER_PAGE.to_string()),
            ("with_sticky".to_string(), "true".to_string()),
        ];
        if let Some(end) = end_time.filter(|s| !s.trim().is_empty()) {
            query.push(("end_time".to_string(), end.to_string()));
        }
        self.request(
            &format!("/v2/topics/{}/comments", topic_id.trim()),
            &query,
        )
        .await
    }

    pub async fn columns(&mut self, group_id: &str) -> Result<Vec<Value>, ZsxqApiError> {
        let data = self
            .request(&format!("/v2/groups/{}/columns", group_id.trim()), &[])
            .await?;
        Ok(data
            .get("columns")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default())
    }

    pub async fn column_topics(
        &mut self,
        group_id: &str,
        column_id: &str,
        end_time: Option<&str>,
    ) -> Result<Vec<Value>, ZsxqApiError> {
        let mut query = vec![
            ("scope".to_string(), "all".to_string()),
            ("count".to_string(), TOPICS_PER_PAGE.to_string()),
        ];
        if let Some(end) = end_time.filter(|s| !s.trim().is_empty()) {
            query.push(("end_time".to_string(), end.to_string()));
        }
        let data = self
            .request(
                &format!(
                    "/v2/groups/{}/columns/{}/topics",
                    group_id.trim(),
                    column_id.trim()
                ),
                &query,
            )
            .await?;
        Ok(data
            .get("topics")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default())
    }

    pub async fn file_download_url(&mut self, file_id: &str) -> Result<String, ZsxqApiError> {
        let data = self
            .request(&format!("/v2/files/{}/download_url", file_id.trim()), &[])
            .await?;
        let url = json_text(&data, "download_url");
        if url.is_empty() {
            return Err(ZsxqApiError::new(
                0,
                format!("知识星球未返回附件下载地址（file_id={file_id}）"),
            ));
        }
        Ok(url)
    }
}

// ---------------- sync logic ----------------

pub fn emit_progress(host: &dyn Host, payload: Value) {
    host.emit(payload);
}

pub fn cooldown_message(meta: &ZsxqMeta) -> Option<String> {
    let now = now_ms();
    if meta.risk_until <= now {
        return None;
    }
    let minutes = ((meta.risk_until - now + 59_999) / 60_000).max(1);
    Some(format!(
        "知识星球风控冷却中，请等待约 {minutes} 分钟后再试"
    ))
}

pub fn enter_cooldown(meta: &mut ZsxqMeta, err: &SyncError) -> String {
    let strikes = (meta.risk_strikes + 1).min(4);
    let minutes = (RISK_COOLDOWN_BASE_MINUTES * (1i64 << (strikes - 1))).min(720);
    meta.risk_strikes = strikes;
    meta.risk_until = now_ms() + minutes * 60_000;
    format!(
        "触发知识星球风控（code={}，返回={}），本轮中止；冷却 {} 分钟后再试（连续第 {} 次）",
        err.code, err.message, minutes, strikes
    )
}

pub fn upsert_group_from_remote(meta: &mut ZsxqMeta, remote: &Value) {
    let gid = value_id(remote.get("group_id"));
    if gid.is_empty() {
        return;
    }
    let owner = remote.get("owner").cloned().unwrap_or_else(|| json!({}));
    let name = json_text(remote, "name");
    let introduction = {
        let desc = json_text(remote, "description");
        if desc.is_empty() {
            json_text(remote, "introduction")
        } else {
            desc
        }
    };
    let owner_name = json_text(&owner, "name");
    let owner_id = value_id(owner.get("user_id"));
    let logo = {
        let bg = json_text(remote, "background_url");
        if bg.is_empty() {
            json_text(remote, "logo")
        } else {
            bg
        }
    };
    let member_count = remote
        .get("members_count")
        .or_else(|| remote.get("member_count"))
        .and_then(|v| v.as_i64().or_else(|| v.as_u64().map(|u| u as i64)))
        .unwrap_or(0);
    if let Some(existing) = meta.groups.iter_mut().find(|g| g.id == gid) {
        if !name.is_empty() {
            existing.name = name;
        }
        if !introduction.is_empty() {
            existing.introduction = introduction;
        }
        if !owner_name.is_empty() {
            existing.owner = owner_name;
        }
        if !owner_id.is_empty() {
            existing.owner_id = owner_id;
        }
        if !logo.is_empty() {
            existing.logo = logo;
        }
        if member_count > 0 {
            existing.member_count = member_count;
        }
    } else {
        meta.groups.push(Group {
            id: gid.clone(),
            name: if name.is_empty() { gid } else { name },
            introduction,
            owner_id,
            owner: owner_name,
            logo,
            member_count,
            enabled: true,
        });
    }
}

pub async fn refresh_groups(client: &mut ApiClient, meta: &mut ZsxqMeta) -> Result<(), SyncError> {
    let remote_groups = client.groups().await?;
    for group in &remote_groups {
        upsert_group_from_remote(meta, group);
    }
    Ok(())
}

pub async fn apply_topic(
    topic_id: &str,
    group_id: &str,
    existing: Option<Topic>,
    remote: &Value,
    column_id: Option<&str>,
    images_dir: &Path,
) -> Topic {
    let mut topic = existing.unwrap_or_else(|| Topic::new(topic_id, group_id));
    topic.deleted = false;
    topic.deleted_at = None;
    let uid = json_text(remote, "topic_uid");
    if !uid.is_empty() {
        topic.topic_uid = Some(uid);
    }
    if let Some(cid) = column_id {
        if !cid.trim().is_empty() {
            topic.column_id = Some(cid.trim().to_string());
        }
    }
    topic.digest = topic_digest(remote);
    topic.comment_count = remote
        .get("comments_count")
        .and_then(|v| v.as_i64().or_else(|| v.as_u64().map(|u| u as i64)))
        .unwrap_or(0);
    topic.likes_count = remote
        .get("likes_count")
        .and_then(|v| v.as_i64().or_else(|| v.as_u64().map(|u| u as i64)))
        .unwrap_or(0);
    let create_time = json_text(remote, "create_time");
    if !create_time.is_empty() {
        topic.source_create_time = create_time;
    }
    let author = topic_author(remote);
    if !author.is_empty() {
        topic.author = Some(author);
    }
    let author_id = topic_author_id(remote);
    if !author_id.is_empty() {
        topic.author_id = Some(author_id);
    }
    let topic_type = json_text(remote, "type");
    if !topic_type.is_empty() {
        topic.topic_type = Some(topic_type.clone());
    }
    let is_qa = topic_type.eq_ignore_ascii_case("q&a");
    if is_qa {
        topic.answered = remote.get("answered").and_then(|v| v.as_bool());
        let question = remote.get("question").cloned().unwrap_or_else(|| json!({}));
        let answer = remote.get("answer").cloned().unwrap_or_else(|| json!({}));
        let questionee = question
            .get("questionee")
            .or_else(|| remote.get("questionee"))
            .cloned()
            .unwrap_or_else(|| json!({}));
        let answer_owner = answer
            .get("owner")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let q_name = json_text(&questionee, "name");
        if !q_name.is_empty() {
            topic.questionee = Some(q_name);
        }
        let q_id = value_id(questionee.get("user_id"));
        if !q_id.is_empty() {
            topic.questionee_id = Some(q_id);
        }
        let q_text = json_text(&question, "text");
        if !q_text.is_empty() {
            topic.question_text = Some(q_text);
        }
        let a_name = json_text(&answer_owner, "name");
        if !a_name.is_empty() {
            topic.answer_owner = Some(a_name);
        }
        let a_id = value_id(answer_owner.get("user_id"));
        if !a_id.is_empty() {
            topic.answer_owner_id = Some(a_id);
        }
        let a_text = json_text(&answer, "text");
        if !a_text.is_empty() {
            topic.answer_text = Some(a_text);
        }
    } else if !topic_type.is_empty() {
        topic.answered = None;
    }
    if let Some(digested) = remote.get("digested") {
        if !digested.is_null() {
            topic.digested = digested.as_bool().unwrap_or(false);
        }
    }
    let last_comment = json_text(remote, "last_comment_time");
    if !last_comment.is_empty() {
        topic.last_comment_time = Some(last_comment);
    }
    if topic
        .last_comment_time
        .as_deref()
        .map(|s| s.is_empty())
        .unwrap_or(true)
    {
        topic.last_comment_time = if topic.source_create_time.is_empty() {
            None
        } else {
            Some(topic.source_create_time.clone())
        };
    }
    // 图片：下载并转存到本机缓存，避免依赖会过期的外链。
    let talk_urls = talk_image_urls(remote);
    let mut all_urls = topic_image_urls(remote);
    if all_urls.len() > MAX_TOPIC_IMAGES {
        all_urls.truncate(MAX_TOPIC_IMAGES);
    }
    let key_map = store_image_list(&all_urls, images_dir).await;
    let mut image_keys = Vec::new();
    for url in &all_urls {
        if let Some(key) = key_map.get(url) {
            if !image_keys.contains(key) {
                image_keys.push(key.clone());
            }
        }
    }
    if !image_keys.is_empty() {
        topic.cover = image_keys.first().cloned();
    }
    topic.images = image_keys;
    if topic.images.len() >= all_urls.len() {
        topic.image_synced_at = Some(now_ms());
    }
    let talk_keys: Vec<String> = talk_urls
        .iter()
        .filter_map(|url| key_map.get(url).cloned())
        .collect();
    let article_content = prepare_article_content(remote, &talk_keys, images_dir).await;
    if !article_content.is_empty() {
        topic.article_content = Some(article_content);
        topic.article_synced_at = Some(now_ms());
    }
    let title = column_article_title(remote);
    topic.article_title = if title.trim().is_empty() {
        None
    } else {
        Some(title.trim().to_string())
    };
    let url = article_url(remote);
    topic.article_url = if url.trim().is_empty() {
        None
    } else {
        Some(url.trim().to_string())
    };
    if remote.get("talk").map(|v| v.is_object()).unwrap_or(false) {
        topic.files = merge_talk_files(&topic.files, remote);
    }
    topic.update_time = now_ms();
    topic
}

pub fn collect_raw_comments(data: &Value) -> Vec<(String, Value)> {
    pub fn push_one(comment: &Value, parent: Option<&str>, out: &mut Vec<(String, Value)>) {
        if !comment.is_object() {
            return;
        }
        let cid = json_text(comment, "comment_id");
        if cid.is_empty() {
            return;
        }
        out.push((parent.unwrap_or("").to_string(), comment.clone()));
        if let Some(children) = comment.get("replied_comments").and_then(|v| v.as_array()) {
            for child in children {
                push_one(child, Some(&cid), out);
            }
        }
    }
    let mut out = Vec::new();
    for key in ["comments", "sticky_comments"] {
        if let Some(items) = data.get(key).and_then(|v| v.as_array()) {
            for item in items {
                push_one(item, None, &mut out);
            }
        }
    }
    out
}

pub async fn fetch_comments(
    client: &mut ApiClient,
    group_owner: Option<&str>,
    topic: &mut Topic,
    images_dir: &Path,
) -> Result<usize, SyncError> {
    let mut by_id: BTreeMap<String, Comment> = topic
        .comments
        .drain(..)
        .map(|c| (c.comment_id.clone(), c))
        .collect();
    let mut added = 0usize;
    let mut end_time: Option<String> = None;
    for page in 0..MAX_COMMENT_PAGES {
        let data = client
            .comments(&topic.topic_id, end_time.as_deref())
            .await?;
        let raw_comments = collect_raw_comments(&data);
        if raw_comments.is_empty() {
            break;
        }
        let mut page_has_new = false;
        let mut page_min_time = String::new();
        for (parent_id, raw) in raw_comments {
            let comment_id = json_text(&raw, "comment_id");
            if comment_id.is_empty() {
                continue;
            }
            let author = nested_text(&raw, &["owner", "name"]);
            let reply_to = nested_text(&raw, &["repliee", "name"]);
            let text = json_text(&raw, "text");
            let time = json_text(&raw, "create_time");
            if !time.is_empty() && (page_min_time.is_empty() || time < page_min_time) {
                page_min_time = time.clone();
            }
            let urls = comment_image_urls(&raw);
            let keys_map = store_image_list(&urls, images_dir).await;
            let images: Vec<String> = urls
                .iter()
                .filter_map(|url| keys_map.get(url).cloned())
                .collect();
            let parent = {
                let explicit = json_text(&raw, "parent_comment_id");
                if !parent_id.is_empty() {
                    parent_id.clone()
                } else {
                    explicit
                }
            };
            if let Some(existing) = by_id.get_mut(&comment_id) {
                if !author.is_empty() {
                    existing.author = author;
                }
                if !text.is_empty() {
                    existing.text = text;
                }
                if !reply_to.is_empty() {
                    existing.reply_to = reply_to;
                }
                if !images.is_empty() {
                    existing.images = images;
                }
                if existing.parent_comment_id.is_empty() && !parent.is_empty() {
                    existing.parent_comment_id = parent;
                }
                if existing.source_create_time.is_empty() {
                    existing.source_create_time = time;
                }
            } else {
                by_id.insert(
                    comment_id.clone(),
                    Comment {
                        comment_id,
                        parent_comment_id: parent,
                        author,
                        reply_to,
                        text,
                        images,
                        source_create_time: time,
                    },
                );
                added += 1;
                page_has_new = true;
            }
        }
        if !page_has_new || page + 1 >= MAX_COMMENT_PAGES {
            break;
        }
        if page_min_time.is_empty() || end_time.as_deref() == Some(page_min_time.as_str()) {
            break;
        }
        end_time = Some(page_min_time);
    }
    let mut comments: Vec<Comment> = by_id.into_values().collect();
    comments.sort_by(|a, b| {
        a.source_create_time
            .cmp(&b.source_create_time)
            .then_with(|| a.comment_id.cmp(&b.comment_id))
    });
    topic.comments = comments;
    topic.comment_synced_at = Some(now_ms());
    let owner_name = group_owner.unwrap_or("").trim();
    topic.has_owner_comment = !owner_name.is_empty()
        && topic
            .comments
            .iter()
            .any(|c| c.author.trim() == owner_name);
    Ok(added)
}

pub struct SyncStats {
    pub added_topics: usize,
    pub added_comments: usize,
    pub skipped_topics: usize,
    pub columns: usize,
    pub requests_hint: usize,
}

impl SyncStats {
    pub fn new() -> Self {
        Self {
            added_topics: 0,
            added_comments: 0,
            skipped_topics: 0,
            columns: 0,
            requests_hint: 0,
        }
    }
}

pub async fn sync_topics_incremental(
    host: &dyn Host,
    client: &mut ApiClient,
    meta: &mut ZsxqMeta,
    images_dir: &Path,
    stats: &mut SyncStats,
) -> Result<(), SyncError> {
    let group_ids = active_group_ids(meta);
    for gid in group_ids {
        check_cancelled()?;
        let group_name = find_group(meta, &gid)
            .map(|g| g.name.clone())
            .unwrap_or_else(|| gid.clone());
        let group_owner = find_group(meta, &gid).map(|g| g.owner.clone());
        emit_progress(
            host,
            json!({"stage": "topics", "group": group_name, "message": format!("正在同步「{group_name}」最新话题…")}),
        );
        let mut topics = load_group_topics(host, &gid).map_err(|e| SyncError::new(-1, e))?;
        let mut end_time = String::new();
        for page_idx in 0..HEAD_PAGES {
            check_cancelled()?;
            if page_idx > 0 {
                check_cancelled()?;
            }
            let items = match client
                .topics(&gid, if end_time.is_empty() { None } else { Some(&end_time) })
                .await
            {
                Ok(items) => {
                    stats.requests_hint += 1;
                    items
                }
                Err(err) => {
                    let sync_err: SyncError = err.into();
                    if sync_err.is_risk() {
                        return Err(sync_err);
                    }
                    break;
                }
            };
            if items.is_empty() {
                break;
            }
            let mut existing_page = 0usize;
            for remote in &items {
                check_cancelled()?;
                let tid = normalize_id(&value_text(remote.get("topic_id")));
                if tid.is_empty() {
                    continue;
                }
                let create_time = json_text(remote, "create_time");
                if !create_time.is_empty() {
                    end_time = create_time;
                }
                'all_topics_existing_update: {
                    if let Some(existing) = topics.get(&tid).cloned() {
                        existing_page += 1;
                        stats.skipped_topics += 1;
                        if !existing.visible {
                            break 'all_topics_existing_update;
                        }
                        let mut updated = existing;
                        let mut changed = false;
                        if updated
                            .author
                            .as_deref()
                            .map(|s| s.trim().is_empty())
                            .unwrap_or(true)
                            || updated
                                .author_id
                                .as_deref()
                                .map(|s| s.trim().is_empty())
                                .unwrap_or(true)
                        {
                            let author = topic_author(remote);
                            if !author.is_empty() {
                                updated.author = Some(author);
                                changed = true;
                            }
                            let author_id = topic_author_id(remote);
                            if !author_id.is_empty() {
                                updated.author_id = Some(author_id);
                                changed = true;
                            }
                        }
                        let remote_comments = remote
                            .get("comments_count")
                            .and_then(|v| v.as_i64().or_else(|| v.as_u64().map(|u| u as i64)))
                            .unwrap_or(0);
                        if remote_comments > updated.comment_count {
                            check_cancelled()?;
                            match fetch_comments(
                                client,
                                group_owner.as_deref(),
                                &mut updated,
                                images_dir,
                            )
                            .await
                            {
                                Ok(added) => {
                                    stats.added_comments += added;
                                    updated.comment_count = remote_comments;
                                    changed = true;
                                }
                                Err(err) => {
                                    if err.is_risk() {
                                        return Err(err);
                                    }
                                }
                            }
                        }
                        if changed {
                            save_topic_checkpoint(host, meta, &gid, &updated, topics.len())
                                .map_err(|e| SyncError::new(-1, e))?;
                            topics.insert(tid.clone(), updated);
                        }
                        break 'all_topics_existing_update;
                    }
                }
                if topics.contains_key(&tid) {
                    continue;
                }
                check_cancelled()?;
                let mut topic = apply_topic(&tid, &gid, None, remote, None, images_dir).await;
                let comment_count = topic.comment_count;
                if comment_count > 0 {
                    match fetch_comments(
                        client,
                        group_owner.as_deref(),
                        &mut topic,
                        images_dir,
                    )
                    .await
                    {
                        Ok(added) => stats.added_comments += added,
                        Err(err) => {
                            if err.is_risk() {
                                return Err(err);
                            }
                        }
                    }
                }
                let total_count = topics.len() + 1;
                save_topic_checkpoint(host, meta, &gid, &topic, total_count)
                    .map_err(|e| SyncError::new(-1, e))?;
                topics.insert(tid, topic);
                stats.added_topics += 1;
                emit_progress(
                    host,
                    json!({
                        "stage": "topics",
                        "group": group_name,
                        "added": stats.added_topics,
                        "message": format!("「{group_name}」已同步 {} 条新话题", stats.added_topics),
                    }),
                );
            }
            if existing_page > 0 || items.len() < TOPICS_PER_PAGE {
                break;
            }
        }
        if !meta.cursors.contains_key(&gid) && !end_time.is_empty() {
            meta.cursors.insert(gid.clone(), end_time);
        }
        save_meta(host, meta).map_err(|e| SyncError::new(-1, e))?;
    }
    Ok(())
}

pub async fn sync_columns(
    host: &dyn Host,
    client: &mut ApiClient,
    meta: &mut ZsxqMeta,
    images_dir: &Path,
    backfill: bool,
    stats: &mut SyncStats,
) -> Result<(), SyncError> {
    let group_ids = active_group_ids(meta);
    for gid in group_ids {
        check_cancelled()?;
        let group_owner = find_group(meta, &gid).map(|g| g.owner.clone());
        let group_name = find_group(meta, &gid)
            .map(|g| g.name.clone())
            .unwrap_or_else(|| gid.clone());
        emit_progress(
            host,
            json!({"stage": "columns", "group": group_name, "message": format!("正在同步「{group_name}」专栏…")}),
        );
        let remote_columns = client.columns(&gid).await.map_err(SyncError::from)?;
        stats.requests_hint += 1;
        let mut topics = load_group_topics(host, &gid).map_err(|e| SyncError::new(-1, e))?;
        for remote in &remote_columns {
            check_cancelled()?;
            let cid = normalize_id(&value_text(remote.get("column_id")));
            if cid.is_empty() {
                continue;
            }
            let topics_count = nested(remote, &["statistics", "topics_count"])
                .and_then(|v| v.as_i64().or_else(|| v.as_u64().map(|u| u as i64)))
                .or_else(|| {
                    remote
                        .get("topics_count")
                        .and_then(|v| v.as_i64().or_else(|| v.as_u64().map(|u| u as i64)))
                })
                .unwrap_or(0);
            let column = Column {
                column_id: cid.clone(),
                group_id: gid.clone(),
                name: truncate_chars(&json_text(remote, "name"), 512),
                description: truncate_chars(&json_text(remote, "description"), 2048),
                cover_url: truncate_chars(&json_text(remote, "cover_url"), 2048),
                topics_count,
                last_sync_at: now_ms(),
            };
            if let Some(existing) = meta
                .columns
                .iter_mut()
                .find(|c| c.column_id == cid)
            {
                if !column.name.is_empty() {
                    existing.name = column.name;
                }
                if !column.description.is_empty() {
                    existing.description = column.description;
                }
                if !column.cover_url.is_empty() {
                    existing.cover_url = column.cover_url;
                }
                existing.group_id = gid.clone();
                existing.topics_count = column.topics_count;
                existing.last_sync_at = column.last_sync_at;
            } else {
                meta.columns.push(column);
            }
            stats.columns += 1;
            save_meta(host, meta).map_err(|e| SyncError::new(-1, e))?;
            let mut end_time = String::new();
            loop {
                check_cancelled()?;
                let items = client
                    .column_topics(
                        &gid,
                        &cid,
                        if end_time.is_empty() {
                            None
                        } else {
                            Some(&end_time)
                        },
                    )
                    .await
                    .map_err(SyncError::from)?;
                stats.requests_hint += 1;
                if items.is_empty() {
                    break;
                }
                let before = end_time.clone();
                for remote_topic in &items {
                    check_cancelled()?;
                    let tid = normalize_id(&value_text(remote_topic.get("topic_id")));
                    if tid.is_empty() {
                        continue;
                    }
                    let create_time = json_text(remote_topic, "create_time");
                    if !create_time.is_empty() {
                        end_time = create_time;
                    }
                    let existing = topics.get(&tid).cloned();
                    let is_new = existing.is_none();
                    let mut topic = apply_topic(
                        &tid,
                        &gid,
                        existing,
                        remote_topic,
                        Some(&cid),
                        images_dir,
                    )
                    .await;
                    if is_new && topic.comment_count > 0 {
                        match fetch_comments(
                            client,
                            group_owner.as_deref(),
                            &mut topic,
                            images_dir,
                        )
                        .await
                        {
                            Ok(added) => stats.added_comments += added,
                            Err(err) => {
                                if err.is_risk() {
                                    return Err(err);
                                }
                            }
                        }
                    }
                    if is_new {
                        stats.added_topics += 1;
                    }
                    let total_count = topics.len() + usize::from(is_new);
                    save_topic_checkpoint(host, meta, &gid, &topic, total_count)
                        .map_err(|e| SyncError::new(-1, e))?;
                    topics.insert(tid, topic);
                }
                if !backfill
                    || items.len() < TOPICS_PER_PAGE
                    || end_time.is_empty()
                    || end_time == before
                {
                    break;
                }
            }
        }
    }
    meta.columns_last_ok = now_ms();
    save_meta(host, meta).map_err(|e| SyncError::new(-1, e))?;
    Ok(())
}

pub async fn sync_topics_backfill(
    host: &dyn Host,
    client: &mut ApiClient,
    meta: &mut ZsxqMeta,
    images_dir: &Path,
    stats: &mut SyncStats,
) -> Result<(), SyncError> {
    let group_ids = active_group_ids(meta);
    for gid in group_ids {
        check_cancelled()?;
        let group_owner = find_group(meta, &gid).map(|g| g.owner.clone());
        let group_name = find_group(meta, &gid)
            .map(|g| g.name.clone())
            .unwrap_or_else(|| gid.clone());
        emit_progress(
            host,
            json!({"stage": "backfill", "group": group_name, "message": format!("正在回填「{group_name}」历史话题…")}),
        );
        let mut topics = load_group_topics(host, &gid).map_err(|e| SyncError::new(-1, e))?;
        let mut end_time = meta.cursors.get(&gid).cloned().unwrap_or_default();
        loop {
            check_cancelled()?;
            let items = match client
                .topics(&gid, if end_time.is_empty() { None } else { Some(&end_time) })
                .await
            {
                Ok(items) => {
                    stats.requests_hint += 1;
                    items
                }
                Err(err) => {
                    let sync_err: SyncError = err.into();
                    if sync_err.is_risk() {
                        return Err(sync_err);
                    }
                    break;
                }
            };
            if items.is_empty() {
                break;
            }
            let before = end_time.clone();
            for remote in &items {
                check_cancelled()?;
                let tid = normalize_id(&value_text(remote.get("topic_id")));
                if tid.is_empty() {
                    continue;
                }
                let create_time = json_text(remote, "create_time");
                if !create_time.is_empty() {
                    end_time = create_time;
                }
                if let Some(existing) = topics.get(&tid).cloned() {
                    stats.skipped_topics += 1;
                    if !existing.visible {
                        continue;
                    }
                    let mut updated = existing;
                    let mut changed = false;
                    if updated
                        .author
                        .as_deref()
                        .map(|s| s.trim().is_empty())
                        .unwrap_or(true)
                        || updated
                            .author_id
                            .as_deref()
                            .map(|s| s.trim().is_empty())
                            .unwrap_or(true)
                    {
                        let author = topic_author(remote);
                        if !author.is_empty() {
                            updated.author = Some(author);
                            changed = true;
                        }
                        let author_id = topic_author_id(remote);
                        if !author_id.is_empty() {
                            updated.author_id = Some(author_id);
                            changed = true;
                        }
                    }
                    if changed {
                        save_topic_checkpoint(host, meta, &gid, &updated, topics.len())
                            .map_err(|e| SyncError::new(-1, e))?;
                        topics.insert(tid.clone(), updated);
                    }
                    continue;
                }
                check_cancelled()?;
                let mut topic = apply_topic(&tid, &gid, None, remote, None, images_dir).await;
                let comment_count = topic.comment_count;
                if comment_count > 0 {
                    match fetch_comments(
                        client,
                        group_owner.as_deref(),
                        &mut topic,
                        images_dir,
                    )
                    .await
                    {
                        Ok(added) => stats.added_comments += added,
                        Err(err) => {
                            if err.is_risk() {
                                return Err(err);
                            }
                        }
                    }
                }
                let total_count = topics.len() + 1;
                save_topic_checkpoint(host, meta, &gid, &topic, total_count)
                    .map_err(|e| SyncError::new(-1, e))?;
                topics.insert(tid, topic);
                stats.added_topics += 1;
                emit_progress(
                    host,
                    json!({
                        "stage": "backfill",
                        "group": group_name,
                        "added": stats.added_topics,
                        "message": format!("「{group_name}」历史回填已新增 {} 条话题", stats.added_topics),
                    }),
                );
            }
            meta.cursors.insert(gid.clone(), end_time.clone());
            save_meta(host, meta).map_err(|e| SyncError::new(-1, e))?;
            if items.len() < TOPICS_PER_PAGE || end_time.is_empty() || end_time == before {
                break;
            }
        }
    }
    Ok(())
}

// ---------------- query helpers ----------------

pub fn topic_index_title(entry: &TopicIndexEntry) -> String {
    if let Some(title) = entry.article_title.as_deref().map(str::trim) {
        if !title.is_empty() {
            return truncate_chars(title, 60);
        }
    }
    for source in [entry.question_text.as_deref(), Some(entry.digest.as_str())] {
        let Some(raw) = source else { continue };
        let html = raw.replace("<br/>", "\n").replace("<br>", "\n");
        for line in html.lines() {
            let text = strip_html(line);
            let first = text.lines().next().unwrap_or("").trim();
            if !first.is_empty() {
                return truncate_chars(first, 60);
            }
        }
    }
    let stamp = entry.source_create_time.replace('T', " ");
    if stamp.len() >= 10 {
        format!("话题 {}", &stamp[..10])
    } else {
        "话题".to_string()
    }
}

pub fn topic_detail_value(topic: &Topic, meta: &ZsxqMeta) -> Value {
    let group = find_group(meta, &topic.group_id);
    let mut value = serde_json::to_value(topic).unwrap_or_else(|_| json!({}));
    if let Some(obj) = value.as_object_mut() {
        let owner = group.map(|g| g.owner.clone()).unwrap_or_default();
        let owner_id = group.map(|g| g.owner_id.clone()).unwrap_or_default();
        obj.insert("groupName".into(), json!(group.map(|g| g.name.clone()).unwrap_or_default()));
        obj.insert("groupOwner".into(), json!(owner.clone()));
        obj.insert(
            "isOwner".into(),
            json!(!owner.is_empty() && topic.author.as_deref() == Some(owner.as_str())),
        );
        obj.insert("groupOwnerId".into(), json!(owner_id));
    }
    value
}

// ---------------- commands ----------------


pub async fn sync(host: &dyn Host, backfill: bool) -> Result<Value, String> {
    if baidu_authorized(host) {
        let _ = cloud_pull_inner(host).await;
    }
    let token = load_token(host)?;
    if token.is_empty() {
        return Ok(json!({
            "status": "SKIPPED",
            "message": "未配置知识星球 Token，请先配置后再同步",
        }));
    }
    let mut meta = load_meta(host)?;
    if let Some(cooling) = cooldown_message(&meta) {
        return Ok(json!({"status": "COOLDOWN", "message": cooling}));
    }
    let mut client = match ApiClient::new(&token) {
        Ok(client) => client,
        Err(err) => {
            return Ok(json!({
                "status": "FAILED",
                "message": format!("知识星球 Token 校验失败（code={}）：{}", err.code, err.message),
            }));
        }
    };
    let images = images_dir(host)?;
    emit_progress(
        host,
        json!({"stage": "start", "message": if backfill { "正在准备知识星球历史回填…" } else { "正在准备知识星球同步…" }}),
    );
    let result: Result<SyncStats, SyncError> = async {
        refresh_groups(&mut client, &mut meta).await?;
        save_meta(host, &meta).map_err(|e| SyncError::new(-1, e))?;
        let mut stats = SyncStats::new();
        if backfill {
            sync_topics_backfill(host, &mut client, &mut meta, &images, &mut stats).await?;
            sync_columns(host, &mut client, &mut meta, &images, true, &mut stats).await?;
        } else {
            sync_topics_incremental(host, &mut client, &mut meta, &images, &mut stats).await?;
            let now = now_ms();
            if now - meta.columns_last_ok >= COLUMN_SYNC_INTERVAL_MS {
                sync_columns(host, &mut client, &mut meta, &images, false, &mut stats).await?;
            } else {
                emit_progress(
                    host,
                    json!({"stage": "done", "message": "专栏未到同步间隔（24 小时），本轮跳过"}),
                );
            }
        }
        Ok(stats)
    }
    .await;
    let mut value = match result {
        Ok(stats) => {
            meta.risk_strikes = 0;
            meta.risk_until = 0;
            meta.last_sync_at = now_ms();
            let prefix = if backfill { "历史回填完成" } else { "同步完成" };
            let message = format!(
                "{prefix}：新话题 {} 条，新评论 {} 条，跳过已存在 {} 条，专栏 {} 个",
                stats.added_topics,
                stats.added_comments,
                stats.skipped_topics,
                stats.columns
            );
            meta.last_sync_message = message.clone();
            save_meta(host, &meta)?;
            emit_progress(host, json!({"stage": "done", "message": message}));
            json!({
                "status": "SUCCESS",
                "message": message,
                "addedTopics": stats.added_topics,
                "addedComments": stats.added_comments,
                "skippedTopics": stats.skipped_topics,
                "columns": stats.columns,
            })
        }
        Err(err) if err.cancelled => {
            meta.last_sync_message = "已取消同步".into();
            save_meta(host, &meta)?;
            emit_progress(host, json!({"stage": "cancelled", "message": "已取消同步"}));
            json!({"status": "SKIPPED", "message": "已取消同步"})
        }
        Err(err) if err.is_risk() => {
            let message = enter_cooldown(&mut meta, &err);
            meta.last_sync_message = message.clone();
            save_meta(host, &meta)?;
            emit_progress(host, json!({"stage": "cooldown", "message": message}));
            json!({"status": "COOLDOWN", "message": message})
        }
        Err(err) => {
            let message = if backfill {
                format!("知识星球历史回填失败（code={}）：{}", err.code, err.message)
            } else {
                format!("知识星球同步失败（code={}）：{}", err.code, err.message)
            };
            meta.last_sync_message = message.clone();
            save_meta(host, &meta)?;
            emit_progress(host, json!({"stage": "error", "message": message}));
            json!({"status": "FAILED", "message": message})
        }
    };
    let include_images = value.get("status").and_then(|v| v.as_str()) == Some("SUCCESS");
    let push = cloud_push_all(host, include_images).await;
    attach_cloud_warning(&mut value, push);
    Ok(value)
}


pub fn status(host: &dyn Host) -> Result<Value, String> {
    let token = load_token(host).unwrap_or_default();
    let meta = load_meta(host)?;
    let total_topics: usize = meta.topic_counts.values().sum();
    let now = now_ms();
    Ok(json!({
        "configured": !token.is_empty(),
        "groups": meta.groups,
        "columns": meta.columns,
        "topicCounts": meta.topic_counts,
        "totalTopics": total_topics,
        "totalColumns": meta.columns.len(),
        "lastSyncAt": meta.last_sync_at,
        "lastSyncMessage": meta.last_sync_message,
        "columnsLastOk": meta.columns_last_ok,
        "riskUntil": meta.risk_until,
        "riskStrikes": meta.risk_strikes,
        "cooldownMinutes": if meta.risk_until > now { ((meta.risk_until - now + 59_999) / 60_000).max(1) } else { 0 },
        "syncRunning": SYNC_RUNNING.load(Ordering::SeqCst),
    }))
}


pub async fn save_config_and_cloud(host: &dyn Host, token: &str) -> Result<Value, String> {
    let raw = normalize_token(token);
    if raw.is_empty() {
        return Err("请输入知识星球 Token".into());
    }
    let saved_at = now_ms();
    save_local_config(host, &raw, saved_at)?;
    let mut cloud_error: Option<String> = None;
    let mut cloud_synced = false;
    if baidu_authorized(host) {
        let payload = json!({"token": raw, "updatedAt": saved_at});
        match serde_json::to_vec(&payload) {
            Ok(bytes) => match cloud_write(host, CLOUD_CONFIG_PATH, &bytes).await {
                Ok(()) => cloud_synced = true,
                Err(err) => cloud_error = Some(format!("Token 已保存到本机，但同步到网盘失败：{err}")),
            },
            Err(err) => cloud_error = Some(format!("Token 序列化失败：{err}")),
        }
    } else {
        cloud_error = Some("百度网盘未授权，Token 暂仅保存在本机".into());
    }
    let mut status = status(host)?;
    if let Some(obj) = status.as_object_mut() {
        obj.insert("cloudSynced".into(), json!(cloud_synced));
        obj.insert("cloudError".into(), json!(cloud_error));
    }
    Ok(status)
}


pub async fn clear_config(host: &dyn Host) -> Result<Value, String> {
    if baidu_authorized(host) {
        if let Err(err) = cloud_delete(host, CLOUD_CONFIG_PATH).await {
            return Err(format!("清除网盘 Token 配置失败：{err}"));
        }
        cloud_delete_legacy(host, PREVIOUS_CLOUD_CONFIG_PATH).await;
        cloud_delete_legacy(host, LEGACY_CLOUD_CONFIG_PATH).await;
    }
    let path = config_path(host)?;
    if path.is_file() {
        fs::remove_file(&path).map_err(|e| format!("清除知识星球配置失败：{e}"))?;
    }
    status(host)
}



/// 请求取消当前同步（若没有同步在执行则返回 false）。
pub fn request_cancel() -> bool {
    if SYNC_RUNNING.load(Ordering::SeqCst) {
        SYNC_CANCEL.store(true, Ordering::SeqCst);
        true
    } else {
        false
    }
}

pub fn is_sync_running() -> bool {
    SYNC_RUNNING.load(Ordering::SeqCst)
}

pub fn clear_cancel() {
    SYNC_CANCEL.store(false, Ordering::SeqCst);
}


pub fn sanitize_file_name(name: &str) -> String {
    let replaced: String = name
        .trim()
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '/' | '\\' | '"' | '<' | '>' | '|' | ':' | '*' | '?' | '\0') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = replaced.trim_matches(|c: char| c == '.' || c == ' ').to_string();
    let trimmed = truncate_chars(&trimmed, 100);
    if trimmed.is_empty() {
        "attachment".to_string()
    } else {
        trimmed
    }
}

pub fn trusted_zsxq_file_url(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url.trim()) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    host == "zsxq.com" || host.ends_with(".zsxq.com")
}

pub fn book_format_for_file(file: &TopicFile) -> Option<&'static str> {
    let lower = file.name.trim().to_ascii_lowercase();
    if lower.ends_with(".pdf") {
        return Some("pdf");
    }
    if lower.ends_with(".epub") {
        return Some("epub");
    }
    let file_name = lower.rsplit('/').next().unwrap_or(lower.as_str());
    if file_name.contains('.') {
        return None;
    }
    let content_type = file.content_type.trim().to_ascii_lowercase();
    if content_type.contains("pdf") {
        Some("pdf")
    } else if content_type.contains("epub") {
        Some("epub")
    } else {
        None
    }
}

pub fn book_import_file_name(file: &TopicFile, format: &str) -> String {
    let original = file.name.trim();
    let suffix = format!(".{format}");
    let lower = original.to_ascii_lowercase();
    let stem = if lower.ends_with(&suffix) && original.len() > suffix.len() {
        &original[..original.len() - suffix.len()]
    } else {
        original
    };
    format!("{}{}", sanitize_file_name(stem), suffix)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn block_on<F: std::future::Future>(fut: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(fut)
    }

    #[test]
    fn rich_text_and_ids() {
        let html = rich_to_html(
            "你好 <e type=\"web\" href=\"https%3A%2F%2Fexample.com\" title=\"%E9%93%BE%E6%8E%A5\" />\n第二行",
        );
        assert!(html.contains("<a href=\"https://example.com\""));
        assert!(html.contains("链接"));
        assert!(html.contains("<br/>"));
        assert_eq!(
            rich_to_html("javascript link <e href=\"javascript%3Aalert(1)\" title=\"x\" />"),
            "javascript link x"
        );
        assert_eq!(normalize_id("8.4E14"), "840000000000000");
        assert_eq!(normalize_id("1.2345678901234567E17"), "123456789012345670");
        assert_eq!(normalize_id("1.2345678901234567e+17"), "123456789012345670");
        assert_eq!(normalize_id("12345678901234567"), "12345678901234567");
        assert_eq!(value_id(Some(&json!(12345678901234567i64))), "12345678901234567");
        assert_eq!(normalize_id("123456"), "123456");
    }

    #[test]
    fn cookie_and_device_id() {
        let cookie = "zsxqsessionid=abc; zsxq_access_token=token123; path=/";
        assert_eq!(extract_access_token(cookie), "token123");
        assert_eq!(extract_access_token("foo=bar"), "");
        assert_eq!(normalize_token("token123"), "token123");
        assert_eq!(normalize_token("Bearer token123"), "token123");
        assert_eq!(normalize_token(cookie), "token123");
        let device = device_id_for_token("token123");
        assert_eq!(device.len(), 9 + 1 + 4 + 1 + 4 + 1 + 4 + 1 + 11);
        assert_eq!(device, device_id_for_token("token123"));
        assert_ne!(device, device_id_for_token("token456"));
        let legacy = ZsxqConfig {
            token: String::new(),
            cookie: cookie.to_string(),
            updated_at: 0,
        };
        assert_eq!(legacy.effective_token(), "token123");
    }

    #[test]
    fn signature_matches_browser_sha1() {
        let signature = zsxq_signature(
            "https://api.zsxq.com/v2/groups/48885445242158/topics?count=20&scope=all",
            "1795583896",
            "5f0a1b2c-3d4e-4f50-8a9b-0c1d2e3f4a5b",
        );
        assert_eq!(signature, "aaf00b3c83a2e096cada10165845f96ea967fece");
    }

    #[test]
    fn login_crypto_matches_web_protocol() {
        let key = random_aes_secret().unwrap();
        let iv = random_aes_secret().unwrap();
        assert_eq!(key.len(), 16);
        assert_eq!(iv.len(), 16);
        let plain = br#"{"req_data":{"client":"DWeb","wechat":{"auth":{"appid":"wxa8d63c1238079ec4","code":"test"}}}}"#;
        let encrypted = aes_cbc_encrypt_base64(plain, key.as_bytes(), iv.as_bytes()).unwrap();
        let decrypted = aes_cbc_decrypt_base64(&encrypted, key.as_bytes(), iv.as_bytes()).unwrap();
        assert_eq!(decrypted, plain);
        let encrypted_key = rsa_encrypt_login_key(&key).unwrap();
        let raw = base64::engine::general_purpose::STANDARD.decode(encrypted_key).unwrap();
        assert_eq!(raw.len(), 256);
    }

    #[test]
    fn set_cookie_token_parsing() {
        assert_eq!(
            cookie_value_from_set_cookie(
                "zsxq_access_token=abc123; Path=/; HttpOnly; Domain=.zsxq.com",
                ACCESS_TOKEN_COOKIE,
            )
            .as_deref(),
            Some("abc123")
        );
        assert_eq!(
            cookie_value_from_set_cookie("foo=bar; zsxq_access_token=abc", ACCESS_TOKEN_COOKIE),
            None
        );
    }

    #[test]
    fn topic_fields_are_extracted() {
        let topic = json!({
            "topic_id": 12345678901234567i64,
            "type": "talk",
            "create_time": "2026-12-01T10:00:00.000+0800",
            "digested": true,
            "comments_count": 2,
            "likes_count": 5,
            "talk": {
                "owner": {"user_id": 1001, "name": "星主"},
                "text": "普通帖子内容",
                "images": [
                    {"original": {"url": "https://images.zsxq.com/a.jpg"}}
                ],
                "files": [
                    {"file_id": "f1", "name": "报告.pdf", "size": 3}
                ]
            }
        });
        assert_eq!(topic_author(&topic), "星主");
        assert_eq!(topic_author_id(&topic), "1001");
        assert_eq!(topic_digest(&topic), "普通帖子内容");
        assert_eq!(value_id(topic.get("topic_id")), "12345678901234567");
        assert_eq!(talk_files(&topic).len(), 1);
        assert_eq!(talk_image_urls(&topic), vec!["https://images.zsxq.com/a.jpg"]);
    }

    #[test]
    fn qa_topic_digest_and_article_title() {
        let topic = json!({
            "type": "q&a",
            "answered": true,
            "question": {
                "owner": {"name": "提问人"},
                "questionee": {"name": "答主"},
                "text": "问题内容",
                "images": []
            },
            "answer": {
                "owner": {"name": "答主"},
                "text": "回答内容"
            }
        });
        assert_eq!(topic_author(&topic), "提问人");
        assert_eq!(topic_digest(&topic), "问题内容\n回答内容");
        let col_topic = json!({"talk": {"text": "第一行标题\n正文"}});
        assert_eq!(column_article_title(&col_topic), "第一行标题");
    }

    #[test]
    fn trust_file_urls() {
        assert!(trusted_zsxq_file_url("https://files.zsxq.com/abc"));
        assert!(trusted_zsxq_file_url("https://zsxq.com/abc"));
        assert!(!trusted_zsxq_file_url("http://files.zsxq.com/abc"));
        assert!(!trusted_zsxq_file_url("https://evil.com/abc"));
        assert!(!trusted_zsxq_file_url("https://zsxq.com.evil.com/abc"));
    }

    #[test]
    fn cooldown_state_machine() {
        let mut meta = ZsxqMeta::default();
        let message = enter_cooldown(&mut meta, &SyncError::new(1059, "风控"));
        assert!(message.contains("冷却 240 分钟"));
        assert_eq!(meta.risk_strikes, 1);
        assert!(cooldown_message(&meta).is_some());
        let message = enter_cooldown(&mut meta, &SyncError::new(1059, "风控"));
        assert!(message.contains("冷却 480 分钟"));
        assert_eq!(meta.risk_strikes, 2);
    }

    #[test]
    fn cloud_merge_keeps_comments_and_soft_delete() {
        let mut local = Topic::new("1001", "g1");
        local.update_time = 10;
        local.images = vec!["a.jpg".into()];
        local.visible = false;
        local.deleted = true;
        local.deleted_at = Some(50);
        local.comments.push(Comment {
            comment_id: "c1".into(),
            text: "本机评论".into(),
            ..Default::default()
        });
        let mut remote = Topic::new("1001", "g1");
        remote.update_time = 20;
        remote.images = vec!["b.jpg".into()];
        remote.comments.push(Comment {
            comment_id: "c2".into(),
            text: "服务端评论".into(),
            ..Default::default()
        });
        let merged = merge_topic(local, remote);
        assert!(!merged.visible);
        assert!(merged.deleted);
        assert_eq!(merged.deleted_at, Some(50));
        assert_eq!(merged.comments.len(), 2);
        assert_eq!(merged.images.len(), 2);
        assert!(merged.images.contains(&"a.jpg".to_string()));
        assert!(merged.images.contains(&"b.jpg".to_string()));
        let mut meta = ZsxqMeta::default();
        meta.last_sync_at = 100;
        meta.groups.push(Group {
            id: "g1".into(),
            name: "旧名".into(),
            enabled: true,
            ..Default::default()
        });
        let mut remote_meta = ZsxqMeta::default();
        remote_meta.last_sync_at = 200;
        remote_meta.last_sync_message = "服务端完成".into();
        remote_meta.groups.push(Group {
            id: "g1".into(),
            name: "新名".into(),
            enabled: true,
            ..Default::default()
        });
        merge_meta(&mut meta, remote_meta);
        assert_eq!(meta.groups[0].name, "新名");
        assert_eq!(meta.last_sync_at, 200);
        assert_eq!(meta.last_sync_message, "服务端完成");
    }

    #[test]
    fn month_bucketing_and_search_index() {
        assert!(is_month_key("2026-12"));
        assert!(is_month_key("unknown"));
        assert!(!is_month_key("2026-13"));
        assert!(!is_month_key("../etc"));
        assert_eq!(
            topic_month_from_time("2026-12-17T10:31:48.413+0800", 0),
            "2026-12"
        );
        assert_eq!(month_key_filter("../2026-12"), "___2026-12");
        let ts = chrono::FixedOffset::east_opt(8 * 3600)
            .unwrap()
            .with_ymd_and_hms(2025, 3, 10, 12, 0, 0)
            .unwrap()
            .timestamp_millis();
        assert_eq!(topic_month_from_time("", ts), "2025-03");
        assert_eq!(topic_month_from_time("", 0), "unknown");

        let mut topic = Topic::new("t1", "g1");
        topic.update_time = 10;
        topic.source_create_time = "2026-12-01T10:00:00.000+0800".into();
        topic.digest = "普通帖子".into();
        topic.article_content = Some("<p>Article <b>Body</b></p>".into());
        let mut topics = BTreeMap::new();
        topics.insert("t1".to_string(), topic);
        let (index, search) = build_month_index_and_search(&topics);
        let index_json = serde_json::to_string(&index).unwrap();
        assert!(!index_json.contains("searchText"));
        assert!(search.texts.get("t1").unwrap().contains("普通帖子"));
        assert!(search.texts.get("t1").unwrap().contains("article body"));

        let mut remote = BTreeMap::new();
        let mut newer = Topic::new("t1", "g1");
        newer.update_time = 20;
        newer.digest = "新内容".into();
        newer.comments.push(Comment {
            comment_id: "c2".into(),
            text: "新评论".into(),
            ..Default::default()
        });
        remote.insert("t1".to_string(), newer);
        let before = topics.get("t1").unwrap().clone();
        let mut local = topics.clone();
        assert_eq!(merge_topics_into(&mut local, remote), 1);
        assert_ne!(local.get("t1").unwrap(), &before);
        assert_eq!(local.get("t1").unwrap().digest, "新内容");
    }

    #[test]
    fn book_attachment_format_and_name() {
        let pdf = TopicFile {
            file_id: "f1".into(),
            name: "报告.PDF".into(),
            content_type: "application/pdf".into(),
            ..Default::default()
        };
        assert_eq!(book_format_for_file(&pdf), Some("pdf"));
        assert_eq!(book_import_file_name(&pdf, "pdf"), "报告.pdf");

        let epub = TopicFile {
            file_id: "f2".into(),
            name: "小说.epub".into(),
            ..Default::default()
        };
        assert_eq!(book_format_for_file(&epub), Some("epub"));
        assert_eq!(book_import_file_name(&epub, "epub"), "小说.epub");

        let no_ext = TopicFile {
            file_id: "f3".into(),
            name: "书:名".into(),
            content_type: "application/epub+zip".into(),
            ..Default::default()
        };
        assert_eq!(book_format_for_file(&no_ext), Some("epub"));
        assert_eq!(book_import_file_name(&no_ext, "epub"), "书_名.epub");

        let other = TopicFile {
            file_id: "f4".into(),
            name: "资料.docx".into(),
            content_type: "application/pdf".into(),
            ..Default::default()
        };
        assert_eq!(book_format_for_file(&other), None);
    }

    #[test]
    fn apply_topic_builds_local_content() {
        let dir = std::env::temp_dir().join(format!("jt-zsxq-test-{}", now_ms()));
        fs::create_dir_all(&dir).unwrap();
        let remote = json!({
            "topic_id": "t1",
            "type": "talk",
            "create_time": "2026-12-01T10:00:00.000+0800",
            "comments_count": 1,
            "likes_count": 2,
            "digested": true,
            "talk": {
                "owner": {"user_id": "1001", "name": "星主"},
                "text": "你好 <e type=\"web\" href=\"https%3A%2F%2Fexample.com\" title=\"%E9%93%BE%E6%8E%A5\" />",
                "files": [{"file_id": "f1", "name": "报告.pdf", "size": 3}]
            }
        });
        let mut existing = Topic::new("t1", "g1");
        existing.visible = false;
        existing.deleted = true;
        existing.deleted_at = Some(1);
        let topic = block_on(apply_topic(
            "t1",
            "g1",
            Some(existing),
            &remote,
            None,
            &dir,
        ));
        assert_eq!(topic.topic_id, "t1");
        assert!(!topic.visible);
        assert!(!topic.deleted);
        assert!(topic.deleted_at.is_none());
        assert_eq!(topic.author.as_deref(), Some("星主"));
        assert_eq!(topic.author_id.as_deref(), Some("1001"));
        assert!(topic.digested);
        assert_eq!(topic.likes_count, 2);
        assert_eq!(topic.comment_count, 1);
        assert_eq!(topic.files.len(), 1);
        assert!(topic.files[0].content_type.contains("pdf"));
        let content = topic.article_content.clone().unwrap_or_default();
        assert!(content.contains("<a href=\"https://example.com\""));
        assert!(content.contains("链接"));
        let _ = fs::remove_dir_all(&dir);
    }
}
