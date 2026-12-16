const COMMANDS: &[&str] = &["mobile_call", "open_external", "preview_file"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
