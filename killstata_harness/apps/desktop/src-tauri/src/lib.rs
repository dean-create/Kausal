mod sidecar;

use serde::{Deserialize, Serialize};
use sidecar::GatewaySidecar;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    AppHandle, Manager, RunEvent, State, Theme, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

struct BusyState {
    busy: AtomicBool,
    reason: Mutex<String>,
    force_close: AtomicBool,
}

impl BusyState {
    fn new() -> Self {
        Self {
            busy: AtomicBool::new(false),
            reason: Mutex::new(String::new()),
            force_close: AtomicBool::new(false),
        }
    }
}

struct AppState {
    sidecar: Arc<GatewaySidecar>,
    busy: Arc<BusyState>,
}

#[derive(Serialize)]
struct DesktopInfo {
    platform: &'static str,
    version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopUpdateInfo {
    has_update: bool,
    current_version: String,
    latest_version: String,
    release_url: String,
}

#[derive(Deserialize)]
struct GithubRelease {
    tag_name: String,
    html_url: String,
}

fn current_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else {
        "linux"
    }
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let clean = raw.trim().trim_start_matches(['v', 'V']);
    let core = clean.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().unwrap_or("0").parse().ok()?;
    let patch = parts.next().unwrap_or("0").parse().ok()?;
    Some((major, minor, patch))
}

fn is_splash_url(url: &Url) -> bool {
    if url.scheme() == "tauri" {
        return true;
    }
    if matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost") {
        return true;
    }
    url.as_str() == "about:blank"
}

fn is_allowed_navigation_url(url: &Url, active_port: u16) -> bool {
    if is_splash_url(url) {
        return true;
    }
    if active_port == 0 {
        return false;
    }
    url.scheme() == "http"
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(active_port)
}

fn validate_external_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|_| "外部链接格式无效".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("仅允许打开 http/https 外部链接".into());
    }
    Ok(parsed)
}

#[tauri::command]
fn desktop_info(app: AppHandle) -> DesktopInfo {
    DesktopInfo {
        platform: current_platform(),
        version: app.package_info().version.to_string(),
    }
}

#[tauri::command]
fn desktop_window_minimize(window: WebviewWindow) {
    let _ = window.minimize();
}

#[tauri::command]
fn desktop_window_toggle_maximize(window: WebviewWindow) -> bool {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
        false
    } else {
        let _ = window.maximize();
        true
    }
}

#[tauri::command]
fn desktop_window_is_maximized(window: WebviewWindow) -> bool {
    window.is_maximized().unwrap_or(false)
}

#[tauri::command]
fn desktop_window_close(window: WebviewWindow) {
    let _ = window.close();
}

#[tauri::command]
fn desktop_window_start_dragging(window: WebviewWindow) {
    let _ = window.start_dragging();
}

#[tauri::command]
fn desktop_window_set_theme(window: WebviewWindow, theme: Option<String>) {
    let parsed = match theme.as_deref() {
        Some("light") => Some(Theme::Light),
        Some("dark") => Some(Theme::Dark),
        _ => None,
    };
    let _ = window.set_theme(parsed);
}

#[tauri::command]
fn desktop_set_busy(state: State<'_, AppState>, busy: bool, reason: Option<String>) {
    state.busy.busy.store(busy, Ordering::SeqCst);
    if let Ok(mut guard) = state.busy.reason.lock() {
        *guard = reason.unwrap_or_default();
    }
}

#[tauri::command]
async fn desktop_pick_directory(app: AppHandle, title: Option<String>) -> Option<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut builder = app.dialog().file();
    if let Some(t) = title {
        if !t.trim().is_empty() {
            builder = builder.set_title(t);
        }
    }
    builder.pick_folder(move |folder| {
        let _ = tx.send(folder.map(|p| p.to_string()));
    });
    tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .ok()
        .flatten()
}

#[tauri::command]
async fn desktop_pick_file(
    app: AppHandle,
    title: Option<String>,
    extensions: Option<Vec<String>>,
) -> Option<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut builder = app.dialog().file();
    if let Some(t) = title {
        if !t.trim().is_empty() {
            builder = builder.set_title(t);
        }
    }
    if let Some(exts) = extensions {
        let refs: Vec<&str> = exts.iter().map(String::as_str).collect();
        if !refs.is_empty() {
            builder = builder.add_filter("Files", &refs);
        }
    }
    builder.pick_file(move |file| {
        let _ = tx.send(file.map(|p| p.to_string()));
    });
    tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .ok()
        .flatten()
}

#[tauri::command]
fn desktop_open_external(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = validate_external_url(&url)?;
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| format!("无法打开外部链接：{e}"))
}

#[tauri::command]
async fn desktop_check_update(app: AppHandle) -> Option<DesktopUpdateInfo> {
    let current = app.package_info().version.to_string();
    let current_tuple = parse_semver(&current)?;
    tauri::async_runtime::spawn_blocking(move || {
        let resp = ureq::get("https://api.github.com/repos/dean-create/Kausal/releases/latest")
            .set("Accept", "application/vnd.github+json")
            .set("User-Agent", &format!("Kausal/{current}"))
            .timeout(std::time::Duration::from_secs(5))
            .call()
            .ok()?;
        let release: GithubRelease = resp.into_json().ok()?;
        let latest_tuple = parse_semver(&release.tag_name)?;
        if latest_tuple > current_tuple && release.html_url.starts_with("https://github.com/") {
            Some(DesktopUpdateInfo {
                has_update: true,
                current_version: current,
                latest_version: release.tag_name.trim_start_matches(['v', 'V']).to_string(),
                release_url: release.html_url,
            })
        } else {
            None
        }
    })
    .await
    .ok()
    .flatten()
}

fn report_splash_error(window: &WebviewWindow, err: &str) {
    if let Ok(json_msg) = serde_json::to_string(err) {
        let _ = window.eval(&format!(
            "window.__kausalSplashError && window.__kausalSplashError({json_msg});"
        ));
    }
}

fn boot_gateway_and_navigate(app: AppHandle, sidecar: Arc<GatewaySidecar>) {
    std::thread::spawn(move || {
        let resource_dir = app.path().resource_dir().ok();
        let launch_result = sidecar.start(resource_dir.as_deref());

        if let Some(window) = app.get_webview_window("main") {
            match launch_result {
                Ok(url) => {
                    let _ = window.navigate(url);
                }
                Err(err) => report_splash_error(&window, &err),
            }
        }
    });
}

#[tauri::command]
fn desktop_retry_gateway(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let current = window
        .url()
        .map_err(|_| "无法校验当前窗口来源".to_string())?;
    if !is_splash_url(&current) {
        return Err("仅允许在启动页重试本地服务".into());
    }
    if state.sidecar.is_booting() {
        return Ok(());
    }
    boot_gateway_and_navigate(app, Arc::clone(&state.sidecar));
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let active_port = Arc::new(AtomicU16::new(0));
    let sidecar = Arc::new(GatewaySidecar::new(Arc::clone(&active_port)));
    let busy = Arc::new(BusyState::new());
    let sidecar_for_exit = Arc::clone(&sidecar);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .manage(AppState {
            sidecar: Arc::clone(&sidecar),
            busy: Arc::clone(&busy),
        })
        .invoke_handler(tauri::generate_handler![
            desktop_info,
            desktop_window_minimize,
            desktop_window_toggle_maximize,
            desktop_window_is_maximized,
            desktop_window_close,
            desktop_window_start_dragging,
            desktop_window_set_theme,
            desktop_set_busy,
            desktop_pick_directory,
            desktop_pick_file,
            desktop_open_external,
            desktop_check_update,
            desktop_retry_gateway,
        ])
        .setup(move |app| {
            let nav_port = Arc::clone(&active_port);
            let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Kausal")
                .inner_size(1280.0, 840.0)
                .min_inner_size(860.0, 600.0)
                .center()
                .resizable(true)
                .on_navigation(move |url| {
                    let allowed_port = nav_port.load(Ordering::SeqCst);
                    is_allowed_navigation_url(url, allowed_port)
                });

            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .decorations(true)
                    .hidden_title(true)
                    .title_bar_style(tauri::TitleBarStyle::Overlay);
            }

            #[cfg(target_os = "windows")]
            {
                // Frameless native window on Windows; our custom titlebar renders controls & drag area.
                builder = builder.decorations(false);
            }

            #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
            {
                builder = builder.decorations(true);
            }

            let window = builder.build()?;

            let win_clone = window.clone();
            let busy_clone = Arc::clone(&busy);
            let app_handle = app.handle().clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if busy_clone.force_close.load(Ordering::SeqCst) {
                        return;
                    }
                    if busy_clone.busy.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let reason = busy_clone
                            .reason
                            .lock()
                            .map(|g| g.clone())
                            .unwrap_or_default();
                        let message = if reason.is_empty() {
                            "当前有正在进行的任务，关闭窗口将停止并退出 Kausal。确定退出吗？"
                                .to_string()
                        } else {
                            format!("{reason}，关闭窗口将停止并退出 Kausal。确定退出吗？")
                        };
                        let busy_confirm = Arc::clone(&busy_clone);
                        let win_confirm = win_clone.clone();
                        app_handle
                            .dialog()
                            .message(message)
                            .title("退出 Kausal")
                            .kind(MessageDialogKind::Warning)
                            .buttons(MessageDialogButtons::OkCancelCustom(
                                "仍然退出".into(),
                                "留在 Kausal".into(),
                            ))
                            .show(move |confirmed| {
                                if confirmed {
                                    busy_confirm.force_close.store(true, Ordering::SeqCst);
                                    let _ = win_confirm.close();
                                }
                            });
                    }
                }
            });

            boot_gateway_and_navigate(app.handle().clone(), Arc::clone(&sidecar));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build Kausal desktop application");

    app.run(move |_app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            sidecar_for_exit.stop();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{is_allowed_navigation_url, parse_semver, validate_external_url};
    use tauri::Url;

    #[test]
    fn parses_semver_tags() {
        assert_eq!(parse_semver("v0.2.19"), Some((0, 2, 19)));
        assert_eq!(parse_semver("0.2.18"), Some((0, 2, 18)));
        assert_eq!(parse_semver("v1.0.0-beta.1"), Some((1, 0, 0)));
        assert!(parse_semver("v0.2.19") > parse_semver("0.2.18"));
    }

    #[test]
    fn locks_navigation_to_splash_and_active_gateway_only() {
        let splash_mac = Url::parse("tauri://localhost/index.html").unwrap();
        let splash_win = Url::parse("http://tauri.localhost/index.html").unwrap();
        let gw_ok = Url::parse("http://127.0.0.1:41234/?token=secret").unwrap();
        let gw_wrong_port = Url::parse("http://127.0.0.1:9999/").unwrap();
        let evil = Url::parse("https://evil.example/").unwrap();
        let userinfo = Url::parse("http://127.0.0.1:41234@evil.example/").unwrap();

        assert!(is_allowed_navigation_url(&splash_mac, 0));
        assert!(is_allowed_navigation_url(&splash_win, 0));
        assert!(!is_allowed_navigation_url(&gw_ok, 0));
        assert!(is_allowed_navigation_url(&gw_ok, 41234));
        assert!(!is_allowed_navigation_url(&gw_wrong_port, 41234));
        assert!(!is_allowed_navigation_url(&evil, 41234));
        assert!(!is_allowed_navigation_url(&userinfo, 41234));
    }

    #[test]
    fn validates_external_urls() {
        assert!(validate_external_url("https://github.com/dean-create/Kausal").is_ok());
        assert!(validate_external_url("http://example.com").is_ok());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("https://").is_err());
    }
}
