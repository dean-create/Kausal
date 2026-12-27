mod menu;
mod notify;
mod sidecar;
mod updater;

use serde::Serialize;
use serde_json::json;
use sidecar::GatewaySidecar;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    AppHandle, DragDropEvent, Manager, RunEvent, State, Theme, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use updater::{DesktopUpdateCheckResponse, DesktopUpdateInstallResult};

const MAX_DROPPED_PATHS: usize = 50;
const MAX_IMAGE_BYTES: u64 = 8 * 1024 * 1024;
const VALID_CANVAS_TABS: &[&str] = &[
    "data",
    "results",
    "delivery",
    "decisions",
    "files",
    "state",
    "verification",
    "branches",
    "methods",
];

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct DesktopPathEntry {
    path: String,
    kind: &'static str,
}

#[derive(Debug, Clone, Serialize)]
struct DesktopImagePayload {
    name: String,
    mime: &'static str,
    base64: String,
}

struct AppState {
    sidecar: Arc<GatewaySidecar>,
    busy: Arc<BusyState>,
    active_port: Arc<AtomicU16>,
    frontend_ready: Arc<AtomicBool>,
    pending_open_paths: Arc<Mutex<Vec<DesktopPathEntry>>>,
    zoom_level: Arc<Mutex<f64>>,
}

#[derive(Serialize)]
struct DesktopInfo {
    platform: &'static str,
    version: String,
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

fn is_splash_url(url: &Url) -> bool {
    if url.scheme() == "tauri" {
        return true;
    }
    if matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost") {
        return true;
    }
    url.as_str() == "about:blank"
}

fn is_active_gateway_url(url: &Url, active_port: u16) -> bool {
    active_port > 0
        && url.scheme() == "http"
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(active_port)
}

fn is_allowed_navigation_url(url: &Url, active_port: u16) -> bool {
    is_splash_url(url) || is_active_gateway_url(url, active_port)
}

fn validate_external_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|_| "外部链接格式无效".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("仅允许打开 http/https 外部链接".into());
    }
    Ok(parsed)
}

fn is_safe_id_param(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 80
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn build_canvas_window_url(
    active_port: u16,
    workspace_id: Option<&str>,
    thread_id: Option<&str>,
    tab: Option<&str>,
    matrix_open: bool,
) -> Result<Url, String> {
    if active_port == 0 {
        return Err("本地服务尚未就绪".into());
    }
    let mut url = Url::parse(&format!("http://127.0.0.1:{active_port}/"))
        .map_err(|_| "无法构造画布窗口地址".to_string())?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("ks-canvas", "1");
        if let Some(ws) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
            if !is_safe_id_param(ws) {
                return Err("工作区参数无效".into());
            }
            q.append_pair("ws", ws);
        }
        if let Some(tid) = thread_id.map(str::trim).filter(|s| !s.is_empty()) {
            if !is_safe_id_param(tid) {
                return Err("研究线程参数无效".into());
            }
            q.append_pair("thread", tid);
        }
        if let Some(t) = tab.map(str::trim).filter(|s| VALID_CANVAS_TABS.contains(s)) {
            q.append_pair("tab", t);
        }
        if matrix_open {
            q.append_pair("matrix", "1");
        }
    }
    Ok(url)
}

fn resolve_cli_paths(args: &[String], cwd: &str) -> Vec<PathBuf> {
    let base = if cwd.trim().is_empty() {
        None
    } else {
        Some(Path::new(cwd))
    };
    args.iter()
        .skip(1)
        .filter_map(|raw| {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.starts_with('-') {
                return None;
            }
            let p = PathBuf::from(trimmed);
            if p.is_absolute() {
                Some(p)
            } else {
                base.map(|b| b.join(&p)).or(Some(p))
            }
        })
        .collect()
}

fn classify_fs_paths(paths: &[PathBuf]) -> Vec<DesktopPathEntry> {
    let mut out = Vec::new();
    for p in paths {
        if out.len() >= MAX_DROPPED_PATHS {
            break;
        }
        let Some(s) = p.to_str() else { continue };
        let trimmed = s.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }
        let path_ref = Path::new(trimmed);
        let Ok(meta) = std::fs::metadata(path_ref) else {
            continue;
        };
        let kind = if meta.is_dir() {
            "dir"
        } else if meta.is_file() {
            "file"
        } else {
            continue;
        };
        if !out.iter().any(|e: &DesktopPathEntry| e.path == trimmed) {
            out.push(DesktopPathEntry {
                path: trimmed.to_string(),
                kind,
            });
        }
    }
    out
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn read_safe_local_image(raw_path: &str) -> Result<DesktopImagePayload, String> {
    let trimmed = raw_path.trim();
    let p = Path::new(trimmed);
    if trimmed.is_empty() || !p.is_absolute() {
        return Err("图片路径无效".into());
    }
    let meta = std::fs::symlink_metadata(p).map_err(|_| "无法读取图片文件".to_string())?;
    if meta.file_type().is_symlink() {
        return Err("不允许读取符号链接图片".into());
    }
    if !meta.is_file() {
        return Err("目标不是普通图片文件".into());
    }
    if meta.len() == 0 {
        return Err("图片为空文件".into());
    }
    if meta.len() > MAX_IMAGE_BYTES {
        return Err("图片超过 8 MB 上限".into());
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return Err("仅支持 PNG、JPG、WebP 或 GIF 图片".into()),
    };
    let bytes = std::fs::read(p).map_err(|_| "读取图片内容失败".to_string())?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("图片超过 8 MB 上限".into());
    }
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("image.png")
        .to_string();
    Ok(DesktopImagePayload {
        name,
        mime,
        base64: encode_base64(&bytes),
    })
}

fn emit_desktop_event_if_ready(
    window: &WebviewWindow,
    active_port: u16,
    payload: &serde_json::Value,
) -> bool {
    let Ok(current) = window.url() else {
        return false;
    };
    if !is_active_gateway_url(&current, active_port) {
        return false;
    }
    let Ok(serialized) = serde_json::to_string(payload) else {
        return false;
    };
    let script = format!("window.__kausalDesktopEvent && window.__kausalDesktopEvent({serialized});");
    window.eval(&script).is_ok()
}

fn queue_or_dispatch_open_paths(
    app: &AppHandle,
    active_port: &Arc<AtomicU16>,
    frontend_ready: &Arc<AtomicBool>,
    pending: &Arc<Mutex<Vec<DesktopPathEntry>>>,
    entries: Vec<DesktopPathEntry>,
) {
    if entries.is_empty() {
        return;
    }
    let port = active_port.load(Ordering::SeqCst);
    if frontend_ready.load(Ordering::SeqCst) {
        if let Some(main_win) = app.get_webview_window("main") {
            let _ = main_win.unminimize();
            let _ = main_win.show();
            let _ = main_win.set_focus();
            let payload = json!({ "kind": "open-paths", "entries": entries });
            if emit_desktop_event_if_ready(&main_win, port, &payload) {
                return;
            }
        }
    }
    if let Ok(mut guard) = pending.lock() {
        for entry in entries {
            if guard.len() >= MAX_DROPPED_PATHS {
                break;
            }
            if !guard.iter().any(|e| e.path == entry.path) {
                guard.push(entry);
            }
        }
    }
}

fn apply_zoom_action(
    app: &AppHandle,
    zoom_level: &Arc<Mutex<f64>>,
    action: &str,
) -> Result<f64, String> {
    let next = {
        let mut guard = zoom_level
            .lock()
            .map_err(|_| "缩放状态锁异常".to_string())?;
        let computed = menu::next_zoom_level(*guard, action);
        *guard = computed;
        computed
    };
    for label in ["main", "canvas"] {
        if let Some(win) = app.get_webview_window(label) {
            let _ = win.set_zoom(next);
        }
    }
    Ok(next)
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
fn desktop_focus_window(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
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
fn desktop_read_image_bytes(path: String) -> Result<DesktopImagePayload, String> {
    read_safe_local_image(&path)
}

#[tauri::command]
fn desktop_has_pending_open_paths(state: State<'_, AppState>) -> bool {
    state
        .pending_open_paths
        .lock()
        .map(|g| !g.is_empty())
        .unwrap_or(false)
}

#[tauri::command]
fn desktop_take_pending_open_paths(state: State<'_, AppState>) -> Vec<DesktopPathEntry> {
    // 前端仅在 App booted 且非演示模式时调用此命令；同时置位 frontend_ready 结束冷启动排队窗口。
    state.frontend_ready.store(true, Ordering::SeqCst);
    state
        .pending_open_paths
        .lock()
        .map(|mut guard| std::mem::take(&mut *guard))
        .unwrap_or_default()
}

#[tauri::command]
fn desktop_request_notify_permission() -> &'static str {
    "granted"
}

#[tauri::command]
fn desktop_notify(
    app: AppHandle,
    title: String,
    body: String,
    workspace_id: Option<String>,
    thread_id: Option<String>,
) -> bool {
    let _ = (&workspace_id, &thread_id);
    // 遍历所有已打开窗口（主窗 + 独立画布窗）：只要任一窗口处于前台聚焦即抑制系统通知，杜绝双屏误弹。
    let any_focused = app
        .webview_windows()
        .values()
        .any(|w| w.is_focused().unwrap_or(false) && !w.is_minimized().unwrap_or(false));
    if any_focused {
        return false;
    }
    std::thread::spawn(move || {
        let _ = notify::send_os_notification(&title, &body);
    });
    true
}

#[tauri::command]
fn desktop_open_canvas_window(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace_id: Option<String>,
    thread_id: Option<String>,
    tab: Option<String>,
    matrix_open: Option<bool>,
) -> Result<bool, String> {
    if let Some(existing) = app.get_webview_window("canvas") {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(true);
    }

    let port = state.active_port.load(Ordering::SeqCst);
    let url = build_canvas_window_url(
        port,
        workspace_id.as_deref(),
        thread_id.as_deref(),
        tab.as_deref(),
        matrix_open.unwrap_or(false),
    )?;
    let nav_port = Arc::clone(&state.active_port);
    let mut builder = WebviewWindowBuilder::new(&app, "canvas", WebviewUrl::External(url))
        .title("Kausal · 研究画布")
        .inner_size(780.0, 840.0)
        .min_inner_size(460.0, 520.0)
        .resizable(true)
        .on_navigation(move |u| {
            let allowed_port = nav_port.load(Ordering::SeqCst);
            is_allowed_navigation_url(u, allowed_port)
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
        builder = builder.decorations(false);
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        builder = builder.decorations(true);
    }

    let win = builder
        .build()
        .map_err(|e| format!("无法打开独立画布窗口：{e}"))?;

    if let Ok(z) = state.zoom_level.lock() {
        if (*z - 1.0).abs() > f64::EPSILON {
            let _ = win.set_zoom(*z);
        }
    }

    let app_for_close = app.clone();
    let port_for_close = Arc::clone(&state.active_port);
    win.on_window_event(move |ev| {
        if matches!(ev, WindowEvent::Destroyed) {
            if let Some(main_win) = app_for_close.get_webview_window("main") {
                let p = port_for_close.load(Ordering::SeqCst);
                let _ = emit_desktop_event_if_ready(
                    &main_win,
                    p,
                    &json!({ "kind": "canvas-closed" }),
                );
            }
        }
    });

    Ok(true)
}

#[tauri::command]
fn desktop_close_canvas_window(app: AppHandle) {
    if let Some(win) = app.get_webview_window("canvas") {
        let _ = win.close();
    }
}

#[tauri::command]
fn desktop_is_canvas_window_open(app: AppHandle) -> bool {
    app.get_webview_window("canvas").is_some()
}

#[tauri::command]
fn desktop_set_zoom(
    app: AppHandle,
    state: State<'_, AppState>,
    action: String,
) -> Result<f64, String> {
    apply_zoom_action(&app, &state.zoom_level, &action)
}

#[tauri::command]
async fn desktop_check_update(app: AppHandle) -> DesktopUpdateCheckResponse {
    let current = app.package_info().version.to_string();
    tauri::async_runtime::spawn_blocking(move || updater::check_for_update_blocking(&current))
        .await
        .unwrap_or(DesktopUpdateCheckResponse {
            status: "error",
            update: None,
            error: Some("检查更新任务中断".into()),
        })
}

#[tauri::command]
async fn desktop_install_update() -> DesktopUpdateInstallResult {
    tauri::async_runtime::spawn_blocking(updater::install_update_blocking)
        .await
        .unwrap_or(DesktopUpdateInstallResult {
            ok: false,
            mode: "external",
            error: Some("检查更新任务中断".into()),
        })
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
    let frontend_ready = Arc::new(AtomicBool::new(false));
    let startup_paths: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    let pending_open_paths = Arc::new(Mutex::new(classify_fs_paths(&startup_paths)));
    let zoom_level = Arc::new(Mutex::new(1.0_f64));

    let sidecar_for_exit = Arc::clone(&sidecar);
    let busy_for_run = Arc::clone(&busy);
    let port_for_single = Arc::clone(&active_port);
    let ready_for_single = Arc::clone(&frontend_ready);
    let pending_for_single = Arc::clone(&pending_open_paths);
    let port_for_run = Arc::clone(&active_port);
    let ready_for_run = Arc::clone(&frontend_ready);
    let pending_for_run = Arc::clone(&pending_open_paths);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(move |app, args, cwd| {
            let paths = resolve_cli_paths(&args, &cwd);
            let entries = classify_fs_paths(&paths);
            if !entries.is_empty() {
                queue_or_dispatch_open_paths(
                    app,
                    &port_for_single,
                    &ready_for_single,
                    &pending_for_single,
                    entries,
                );
            } else if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        )
        .manage(AppState {
            sidecar: Arc::clone(&sidecar),
            busy: Arc::clone(&busy),
            active_port: Arc::clone(&active_port),
            frontend_ready: Arc::clone(&frontend_ready),
            pending_open_paths: Arc::clone(&pending_open_paths),
            zoom_level: Arc::clone(&zoom_level),
        })
        .invoke_handler(tauri::generate_handler![
            desktop_info,
            desktop_window_minimize,
            desktop_window_toggle_maximize,
            desktop_window_is_maximized,
            desktop_window_close,
            desktop_focus_window,
            desktop_window_start_dragging,
            desktop_window_set_theme,
            desktop_set_busy,
            desktop_pick_directory,
            desktop_pick_file,
            desktop_open_external,
            desktop_read_image_bytes,
            desktop_has_pending_open_paths,
            desktop_take_pending_open_paths,
            desktop_request_notify_permission,
            desktop_notify,
            desktop_open_canvas_window,
            desktop_close_canvas_window,
            desktop_is_canvas_window_open,
            desktop_set_zoom,
            desktop_check_update,
            desktop_install_update,
            desktop_retry_gateway,
        ])
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            {
                let native_menu = menu::build_macos_menu(app.handle())?;
                app.set_menu(native_menu)?;
                let menu_port = Arc::clone(&active_port);
                let menu_zoom = Arc::clone(&zoom_level);
                app.on_menu_event(move |handle, event| {
                    let id = event.id().as_ref();
                    if id == "quit-app" {
                        if let Some(main_win) = handle.get_webview_window("main") {
                            let _ = main_win.close();
                        } else {
                            handle.exit(0);
                        }
                        return;
                    }
                    if let Some(zoom_action) = menu::menu_id_to_zoom_action(id) {
                        let _ = apply_zoom_action(handle, &menu_zoom, zoom_action);
                        return;
                    }
                    if let Some(action) = menu::menu_id_to_frontend_action(id) {
                        if let Some(main_win) = handle.get_webview_window("main") {
                            let _ = main_win.unminimize();
                            let _ = main_win.show();
                            let _ = main_win.set_focus();
                            let p = menu_port.load(Ordering::SeqCst);
                            let _ = emit_desktop_event_if_ready(
                                &main_win,
                                p,
                                &json!({ "kind": "menu-action", "action": action }),
                            );
                        }
                    }
                });
            }

            let nav_port = Arc::clone(&active_port);
            let nav_ready = Arc::clone(&frontend_ready);
            let mut builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("Kausal")
                    .inner_size(1280.0, 840.0)
                    .min_inner_size(860.0, 600.0)
                    .center()
                    .resizable(true)
                    .on_navigation(move |url| {
                        let allowed_port = nav_port.load(Ordering::SeqCst);
                        let ok = is_allowed_navigation_url(url, allowed_port);
                        if ok && should_reset_frontend_ready(url, allowed_port) {
                            // 仅在真正顶层切页/刷新时复位前端就绪位，避免点击 /api/* 下载附件后永久卡死打开方式派发。
                            nav_ready.store(false, Ordering::SeqCst);
                        }
                        ok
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
            let port_for_events = Arc::clone(&active_port);
            let app_handle = app.handle().clone();
            window.on_window_event(move |event| match event {
                WindowEvent::DragDrop(drop_ev) => {
                    let p = port_for_events.load(Ordering::SeqCst);
                    match drop_ev {
                        DragDropEvent::Enter { paths, .. } => {
                            let entries = classify_fs_paths(paths);
                            let _ = emit_desktop_event_if_ready(
                                &win_clone,
                                p,
                                &json!({ "kind": "drag-enter", "entries": entries }),
                            );
                        }
                        DragDropEvent::Leave => {
                            let _ = emit_desktop_event_if_ready(
                                &win_clone,
                                p,
                                &json!({ "kind": "drag-leave" }),
                            );
                        }
                        DragDropEvent::Drop { paths, .. } => {
                            let entries = classify_fs_paths(paths);
                            let _ = emit_desktop_event_if_ready(
                                &win_clone,
                                p,
                                &json!({ "kind": "drop", "entries": entries }),
                            );
                        }
                        _ => {}
                    }
                }
                WindowEvent::CloseRequested { api, .. } => {
                    if busy_clone.force_close.load(Ordering::SeqCst) {
                        if let Some(canvas) = app_handle.get_webview_window("canvas") {
                            let _ = canvas.close();
                        }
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
                        let app_confirm = app_handle.clone();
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
                                    if let Some(canvas) = app_confirm.get_webview_window("canvas") {
                                        let _ = canvas.close();
                                    }
                                    let _ = win_confirm.close();
                                }
                            });
                    } else if let Some(canvas) = app_handle.get_webview_window("canvas") {
                        let _ = canvas.close();
                    }
                }
                WindowEvent::Destroyed => {
                    if let Some(canvas) = app_handle.get_webview_window("canvas") {
                        let _ = canvas.close();
                    }
                }
                _ => {}
            });

            boot_gateway_and_navigate(app.handle().clone(), Arc::clone(&sidecar));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build Kausal desktop application");

    app.run(move |app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            let paths: Vec<PathBuf> = urls
                .into_iter()
                .filter_map(|u| u.to_file_path().ok())
                .collect();
            let entries = classify_fs_paths(&paths);
            queue_or_dispatch_open_paths(
                app_handle,
                &port_for_run,
                &ready_for_run,
                &pending_for_run,
                entries,
            );
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            if !has_visible_windows {
                if let Some(main_win) = app_handle.get_webview_window("main") {
                    let _ = main_win.unminimize();
                    let _ = main_win.show();
                    let _ = main_win.set_focus();
                }
            }
        }
        RunEvent::ExitRequested { api, .. } => {
            if busy_for_run.busy.load(Ordering::SeqCst)
                && !busy_for_run.force_close.load(Ordering::SeqCst)
            {
                api.prevent_exit();
                if let Some(main_win) = app_handle.get_webview_window("main") {
                    let _ = main_win.unminimize();
                    let _ = main_win.show();
                    let _ = main_win.set_focus();
                    let _ = main_win.close();
                }
            }
        }
        RunEvent::Exit => {
            let _ = (&port_for_run, &ready_for_run, &pending_for_run);
            sidecar_for_exit.stop();
        }
        _ => {}
    });
}

fn should_reset_frontend_ready(url: &Url, active_port: u16) -> bool {
    if is_splash_url(url) {
        return true;
    }
    if !is_allowed_navigation_url(url, active_port) {
        return false;
    }
    !url.path().starts_with("/api/")
}

#[cfg(test)]
mod tests {
    use super::{
        build_canvas_window_url, classify_fs_paths, encode_base64, is_allowed_navigation_url,
        read_safe_local_image, resolve_cli_paths, should_reset_frontend_ready,
        validate_external_url, DesktopPathEntry,
    };
    use std::path::PathBuf;
    use tauri::Url;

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

    #[test]
    fn builds_validated_detached_canvas_url() {
        let url = build_canvas_window_url(
            3090,
            Some("11111111-1111-4111-8111-111111111111"),
            Some("thr_abc-123"),
            Some("results"),
            true,
        )
        .expect("valid params should build canvas URL");
        assert_eq!(
            url.as_str(),
            "http://127.0.0.1:3090/?ks-canvas=1&ws=11111111-1111-4111-8111-111111111111&thread=thr_abc-123&tab=results&matrix=1"
        );
        assert!(build_canvas_window_url(0, None, None, None, false).is_err());
        assert!(build_canvas_window_url(3090, Some("../bad"), None, None, false).is_err());
        let fallback_tab = build_canvas_window_url(3090, None, None, Some("evil"), false).unwrap();
        assert_eq!(fallback_tab.as_str(), "http://127.0.0.1:3090/?ks-canvas=1");
    }

    #[test]
    fn classifies_existing_files_and_dirs_and_resolves_relative_cli_args() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let cargo_toml = manifest_dir.join("Cargo.toml");
        let resolved = resolve_cli_paths(
            &[
                "kausal".into(),
                "--flag".into(),
                "Cargo.toml".into(),
            ],
            manifest_dir.to_str().unwrap(),
        );
        assert_eq!(resolved, vec![cargo_toml.clone()]);

        let entries = classify_fs_paths(&[
            PathBuf::from("-psn_0_12345"),
            manifest_dir.clone(),
            cargo_toml.clone(),
            cargo_toml.clone(),
            PathBuf::from("/definitely/nonexistent/path/kausal.dta"),
        ]);
        assert_eq!(
            entries,
            vec![
                DesktopPathEntry {
                    path: manifest_dir.to_string_lossy().to_string(),
                    kind: "dir",
                },
                DesktopPathEntry {
                    path: cargo_toml.to_string_lossy().to_string(),
                    kind: "file",
                },
            ]
        );
    }

    #[test]
    fn encodes_base64_and_rejects_non_image_or_relative_paths() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"Kausal"), "S2F1c2Fs");
        assert!(read_safe_local_image("relative.png").is_err());
        let cargo_toml = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        assert!(read_safe_local_image(cargo_toml.to_str().unwrap()).is_err());
    }

    #[test]
    fn keeps_frontend_ready_across_api_download_navigations() {
        let splash = Url::parse("tauri://localhost/index.html").unwrap();
        let spa_root = Url::parse("http://127.0.0.1:3090/").unwrap();
        let spa_start = Url::parse("http://127.0.0.1:3090/?ks-start=1").unwrap();
        let api_bundle = Url::parse("http://127.0.0.1:3090/api/workspaces/w1/deliveries/d1/bundle").unwrap();
        let api_file = Url::parse("http://127.0.0.1:3090/api/workspaces/w1/files/outputs/table.docx").unwrap();
        assert!(should_reset_frontend_ready(&splash, 3090));
        assert!(should_reset_frontend_ready(&spa_root, 3090));
        assert!(should_reset_frontend_ready(&spa_start, 3090));
        assert!(!should_reset_frontend_ready(&api_bundle, 3090));
        assert!(!should_reset_frontend_ready(&api_file, 3090));
    }
}
