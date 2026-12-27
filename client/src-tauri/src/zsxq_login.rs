#[cfg(target_os = "android")]
use serde_json::Value;

pub(crate) const WECHAT_APPID: &str = "wxa8d63c1238079ec4";

#[cfg(target_os = "android")]
static ANDROID_HANDLE: std::sync::OnceLock<tauri::plugin::PluginHandle<tauri::Wry>> =
    std::sync::OnceLock::new();

/// 微信开放平台网站扫码登录地址（state 为 32 位随机十六进制）。
pub(crate) fn qrconnect_url(state: &str) -> String {
    format!(
        "https://open.weixin.qq.com/connect/qrconnect?appid={WECHAT_APPID}&response_type=code&scope=snsapi_login&redirect_uri=https%3A%2F%2Fwx.zsxq.com%2Fload&state={state}#wechat_redirect"
    )
}

/// 注册 Android 内嵌 WebView 扫码登录插件；桌面端直接使用 WebviewWindow。
pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("zsxq-login")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle =
                    _api.register_android_plugin("com.jt.workbench", "ZsxqLoginPlugin")?;
                let _ = ANDROID_HANDLE.set(handle);
            }
            Ok(())
        })
        .build()
}

/// 在内嵌 WebView 中打开微信扫码页，等待跳转到 `wx.zsxq.com/load?code=...` 后返回授权 code。
#[cfg(desktop)]
pub async fn open_qr_login(
    app: tauri::AppHandle,
    qr_url: &str,
    expected_state: &str,
) -> Result<String, String> {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    use tokio::sync::oneshot;

    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let window_label = format!("zsxq-login-{}", &suffix[..8]);
    let url = tauri::Url::parse(qr_url).map_err(|e| format!("构造扫码登录地址失败：{e}"))?;
    let (tx, rx) = oneshot::channel::<Result<String, String>>();
    let tx_nav = Arc::new(Mutex::new(Some(tx)));
    let expected = expected_state.to_string();
    let builder = WebviewWindowBuilder::new(&app, &window_label, WebviewUrl::External(url))
        .title("知识星球扫码登录")
        .inner_size(480.0, 700.0)
        .min_inner_size(360.0, 560.0)
        .resizable(true)
        .center()
        .on_navigation(move |url| {
            if url.host_str() != Some("wx.zsxq.com") || url.path() != "/load" {
                return true;
            }
            let mut code = String::new();
            let mut state = String::new();
            for (key, value) in url.query_pairs() {
                match key.as_ref() {
                    "code" => code = value.into_owned(),
                    "state" => state = value.into_owned(),
                    _ => {}
                }
            }
            let result = if code.is_empty() {
                Err("微信登录未返回授权码".to_string())
            } else if !state.is_empty() && state != expected {
                Err("登录状态校验失败，请重新扫码".to_string())
            } else {
                Ok(code)
            };
            if let Some(sender) = tx_nav.lock().ok().and_then(|mut slot| slot.take()) {
                let _ = sender.send(result);
            }
            false
        });
    builder
        .build()
        .map_err(|e| format!("打开知识星球扫码登录窗口失败：{e}"))?;

    let mut rx = rx;
    let wait = async {
        loop {
            match tokio::time::timeout(Duration::from_millis(300), &mut rx).await {
                Ok(Ok(result)) => return result,
                Ok(Err(_)) => return Err("已取消扫码登录".to_string()),
                Err(_) => {
                    if app.get_webview_window(&window_label).is_none() {
                        return Err("已取消扫码登录".to_string());
                    }
                }
            }
        }
    };
    let result = match tokio::time::timeout(Duration::from_secs(600), wait).await {
        Ok(result) => result,
        Err(_) => Err("扫码登录超时，请重试".to_string()),
    };
    if let Some(window) = app.get_webview_window(&window_label) {
        let _ = window.close();
    }
    result
}

#[cfg(target_os = "android")]
pub async fn open_qr_login(
    app: tauri::AppHandle,
    qr_url: &str,
    expected_state: &str,
) -> Result<String, String> {
    let _ = app;
    let handle = ANDROID_HANDLE
        .get()
        .ok_or_else(|| "扫码登录窗口未初始化".to_string())?;
    let value = handle
        .run_mobile_plugin_async::<Value>("openQrLogin", serde_json::json!({ "url": qr_url }))
        .await
        .map_err(|e| format!("{e}"))?;
    let code = value
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let state = value.get("state").and_then(Value::as_str).unwrap_or("");
    if code.is_empty() {
        return Err("未获取到微信授权码".to_string());
    }
    if !state.is_empty() && state != expected_state {
        return Err("登录状态校验失败，请重新扫码".to_string());
    }
    Ok(code)
}

#[cfg(not(any(target_os = "android", desktop)))]
pub async fn open_qr_login(
    _app: tauri::AppHandle,
    _qr_url: &str,
    _expected_state: &str,
) -> Result<String, String> {
    Err("当前平台不支持扫码登录".to_string())
}
