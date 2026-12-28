fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .plugin("audio-engine", tauri_build::InlinedPlugin::new())
            .plugin("music-service", tauri_build::InlinedPlugin::new())
            .plugin("tts-service", tauri_build::InlinedPlugin::new())
            .plugin("update-service", tauri_build::InlinedPlugin::new())
            .plugin("task-service", tauri_build::InlinedPlugin::new()),
    )
    .expect("failed to run tauri-build");
}
