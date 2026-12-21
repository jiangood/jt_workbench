mod baidu;
mod crypto;
mod store;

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
    json!({
        "name": "jt-workbench",
        "version": env!("CARGO_PKG_VERSION"),
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            app_info,
            crypto_encrypt,
            crypto_decrypt,
            store::cache_get,
            store::cache_set,
            baidu::baidu_status,
            baidu::save_config,
            baidu::baidu_logout,
            baidu::open_external,
            baidu::baidu_oauth_login,
            baidu::baidu_oauth_exchange_code,
            baidu::baidu_list_dir,
            baidu::baidu_read_text,
            baidu::baidu_write_text,
            baidu::baidu_mkdir,
            baidu::baidu_rename,
            baidu::baidu_delete,
            baidu::baidu_upload_local_file,
            baidu::baidu_download_to_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running jt-workbench client");
}
