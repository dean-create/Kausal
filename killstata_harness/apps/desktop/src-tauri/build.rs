fn main() {
    let attributes = tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "desktop_info",
            "desktop_window_minimize",
            "desktop_window_toggle_maximize",
            "desktop_window_is_maximized",
            "desktop_window_close",
            "desktop_window_start_dragging",
            "desktop_window_set_theme",
            "desktop_set_busy",
            "desktop_pick_directory",
            "desktop_pick_file",
            "desktop_open_external",
            "desktop_check_update",
            "desktop_retry_gateway",
        ]),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
