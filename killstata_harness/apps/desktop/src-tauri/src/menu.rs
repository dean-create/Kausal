use serde::Deserialize;
use std::collections::HashSet;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::AppHandle;
#[cfg(target_os = "macos")]
use tauri::menu::{AboutMetadata, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID};

pub const ZOOM_MIN: f64 = 0.7;
pub const ZOOM_MAX: f64 = 1.6;
pub const ZOOM_STEP: f64 = 0.1;

pub const MAX_CONTEXT_MENU_ITEMS: usize = 32;
pub const MAX_CONTEXT_LABEL_CHARS: usize = 120;
pub const CONTEXT_MENU_PREFIX: &str = "ctx:";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextMenuItemInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub label: String,
    pub enabled: Option<bool>,
    pub separator: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValidatedContextMenuItem {
    Separator,
    Action {
        full_id: String,
        label: String,
        enabled: bool,
    },
}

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

/// 将原生菜单 ID 映射为前端 `menu-action` 动作名；缩放与退出动作直接在宿主处理。
pub fn menu_id_to_frontend_action(id: &str) -> Option<&'static str> {
    match id {
        "new-window" => Some("new-window"),
        "new-research" => Some("new-research"),
        "open-folder" => Some("open-folder"),
        "open-settings" => Some("open-settings"),
        "open-environment" => Some("open-environment"),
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

/// 校验菜单请求 ID / 菜单项 ID 仅包含安全字符（禁止冒号、空白与控制字符）。
pub fn is_valid_context_token(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 80
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 清理右键菜单项文案：剔除控制字符、首尾空白并按 UTF-8 字符边界限长。
pub fn sanitize_context_label(raw: &str) -> Result<String, String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_CONTEXT_LABEL_CHARS)
        .collect();
    if cleaned.is_empty() {
        return Err("右键菜单项文案不能为空".into());
    }
    Ok(cleaned)
}

/// 构造 `ctx:<request_id>:<item_id>` 格式的原生右键菜单 ID。
pub fn encode_context_menu_id(request_id: &str, item_id: &str) -> Result<String, String> {
    let req = request_id.trim();
    let item = item_id.trim();
    if !is_valid_context_token(req) {
        return Err("右键菜单请求标识无效".into());
    }
    if !is_valid_context_token(item) {
        return Err("右键菜单项标识无效".into());
    }
    Ok(format!("{CONTEXT_MENU_PREFIX}{req}:{item}"))
}

/// 解析 `ctx:<request_id>:<item_id>`，严格校验两段均为安全 token。
pub fn parse_context_menu_id(raw: &str) -> Option<(&str, &str)> {
    let rest = raw.strip_prefix(CONTEXT_MENU_PREFIX)?;
    let (req_id, item_id) = rest.split_once(':')?;
    if is_valid_context_token(req_id) && is_valid_context_token(item_id) {
        Some((req_id, item_id))
    } else {
        None
    }
}

/// 校验并规整右键菜单项列表（上限 32 项，防重复 ID 与空菜单）。
pub fn validate_context_menu_items(
    request_id: &str,
    items: &[ContextMenuItemInput],
) -> Result<Vec<ValidatedContextMenuItem>, String> {
    let req = request_id.trim();
    if !is_valid_context_token(req) {
        return Err("右键菜单请求标识无效".into());
    }
    if items.is_empty() {
        return Err("右键菜单不能为空".into());
    }
    if items.len() > MAX_CONTEXT_MENU_ITEMS {
        return Err(format!("右键菜单项超过 {MAX_CONTEXT_MENU_ITEMS} 项上限"));
    }

    let mut out = Vec::with_capacity(items.len());
    let mut seen_ids = HashSet::new();
    let mut has_action = false;

    for item in items {
        if item.separator.unwrap_or(false) {
            out.push(ValidatedContextMenuItem::Separator);
            continue;
        }
        let item_id = item.id.trim();
        let full_id = encode_context_menu_id(req, item_id)?;
        if !seen_ids.insert(item_id.to_string()) {
            return Err("右键菜单包含重复的菜单项标识".into());
        }
        let label = sanitize_context_label(&item.label)?;
        has_action = true;
        out.push(ValidatedContextMenuItem::Action {
            full_id,
            label,
            enabled: item.enabled.unwrap_or(true),
        });
    }

    if !has_action {
        return Err("右键菜单至少需要一个菜单项".into());
    }
    Ok(out)
}

/// 根据校验后的菜单项构建原生 OS 弹出菜单。
pub fn build_context_menu(
    app: &AppHandle,
    request_id: &str,
    items: &[ContextMenuItemInput],
) -> Result<Menu<tauri::Wry>, String> {
    let validated = validate_context_menu_items(request_id, items)?;
    let menu = Menu::new(app).map_err(|e| format!("无法创建右键菜单：{e}"))?;
    for entry in validated {
        match entry {
            ValidatedContextMenuItem::Separator => {
                let sep = PredefinedMenuItem::separator(app)
                    .map_err(|e| format!("无法创建菜单分隔线：{e}"))?;
                menu.append(&sep)
                    .map_err(|e| format!("无法添加菜单分隔线：{e}"))?;
            }
            ValidatedContextMenuItem::Action {
                full_id,
                label,
                enabled,
            } => {
                let mi = MenuItem::with_id(app, full_id, label, enabled, None::<&str>)
                    .map_err(|e| format!("无法创建右键菜单项：{e}"))?;
                menu.append(&mi)
                    .map_err(|e| format!("无法添加右键菜单项：{e}"))?;
            }
        }
    }
    Ok(menu)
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
            &MenuItem::with_id(app, "open-environment", "计算环境…", true, None::<&str>)?,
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
            &MenuItem::with_id(app, "new-window", "新建窗口", true, Some("CmdOrCtrl+N"))?,
            &MenuItem::with_id(
                app,
                "new-research",
                "新建研究",
                true,
                Some("CmdOrCtrl+Shift+K"),
            )?,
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
        assert_eq!(menu_id_to_frontend_action("new-window"), Some("new-window"));
        assert_eq!(
            menu_id_to_frontend_action("new-research"),
            Some("new-research")
        );
        assert_eq!(
            menu_id_to_frontend_action("open-environment"),
            Some("open-environment")
        );
        assert_eq!(
            menu_id_to_frontend_action("open-folder"),
            Some("open-folder")
        );
        assert_eq!(
            menu_id_to_frontend_action("detach-canvas"),
            Some("detach-canvas")
        );
        assert_eq!(menu_id_to_frontend_action("zoom-in"), None);
        assert_eq!(menu_id_to_frontend_action("quit-app"), None);
        assert_eq!(menu_id_to_zoom_action("zoom-in"), Some("in"));
        assert_eq!(menu_id_to_zoom_action("zoom-reset"), Some("reset"));
        assert_eq!(menu_id_to_zoom_action("unknown"), None);
    }

    #[test]
    fn encodes_and_parses_context_menu_ids_strictly() {
        let encoded = encode_context_menu_id("req_01-abc", "open_in_new_window")
            .expect("valid tokens should encode");
        assert_eq!(encoded, "ctx:req_01-abc:open_in_new_window");
        assert_eq!(
            parse_context_menu_id(&encoded),
            Some(("req_01-abc", "open_in_new_window"))
        );

        // 反例：非法字符、多冒号注入、空段、非 ctx 前缀
        assert!(encode_context_menu_id("req:bad", "item").is_err());
        assert!(encode_context_menu_id("req", "item:evil").is_err());
        assert!(encode_context_menu_id("", "item").is_err());
        assert!(encode_context_menu_id("req", "../etc").is_err());
        assert_eq!(parse_context_menu_id("other:req:item"), None);
        assert_eq!(parse_context_menu_id("ctx:req:item:extra"), None);
        assert_eq!(parse_context_menu_id("ctx::item"), None);
        assert_eq!(parse_context_menu_id("ctx:req:"), None);
        assert_eq!(parse_context_menu_id("ctx:req only"), None);
    }

    #[test]
    fn validates_context_menu_items_and_enforces_limits() {
        let valid = vec![
            ContextMenuItemInput {
                id: "open-new".into(),
                label: " 在新窗口打开\n".into(),
                enabled: Some(true),
                separator: None,
            },
            ContextMenuItemInput {
                id: String::new(),
                label: String::new(),
                enabled: None,
                separator: Some(true),
            },
            ContextMenuItemInput {
                id: "delete".into(),
                label: "永久删除".into(),
                enabled: Some(false),
                separator: None,
            },
        ];
        let parsed =
            validate_context_menu_items("req-42", &valid).expect("valid items should pass");
        assert_eq!(
            parsed,
            vec![
                ValidatedContextMenuItem::Action {
                    full_id: "ctx:req-42:open-new".into(),
                    label: "在新窗口打开".into(),
                    enabled: true,
                },
                ValidatedContextMenuItem::Separator,
                ValidatedContextMenuItem::Action {
                    full_id: "ctx:req-42:delete".into(),
                    label: "永久删除".into(),
                    enabled: false,
                },
            ]
        );

        // 反例：空菜单、纯分隔线、重复 ID、超 32 项、非法请求 ID、空标签
        assert!(validate_context_menu_items("req-1", &[]).is_err());
        assert!(validate_context_menu_items(
            "req-1",
            &[ContextMenuItemInput {
                id: String::new(),
                label: String::new(),
                enabled: None,
                separator: Some(true),
            }]
        )
        .is_err());
        assert!(validate_context_menu_items(
            "req-1",
            &[
                ContextMenuItemInput {
                    id: "dup".into(),
                    label: "A".into(),
                    enabled: None,
                    separator: None,
                },
                ContextMenuItemInput {
                    id: "dup".into(),
                    label: "B".into(),
                    enabled: None,
                    separator: None,
                },
            ]
        )
        .is_err());
        let too_many: Vec<ContextMenuItemInput> = (0..=MAX_CONTEXT_MENU_ITEMS)
            .map(|i| ContextMenuItemInput {
                id: format!("item-{i}"),
                label: format!("项 {i}"),
                enabled: Some(true),
                separator: None,
            })
            .collect();
        assert!(validate_context_menu_items("req-over", &too_many).is_err());
        assert!(validate_context_menu_items("bad:req", &valid).is_err());
        assert!(validate_context_menu_items(
            "req-1",
            &[ContextMenuItemInput {
                id: "blank".into(),
                label: " \n\t ".into(),
                enabled: None,
                separator: None,
            }]
        )
        .is_err());
    }
}
