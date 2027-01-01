mod menu;
mod notify;
mod quick_entry;
mod sidecar;
mod tray;
mod updater;
mod vibrancy;

use menu::ContextMenuItemInput;
use serde::Serialize;
use serde_json::json;
use sidecar::GatewaySidecar;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    AppHandle, DragDropEvent, Manager, RunEvent, State, Theme, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_global_shortcut::ShortcutState;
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

#[derive(Debug, Default, Clone)]
struct WindowActivity {
    busy: bool,
    reason: String,
    running_count: u32,
    waiting_count: u32,
}

pub(crate) struct BusyState {
    pub(crate) busy: AtomicBool,
    pub(crate) reason: Mutex<String>,
    window_activity: Mutex<HashMap<String, WindowActivity>>,
    pub(crate) force_close: AtomicBool,
    pub(crate) quitting: AtomicBool,
    pub(crate) close_to_tray: AtomicBool,
    pub(crate) confirm_dialog_open: AtomicBool,
}

impl BusyState {
    fn new() -> Self {
        Self {
            busy: AtomicBool::new(false),
            reason: Mutex::new(String::new()),
            window_activity: Mutex::new(HashMap::new()),
            force_close: AtomicBool::new(false),
            quitting: AtomicBool::new(false),
            close_to_tray: AtomicBool::new(true),
            confirm_dialog_open: AtomicBool::new(false),
        }
    }

    fn recompute_locked(&self, map: &HashMap<String, WindowActivity>) -> (u32, u32) {
        let mut any_busy = false;
        let mut first_reason = String::new();
        let mut total_running: u32 = 0;
        let mut total_waiting: u32 = 0;
        for act in map.values() {
            if act.busy {
                any_busy = true;
                if first_reason.is_empty() && !act.reason.is_empty() {
                    first_reason = act.reason.clone();
                }
            }
            total_running = total_running.saturating_add(act.running_count);
            total_waiting = total_waiting.saturating_add(act.waiting_count);
        }
        self.busy.store(any_busy, Ordering::SeqCst);
        if let Ok(mut guard) = self.reason.lock() {
            *guard = first_reason;
        }
        (total_running, total_waiting)
    }

    fn set_window_busy(&self, label: &str, busy: bool, reason: String) {
        if let Ok(mut map) = self.window_activity.lock() {
            let entry = map.entry(label.to_string()).or_default();
            entry.busy = busy;
            entry.reason = if busy { reason } else { String::new() };
            let _ = self.recompute_locked(&map);
        }
    }

    fn set_window_counts(&self, label: &str, running: u32, waiting: u32) -> (u32, u32) {
        if let Ok(mut map) = self.window_activity.lock() {
            let entry = map.entry(label.to_string()).or_default();
            entry.running_count = running;
            entry.waiting_count = waiting;
            return self.recompute_locked(&map);
        }
        (running, waiting)
    }

    fn remove_window(&self, label: &str) -> (u32, u32) {
        if let Ok(mut map) = self.window_activity.lock() {
            map.remove(label);
            return self.recompute_locked(&map);
        }
        (0, 0)
    }

    fn clear_all(&self) {
        if let Ok(mut map) = self.window_activity.lock() {
            map.clear();
            let _ = self.recompute_locked(&map);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExitDecision {
    Allow,
    KeepAliveInTray,
    PromptBusyConfirm,
}

/// 关闭主窗（点红叉 / ⌘W）时是否应隐入系统托盘而非退出应用。
fn should_hide_main_on_close(close_to_tray: bool, quitting: bool, force_close: bool) -> bool {
    close_to_tray && !quitting && !force_close
}

/// 统一判定 `RunEvent::ExitRequested` 时的退出策略。
fn evaluate_exit_request(
    close_to_tray: bool,
    busy: bool,
    quitting: bool,
    force_close: bool,
    has_explicit_code: bool,
) -> ExitDecision {
    if force_close {
        return ExitDecision::Allow;
    }
    if !has_explicit_code && close_to_tray && !quitting {
        return ExitDecision::KeepAliveInTray;
    }
    if busy {
        return ExitDecision::PromptBusyConfirm;
    }
    ExitDecision::Allow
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

struct BoolResetGuard(Arc<AtomicBool>);

impl Drop for BoolResetGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

struct AppState {
    sidecar: Arc<GatewaySidecar>,
    busy: Arc<BusyState>,
    active_port: Arc<AtomicU16>,
    frontend_ready: Arc<AtomicBool>,
    restarting: Arc<AtomicBool>,
    pending_open_paths: Arc<Mutex<Vec<DesktopPathEntry>>>,
    zoom_level: Arc<Mutex<f64>>,
    current_theme: Arc<Mutex<Option<Theme>>>,
    project_window_seq: Arc<AtomicU64>,
    tray: Arc<Mutex<Option<tray::TrayController>>>,
    quick_entry: Arc<quick_entry::QuickEntryState>,
    active_context_menu: Arc<Mutex<Option<tauri::menu::Menu<tauri::Wry>>>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopInfo {
    platform: &'static str,
    version: String,
    vibrancy: bool,
    window_label: String,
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

fn is_loopback_port_url(url: &Url, port: u16) -> bool {
    port > 0
        && url.scheme() == "http"
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(port)
}

fn is_active_gateway_url(url: &Url, active_port: u16) -> bool {
    is_loopback_port_url(url, active_port)
}

fn is_main_or_project_window_label(label: &str) -> bool {
    label == "main"
        || label
            .strip_prefix("project-")
            .is_some_and(|suffix| !suffix.is_empty() && is_safe_id_param(suffix))
}

fn is_engine_health_allowed_url(url: &Url, active_port: u16, last_known_port: u16) -> bool {
    is_splash_url(url)
        || is_loopback_port_url(url, active_port)
        || is_loopback_port_url(url, last_known_port)
}

fn can_restart_gateway_from_window(
    label: &str,
    url: &Url,
    active_port: u16,
    last_known_port: u16,
) -> Result<(), String> {
    if !is_main_or_project_window_label(label) {
        return Err("仅允许在主窗口或项目窗口重启研究引擎".into());
    }
    if !is_engine_health_allowed_url(url, active_port, last_known_port) {
        return Err("窗口来源校验失败，拒绝重启研究引擎".into());
    }
    Ok(())
}

pub(crate) fn is_allowed_navigation_url(url: &Url, active_port: u16) -> bool {
    is_splash_url(url) || is_active_gateway_url(url, active_port)
}

fn validate_external_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|_| "外部链接格式无效".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("仅允许打开 http/https 外部链接".into());
    }
    Ok(parsed)
}

pub(crate) fn is_safe_id_param(raw: &str) -> bool {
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
    owner_label: Option<&str>,
) -> Result<Url, String> {
    if active_port == 0 {
        return Err("研究引擎尚未就绪".into());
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
        if let Some(owner) = owner_label.map(str::trim).filter(|s| is_safe_id_param(s)) {
            q.append_pair("owner", owner);
        }
    }
    Ok(url)
}

fn build_project_window_url(
    active_port: u16,
    workspace_id: Option<&str>,
    thread_id: Option<&str>,
) -> Result<Url, String> {
    if active_port == 0 {
        return Err("研究引擎尚未就绪".into());
    }
    let mut url = Url::parse(&format!("http://127.0.0.1:{active_port}/"))
        .map_err(|_| "无法构造项目窗口地址".to_string())?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("ks-win", "project");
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

fn build_kausal_desktop_event_script(payload: &serde_json::Value) -> Option<String> {
    let serialized = serde_json::to_string(payload)
        .ok()?
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    Some(format!(
        "(function(d){{try{{if(typeof window.__kausalDesktopEvent===\"function\"){{window.__kausalDesktopEvent(d);}}else{{window.dispatchEvent(new CustomEvent(\"kausal-desktop\",{{detail:d}}));}}}}catch(_){{}}}})({serialized});"
    ))
}

fn rewrite_loopback_window_port(current: &tauri::Url, new_port: u16) -> Option<tauri::Url> {
    if new_port == 0 || current.scheme() != "http" || current.host_str() != Some("127.0.0.1") {
        return None;
    }
    if !current.username().is_empty() || current.password().is_some() {
        return None;
    }
    let mut updated = current.clone();
    updated.set_port(Some(new_port)).ok()?;
    Some(updated)
}

fn emit_crash_event_to_loopback_window(
    win: &WebviewWindow,
    last_port: u16,
    payload: &serde_json::Value,
) -> bool {
    let Ok(current) = win.url() else {
        return false;
    };
    if !is_loopback_port_url(&current, last_port) {
        return false;
    }
    let Some(script) = build_kausal_desktop_event_script(payload) else {
        return false;
    };
    win.eval(&script).is_ok()
}

fn broadcast_engine_event_to_research_windows(
    app: &AppHandle,
    allowed_port: u16,
    payload: &serde_json::Value,
) {
    if allowed_port == 0 {
        return;
    }
    for (label, win) in app.webview_windows() {
        if is_main_or_project_window_label(&label) {
            let _ = emit_crash_event_to_loopback_window(&win, allowed_port, payload);
        }
    }
}

fn clamp_window_logical_size(
    width: f64,
    height: f64,
    min_w: f64,
    min_h: f64,
    default_w: f64,
    default_h: f64,
    max_bounds: Option<(f64, f64)>,
) -> Option<(f64, f64, bool)> {
    let (cap_w, cap_h) = match max_bounds {
        Some((mw, mh)) if mw.is_finite() && mh.is_finite() && mw > 0.0 && mh > 0.0 => (mw, mh),
        _ => (f64::INFINITY, f64::INFINITY),
    };
    let eff_min_w = min_w.min(cap_w);
    let eff_min_h = min_h.min(cap_h);
    if width.is_finite() && height.is_finite() && width >= eff_min_w && height >= eff_min_h {
        return None;
    }
    let eff_def_w = default_w.min(cap_w).max(eff_min_w);
    let eff_def_h = default_h.min(cap_h).max(eff_min_h);
    let squashed_w = !width.is_finite() || width < eff_min_w * 0.85;
    let squashed_h = !height.is_finite() || height < eff_min_h * 0.85;
    let next_w = if squashed_w {
        eff_def_w
    } else {
        width.max(eff_min_w).min(cap_w)
    };
    let next_h = if squashed_h {
        eff_def_h
    } else {
        height.max(eff_min_h).min(cap_h)
    };
    Some((next_w, next_h, squashed_w || squashed_h))
}

fn enforce_window_min_size(
    win: &WebviewWindow,
    min_w: f64,
    min_h: f64,
    default_w: f64,
    default_h: f64,
) {
    if win.is_minimized().unwrap_or(false) || win.is_maximized().unwrap_or(false) {
        return;
    }
    let Ok(size) = win.inner_size() else { return };
    if size.width == 0 || size.height == 0 {
        return;
    }
    let scale = win.scale_factor().unwrap_or(1.0).max(0.5);
    let logical_w = f64::from(size.width) / scale;
    let logical_h = f64::from(size.height) / scale;
    let monitor = win.current_monitor().ok().flatten();
    let max_bounds = monitor.as_ref().map(|m| {
        let ms = m.scale_factor().max(0.5);
        let mon_w = f64::from(m.size().width) / ms;
        let mon_h = f64::from(m.size().height) / ms;
        ((mon_w - 24.0).max(min_w.min(mon_w)), (mon_h - 64.0).max(min_h.min(mon_h)))
    });
    if let Some((next_w, next_h, severely_squashed)) = clamp_window_logical_size(
        logical_w,
        logical_h,
        min_w,
        min_h,
        default_w,
        default_h,
        max_bounds,
    ) {
        let _ = win.set_size(tauri::LogicalSize::new(next_w, next_h));
        if severely_squashed || monitor.is_none() {
            let _ = win.center();
        }
    }
}

fn restore_and_focus_main(app: &AppHandle) -> Option<WebviewWindow> {
    let main_win = app.get_webview_window("main")?;
    let _ = main_win.unminimize();
    let _ = main_win.show();
    enforce_window_min_size(&main_win, 860.0, 600.0, 1280.0, 840.0);
    let _ = main_win.set_focus();
    Some(main_win)
}

fn close_all_secondary_windows(app: &AppHandle) {
    for (label, win) in app.webview_windows() {
        if label != "main" {
            let _ = win.destroy();
        }
    }
}

/// 统一显式退出入口（`⌘Q` / 菜单栏「退出 Kausal」/ 托盘「退出 Kausal」/ `desktop_quit_app()` / 关闭主窗非托盘模式）。
fn request_app_quit(app: &AppHandle, busy: &Arc<BusyState>) {
    if busy.force_close.load(Ordering::SeqCst) {
        return;
    }
    busy.quitting.store(true, Ordering::SeqCst);

    if busy.busy.load(Ordering::SeqCst) {
        let _ = restore_and_focus_main(app);
        if busy.confirm_dialog_open.swap(true, Ordering::SeqCst) {
            return;
        }
        let reason = busy
            .reason
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        let message = if reason.is_empty() {
            "当前有正在进行的任务，退出将停止后台研究与本地引擎。确定退出吗？".to_string()
        } else {
            format!("{reason}，退出将停止后台研究与本地引擎。确定退出吗？")
        };
        let busy_confirm = Arc::clone(busy);
        let app_confirm = app.clone();
        app.dialog()
            .message(message)
            .title("退出 Kausal")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "仍然退出".into(),
                "留在 Kausal".into(),
            ))
            .show(move |confirmed| {
                busy_confirm
                    .confirm_dialog_open
                    .store(false, Ordering::SeqCst);
                if confirmed {
                    busy_confirm.force_close.store(true, Ordering::SeqCst);
                    close_all_secondary_windows(&app_confirm);
                    app_confirm.exit(0);
                } else {
                    busy_confirm.quitting.store(false, Ordering::SeqCst);
                }
            });
        return;
    }

    busy.force_close.store(true, Ordering::SeqCst);
    close_all_secondary_windows(app);
    app.exit(0);
}

fn dispatch_menu_action(app: &AppHandle, active_port: u16, action: &str, force_main: bool) {
    let payload = json!({ "kind": "menu-action", "action": action });
    if !force_main {
        if let Some(focused) = app.webview_windows().values().find(|w| {
            let lbl = w.label();
            lbl != "canvas"
                && lbl != quick_entry::QUICK_ENTRY_LABEL
                && w.is_focused().unwrap_or(false)
        }) {
            if emit_desktop_event_if_ready(focused, active_port, &payload) {
                return;
            }
        }
    }
    if let Some(main_win) = restore_and_focus_main(app) {
        let _ = emit_desktop_event_if_ready(&main_win, active_port, &payload);
    }
}

fn dispatch_context_menu_action(
    app: &AppHandle,
    active_port: u16,
    request_id: &str,
    item_id: &str,
) {
    let payload = json!({
        "kind": "context-menu-action",
        "requestId": request_id,
        "itemId": item_id,
    });
    for win in app.webview_windows().values() {
        let _ = emit_desktop_event_if_ready(win, active_port, &payload);
    }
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
        if let Some(main_win) = restore_and_focus_main(app) {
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
    for (label, win) in app.webview_windows() {
        if label != quick_entry::QUICK_ENTRY_LABEL {
            let _ = win.set_zoom(next);
        }
    }
    Ok(next)
}

fn open_project_window_inner(
    app: &AppHandle,
    workspace_id: Option<&str>,
    thread_id: Option<&str>,
) -> Result<String, String> {
    let state = app.state::<AppState>();
    let port = state.active_port.load(Ordering::SeqCst);
    let url = build_project_window_url(port, workspace_id, thread_id)?;
    let seq = state.project_window_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let label = format!("project-{seq}");
    let current_theme = state.current_theme.lock().ok().and_then(|g| *g);
    let nav_port = Arc::clone(&state.active_port);

    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .title("Kausal")
        .inner_size(1200.0, 800.0)
        .min_inner_size(860.0, 600.0)
        .resizable(true)
        .on_navigation(move |u| {
            let allowed_port = nav_port.load(Ordering::SeqCst);
            is_allowed_navigation_url(u, allowed_port)
        });

    let builder = vibrancy::configure_window_chrome(builder, current_theme);
    let win = builder
        .build()
        .map_err(|e| format!("无法打开新项目窗口：{e}"))?;

    vibrancy::apply_theme_to_window(&win, current_theme);
    if let Ok(z) = state.zoom_level.lock() {
        if (*z - 1.0).abs() > f64::EPSILON {
            let _ = win.set_zoom(*z);
        }
    }

    let win_clone = win.clone();
    let port_for_events = Arc::clone(&state.active_port);
    let busy_for_events = Arc::clone(&state.busy);
    let tray_for_events = Arc::clone(&state.tray);
    let app_for_events = app.clone();
    let label_for_events = label.clone();
    win.on_window_event(move |ev| match ev {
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
        WindowEvent::Destroyed => {
            let (total_running, total_waiting) = busy_for_events.remove_window(&label_for_events);
            let ctrl = tray_for_events.lock().ok().and_then(|g| g.clone());
            if let Some(ctrl) = ctrl {
                ctrl.update_status(&app_for_events, total_running, total_waiting);
            }
        }
        _ => {}
    });

    Ok(label)
}

#[tauri::command]
fn desktop_info(window: WebviewWindow, app: AppHandle) -> DesktopInfo {
    DesktopInfo {
        platform: current_platform(),
        version: app.package_info().version.to_string(),
        vibrancy: vibrancy::is_vibrancy_supported(),
        window_label: window.label().to_string(),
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
    let _ = restore_and_focus_main(&app);
}

#[tauri::command]
fn desktop_window_start_dragging(window: WebviewWindow) {
    let _ = window.start_dragging();
}

#[tauri::command]
fn desktop_window_set_theme(app: AppHandle, state: State<'_, AppState>, theme: Option<String>) {
    let parsed = vibrancy::parse_theme(theme.as_deref());
    if let Ok(mut guard) = state.current_theme.lock() {
        *guard = parsed;
    }
    vibrancy::sync_theme_to_all_windows(&app, parsed);
}

#[tauri::command]
fn desktop_set_busy(
    window: WebviewWindow,
    state: State<'_, AppState>,
    busy: bool,
    reason: Option<String>,
) {
    state
        .busy
        .set_window_busy(window.label(), busy, reason.unwrap_or_default());
}

#[tauri::command]
fn desktop_set_tray_behavior(state: State<'_, AppState>, close_to_tray: bool) {
    state
        .busy
        .close_to_tray
        .store(close_to_tray, Ordering::SeqCst);
}

#[tauri::command]
fn desktop_update_tray_status(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    running_count: u32,
    waiting_count: u32,
) {
    let (total_running, total_waiting) =
        state
            .busy
            .set_window_counts(window.label(), running_count, waiting_count);
    let ctrl = state.tray.lock().ok().and_then(|g| g.clone());
    if let Some(ctrl) = ctrl {
        ctrl.update_status(&app, total_running, total_waiting);
    }
}

#[tauri::command]
fn desktop_quit_app(app: AppHandle, state: State<'_, AppState>) {
    request_app_quit(&app, &state.busy);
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
    // 遍历所有已打开窗口（主窗 + 项目窗 + 独立画布窗）：只要任一窗口处于前台聚焦即抑制系统通知，杜绝双屏误弹。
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
async fn desktop_open_canvas_window(
    window: WebviewWindow,
    app: AppHandle,
    workspace_id: Option<String>,
    thread_id: Option<String>,
    tab: Option<String>,
    matrix_open: Option<bool>,
) -> Result<bool, String> {
    let owner_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(existing) = app.get_webview_window("canvas") {
            let _ = existing.unminimize();
            let _ = existing.show();
            enforce_window_min_size(&existing, 460.0, 520.0, 780.0, 840.0);
            let _ = existing.set_focus();
            return Ok(true);
        }

        let state = app.state::<AppState>();
        let port = state.active_port.load(Ordering::SeqCst);
        let url = build_canvas_window_url(
            port,
            workspace_id.as_deref(),
            thread_id.as_deref(),
            tab.as_deref(),
            matrix_open.unwrap_or(false),
            Some(owner_label.as_str()),
        )?;
        let current_theme = state.current_theme.lock().ok().and_then(|g| *g);
        let nav_port = Arc::clone(&state.active_port);
        let builder = WebviewWindowBuilder::new(&app, "canvas", WebviewUrl::External(url))
            .title("Kausal · 研究画布")
            .inner_size(780.0, 840.0)
            .min_inner_size(460.0, 520.0)
            .resizable(true)
            .on_navigation(move |u| {
                let allowed_port = nav_port.load(Ordering::SeqCst);
                is_allowed_navigation_url(u, allowed_port)
            });

        let builder = vibrancy::configure_window_chrome(builder, current_theme);
        let win = builder
            .build()
            .map_err(|e| format!("无法打开独立画布窗口：{e}"))?;

        enforce_window_min_size(&win, 460.0, 520.0, 780.0, 840.0);
        vibrancy::apply_theme_to_window(&win, current_theme);
        if let Ok(z) = state.zoom_level.lock() {
            if (*z - 1.0).abs() > f64::EPSILON {
                let _ = win.set_zoom(*z);
            }
        }

        let app_for_close = app.clone();
        let port_for_close = Arc::clone(&state.active_port);
        let target_owner = owner_label.clone();
        win.on_window_event(move |ev| {
            if matches!(ev, WindowEvent::Destroyed) {
                let p = port_for_close.load(Ordering::SeqCst);
                let owner_win = app_for_close
                    .get_webview_window(&target_owner)
                    .or_else(|| app_for_close.get_webview_window("main"));
                if let Some(target_win) = owner_win {
                    let _ = emit_desktop_event_if_ready(
                        &target_win,
                        p,
                        &json!({ "kind": "canvas-closed" }),
                    );
                }
            }
        });

        Ok(true)
    })
    .await
    .map_err(|_| "打开独立画布窗口任务中断".to_string())?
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
async fn desktop_open_project_window(
    app: AppHandle,
    workspace_id: Option<String>,
    thread_id: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        open_project_window_inner(&app, workspace_id.as_deref(), thread_id.as_deref())
    })
    .await
    .map_err(|_| "打开项目窗口任务中断".to_string())?
}

#[tauri::command]
async fn desktop_toggle_quick_entry(app: AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let current_theme = state.current_theme.lock().ok().and_then(|g| *g);
        quick_entry::toggle_quick_entry_window(&app, &state.active_port, &state.busy, current_theme)
    })
    .await
    .map_err(|_| "切换快速提问窗口任务中断".to_string())?
}

#[tauri::command]
fn desktop_hide_quick_entry(app: AppHandle) {
    quick_entry::hide_quick_entry_window(&app);
}

#[tauri::command]
async fn desktop_set_quick_entry_shortcut(
    app: AppHandle,
    enabled: bool,
    shortcut: Option<String>,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state
            .quick_entry
            .set_shortcut(&app, &state.tray, enabled, shortcut, true)
    })
    .await
    .map_err(|_| "设置全局快捷键任务中断".to_string())?
}

#[tauri::command]
fn desktop_submit_quick_entry(
    app: AppHandle,
    state: State<'_, AppState>,
    prompt: String,
    workspace_id: Option<String>,
) -> Result<(), String> {
    let (clean_prompt, clean_ws) =
        quick_entry::validate_submission(&prompt, workspace_id.as_deref())?;

    let Some(main_win) = restore_and_focus_main(&app) else {
        return Err("主窗口尚未就绪".into());
    };
    let port = state.active_port.load(Ordering::SeqCst);
    let mut payload = json!({
        "kind": "quick-entry-submit",
        "prompt": clean_prompt,
    });
    if let Some(ws) = clean_ws {
        payload["workspaceId"] = json!(ws);
    }
    if !emit_desktop_event_if_ready(&main_win, port, &payload) {
        return Err("主窗口尚未就绪".into());
    }
    quick_entry::hide_quick_entry_window(&app);
    Ok(())
}

#[tauri::command]
async fn desktop_show_context_menu(
    window: WebviewWindow,
    app: AppHandle,
    request_id: String,
    items: Vec<ContextMenuItemInput>,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let built = menu::build_context_menu(&app, &request_id, &items)?;
        let state = app.state::<AppState>();
        if let Ok(mut guard) = state.active_context_menu.lock() {
            *guard = Some(built.clone());
        }
        window
            .popup_menu(&built)
            .map_err(|e| format!("无法弹出系统右键菜单：{e}"))?;
        Ok(true)
    })
    .await
    .map_err(|_| "弹出系统右键菜单任务中断".to_string())?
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
        return Err("仅允许在启动页重试研究引擎".into());
    }
    if state.sidecar.is_booting() || state.restarting.load(Ordering::SeqCst) {
        return Ok(());
    }
    boot_gateway_and_navigate(app, Arc::clone(&state.sidecar));
    Ok(())
}

#[tauri::command]
fn desktop_get_engine_health(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<sidecar::SidecarHealthSnapshot, String> {
    let current = window
        .url()
        .map_err(|_| "无法校验当前窗口来源".to_string())?;
    let active_port = state.active_port.load(Ordering::SeqCst);
    let last_known_port = state.sidecar.last_known_port();
    if !is_engine_health_allowed_url(&current, active_port, last_known_port) {
        return Err("窗口来源校验失败，拒绝读取研究引擎状态".into());
    }
    Ok(state.sidecar.health_snapshot())
}

#[tauri::command]
fn desktop_restart_gateway(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let current = window
        .url()
        .map_err(|_| "无法校验当前窗口来源".to_string())?;
    let active_port = state.active_port.load(Ordering::SeqCst);
    let last_known_port = state.sidecar.last_known_port();
    can_restart_gateway_from_window(window.label(), &current, active_port, last_known_port)?;

    if state.sidecar.is_booting() || state.restarting.swap(true, Ordering::SeqCst) {
        return Ok(());
    }

    let prev_port = if active_port > 0 {
        active_port
    } else {
        last_known_port
    };

    if let Some(ctrl) = state.tray.lock().ok().and_then(|g| g.clone()) {
        ctrl.set_status_text(&app, "Kausal · 正在重启研究引擎…");
    } else if let Some(tray) = app.tray_by_id(tray::TRAY_ID) {
        let _ = tray.set_tooltip(Some("Kausal · 正在重启研究引擎…"));
    }

    let restarting_payload = json!({ "kind": "gateway-restarting" });
    broadcast_engine_event_to_research_windows(&app, prev_port, &restarting_payload);

    let sidecar = Arc::clone(&state.sidecar);
    let frontend_ready = Arc::clone(&state.frontend_ready);
    let tray_state = Arc::clone(&state.tray);
    let busy = Arc::clone(&state.busy);
    let restarting = Arc::clone(&state.restarting);

    std::thread::spawn(move || {
        let _restart_guard = BoolResetGuard(restarting);
        busy.clear_all();
        let restart_count = sidecar.stop_for_restart();
        if busy.force_close.load(Ordering::SeqCst) {
            return;
        }
        let resource_dir = app.path().resource_dir().ok();
        match sidecar.start(resource_dir.as_deref()) {
            Ok(url) => {
                let new_port = url.port().unwrap_or(0);
                frontend_ready.store(false, Ordering::SeqCst);
                busy.clear_all();
                let ctrl = tray_state.lock().ok().and_then(|g| g.clone());
                if let Some(ctrl) = ctrl {
                    ctrl.update_status(&app, 0, 0);
                }
                if let Some(main_win) = app.get_webview_window("main") {
                    let _ = main_win.navigate(url);
                }
                // 等待主窗口完成一次性 /?token= Cookie 落地握手后，再引导次级窗口重连至新端口（同 host 127.0.0.1 共享新会话 Cookie）。
                let cookie_deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
                while !frontend_ready.load(Ordering::SeqCst)
                    && std::time::Instant::now() < cookie_deadline
                {
                    if busy.force_close.load(Ordering::SeqCst) {
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
                for (label, win) in app.webview_windows() {
                    if label == "main" || (!label.starts_with("project-") && label != "canvas") {
                        continue;
                    }
                    if let Ok(win_url) = win.url() {
                        if let Some(next_url) = rewrite_loopback_window_port(&win_url, new_port) {
                            let _ = win.navigate(next_url);
                        }
                    }
                }
            }
            Err(err) => {
                if busy.force_close.load(Ordering::SeqCst) {
                    return;
                }
                let snap = sidecar.health_snapshot();
                if snap.state == "stopped" {
                    return;
                }
                if let Some(ctrl) = tray_state.lock().ok().and_then(|g| g.clone()) {
                    ctrl.set_status_text(&app, "Kausal · 研究引擎已意外停止");
                } else if let Some(tray) = app.tray_by_id(tray::TRAY_ID) {
                    let _ = tray.set_tooltip(Some("Kausal · 研究引擎已意外停止"));
                }
                let payload = json!({
                    "kind": "gateway-crashed",
                    "message": err,
                    "stderrTail": snap.stderr_tail,
                    "exitCode": snap.exit_code,
                    "restartCount": restart_count,
                });
                let err_port = {
                    let lp = sidecar.last_known_port();
                    if lp > 0 {
                        lp
                    } else {
                        prev_port
                    }
                };
                broadcast_engine_event_to_research_windows(&app, err_port, &payload);
                if let Some(main_win) = app.get_webview_window("main") {
                    if let Ok(win_url) = main_win.url() {
                        if is_splash_url(&win_url) {
                            report_splash_error(&main_win, &err);
                        }
                    }
                }
            }
        }
    });

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let active_port = Arc::new(AtomicU16::new(0));
    let sidecar = Arc::new(GatewaySidecar::new(Arc::clone(&active_port)));
    let busy = Arc::new(BusyState::new());
    let frontend_ready = Arc::new(AtomicBool::new(false));
    let restarting = Arc::new(AtomicBool::new(false));
    let startup_paths: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    let pending_open_paths = Arc::new(Mutex::new(classify_fs_paths(&startup_paths)));
    let zoom_level = Arc::new(Mutex::new(1.0_f64));
    let current_theme = Arc::new(Mutex::new(None::<Theme>));
    let project_window_seq = Arc::new(AtomicU64::new(0));
    let tray_state = Arc::new(Mutex::new(None::<tray::TrayController>));
    let quick_entry_state = Arc::new(quick_entry::QuickEntryState::new());
    let active_context_menu = Arc::new(Mutex::new(None::<tauri::menu::Menu<tauri::Wry>>));

    let sidecar_for_exit = Arc::clone(&sidecar);
    let busy_for_run = Arc::clone(&busy);
    let port_for_single = Arc::clone(&active_port);
    let ready_for_single = Arc::clone(&frontend_ready);
    let pending_for_single = Arc::clone(&pending_open_paths);
    let port_for_run = Arc::clone(&active_port);
    let ready_for_run = Arc::clone(&frontend_ready);
    let pending_for_run = Arc::clone(&pending_open_paths);
    let port_for_shortcut = Arc::clone(&active_port);
    let busy_for_shortcut = Arc::clone(&busy);
    let theme_for_shortcut = Arc::clone(&current_theme);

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
            } else {
                let _ = restore_and_focus_main(app);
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
                .with_filter(|label| label == "main" || label == "canvas")
                .build(),
        )
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        let handle = app.clone();
                        let port = Arc::clone(&port_for_shortcut);
                        let busy_flag = Arc::clone(&busy_for_shortcut);
                        let theme_lock = Arc::clone(&theme_for_shortcut);
                        std::thread::spawn(move || {
                            let theme = theme_lock.lock().ok().and_then(|g| *g);
                            let _ = quick_entry::toggle_quick_entry_window(
                                &handle, &port, &busy_flag, theme,
                            );
                        });
                    }
                })
                .build(),
        )
        .manage(AppState {
            sidecar: Arc::clone(&sidecar),
            busy: Arc::clone(&busy),
            active_port: Arc::clone(&active_port),
            frontend_ready: Arc::clone(&frontend_ready),
            restarting: Arc::clone(&restarting),
            pending_open_paths: Arc::clone(&pending_open_paths),
            zoom_level: Arc::clone(&zoom_level),
            current_theme: Arc::clone(&current_theme),
            project_window_seq: Arc::clone(&project_window_seq),
            tray: Arc::clone(&tray_state),
            quick_entry: Arc::clone(&quick_entry_state),
            active_context_menu: Arc::clone(&active_context_menu),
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
            desktop_set_tray_behavior,
            desktop_update_tray_status,
            desktop_quit_app,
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
            desktop_open_project_window,
            desktop_toggle_quick_entry,
            desktop_hide_quick_entry,
            desktop_set_quick_entry_shortcut,
            desktop_submit_quick_entry,
            desktop_show_context_menu,
            desktop_set_zoom,
            desktop_check_update,
            desktop_install_update,
            desktop_retry_gateway,
            desktop_get_engine_health,
            desktop_restart_gateway,
        ])
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            {
                let native_menu = menu::build_macos_menu(app.handle())?;
                app.set_menu(native_menu)?;
            }

            // 创建系统菜单栏托盘（失败仅降级不影响主窗口启动）；快捷入口快捷键标签在真正注册成功后由 quick_entry 同步。
            if let Ok(ctrl) = tray::setup_tray(app.handle(), None) {
                if let Ok(mut guard) = tray_state.lock() {
                    *guard = Some(ctrl);
                }
            }

            // 全平台统一菜单事件监听：覆盖 macOS 应用菜单栏、系统托盘菜单与原生 OS 右键弹出菜单。
            let menu_port = Arc::clone(&active_port);
            let menu_zoom = Arc::clone(&zoom_level);
            let menu_busy = Arc::clone(&busy);
            let menu_theme = Arc::clone(&current_theme);
            app.on_menu_event(move |handle, event| {
                let id = event.id().as_ref();

                if let Some((req_id, item_id)) = menu::parse_context_menu_id(id) {
                    let p = menu_port.load(Ordering::SeqCst);
                    dispatch_context_menu_action(handle, p, req_id, item_id);
                    return;
                }

                match id {
                    "quit-app" | tray::TRAY_QUIT_ID => {
                        request_app_quit(handle, &menu_busy);
                        return;
                    }
                    tray::TRAY_SHOW_MAIN_ID => {
                        let _ = restore_and_focus_main(handle);
                        return;
                    }
                    tray::TRAY_NEW_WINDOW_ID => {
                        let h = handle.clone();
                        std::thread::spawn(move || {
                            let _ = open_project_window_inner(&h, None, None);
                        });
                        return;
                    }
                    tray::TRAY_QUICK_ENTRY_ID => {
                        let h = handle.clone();
                        let port = Arc::clone(&menu_port);
                        let busy_flag = Arc::clone(&menu_busy);
                        let theme_lock = Arc::clone(&menu_theme);
                        std::thread::spawn(move || {
                            let theme = theme_lock.lock().ok().and_then(|g| *g);
                            let _ = quick_entry::toggle_quick_entry_window(
                                &h, &port, &busy_flag, theme,
                            );
                        });
                        return;
                    }
                    tray::TRAY_OPEN_ENV_ID => {
                        let p = menu_port.load(Ordering::SeqCst);
                        dispatch_menu_action(handle, p, "open-environment", true);
                        return;
                    }
                    tray::TRAY_CHECK_UPDATE_ID => {
                        let p = menu_port.load(Ordering::SeqCst);
                        dispatch_menu_action(handle, p, "check-update", true);
                        return;
                    }
                    _ => {}
                }

                if let Some(zoom_action) = menu::menu_id_to_zoom_action(id) {
                    let _ = apply_zoom_action(handle, &menu_zoom, zoom_action);
                    return;
                }
                if let Some(action) = menu::menu_id_to_frontend_action(id) {
                    let p = menu_port.load(Ordering::SeqCst);
                    dispatch_menu_action(handle, p, action, false);
                }
            });

            // 后台线程注册默认 Quick Entry 全局热键（Alt+Space / ⌥Space），避免阻塞 setup；若用户已同步偏好则跳过覆盖。
            {
                let h = app.handle().clone();
                let qe = Arc::clone(&quick_entry_state);
                let tray_for_shortcut = Arc::clone(&tray_state);
                std::thread::spawn(move || {
                    let _ = qe.set_shortcut(
                        &h,
                        &tray_for_shortcut,
                        true,
                        Some(quick_entry::DEFAULT_QUICK_ENTRY_SHORTCUT.to_string()),
                        false,
                    );
                });
            }

            let nav_port = Arc::clone(&active_port);
            let nav_ready = Arc::clone(&frontend_ready);
            let builder =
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

            let builder = vibrancy::configure_window_chrome(builder, None);
            let window = builder.build()?;
            enforce_window_min_size(&window, 860.0, 600.0, 1280.0, 840.0);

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
                    let close_to_tray = busy_clone.close_to_tray.load(Ordering::SeqCst);
                    let quitting = busy_clone.quitting.load(Ordering::SeqCst);
                    let force_close = busy_clone.force_close.load(Ordering::SeqCst);

                    if force_close {
                        close_all_secondary_windows(&app_handle);
                        return;
                    }
                    if should_hide_main_on_close(close_to_tray, quitting, force_close) {
                        api.prevent_close();
                        let _ = win_clone.hide();
                        return;
                    }
                    api.prevent_close();
                    request_app_quit(&app_handle, &busy_clone);
                }
                WindowEvent::Destroyed => {
                    close_all_secondary_windows(&app_handle);
                }
                _ => {}
            });

            {
                let app_for_crash = app.handle().clone();
                let sidecar_for_crash = Arc::clone(&sidecar);
                sidecar.set_on_crash(Arc::new(move |snapshot| {
                    let crashed_label = "Kausal · 研究引擎已意外停止";
                    if let Some(st) = app_for_crash.try_state::<AppState>() {
                        st.busy.clear_all();
                        if let Ok(guard) = st.tray.lock() {
                            if let Some(ctrl) = guard.as_ref() {
                                ctrl.set_status_text(&app_for_crash, crashed_label);
                            }
                        }
                    } else if let Some(tray) = app_for_crash.tray_by_id(tray::TRAY_ID) {
                        let _ = tray.set_tooltip(Some(crashed_label));
                    }
                    let message = snapshot
                        .last_error
                        .clone()
                        .unwrap_or_else(|| "研究引擎已意外停止".to_string());
                    let payload = json!({
                        "kind": "gateway-crashed",
                        "message": message,
                        "stderrTail": snapshot.stderr_tail,
                        "exitCode": snapshot.exit_code,
                        "restartCount": snapshot.restart_count,
                    });
                    let last_port = sidecar_for_crash.last_known_port();
                    broadcast_engine_event_to_research_windows(
                        &app_for_crash,
                        last_port,
                        &payload,
                    );
                    if let Some(main_win) = app_for_crash.get_webview_window("main") {
                        if let Ok(win_url) = main_win.url() {
                            if is_splash_url(&win_url) {
                                report_splash_error(&main_win, &message);
                            }
                        }
                    }
                }));
            }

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
            let main_hidden = app_handle
                .get_webview_window("main")
                .map(|w| !w.is_visible().unwrap_or(false))
                .unwrap_or(false);
            if !has_visible_windows || main_hidden {
                let _ = restore_and_focus_main(app_handle);
            }
        }
        RunEvent::ExitRequested { api, code, .. } => {
            let decision = evaluate_exit_request(
                busy_for_run.close_to_tray.load(Ordering::SeqCst),
                busy_for_run.busy.load(Ordering::SeqCst),
                busy_for_run.quitting.load(Ordering::SeqCst),
                busy_for_run.force_close.load(Ordering::SeqCst),
                code.is_some(),
            );
            match decision {
                ExitDecision::Allow => {}
                ExitDecision::KeepAliveInTray => {
                    api.prevent_exit();
                }
                ExitDecision::PromptBusyConfirm => {
                    api.prevent_exit();
                    request_app_quit(app_handle, &busy_for_run);
                }
            }
        }
        RunEvent::Exit => {
            let _ = (&port_for_run, &ready_for_run, &pending_for_run);
            quick_entry::unregister_all_silently(app_handle);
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
        build_canvas_window_url, build_kausal_desktop_event_script, build_project_window_url,
        can_restart_gateway_from_window, classify_fs_paths, encode_base64, evaluate_exit_request,
        is_allowed_navigation_url, is_engine_health_allowed_url, is_loopback_port_url,
        read_safe_local_image, resolve_cli_paths, should_hide_main_on_close,
        should_reset_frontend_ready, validate_external_url, DesktopPathEntry, ExitDecision,
    };
    use serde_json::json;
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
            Some("project-2"),
        )
        .expect("valid params should build canvas URL");
        assert_eq!(
            url.as_str(),
            "http://127.0.0.1:3090/?ks-canvas=1&ws=11111111-1111-4111-8111-111111111111&thread=thr_abc-123&tab=results&matrix=1&owner=project-2"
        );
        assert!(build_canvas_window_url(0, None, None, None, false, None).is_err());
        assert!(build_canvas_window_url(3090, Some("../bad"), None, None, false, None).is_err());
        let fallback_tab =
            build_canvas_window_url(3090, None, None, Some("evil"), false, Some("../evil"))
                .unwrap();
        assert_eq!(fallback_tab.as_str(), "http://127.0.0.1:3090/?ks-canvas=1");
    }

    #[test]
    fn builds_validated_project_window_url_and_rejects_unsafe_ids() {
        let bare = build_project_window_url(3090, None, None).expect("bare project URL");
        assert_eq!(bare.as_str(), "http://127.0.0.1:3090/?ks-win=project");

        let full = build_project_window_url(3090, Some("ws_01-alpha"), Some("thr_99-beta"))
            .expect("full project URL");
        assert_eq!(
            full.as_str(),
            "http://127.0.0.1:3090/?ks-win=project&ws=ws_01-alpha&thread=thr_99-beta"
        );

        let blank_params =
            build_project_window_url(3090, Some("   "), Some("")).expect("empty trimmed ignored");
        assert_eq!(
            blank_params.as_str(),
            "http://127.0.0.1:3090/?ks-win=project"
        );

        assert!(build_project_window_url(0, None, None).is_err());
        assert!(build_project_window_url(3090, Some("../etc/passwd"), None).is_err());
        assert!(build_project_window_url(3090, Some("ws&evil=1"), None).is_err());
        assert!(build_project_window_url(3090, None, Some("thr/bad")).is_err());
        assert!(build_project_window_url(3090, Some(&"a".repeat(81)), None).is_err());
    }

    #[test]
    fn enforces_close_to_tray_and_explicit_quit_semantics() {
        // 默认 close_to_tray=true，点红叉隐入托盘
        assert!(should_hide_main_on_close(true, false, false));
        // 显式退出或已确认强制关闭时不得再隐入托盘
        assert!(!should_hide_main_on_close(true, true, false));
        assert!(!should_hide_main_on_close(true, false, true));
        // 用户关闭托盘驻留时直接进入退出流程
        assert!(!should_hide_main_on_close(false, false, false));

        // 无显式退出码且托盘常驻启用 -> 保持后台运行
        assert_eq!(
            evaluate_exit_request(true, false, false, false, false),
            ExitDecision::KeepAliveInTray
        );
        // 显式退出且繁忙 -> 弹出原生确认框
        assert_eq!(
            evaluate_exit_request(true, true, true, false, true),
            ExitDecision::PromptBusyConfirm
        );
        // OS Dock Quit (explicit code) 且繁忙 -> 弹出原生确认框
        assert_eq!(
            evaluate_exit_request(true, true, false, false, true),
            ExitDecision::PromptBusyConfirm
        );
        // 显式退出且空闲 -> 直接允许退出回收子进程
        assert_eq!(
            evaluate_exit_request(true, false, true, false, true),
            ExitDecision::Allow
        );
        // 用户确认后置 force_close -> 无条件放行
        assert_eq!(
            evaluate_exit_request(true, true, true, true, true),
            ExitDecision::Allow
        );
    }

    #[test]
    fn classifies_existing_files_and_dirs_and_resolves_relative_cli_args() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let cargo_toml = manifest_dir.join("Cargo.toml");
        let resolved = resolve_cli_paths(
            &["kausal".into(), "--flag".into(), "Cargo.toml".into()],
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
        let api_bundle =
            Url::parse("http://127.0.0.1:3090/api/workspaces/w1/deliveries/d1/bundle").unwrap();
        let api_file =
            Url::parse("http://127.0.0.1:3090/api/workspaces/w1/files/outputs/table.docx")
                .unwrap();
        assert!(should_reset_frontend_ready(&splash, 3090));
        assert!(should_reset_frontend_ready(&spa_root, 3090));
        assert!(should_reset_frontend_ready(&spa_start, 3090));
        assert!(!should_reset_frontend_ready(&api_bundle, 3090));
        assert!(!should_reset_frontend_ready(&api_file, 3090));
    }

    #[test]
    fn aggregates_multi_window_busy_and_cleans_up_on_window_destroy() {
        let busy = super::BusyState::new();
        // 主窗繁忙，新开空闲子窗绝不覆盖主窗繁忙状态或托盘计数
        busy.set_window_busy("main", true, "当前有正在进行的研究任务".into());
        assert_eq!(busy.set_window_counts("main", 1, 0), (1, 0));
        busy.set_window_busy("project-1", false, String::new());
        assert_eq!(busy.set_window_counts("project-1", 0, 0), (1, 0));
        assert!(busy.busy.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(busy.reason.lock().unwrap().as_str(), "当前有正在进行的研究任务");

        // 两个窗口并行运行叠加计数
        busy.set_window_busy("project-1", true, "正在安装依赖".into());
        assert_eq!(busy.set_window_counts("project-1", 2, 1), (3, 1));

        // 关闭 project-1 后自动回收计数与繁忙态
        assert_eq!(busy.remove_window("project-1"), (1, 0));
        assert!(busy.busy.load(std::sync::atomic::Ordering::SeqCst));

        // 主窗也空闲后归零
        busy.set_window_busy("main", false, String::new());
        assert_eq!(busy.set_window_counts("main", 0, 0), (0, 0));
        assert!(!busy.busy.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn restart_and_health_origin_guards_reject_external_and_allow_splash_or_last_known_port() {
        let splash_mac = Url::parse("tauri://localhost/index.html").unwrap();
        let splash_win = Url::parse("http://tauri.localhost/index.html").unwrap();
        let crashed_loopback = Url::parse("http://127.0.0.1:3090/?ws=abc").unwrap();
        let project_loopback = Url::parse("http://127.0.0.1:3090/?ks-win=project").unwrap();
        let active_loopback = Url::parse("http://127.0.0.1:3091/").unwrap();
        let wrong_port = Url::parse("http://127.0.0.1:9999/").unwrap();
        let localhost_url = Url::parse("http://localhost:3090/").unwrap();
        let https_loopback = Url::parse("https://127.0.0.1:3090/").unwrap();
        let userinfo_spoof = Url::parse("http://127.0.0.1:3090@evil.example/").unwrap();
        let external = Url::parse("https://evil.example/").unwrap();

        // 允许 splash（即便 active_port 与 last_known_port 均为 0）
        assert!(can_restart_gateway_from_window("main", &splash_mac, 0, 0).is_ok());
        assert!(can_restart_gateway_from_window("main", &splash_win, 0, 0).is_ok());
        assert!(is_engine_health_allowed_url(&splash_mac, 0, 0));

        // 崩溃后 active_port=0，仍允许 last_known_port 回环页（main 与 project-*）
        assert!(can_restart_gateway_from_window("main", &crashed_loopback, 0, 3090).is_ok());
        assert!(can_restart_gateway_from_window("project-1", &project_loopback, 0, 3090).is_ok());
        assert!(is_engine_health_allowed_url(&crashed_loopback, 0, 3090));

        // 运行中允许 active_port 回环页
        assert!(can_restart_gateway_from_window("main", &active_loopback, 3091, 3091).is_ok());
        assert!(can_restart_gateway_from_window("project-2", &active_loopback, 3091, 3090).is_ok());

        // 严格拒绝外部 URL、伪造 userinfo、https、localhost、错端口、端口 0
        assert!(can_restart_gateway_from_window("main", &external, 0, 3090).is_err());
        assert!(can_restart_gateway_from_window("main", &userinfo_spoof, 0, 3090).is_err());
        assert!(can_restart_gateway_from_window("main", &https_loopback, 0, 3090).is_err());
        assert!(can_restart_gateway_from_window("main", &localhost_url, 0, 3090).is_err());
        assert!(can_restart_gateway_from_window("main", &wrong_port, 0, 3090).is_err());
        assert!(can_restart_gateway_from_window("main", &crashed_loopback, 0, 0).is_err());
        assert!(!is_engine_health_allowed_url(&external, 0, 3090));
        assert!(!is_engine_health_allowed_url(&wrong_port, 0, 3090));

        // 非 main / project-* 窗口标签一律拒绝重启命令
        assert!(can_restart_gateway_from_window("canvas", &crashed_loopback, 0, 3090).is_err());
        assert!(
            can_restart_gateway_from_window("quick-entry", &crashed_loopback, 0, 3090).is_err()
        );
        assert!(can_restart_gateway_from_window("project-", &crashed_loopback, 0, 3090).is_err());
        assert!(
            can_restart_gateway_from_window("project-../bad", &crashed_loopback, 0, 3090).is_err()
        );

        // 崩溃事件注入仅限匹配 last_port 的 127.0.0.1 HTTP 回环页，绝不向外部或 splash 注入
        assert!(is_loopback_port_url(&crashed_loopback, 3090));
        assert!(!is_loopback_port_url(&crashed_loopback, 0));
        assert!(!is_loopback_port_url(&splash_mac, 3090));
        assert!(!is_loopback_port_url(&external, 3090));
        assert!(!is_loopback_port_url(&userinfo_spoof, 3090));
        assert!(!is_loopback_port_url(&wrong_port, 3090));
    }

    #[test]
    fn builds_safe_kausal_desktop_custom_event_script() {
        let payload = json!({
            "kind": "gateway-crashed",
            "message": "引擎异常\u{2028}退出",
            "stderrTail": "line1\n\"quoted\"",
            "exitCode": 137,
            "restartCount": 2,
        });
        let script =
            build_kausal_desktop_event_script(&payload).expect("should serialize event script");
        assert!(script.contains("new CustomEvent(\"kausal-desktop\""));
        assert!(script.contains("__kausalDesktopEvent"));
        assert!(script.contains("else{window.dispatchEvent"));
        assert!(script.contains("\"kind\":\"gateway-crashed\""));
        assert!(script.contains("\"exitCode\":137"));
        assert!(script.contains("\"restartCount\":2"));
        assert!(!script.contains('\u{2028}'));
    }

    #[test]
    fn clear_all_resets_busy_and_rewrites_secondary_loopback_window_port() {
        let busy = super::BusyState::new();
        busy.set_window_busy("main", true, "运行中".into());
        busy.set_window_counts("main", 2, 1);
        assert!(busy.busy.load(std::sync::atomic::Ordering::SeqCst));
        busy.clear_all();
        assert!(!busy.busy.load(std::sync::atomic::Ordering::SeqCst));
        assert!(busy.reason.lock().unwrap().is_empty());

        let proj = Url::parse("http://127.0.0.1:3090/?ws=w1&thread=t1").unwrap();
        let moved = super::rewrite_loopback_window_port(&proj, 3091).expect("should rewrite port");
        assert_eq!(moved.as_str(), "http://127.0.0.1:3091/?ws=w1&thread=t1");
        assert!(super::rewrite_loopback_window_port(&Url::parse("https://evil.example/").unwrap(), 3091).is_none());
        assert!(super::rewrite_loopback_window_port(&proj, 0).is_none());
    }

    #[test]
    fn clamps_squashed_or_corrupt_window_logical_size() {
        // 正常窗口尺寸不干预
        assert_eq!(super::clamp_window_logical_size(1280.0, 840.0, 860.0, 600.0, 1280.0, 840.0, None), None);
        assert_eq!(super::clamp_window_logical_size(860.0, 600.0, 860.0, 600.0, 1280.0, 840.0, None), None);
        // 复现 macOS Retina 历史异常保存 1280x477：高度严重低于 min_h*0.85 时回弹默认高度 840 并允许居中
        assert_eq!(
            super::clamp_window_logical_size(1280.0, 477.0, 860.0, 600.0, 1280.0, 840.0, Some((1700.0, 1000.0))),
            Some((1280.0, 840.0, true))
        );
        // 小屏笔记本（1280x720，留白后可用 1256x656）：回弹高度受限于屏幕上限 656，不溢出屏幕
        assert_eq!(
            super::clamp_window_logical_size(1200.0, 400.0, 860.0, 600.0, 1280.0, 840.0, Some((1256.0, 656.0))),
            Some((1200.0, 656.0, true))
        );
        // 轻微低于下限时仅抬升到 min_h，保留用户宽度与多屏位置（should_center = false）
        assert_eq!(
            super::clamp_window_logical_size(1100.0, 560.0, 860.0, 600.0, 1280.0, 840.0, Some((1700.0, 1000.0))),
            Some((1100.0, 600.0, false))
        );
        // 非有限数值兜底至默认尺寸
        assert_eq!(
            super::clamp_window_logical_size(f64::NAN, 100.0, 860.0, 600.0, 1280.0, 840.0, None),
            Some((1280.0, 840.0, true))
        );
    }
}
