pub mod commands;
pub mod config;
pub mod navigation;

use navigation::{classify_navigation, NavigationAction};
use tauri::{WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
use url::Url;

const INITIAL_URL: &str = "https://www.roblox.com/home";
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
        ])
        .setup(move |app| {
            let initial_url =
                Url::parse(INITIAL_URL).map_err(|e| format!("Invalid initial Roblox URL: {e}"))?;
            let app_handle = app.handle().clone();

            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(initial_url))
                .title("FreshRbx")
                .inner_size(1280.0, 820.0)
                .min_inner_size(860.0, 600.0)
                .center()
                .initialization_script(&init_script)
                .on_navigation(move |url| match classify_navigation(url) {
                    NavigationAction::AllowInternal => true,
                    NavigationAction::LaunchProtocol | NavigationAction::OpenExternal => {
                        let _ = app_handle.opener().open_url(url.as_str(), None::<&str>);
                        false
                    }
                    NavigationAction::Block => false,
                })
                .build()?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running FreshRbx");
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
