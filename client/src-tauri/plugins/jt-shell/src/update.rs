use std::time::Duration;

use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::UpdaterExt;

const RELEASE_PAGE_URL: &str = "https://github.com/jiangood/jt_workbench/releases/latest";

pub async fn check<R: Runtime>(app: AppHandle<R>, silent: bool) -> Result<(), String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let update = match updater.check().await {
        Ok(Some(update)) => update,
        Ok(None) => {
            if !silent {
                app.dialog()
                    .message("当前已是最新版本")
                    .title("检查更新")
                    .buttons(MessageDialogButtons::Ok)
                    .show(|_| {});
            }
            return Ok(());
        }
        Err(e) => {
            let message = format!("检查更新失败：{e}");
            if !silent {
                app.dialog()
                    .message(message.clone())
                    .title("检查更新")
                    .buttons(MessageDialogButtons::Ok)
                    .show(|_| {});
            }
            return Err(message);
        }
    };

    let version = update.version.clone();
    let notes = update.body.clone().unwrap_or_default();
    let message = if notes.trim().is_empty() {
        format!(
            "发现新版本 {}，是否打开下载页面？\n请在页面中下载安装包并手动安装，安装完成后重新启动应用。",
            version
        )
    } else {
        format!(
            "发现新版本 {}，是否打开下载页面？\n\n{}\n\n请在页面中下载安装包并手动安装，安装完成后重新启动应用。",
            version,
            notes.trim()
        )
    };

    let dialog_app = app.clone();
    app.dialog()
        .message(message)
        .title("检查更新")
        .buttons(MessageDialogButtons::OkCancelCustom("前往下载".into(), "稍后".into()))
        .show(move |confirmed| {
            if !confirmed {
                return;
            }
            if let Err(e) = tauri_plugin_opener::open_url(RELEASE_PAGE_URL, None::<&str>) {
                dialog_app
                    .dialog()
                    .message(format!("打开下载页面失败：{e}"))
                    .title("检查更新")
                    .buttons(MessageDialogButtons::Ok)
                    .show(|_| {});
            }
        });
    Ok(())
}

pub fn spawn_startup_check<R: Runtime>(app: AppHandle<R>) {
    if cfg!(debug_assertions) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(6)).await;
        let _ = check(app, true).await;
    });
}
