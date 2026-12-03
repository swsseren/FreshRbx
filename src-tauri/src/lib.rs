pub mod commands;
pub mod config;
pub mod navigation;
pub mod session;

use navigation::{classify_navigation, NavigationAction};
use session::{watch_session, RuntimeState};
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
use url::Url;

const INITIAL_URL: &str = "https://www.roblox.com/home";
const MAIN_WINDOW: &str = "main";
const TRAY_TOGGLE: &str = "toggle-visibility";
const TRAY_FULLSCREEN: &str = "toggle-fullscreen";
const TRAY_QUIT: &str = "quit";
const THEME_CSS: &str = include_str!("../assets/theme.css");
const INJECT_JS: &str = include_str!("../assets/inject.js");

/// Builds the WebView initialization script by safely JSON-encoding the embedded CSS
/// into `window.__FRESHRBX_THEME_CSS__` before executing the isolated injection bundle.
#[must_use]
pub fn build_initialization_script(theme_css: &str, inject_js: &str) -> String {
    let encoded_css = serde_json::to_string(theme_css)
        .unwrap_or_else(|_| "\"\"".to_string())
        .replace("</", "<\\/")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");

    format!(
        "window.__FRESHRBX_THEME_CSS__ = {encoded_css};\n;(function() {{\n{inject_js}\n}})();\n"
    )
}

pub fn set_fullscreen_to(window: &tauri::WebviewWindow, enabled: bool) -> Result<(), String> {
    window
        .set_fullscreen(enabled)
        .map_err(|e| format!("Failed to update fullscreen state: {e}"))?;
    if enabled {
        let _ = window.set_focus();
    }
    apply_windows_fullscreen(window, enabled);
    Ok(())
}

#[cfg(windows)]
fn apply_windows_fullscreen(window: &tauri::WebviewWindow, enabled: bool) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{ITaskbarList2, TaskbarList};
    use windows::Win32::UI::WindowsAndMessaging::{
        SetForegroundWindow, SetWindowPos, HWND_NOTOPMOST, HWND_TOP, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW,
    };

    let Ok(raw_hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = HWND(raw_hwnd.0);

    unsafe {
        let co_hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        if enabled {
            let mut mi = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mut mi).as_bool()
            {
                let r = mi.rcMonitor;
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOP),
                    r.left,
                    r.top,
                    r.right - r.left,
                    r.bottom - r.top,
                    SWP_FRAMECHANGED | SWP_SHOWWINDOW,
                );
                let _ = SetForegroundWindow(hwnd);
            }
        } else {
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_NOTOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }

        if let Ok(taskbar) = CoCreateInstance::<_, ITaskbarList2>(&TaskbarList, None, CLSCTX_ALL) {
            let _ = taskbar.HrInit();
            let _ = taskbar.MarkFullscreenWindow(hwnd, enabled);
        }

        if co_hr.is_ok() {
            CoUninitialize();
        }
    }
}

#[cfg(not(windows))]
fn apply_windows_fullscreen(_window: &tauri::WebviewWindow, _enabled: bool) {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let init_script = build_initialization_script(THEME_CSS, INJECT_JS);

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            commands::load_config,
            commands::save_config,
            commands::pick_background_image,
            commands::load_custom_css,
            commands::save_custom_css,
            commands::toggle_fullscreen,
        ])
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                let state = window.state::<Arc<RuntimeState>>();
                if state.close_to_tray() {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            tauri::WindowEvent::Focused(true) if window.is_fullscreen().unwrap_or(false) => {
                if let Some(wv) = window.app_handle().get_webview_window(MAIN_WINDOW) {
                    apply_windows_fullscreen(&wv, true);
                }
            }
            _ => {}
        })
        .setup(move |app| {
            let startup = commands::load_startup_config(app.handle());
            app.manage(Arc::new(RuntimeState::new(
                startup.close_to_tray,
                startup.auto_hide_on_play,
            )));

            let initial_url =
                Url::parse(INITIAL_URL).map_err(|e| format!("Invalid initial Roblox URL: {e}"))?;
            let app_handle = app.handle().clone();
            let nav_state = Arc::clone(&app.state::<Arc<RuntimeState>>());

            let main_window =
                WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::External(initial_url))
                    .title("FreshRbx")
                    .inner_size(1280.0, 820.0)
                    .min_inner_size(860.0, 600.0)
                    .center()
                    .fullscreen(startup.start_fullscreen)
                    .initialization_script(&init_script)
                    .on_navigation(move |url| match classify_navigation(url) {
                        NavigationAction::AllowInternal => true,
                        NavigationAction::LaunchProtocol | NavigationAction::OpenExternal => {
                            let _ = app_handle.opener().open_url(url.as_str(), None::<&str>);
                            if url.scheme() == "roblox-player" || url.scheme() == "roblox" {
                                on_play_handoff(&app_handle, &nav_state);
                            }
                            false
                        }
                        NavigationAction::Block => false,
                    })
                    .build()?;

            if startup.start_fullscreen {
                apply_windows_fullscreen(&main_window, true);
                let deferred_window = main_window.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(180));
                    let win_for_main = deferred_window.clone();
                    let _ = deferred_window.run_on_main_thread(move || {
                        if win_for_main.is_fullscreen().unwrap_or(false) {
                            apply_windows_fullscreen(&win_for_main, true);
                        }
                    });
                });
            }

            let toggle =
                MenuItem::with_id(app, TRAY_TOGGLE, "Show / Hide FreshRbx", true, None::<&str>)?;
            let fullscreen = MenuItem::with_id(
                app,
                TRAY_FULLSCREEN,
                "Toggle Fullscreen",
                true,
                None::<&str>,
            )?;
            let quit = MenuItem::with_id(app, TRAY_QUIT, "Quit FreshRbx", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &toggle,
                    &PredefinedMenuItem::separator(app)?,
                    &fullscreen,
                    &PredefinedMenuItem::separator(app)?,
                    &quit,
                ],
            )?;

            if let Some(icon) = app.default_window_icon() {
                TrayIconBuilder::with_id("freshrbx-tray")
                    .icon(icon.clone())
                    .tooltip("FreshRbx")
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        TRAY_TOGGLE => toggle_window_visibility(app),
                        TRAY_FULLSCREEN => {
                            if let Some(w) = app.get_webview_window(MAIN_WINDOW) {
                                let next = !w.is_fullscreen().unwrap_or(false);
                                let _ = set_fullscreen_to(&w, next);
                            }
                        }
                        TRAY_QUIT => app.exit(0),
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            toggle_window_visibility(tray.app_handle());
                        }
                    })
                    .build(app)?;
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running FreshRbx");
}

/// Hides the panel for the duration of a game session and arms the watchdog that brings
/// it back once the player leaves the experience.
fn on_play_handoff(app: &tauri::AppHandle, state: &Arc<RuntimeState>) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    if state.auto_hide_on_play() {
        let _ = window.hide();
        state
            .panel_hidden_for_play
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
    watch_session(window, Arc::clone(state));
}

fn toggle_window_visibility(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    if window.is_visible().unwrap_or(false) {
        let _ = window.hide();
    } else {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        if window.is_fullscreen().unwrap_or(false) {
            apply_windows_fullscreen(&window, true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_initialization_script_escapes_css_safely() {
        let css = "body {\n  content: \"hello 'world'\";\n  /* </script> \u{2028}\u{2029} */\n}";
        let js = "console.log('ready');";

        let script = build_initialization_script(css, js);
        assert!(script.starts_with("window.__FRESHRBX_THEME_CSS__ = \""));
        assert!(!script.contains("</script>"));
        assert!(script.contains("<\\/script>"));
        assert!(script.contains("\\u2028"));
        assert!(script.contains("\\u2029"));
        assert!(script.contains("console.log('ready');"));

        // Ensure the serialized literal round-trips cleanly back to the original CSS string.
        let prefix = "window.__FRESHRBX_THEME_CSS__ = ";
        let first_line = script
            .lines()
            .next()
            .expect("bootstrap line")
            .strip_prefix(prefix)
            .expect("prefix")
            .strip_suffix(';')
            .expect("semicolon");
        let decoded: String = serde_json::from_str(first_line).expect("valid JSON string");
        assert_eq!(decoded, css);
    }
}
