#[cfg(target_os = "macos")]
use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID};
#[cfg(target_os = "macos")]
use tauri::AppHandle;

pub const ZOOM_MIN: f64 = 0.7;
pub const ZOOM_MAX: f64 = 1.6;
pub const ZOOM_STEP: f64 = 0.1;

/// 将窗口缩放比例安全限制在 [0.7, 1.6] 区间并四舍五入至两位小数，防止浮点漂移。
pub fn next_zoom_level(current: f64, action: &str) -> f64 {
    let raw = match action {
        "in" => current + ZOOM_STEP,
        "out" => current - ZOOM_STEP,
        "reset" => 1.0,
        _ => current,
    };
    let clamped = raw.clamp(ZOOM_MIN, ZOOM_MAX);
    (clamped * 100.0).round() / 100.0
}

/// 将原生菜单 ID 映射为前端 `menu-action` 动作名；缩放动作直接在宿主窗口处理。
pub fn menu_id_to_frontend_action(id: &str) -> Option<&'static str> {
    match id {
        "new-research" => Some("new-research"),
        "open-folder" => Some("open-folder"),
        "open-settings" => Some("open-settings"),
        "toggle-sidebar" => Some("toggle-sidebar"),
        "toggle-canvas" => Some("toggle-canvas"),
        "detach-canvas" => Some("detach-canvas"),
        "toggle-theme" => Some("toggle-theme"),
        "check-update" => Some("check-update"),
        "export-diagnostics" => Some("export-diagnostics"),
        "open-docs" => Some("open-docs"),
        _ => None,
    }
}

pub fn menu_id_to_zoom_action(id: &str) -> Option<&'static str> {
    match id {
        "zoom-in" => Some("in"),
        "zoom-out" => Some("out"),
        "zoom-reset" => Some("reset"),
        _ => None,
    }
}

/// 构建 macOS 原生中文菜单栏（Windows 采用自定义无边框标题栏，不附加系统 Win32 菜单条）。
#[cfg(target_os = "macos")]
pub fn build_macos_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let pkg = app.package_info();
    let about = AboutMetadata {
        name: Some("Kausal".into()),
        version: Some(pkg.version.to_string()),
        copyright: Some("© Kausal Contributors".into()),
        comments: Some("面向实证研究的本地桌面与可复现计量工作台".into()),
        ..Default::default()
    };

    let app_submenu = Submenu::with_items(
        app,
        "Kausal",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("关于 Kausal"), Some(about))?,
            &MenuItem::with_id(app, "check-update", "检查更新…", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "open-settings", "设置…", true, Some("CmdOrCtrl+,"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, Some("服务"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some("隐藏 Kausal"))?,
            &PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?,
            &PredefinedMenuItem::show_all(app, Some("全部显示"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit-app", "退出 Kausal", true, Some("CmdOrCtrl+Q"))?,
        ],
    )?;

    let file_submenu = Submenu::with_items(
        app,
        "文件",
        true,
        &[
            &MenuItem::with_id(app, "new-research", "新建研究", true, Some("CmdOrCtrl+N"))?,
            &MenuItem::with_id(app, "open-folder", "打开本地文件夹…", true, Some("CmdOrCtrl+O"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, Some("关闭窗口"))?,
        ],
    )?;

    let edit_submenu = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &PredefinedMenuItem::undo(app, Some("撤销"))?,
            &PredefinedMenuItem::redo(app, Some("重做"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some("剪切"))?,
            &PredefinedMenuItem::copy(app, Some("拷贝"))?,
            &PredefinedMenuItem::paste(app, Some("粘贴"))?,
            &PredefinedMenuItem::select_all(app, Some("全选"))?,
        ],
    )?;

    let view_submenu = Submenu::with_items(
        app,
        "视图",
        true,
        &[
            &MenuItem::with_id(app, "toggle-sidebar", "切换侧边栏", true, None::<&str>)?,
            &MenuItem::with_id(app, "toggle-canvas", "切换画布面板", true, None::<&str>)?,
            &MenuItem::with_id(
                app,
                "detach-canvas",
                "在独立窗口打开画布",
                true,
                Some("CmdOrCtrl+Shift+J"),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "toggle-theme", "切换明暗主题", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "zoom-reset", "实际大小", true, Some("CmdOrCtrl+0"))?,
            &MenuItem::with_id(app, "zoom-in", "放大", true, Some("CmdOrCtrl+="))?,
            &MenuItem::with_id(app, "zoom-out", "缩小", true, Some("CmdOrCtrl+-"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, Some("进入全屏"))?,
        ],
    )?;

    let window_submenu = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        "窗口",
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some("最小化"))?,
            &PredefinedMenuItem::zoom(app, Some("缩放"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, Some("关闭窗口"))?,
        ],
    )?;

    let help_submenu = Submenu::with_id_and_items(
        app,
        HELP_SUBMENU_ID,
        "帮助",
        true,
        &[
            &MenuItem::with_id(app, "open-docs", "使用文档", true, None::<&str>)?,
            &MenuItem::with_id(app, "export-diagnostics", "导出诊断信息", true, None::<&str>)?,
        ],
    )?;

    Menu::with_items(
        app,
        &[
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            &view_submenu,
            &window_submenu,
            &help_submenu,
        ],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_zoom_level_cleanly() {
        assert_eq!(next_zoom_level(1.0, "in"), 1.1);
        assert_eq!(next_zoom_level(1.0, "out"), 0.9);
        assert_eq!(next_zoom_level(1.3, "reset"), 1.0);
        assert_eq!(next_zoom_level(1.6, "in"), ZOOM_MAX);
        assert_eq!(next_zoom_level(0.7, "out"), ZOOM_MIN);
    }

    #[test]
    fn maps_menu_ids_without_overlap() {
        assert_eq!(menu_id_to_frontend_action("open-folder"), Some("open-folder"));
        assert_eq!(menu_id_to_frontend_action("detach-canvas"), Some("detach-canvas"));
        assert_eq!(menu_id_to_frontend_action("zoom-in"), None);
        assert_eq!(menu_id_to_zoom_action("zoom-in"), Some("in"));
        assert_eq!(menu_id_to_zoom_action("zoom-reset"), Some("reset"));
        assert_eq!(menu_id_to_zoom_action("unknown"), None);
    }
}
