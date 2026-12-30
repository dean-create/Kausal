use crate::{is_allowed_navigation_url, is_safe_id_param, tray, vibrancy, BusyState};
use std::str::FromStr;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    AppHandle, LogicalPosition, Manager, Position, Theme, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

pub const QUICK_ENTRY_LABEL: &str = "quick-entry";
pub const DEFAULT_QUICK_ENTRY_SHORTCUT: &str = "Alt+Space";
pub const QUICK_ENTRY_WIDTH: f64 = 640.0;
pub const QUICK_ENTRY_HEIGHT: f64 = 148.0;
pub const MAX_QUICK_ENTRY_PROMPT_CHARS: usize = 16_000;

#[derive(Debug, Clone)]
struct QuickEntryConfig {
    enabled: bool,
    active_shortcut: Option<String>,
    desired_shortcut: String,
    user_configured: bool,
}

pub struct QuickEntryState {
    op_lock: Mutex<()>,
    inner: Mutex<QuickEntryConfig>,
}

impl QuickEntryState {
    pub fn new() -> Self {
        Self {
            op_lock: Mutex::new(()),
            inner: Mutex::new(QuickEntryConfig {
                enabled: true,
                active_shortcut: None,
                desired_shortcut: DEFAULT_QUICK_ENTRY_SHORTCUT.to_string(),
                user_configured: false,
            }),
        }
    }

    /// 计算是否允许应用本次热键变更，防止启动后台默认注册覆盖用户显式配置。
    fn should_skip_startup_default(user_configured: bool, from_user: bool) -> bool {
        !from_user && user_configured
    }

    /// 启用/更新/关闭全局快捷键（整段 OS 注册/注销与状态更新串行互斥，热键冲突时绝不 panic，安全降级返回 `Ok(false)`）。
    pub fn set_shortcut(
        &self,
        app: &AppHandle,
        tray_ctrl: &Arc<Mutex<Option<tray::TrayController>>>,
        enabled: bool,
        shortcut: Option<String>,
        from_user: bool,
    ) -> Result<bool, String> {
        let explicit_shortcut = match shortcut.as_deref() {
            Some(raw) if !raw.trim().is_empty() || raw.chars().any(char::is_control) => {
                Some(normalize_shortcut(Some(raw))?)
            }
            _ => None,
        };

        let _op_guard = self
            .op_lock
            .lock()
            .map_err(|_| "快速提问操作锁异常".to_string())?;

        let (previous, target_opt, unchanged) = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| "快速提问状态锁异常".to_string())?;
            if Self::should_skip_startup_default(guard.user_configured, from_user) {
                return Ok(guard.active_shortcut.is_some());
            }
            if from_user {
                guard.user_configured = true;
            }
            guard.enabled = enabled;
            if let Some(ref next) = explicit_shortcut {
                guard.desired_shortcut = next.clone();
            }
            let target = if guard.enabled {
                Some(guard.desired_shortcut.clone())
            } else {
                None
            };
            let unchanged = guard.active_shortcut == target;
            let prev = if unchanged {
                None
            } else {
                guard.active_shortcut.take()
            };
            (prev, target, unchanged)
        };

        if unchanged {
            return Ok(target_opt.is_some());
        }

        if let Some(prev) = previous {
            let _ = app.global_shortcut().unregister(prev.as_str());
        }

        let Some(target) = target_opt else {
            let ctrl = tray_ctrl.lock().ok().and_then(|g| g.clone());
            if let Some(ctrl) = ctrl {
                ctrl.update_quick_entry_shortcut(None);
            }
            return Ok(false);
        };

        // 注册全局快捷键：若与系统或其他软件冲突则安全降级返回 Ok(false)。
        let registered = app.global_shortcut().register(target.as_str()).is_ok();

        if let Ok(mut guard) = self.inner.lock() {
            guard.active_shortcut = if registered {
                Some(target.clone())
            } else {
                None
            };
        }

        let ctrl = tray_ctrl.lock().ok().and_then(|g| g.clone());
        if let Some(ctrl) = ctrl {
            ctrl.update_quick_entry_shortcut(if registered {
                Some(target.as_str())
            } else {
                None
            });
        }

        Ok(registered)
    }
}

/// 将用户或前端传入的快捷键字符串规整为 `global-hotkey` 兼容的标准格式。
/// 支持 `Alt+Space`、`Option+Space`、`⌥Space`、`CmdOrCtrl+Shift+K` 等形式，并拒绝无修饰键或非法语法。
pub fn normalize_shortcut(raw: Option<&str>) -> Result<String, String> {
    let Some(raw_str) = raw else {
        return Ok(DEFAULT_QUICK_ENTRY_SHORTCUT.to_string());
    };
    if raw_str.chars().any(char::is_control) {
        return Err("不支持的全局快捷键格式".into());
    }
    let trimmed = raw_str.trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_QUICK_ENTRY_SHORTCUT.to_string());
    }
    if trimmed.len() > 64 {
        return Err("不支持的全局快捷键格式".into());
    }

    // 兼容 macOS 符号写法（如 "⌥Space"、"⌘⇧K"），转为 '+' 分隔再统一解析。
    let mut expanded = String::with_capacity(trimmed.len() + 16);
    for ch in trimmed.chars() {
        match ch {
            '⌥' => expanded.push_str("Alt+"),
            '⌘' => expanded.push_str("Super+"),
            '⌃' => expanded.push_str("Control+"),
            '⇧' => expanded.push_str("Shift+"),
            other => expanded.push(other),
        }
    }

    let mut has_primary_mod = false;
    let mut has_cmd_or_ctrl = false;
    let mut has_super = false;
    let mut has_ctrl = false;
    let mut has_alt = false;
    let mut has_shift = false;
    let mut main_key: Option<String> = None;

    for raw_part in expanded.split('+') {
        let part = raw_part.trim();
        if part.is_empty() {
            return Err("不支持的全局快捷键格式".into());
        }
        let lower = part.to_ascii_lowercase();
        match lower.as_str() {
            "cmdorctrl" | "commandorcontrol" => {
                if has_cmd_or_ctrl || has_super || has_ctrl {
                    return Err("全局快捷键包含重复的修饰键".into());
                }
                has_cmd_or_ctrl = true;
                has_primary_mod = true;
            }
            "cmd" | "command" | "super" | "meta" => {
                if has_super || has_cmd_or_ctrl {
                    return Err("全局快捷键包含重复的修饰键".into());
                }
                has_super = true;
                has_primary_mod = true;
            }
            "ctrl" | "control" => {
                if has_ctrl || has_cmd_or_ctrl {
                    return Err("全局快捷键包含重复的修饰键".into());
                }
                has_ctrl = true;
                has_primary_mod = true;
            }
            "alt" | "option" | "opt" => {
                if has_alt {
                    return Err("全局快捷键包含重复的修饰键".into());
                }
                has_alt = true;
                has_primary_mod = true;
            }
            "shift" => {
                if has_shift {
                    return Err("全局快捷键包含重复的修饰键".into());
                }
                has_shift = true;
            }
            _ => {
                if main_key.is_some() {
                    return Err("全局快捷键只能包含一个主键".into());
                }
                main_key = Some(normalize_main_key(part)?);
            }
        }
    }

    let Some(key) = main_key else {
        return Err("全局快捷键缺少主键".into());
    };
    if !has_primary_mod {
        return Err("全局快捷键至少需要包含 Alt、Ctrl 或 Cmd 修饰键".into());
    }

    let mut out: Vec<&str> = Vec::with_capacity(5);
    if has_cmd_or_ctrl {
        out.push("CommandOrControl");
    }
    if has_ctrl {
        out.push("Control");
    }
    if has_super {
        out.push("Super");
    }
    if has_alt {
        out.push("Alt");
    }
    if has_shift {
        out.push("Shift");
    }
    out.push(&key);
    let canonical = out.join("+");

    // 最终用 global-hotkey 解析器做实体验证，确保运行时可识别。
    Shortcut::from_str(&canonical).map_err(|_| "不支持的全局快捷键格式".to_string())?;
    Ok(canonical)
}

fn normalize_main_key(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() == 1 {
        let ch = trimmed.chars().next().unwrap();
        if ch.is_ascii_alphabetic() {
            return Ok(ch.to_ascii_uppercase().to_string());
        }
        if ch.is_ascii_digit() {
            return Ok(ch.to_string());
        }
    }

    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("key") {
        if rest.len() == 1 && rest.chars().all(|c| c.is_ascii_alphabetic()) {
            return Ok(rest.to_ascii_uppercase());
        }
    }
    if let Some(rest) = lower.strip_prefix("digit") {
        if rest.len() == 1 && rest.chars().all(|c| c.is_ascii_digit()) {
            return Ok(rest.to_string());
        }
    }
    if let Some(num_str) = lower.strip_prefix('f') {
        if let Ok(n) = num_str.parse::<u8>() {
            if (1..=12).contains(&n) {
                return Ok(format!("F{n}"));
            }
        }
    }

    let mapped = match lower.as_str() {
        "space" | "spacebar" => "Space",
        "enter" | "return" => "Enter",
        "tab" => "Tab",
        "slash" | "/" => "Slash",
        "period" | "." => "Period",
        "comma" | "," => "Comma",
        "minus" | "-" => "Minus",
        "equal" | "=" => "Equal",
        "backquote" | "`" => "Backquote",
        "backslash" | "\\" => "Backslash",
        "bracketleft" | "[" => "BracketLeft",
        "bracketright" | "]" => "BracketRight",
        "semicolon" | ";" => "Semicolon",
        "quote" | "'" => "Quote",
        _ => return Err("不支持的全局快捷键主键".into()),
    };
    Ok(mapped.to_string())
}

/// 构造 Quick Entry 浮窗加载的受限回环 URL。
pub fn build_quick_entry_url(active_port: u16) -> Result<Url, String> {
    if active_port == 0 {
        return Err("研究引擎尚未就绪".into());
    }
    Url::parse(&format!("http://127.0.0.1:{active_port}/?ks-quick-entry=1"))
        .map_err(|_| "无法构造快速提问窗口地址".to_string())
}

/// 校验 Quick Entry 提交内容与可选工作区 ID。
pub fn validate_submission(
    prompt: &str,
    workspace_id: Option<&str>,
) -> Result<(String, Option<String>), String> {
    let trimmed = prompt.trim();
    if trimmed.is_empty() {
        return Err("请输入研究问题".into());
    }
    if trimmed.chars().count() > MAX_QUICK_ENTRY_PROMPT_CHARS {
        return Err("输入内容超过长度上限".into());
    }
    let clean_ws = match workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(ws) => {
            if !is_safe_id_param(ws) {
                return Err("工作区参数无效".into());
            }
            Some(ws.to_string())
        }
        None => None,
    };
    Ok((trimmed.to_string(), clean_ws))
}

/// 计算居中偏上（约距工作区顶部 22%）的逻辑窗口坐标。
pub fn compute_quick_entry_origin(work_x: f64, work_y: f64, work_w: f64, work_h: f64) -> (f64, f64) {
    let x = work_x + ((work_w - QUICK_ENTRY_WIDTH) / 2.0).max(0.0);
    let max_offset_y = (work_h - QUICK_ENTRY_HEIGHT).max(0.0);
    let offset_y = (work_h * 0.22).max(48.0).min(max_offset_y);
    let y = work_y + offset_y;
    (x.round(), y.round())
}

fn position_quick_entry_window(app: &AppHandle, win: &WebviewWindow) {
    let monitor = app
        .get_webview_window("main")
        .and_then(|m| m.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| win.current_monitor().ok().flatten());

    if let Some(mon) = monitor {
        let scale = mon.scale_factor().max(1.0);
        let area = mon.work_area();
        let (x, y) = compute_quick_entry_origin(
            area.position.x as f64 / scale,
            area.position.y as f64 / scale,
            area.size.width as f64 / scale,
            area.size.height as f64 / scale,
        );
        let _ = win.set_position(Position::Logical(LogicalPosition::new(x, y)));
    } else {
        let _ = win.center();
    }
}

/// 隐藏 Quick Entry 浮窗。
pub fn hide_quick_entry_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(QUICK_ENTRY_LABEL) {
        let _ = win.hide();
    }
}

/// 切换 Quick Entry 浮窗显示状态；返回值 `true` 表示已展示，`false` 表示已隐藏。
pub fn toggle_quick_entry_window(
    app: &AppHandle,
    active_port: &Arc<AtomicU16>,
    busy: &Arc<BusyState>,
    current_theme: Option<Theme>,
) -> Result<bool, String> {
    if let Some(existing) = app.get_webview_window(QUICK_ENTRY_LABEL) {
        if existing.is_visible().unwrap_or(false) {
            let _ = existing.hide();
            return Ok(false);
        }
        position_quick_entry_window(app, &existing);
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(true);
    }

    let port = active_port.load(Ordering::SeqCst);
    let url = build_quick_entry_url(port)?;
    let nav_port = Arc::clone(active_port);

    let builder = WebviewWindowBuilder::new(app, QUICK_ENTRY_LABEL, WebviewUrl::External(url))
        .title("Kausal · 快速提问")
        .inner_size(QUICK_ENTRY_WIDTH, QUICK_ENTRY_HEIGHT)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(true)
        .visible(false)
        .on_navigation(move |u| {
            let allowed_port = nav_port.load(Ordering::SeqCst);
            is_allowed_navigation_url(u, allowed_port)
        });

    let builder = vibrancy::configure_quick_entry_vibrancy(builder, current_theme);
    let win = builder
        .build()
        .map_err(|e| format!("无法打开快速提问窗口：{e}"))?;

    vibrancy::apply_theme_to_window(&win, current_theme);
    position_quick_entry_window(app, &win);

    let win_for_events = win.clone();
    let busy_for_events = Arc::clone(busy);
    win.on_window_event(move |ev| match ev {
        WindowEvent::Focused(false) => {
            let _ = win_for_events.hide();
        }
        WindowEvent::CloseRequested { api, .. }
            if !busy_for_events.force_close.load(Ordering::SeqCst)
                && !busy_for_events.quitting.load(Ordering::SeqCst) =>
        {
            api.prevent_close();
            let _ = win_for_events.hide();
        }
        _ => {}
    });

    let _ = win.show();
    let _ = win.set_focus();
    Ok(true)
}

/// 退出前静默注销全部全局快捷键，避免残留系统热键占用。
pub fn unregister_all_silently(app: &AppHandle) {
    let _ = app.global_shortcut().unregister_all();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_valid_global_shortcuts() {
        assert_eq!(normalize_shortcut(None).unwrap(), "Alt+Space");
        assert_eq!(normalize_shortcut(Some("  ")).unwrap(), "Alt+Space");
        assert_eq!(
            normalize_shortcut(Some("option + space")).unwrap(),
            "Alt+Space"
        );
        assert_eq!(normalize_shortcut(Some("⌥Space")).unwrap(), "Alt+Space");
        assert_eq!(
            normalize_shortcut(Some("CmdOrCtrl+Shift+k")).unwrap(),
            "CommandOrControl+Shift+K"
        );
        assert_eq!(
            normalize_shortcut(Some("⌘⇧Space")).unwrap(),
            "Super+Shift+Space"
        );
        assert_eq!(
            normalize_shortcut(Some("ctrl+alt+KeyP")).unwrap(),
            "Control+Alt+P"
        );
        assert_eq!(normalize_shortcut(Some("Alt+F8")).unwrap(), "Alt+F8");
    }

    #[test]
    fn rejects_invalid_or_unmodified_global_shortcuts() {
        assert!(normalize_shortcut(Some("Space")).is_err());
        assert!(normalize_shortcut(Some("A")).is_err());
        assert!(normalize_shortcut(Some("Shift+Space")).is_err());
        assert!(normalize_shortcut(Some("Alt+")).is_err());
        assert!(normalize_shortcut(Some("Alt+Option+Space")).is_err());
        assert!(normalize_shortcut(Some("Alt+A+B")).is_err());
        assert!(normalize_shortcut(Some("Alt+NotAKey")).is_err());
        assert!(normalize_shortcut(Some("Alt+F13")).is_err());
        assert!(normalize_shortcut(Some("Alt+Space\n")).is_err());
    }

    #[test]
    fn builds_quick_entry_url_and_validates_submission() {
        let url = build_quick_entry_url(3090).expect("valid port should build URL");
        assert_eq!(url.as_str(), "http://127.0.0.1:3090/?ks-quick-entry=1");
        assert!(build_quick_entry_url(0).is_err());

        let ok = validate_submission("  分析 DID 平行趋势  ", Some("ws_123-abc"))
            .expect("valid submission should pass");
        assert_eq!(ok, ("分析 DID 平行趋势".to_string(), Some("ws_123-abc".to_string())));
        assert_eq!(
            validate_submission("问题", Some("   ")).unwrap(),
            ("问题".to_string(), None)
        );
        assert!(validate_submission("   ", None).is_err());
        assert!(validate_submission("问题", Some("../evil")).is_err());
    }

    #[test]
    fn computes_centered_upper_quick_entry_position() {
        let (x, y) = compute_quick_entry_origin(0.0, 25.0, 1440.0, 875.0);
        assert_eq!(x, 400.0);
        assert_eq!(y, 218.0);
        // 极小屏幕不越界为负数
        let (sx, sy) = compute_quick_entry_origin(100.0, 40.0, 500.0, 200.0);
        assert_eq!(sx, 100.0);
        assert_eq!(sy, 88.0);
    }

    #[test]
    fn prevents_startup_default_from_overwriting_user_shortcut_pref() {
        assert!(!QuickEntryState::should_skip_startup_default(false, false));
        assert!(QuickEntryState::should_skip_startup_default(true, false));
        assert!(!QuickEntryState::should_skip_startup_default(true, true));
    }
}
