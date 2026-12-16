use std::time::Duration;

use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::UpdaterExt;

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
        format!("发现新版本 {}，是否下载并安装？\n安装完成后应用会自动重启。", version)
    } else {
        format!(
            "发现新版本 {}，是否下载并安装？\n\n{}\n\n安装完成后应用会自动重启。",
            version,
            notes.trim()
        )
    };

    let dialog_app = app.clone();
    app.dialog()
        .message(message)
        .title("检查更新")
        .buttons(MessageDialogButtons::OkCancelCustom("立即更新".into(), "稍后".into()))
        .show(move |confirmed| {
            if !confirmed {
                return;
            }
            let app = dialog_app.clone();
            tauri::async_runtime::spawn(async move {
                match update
                    .download_and_install(|_chunk_len, _content_len| {}, || {})
                    .await
                {
                    Ok(()) => app.restart(),
                    Err(e) => {
                        app.dialog()
                            .message(format!("下载或安装更新失败：{e}"))
                            .title("检查更新")
                            .buttons(MessageDialogButtons::Ok)
                            .show(|_| {});
                    }
                }
            });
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
