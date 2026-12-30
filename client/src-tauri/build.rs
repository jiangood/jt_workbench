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
}
