fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "load_config",
            "save_config",
            "pick_background_image",
            "load_custom_css",
            "save_custom_css",
            "toggle_fullscreen",
        ]),
    ))
    .expect("failed to run tauri-build");
}
