fn main() {
    let mut attributes = tauri_build::Attributes::new()
        .plugin("audio-engine", tauri_build::InlinedPlugin::new())
        .plugin("music-service", tauri_build::InlinedPlugin::new())
        .plugin("tts-service", tauri_build::InlinedPlugin::new())
        .plugin("update-service", tauri_build::InlinedPlugin::new())
        .plugin("task-service", tauri_build::InlinedPlugin::new());
    // Android 发布构建：在 build.rs 里预先生成前端资源上下文，
    // 避免 generate_context! 在 rustc 编译时写入资源导致 Gradle 触发的第二次 cargo 构建重编译应用 crate。
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "android" && !tauri_build::is_dev() {
        attributes = attributes.codegen(tauri_build::CodegenContext::new());
    }
    tauri_build::try_build(attributes).expect("failed to run tauri-build");

    // tauri/wry/tauri-build 生成的文件会登记为 rerun-if-changed；若它们刚在本次构建脚本中写入，
    // Gradle 随后触发的第二次 cargo 构建会重编译整条 Tauri 依赖。把时间戳回拨后即可复用第一次产物。
    if target_os == "android" && !tauri_build::is_dev() {
        let old = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(946684800);
        let paths = [
            "gen/android/tauri.settings.gradle",
            "gen/android/app/tauri.build.gradle.kts",
            "gen/android/app/src/main/java/com/jt/workbench/generated",
        ];
        for path in paths {
            let Ok(meta) = std::fs::symlink_metadata(path) else {
                continue;
            };
            if meta.is_dir() {
                if let Ok(entries) = std::fs::read_dir(path) {
                    for entry in entries.flatten() {
                        if let Ok(file) = std::fs::OpenOptions::new().write(true).open(entry.path()) {
                            let _ = file.set_modified(old);
                        }
                    }
                }
            } else if let Ok(file) = std::fs::OpenOptions::new().write(true).open(path) {
                let _ = file.set_modified(old);
            }
        }
    }
}
