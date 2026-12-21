mod baidu;
mod book;
mod crypto;
mod http;
mod store;
mod update;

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
        "linux"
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .invoke_handler(tauri::generate_handler![
            app_info,
            restart_app,
            crypto_encrypt,
            crypto_decrypt,
            store::cache_get,
            store::cache_set,
            baidu::baidu_status,
            baidu::save_config,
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
            book::book_cache_file,
            book::book_remove_cache,
            update::check_update,
        ])
        .run(tauri::generate_context!())
        .expect("error while running jt-workbench client");
}
