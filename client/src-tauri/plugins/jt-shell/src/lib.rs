use serde_json::Value;

#[cfg(desktop)]
mod update;
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;
use tauri::{
    plugin::{Builder, PluginApi, TauriPlugin},
    AppHandle, Manager, Runtime,
};

#[cfg(target_os = "android")]
const ANDROID_PACKAGE: &str = "com.jt.workbench";
#[cfg(target_os = "android")]
const ANDROID_CLASS: &str = "JtShellPlugin";

pub struct JtShell<R: Runtime> {
    #[cfg(target_os = "android")]
    handle: PluginHandle<R>,
    #[cfg(not(target_os = "android"))]
    _marker: std::marker::PhantomData<fn() -> R>,
}

pub trait JtShellExt<R: Runtime> {
    fn jt_shell(&self) -> &JtShell<R>;
}

impl<R: Runtime, T: Manager<R>> JtShellExt<R> for T {
    fn jt_shell(&self) -> &JtShell<R> {
        self.state::<JtShell<R>>().inner()
    }
}

impl<R: Runtime> JtShell<R> {
    fn mobile(&self, command: &str, payload: Value) -> Result<Value, String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin::<Value>(command, payload)
                .map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = (command, payload);
            Ok(Value::Null)
        }
    }
}

#[tauri::command]
fn mobile_call<R: Runtime>(
    app: AppHandle<R>,
    command: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    app.jt_shell().mobile(&command, payload.unwrap_or(Value::Null))
}

#[tauri::command]
fn open_external<R: Runtime>(app: AppHandle<R>, url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://") || url.starts_with("mailto:") || url.starts_with("tel:")) {
        return Err("unsupported url".into());
    }
    #[cfg(target_os = "android")]
    {
        let _ = app;
        app.jt_shell().mobile("openExternal", serde_json::json!({ "url": url }))?;
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string())
    }
}

#[tauri::command]
async fn check_update<R: Runtime>(app: AppHandle<R>, silent: Option<bool>) -> Result<(), String> {
    #[cfg(desktop)]
    {
        update::check(app, silent.unwrap_or(false)).await
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, silent);
        Ok(())
    }
}

#[tauri::command]
fn preview_file<R: Runtime>(app: AppHandle<R>, url: String) -> Result<(), String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("unsupported url".into());
    }
    #[cfg(target_os = "android")]
    {
        let _ = app;
        app.jt_shell().mobile("previewFile", serde_json::json!({ "url": url }))?;
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string())
    }
}

fn bridge_script() -> String {
    let api_base = option_env!("JT_API_BASE").unwrap_or("https://jt.soulsoup.cn");
    let script = include_str!("../bridge.js");
    #[cfg(target_os = "android")]
    let is_android = "true";
    #[cfg(not(target_os = "android"))]
    let is_android = "false";
    script
        .replace("__API_BASE__", api_base)
        .replace("__IS_ANDROID__", is_android)
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("jt-shell")
        .invoke_handler(tauri::generate_handler![
            mobile_call,
            open_external,
            preview_file,
            check_update
        ])
        .js_init_script(bridge_script())
        .setup(move |app, api: PluginApi<R, ()>| {
            #[cfg(target_os = "android")]
            let shell: JtShell<R> = JtShell {
                handle: api.register_android_plugin(ANDROID_PACKAGE, ANDROID_CLASS)?,
            };
            #[cfg(not(target_os = "android"))]
            let shell: JtShell<R> = {
                let _ = (&app, &api);
                JtShell {
                    _marker: std::marker::PhantomData,
                }
            };
            app.manage(shell);
            #[cfg(desktop)]
            update::spawn_startup_check(app.handle().clone());
            Ok(())
        })
        .build()
}
