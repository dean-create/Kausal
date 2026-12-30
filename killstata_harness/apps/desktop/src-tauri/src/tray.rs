use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
#[cfg(not(target_os = "macos"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
#[cfg(not(target_os = "macos"))]
use tauri::Manager;
use tauri::AppHandle;

pub const TRAY_ID: &str = "kausal-main-tray";
pub const TRAY_STATUS_ID: &str = "tray-status";
pub const TRAY_SHOW_MAIN_ID: &str = "tray-show-main";
pub const TRAY_NEW_WINDOW_ID: &str = "tray-new-window";
pub const TRAY_QUICK_ENTRY_ID: &str = "tray-quick-entry";
pub const TRAY_OPEN_ENV_ID: &str = "tray-open-environment";
pub const TRAY_CHECK_UPDATE_ID: &str = "tray-check-update";
pub const TRAY_QUIT_ID: &str = "tray-quit";

const TRAY_ICON_PNG: &[u8] = include_bytes!("../icons/32x32.png");

/// 格式化托盘顶部禁用状态行及鼠标悬浮提示文案。
pub fn format_tray_status(running_count: u32, waiting_count: u32) -> String {
    match (running_count, waiting_count) {
        (0, 0) => "Kausal · 空闲".to_string(),
        (running, 0) => format!("Kausal · {running} 项运行中"),
        (0, waiting) => format!("Kausal · {waiting} 项待决定"),
        (running, waiting) => format!("Kausal · {running} 项运行中 / {waiting} 项待决定"),
    }
}

/// 将规范快捷键字符串格式化为托盘菜单可读提示。
pub fn format_shortcut_hint(is_mac: bool, shortcut: &str) -> String {
    let trimmed = shortcut.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if is_mac {
        let mut parts: Vec<String> = Vec::new();
        for token in trimmed.split('+') {
            let t = token.trim();
            if t.is_empty() {
                continue;
            }
            let mapped = match t.to_ascii_lowercase().as_str() {
                "alt" | "option" | "opt" => "⌥".to_string(),
                "cmd" | "command" | "super" | "meta" | "cmdorctrl" | "commandorcontrol" => {
                    "⌘".to_string()
                }
                "ctrl" | "control" => "⌃".to_string(),
                "shift" => "⇧".to_string(),
                "space" => "Space".to_string(),
                other => other.to_ascii_uppercase(),
            };
            parts.push(mapped);
        }
        parts.concat()
    } else {
        trimmed.to_string()
    }
}

/// 格式化托盘「快速提问」菜单项标题。
pub fn format_quick_entry_menu_label(is_mac: bool, shortcut: Option<&str>) -> String {
    let Some(raw) = shortcut.map(str::trim).filter(|s| !s.is_empty()) else {
        return "快速提问".to_string();
    };
    let hint = format_shortcut_hint(is_mac, raw);
    if hint.is_empty() {
        "快速提问".to_string()
    } else {
        format!("快速提问 ({hint})")
    }
}

#[derive(Clone)]
pub struct TrayController {
    status_item: MenuItem<tauri::Wry>,
    quick_entry_item: MenuItem<tauri::Wry>,
}

impl TrayController {
    pub fn update_status(&self, app: &AppHandle, running_count: u32, waiting_count: u32) {
        let label = format_tray_status(running_count, waiting_count);
        self.set_status_text(app, &label);
    }

    pub fn set_status_text(&self, app: &AppHandle, label: &str) {
        let _ = self.status_item.set_text(label);
        if let Some(tray) = app.tray_by_id(TRAY_ID) {
            let _ = tray.set_tooltip(Some(label));
        }
    }

    pub fn update_quick_entry_shortcut(&self, shortcut: Option<&str>) {
        let label = format_quick_entry_menu_label(cfg!(target_os = "macos"), shortcut);
        let _ = self.quick_entry_item.set_text(&label);
    }
}

/// 创建系统菜单栏托盘（macOS 左键弹出菜单；Windows 左键唤醒主窗、右键弹出菜单）。
pub fn setup_tray(app: &AppHandle, initial_shortcut: Option<&str>) -> tauri::Result<TrayController> {
    let initial_status = format_tray_status(0, 0);
    let status_item = MenuItem::with_id(app, TRAY_STATUS_ID, &initial_status, false, None::<&str>)?;
    let show_main = MenuItem::with_id(app, TRAY_SHOW_MAIN_ID, "显示主窗口", true, None::<&str>)?;
    let new_window = MenuItem::with_id(app, TRAY_NEW_WINDOW_ID, "新建窗口", true, None::<&str>)?;
    let quick_entry_label =
        format_quick_entry_menu_label(cfg!(target_os = "macos"), initial_shortcut);
    let quick_entry_item = MenuItem::with_id(
        app,
        TRAY_QUICK_ENTRY_ID,
        quick_entry_label,
        true,
        None::<&str>,
    )?;
    let sep_top = PredefinedMenuItem::separator(app)?;
    let open_env = MenuItem::with_id(app, TRAY_OPEN_ENV_ID, "计算环境…", true, None::<&str>)?;
    let check_update = MenuItem::with_id(app, TRAY_CHECK_UPDATE_ID, "检查更新…", true, None::<&str>)?;
    let sep_bottom = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, TRAY_QUIT_ID, "退出 Kausal", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &status_item,
            &show_main,
            &new_window,
            &quick_entry_item,
            &sep_top,
            &open_env,
            &check_update,
            &sep_bottom,
            &quit_item,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip(&initial_status)
        .autosave_name("io.kausal.desktop.tray")
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_tray_icon_event(|tray, event| {
            #[cfg(target_os = "macos")]
            {
                let _ = (tray, event);
            }
            #[cfg(not(target_os = "macos"))]
            {
                let activate = matches!(
                    event,
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    }
                );
                if activate {
                    if let Some(main_win) = tray.app_handle().get_webview_window("main") {
                        let _ = main_win.unminimize();
                        let _ = main_win.show();
                        let _ = main_win.set_focus();
                    }
                }
            }
        });

    if let Ok(icon) = Image::from_bytes(TRAY_ICON_PNG) {
        builder = builder.icon(icon);
    } else if let Some(default_icon) = app.default_window_icon() {
        builder = builder.icon(default_icon.clone());
    }

    builder.build(app)?;
    Ok(TrayController {
        status_item,
        quick_entry_item,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_tray_status_across_all_activity_states() {
        assert_eq!(format_tray_status(0, 0), "Kausal · 空闲");
        assert_eq!(format_tray_status(2, 0), "Kausal · 2 项运行中");
        assert_eq!(format_tray_status(0, 1), "Kausal · 1 项待决定");
        assert_eq!(format_tray_status(3, 2), "Kausal · 3 项运行中 / 2 项待决定");
    }

    #[test]
    fn formats_quick_entry_menu_label_for_macos_and_windows() {
        assert_eq!(
            format_quick_entry_menu_label(true, Some("Alt+Space")),
            "快速提问 (⌥Space)"
        );
        assert_eq!(
            format_quick_entry_menu_label(false, Some("Alt+Space")),
            "快速提问 (Alt+Space)"
        );
        assert_eq!(
            format_quick_entry_menu_label(true, Some("CmdOrCtrl+Shift+Space")),
            "快速提问 (⌘⇧Space)"
        );
        assert_eq!(format_quick_entry_menu_label(true, None), "快速提问");
        assert_eq!(format_quick_entry_menu_label(false, Some("  ")), "快速提问");
    }
}
