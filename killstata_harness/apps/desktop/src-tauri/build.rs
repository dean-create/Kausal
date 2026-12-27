fn main() {
    let attributes = tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "desktop_info",
            "desktop_window_minimize",
            "desktop_window_toggle_maximize",
            "desktop_window_is_maximized",
            "desktop_window_close",
            "desktop_focus_window",
            "desktop_window_start_dragging",
            "desktop_window_set_theme",
            "desktop_set_busy",
            "desktop_pick_directory",
            "desktop_pick_file",
            "desktop_open_external",
            "desktop_read_image_bytes",
            "desktop_has_pending_open_paths",
            "desktop_take_pending_open_paths",
            "desktop_request_notify_permission",
            "desktop_notify",
            "desktop_open_canvas_window",
            "desktop_close_canvas_window",
            "desktop_is_canvas_window_open",
            "desktop_set_zoom",
            "desktop_check_update",
            "desktop_install_update",
            "desktop_retry_gateway",
        ]),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
