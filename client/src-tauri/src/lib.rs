mod baidu;
mod book;
mod cache;
mod crypto;
mod desktop;
mod http;
mod music;
mod music_online;
mod music_service;
mod store;
mod tasks;
mod stock;
mod task_service;
mod tts_service;
mod update;
mod update_service;
mod vfs;
mod zsxq;
mod zsxq_login;
mod audio_engine;

use serde_json::json;

#[tauri::command]
fn crypto_encrypt(plain: String, password: String) -> Result<String, String> {
    crypto::encrypt(&plain, &password)
}

#[tauri::command]
fn crypto_decrypt(stored: String, password: String) -> Result<String, String> {
    crypto::decrypt(&stored, &password)
}

#[tauri::command]
fn app_info() -> serde_json::Value {
    let platform = if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "unknown"
    };
    json!({
        "name": "jt-workbench",
        "version": env!("CARGO_PKG_VERSION"),
        "platform": platform,
    })
}

#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    app.restart();
}

#[tauri::command]
async fn dismiss_update_notification() {
    update_service::dismiss().await;
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // Windows 端单实例：重复启动时唤回已有主窗口（可能正隐藏在系统托盘）。
    #[cfg(target_os = "windows")]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            desktop::show_main_window(app);
        }))
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("jt-workbench")
                .arg("--autostart")
                .build(),
        );
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_android_installer::init())
        .plugin(audio_engine::init())
        .plugin(music_service::init())
        .plugin(tts_service::init())
        .plugin(update_service::init())
        .plugin(task_service::init());
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .register_asynchronous_uri_scheme_protocol("jtaudio", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let response = music::handle_audio_protocol(app, request).await;
                responder.respond(response);
            });
        })
        .register_asynchronous_uri_scheme_protocol("jtmedia", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let response = zsxq::handle_media_protocol(app, request).await;
                responder.respond(response);
            });
        })
        .setup(|app| {
            // 旧版 AI 配置可能保存 API Key，功能移除后清理残留文件。
            store::cleanup_legacy_ai_config(app.handle());
            store::cleanup_legacy_tts_models(app.handle());
            tasks::init(app.handle());
            // Windows 端恢复托盘模式偏好并创建系统托盘图标；开机自启动且开启静默启动时隐藏主窗口。
            desktop::setup(app.handle());
            // Windows 端常驻启用只读同步文件夹（cfapi）。
            vfs::setup(app.handle());
            // 高 DPI / 小屏幕下限制初始窗口不超过屏幕工作区，避免窗口底部超出可见范围。
            #[cfg(desktop)]
            {
                use tauri::{LogicalSize, Manager};
                if let Some(window) = app.get_webview_window("main") {
                    if let Ok(Some(monitor)) = window.current_monitor() {
                        let scale = monitor.scale_factor();
                        let area = monitor.work_area();
                        let max_width = (area.size.width as f64 / scale - 24.0).max(760.0);
                        let max_height = (area.size.height as f64 / scale - 56.0).max(420.0);
                        if let Ok(inner) = window.inner_size() {
                            let width = inner.width as f64 / scale;
                            let height = inner.height as f64 / scale;
                            if width > max_width || height > max_height {
                                let _ = window.set_size(LogicalSize::new(
                                    width.min(max_width),
                                    height.min(max_height),
                                ));
                                let _ = window.center();
                            }
                        }
                    }
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| desktop::on_window_event(window, event))
        .invoke_handler(tauri::generate_handler![
            app_info,
            restart_app,
            desktop::desktop_prefs_get,
            desktop::desktop_prefs_save,
            crypto_encrypt,
            crypto_decrypt,
            store::cache_get,
            store::cache_set,
            store::sync_disk_info,
            store::sync_disk_read_text,
            store::sync_disk_write_text,
            vfs::vfs_status,
            vfs::vfs_set_folder,
            vfs::vfs_open_folder,
            vfs::vfs_refresh,
            vfs::vfs_free_space,
            cache::app_cache_stats,
            cache::app_cache_clear,
            stock::stock_quotes,
            baidu::baidu_status,
            baidu::save_config,
            baidu::server_config_sync,
            baidu::set_config_source,
            baidu::baidu_logout,
            baidu::open_external,
            baidu::baidu_oauth_start,
            baidu::baidu_oauth_poll,
            baidu::baidu_list_dir,
            baidu::baidu_read_text,
            baidu::baidu_write_text,
            baidu::baidu_mkdir,
            baidu::baidu_rename,
            baidu::baidu_delete,
            baidu::baidu_upload_local_file,
            baidu::baidu_upload_bytes,
            baidu::baidu_download_to_file,
            book::book_list,
            book::book_get_file,
            book::book_get_cover,
            book::book_save_cover,
            book::book_cache_file,
            book::book_remove_cache,
            book::book_cache_status,
            book::book_delete,
            book::book_set_finished,
            music::music_list,
            music::music_cache_file,
            music::music_auto_cache_start,
            music::music_auto_cache_cancel,
            music::music_cache_stats,
            music::music_cache_status,
            music::music_cache_clear,
            music::music_remove_cache,
            music::music_stream_open,
            music::music_stream_close,
            music::music_get_lrc,
            music::music_cached_bytes,
            audio_engine::audio_engine_status,
            audio_engine::audio_engine_play_cached,
            audio_engine::audio_engine_queue_sync,
            audio_engine::audio_engine_set_next,
            audio_engine::audio_engine_set_loop,
            audio_engine::audio_engine_pause,
            audio_engine::audio_engine_resume,
            audio_engine::audio_engine_stop,
            audio_engine::audio_engine_seek,
            audio_engine::audio_engine_set_speed,
            audio_engine::audio_engine_set_volume,
            audio_engine::audio_engine_set_output,
            audio_engine::audio_engine_set_fx,
            audio_engine::audio_engine_set_replaygain,
            audio_engine::audio_engine_state,
            audio_engine::audio_engine_shutdown,
            music::music_auto_lyrics,
            music::music_auto_metadata,
            task_service::background_task_start,
            task_service::background_task_progress,
            task_service::background_task_finish,
            music::music_get_tags,
            music::music_update_tags,
            music::music_online_search,
            music::music_online_discover,
            music::music_online_download_local,
            music::music_online_prepare_preview,
            music::music_online_save_prepared,
            music::music_online_download,
            music_service::music_service_sync,
            music_service::music_service_stop,
            music_service::music_service_request_bluetooth_permission,
            music_service::music_service_bluetooth_devices,
            tasks::task_manager_list,
            tasks::task_manager_create,
            tasks::task_manager_continue,
            tasks::task_manager_cancel,
            tasks::task_manager_remove,
            tasks::task_manager_clear,
            tts_service::tts_start,
            tts_service::tts_append,
            tts_service::tts_pause,
            tts_service::tts_resume,
            tts_service::tts_stop,
            tts_service::tts_prev,
            tts_service::tts_next,
            tts_service::tts_set_voice,
            tts_service::tts_set_sleep_timer,
            tts_service::tts_set_keep_awake,
            tts_service::tts_list_voices,
            update::check_update,
            update::set_update_source,
            update::clear_update_cache,
            update::download_android_update,
            update::download_desktop_update,
            update::cancel_android_update,
            update::cancel_update_download,
            update::android_update_is_foreground,
            dismiss_update_notification,
            zsxq::zsxq_status,
            zsxq::zsxq_cloud_pull,
            zsxq::zsxq_save_config,
            zsxq::zsxq_qr_login,
            zsxq::zsxq_clear_config,
            zsxq::zsxq_clear_data,
            zsxq::zsxq_feed,
            zsxq::zsxq_topic,
            zsxq::zsxq_column,
            zsxq::zsxq_column_toc,
            zsxq::zsxq_delete_topic,
            zsxq::zsxq_cancel_sync,
            zsxq::zsxq_sync,
            zsxq::zsxq_sync_topic,
            zsxq::zsxq_download_file,
            zsxq::zsxq_import_book,
        ])
        .run({
            #[cfg(all(target_os = "android", not(dev)))]
            {
                tauri::tauri_build_context!()
            }
            #[cfg(not(all(target_os = "android", not(dev))))]
            {
                tauri::generate_context!()
            }
        })
        .expect("error while running jt-workbench client");
}
