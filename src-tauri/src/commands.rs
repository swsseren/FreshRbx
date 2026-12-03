use crate::config::{
    encode_image_data_url, load_config_from_dir, load_custom_css_from_dir, resolve_config_dir,
    save_config_with_fallback, save_custom_css_with_fallback, PickedBackground, ThemeConfig,
    MAX_BACKGROUND_IMAGE_BYTES,
};
use crate::session::RuntimeState;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

fn app_config_dirs(app: &tauri::AppHandle) -> (Option<PathBuf>, Option<PathBuf>) {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    let fallback_dir = app.path().app_config_dir().ok();
    (exe_dir, fallback_dir)
}

/// Reads the persisted configuration once during setup so window creation can honour
/// `startFullscreen` before the first paint. Falls back to defaults when unreadable.
#[must_use]
pub fn load_startup_config(app: &tauri::AppHandle) -> ThemeConfig {
    let (exe_dir, fallback_dir) = app_config_dirs(app);
    resolve_config_dir(exe_dir.as_deref(), fallback_dir.as_deref())
        .and_then(|dir| load_config_from_dir(&dir))
        .map(|config| config.sanitized())
        .unwrap_or_default()
}

#[tauri::command]
pub fn load_config(app: tauri::AppHandle) -> Result<ThemeConfig, String> {
    let (exe_dir, fallback_dir) = app_config_dirs(&app);
    let config_dir = resolve_config_dir(exe_dir.as_deref(), fallback_dir.as_deref())?;
    load_config_from_dir(&config_dir)
}

#[tauri::command]
pub fn save_config(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<RuntimeState>>,
    config: ThemeConfig,
) -> Result<(), String> {
    let (exe_dir, fallback_dir) = app_config_dirs(&app);
    let sanitized = config.sanitized();
    save_config_with_fallback(exe_dir.as_deref(), fallback_dir.as_deref(), &sanitized)?;
    state.close_to_tray.store(
        sanitized.close_to_tray,
        std::sync::atomic::Ordering::Relaxed,
    );
    state.auto_hide_on_play.store(
        sanitized.auto_hide_on_play,
        std::sync::atomic::Ordering::Relaxed,
    );
    Ok(())
}

/// Flips the FreshRbx panel between fullscreen and windowed, returning the new state.
/// Bound to `F11` inside the injected overlay and to the tray menu.
#[tauri::command]
pub fn toggle_fullscreen(app: tauri::AppHandle) -> Result<bool, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "FreshRbx main window is unavailable".to_string())?;
    let next = !window.is_fullscreen().unwrap_or(false);
    window
        .set_fullscreen(next)
        .map_err(|e| format!("Failed to toggle fullscreen: {e}"))?;
    Ok(next)
}

#[tauri::command]
pub async fn pick_background_image(
    app: tauri::AppHandle,
) -> Result<Option<PickedBackground>, String> {
    let (tx, rx) = std::sync::mpsc::channel();

    app.dialog()
        .file()
        .set_title("Select Background Image")
        .add_filter("Images", &["png", "jpg", "jpeg", "webp", "gif", "avif"])
        .pick_file(move |file_path| {
            let _ = tx.send(file_path);
        });

    let picked = tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .map_err(|e| format!("Failed to await file picker dialog: {e}"))?;

    let Some(file_path) = picked else {
        return Ok(None);
    };

    tauri::async_runtime::spawn_blocking(move || {
        let path = file_path
            .into_path()
            .map_err(|e| format!("Selected item is not a local file path: {e}"))?;

        let metadata = std::fs::metadata(&path)
            .map_err(|e| format!("Failed to inspect selected image file: {e}"))?;
        if metadata.len() > MAX_BACKGROUND_IMAGE_BYTES as u64 {
            return Err(format!(
                "Background image exceeds maximum size of {} MB.",
                MAX_BACKGROUND_IMAGE_BYTES / (1024 * 1024)
            ));
        }

        let bytes =
            std::fs::read(&path).map_err(|e| format!("Failed to read selected image file: {e}"))?;
        let ext = path.extension().and_then(|e| e.to_str());
        let data_url = encode_image_data_url(&bytes, ext)?;

        Ok(Some(PickedBackground {
            path: path.to_string_lossy().into_owned(),
            data_url,
        }))
    })
    .await
    .map_err(|e| format!("Background image processing task failed: {e}"))?
}

#[tauri::command]
pub fn load_custom_css(app: tauri::AppHandle) -> Result<String, String> {
    let (exe_dir, fallback_dir) = app_config_dirs(&app);
    let config_dir = resolve_config_dir(exe_dir.as_deref(), fallback_dir.as_deref())?;
    load_custom_css_from_dir(&config_dir)
}

#[tauri::command]
pub fn save_custom_css(app: tauri::AppHandle, css: String) -> Result<(), String> {
    let (exe_dir, fallback_dir) = app_config_dirs(&app);
    save_custom_css_with_fallback(exe_dir.as_deref(), fallback_dir.as_deref(), &css)?;
    Ok(())
}
