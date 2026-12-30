#[cfg(target_os = "windows")]
use std::sync::OnceLock;
use tauri::utils::config::WindowEffectsConfig;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use tauri::window::{Effect, EffectsBuilder};
#[cfg(target_os = "macos")]
use tauri::window::EffectState;
use tauri::{AppHandle, Manager, Runtime, Theme, WebviewWindow, WebviewWindowBuilder};

pub const QUICK_ENTRY_CORNER_RADIUS: f64 = 14.0;

/// 判断 Windows 版本号是否为 Windows 11 及以上（build >= 22000 才支持原生 Mica）。
#[cfg(any(target_os = "windows", test))]
pub fn is_windows_11_build(major: u32, build: u32) -> bool {
    major > 10 || (major == 10 && build >= 22_000)
}

#[cfg(target_os = "windows")]
fn detect_windows_11() -> bool {
    static IS_WIN11: OnceLock<bool> = OnceLock::new();
    *IS_WIN11.get_or_init(|| {
        #[repr(C)]
        struct OsVersionInfoW {
            dw_os_version_info_size: u32,
            dw_major_version: u32,
            dw_minor_version: u32,
            dw_build_number: u32,
            dw_platform_id: u32,
            sz_csd_version: [u16; 128],
        }
        #[link(name = "ntdll")]
        extern "system" {
            fn RtlGetVersion(lp_version_information: *mut OsVersionInfoW) -> i32;
        }
        let mut info = OsVersionInfoW {
            dw_os_version_info_size: std::mem::size_of::<OsVersionInfoW>() as u32,
            dw_major_version: 0,
            dw_minor_version: 0,
            dw_build_number: 0,
            dw_platform_id: 0,
            sz_csd_version: [0; 128],
        };
        let status = unsafe { RtlGetVersion(&mut info) };
        status == 0 && is_windows_11_build(info.dw_major_version, info.dw_build_number)
    })
}

/// 当前平台是否启用了原生毛玻璃 / Mica 窗口效果（Windows 10 自动回退不透明无边框）。
pub fn is_vibrancy_supported() -> bool {
    #[cfg(target_os = "macos")]
    {
        true
    }
    #[cfg(target_os = "windows")]
    {
        detect_windows_11()
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        false
    }
}

/// 将前端主题字符串解析为 Tauri 原生窗口主题。
pub fn parse_theme(raw: Option<&str>) -> Option<Theme> {
    match raw.map(str::trim) {
        Some("light") => Some(Theme::Light),
        Some("dark") => Some(Theme::Dark),
        _ => None,
    }
}

/// 构造当前平台对应的原生 Vibrancy / Mica 效果配置。
/// - macOS：`Effect::Sidebar` + `EffectState::FollowsWindowActiveState`（可选圆角）
/// - Windows：`Effect::Mica` / `MicaDark` / `MicaLight`（Win10 底层自动安全忽略）
/// - Linux / 其他：`None`
pub fn platform_window_effects(
    theme: Option<Theme>,
    radius: Option<f64>,
) -> Option<WindowEffectsConfig> {
    #[cfg(target_os = "macos")]
    {
        let _ = theme;
        let mut builder = EffectsBuilder::new()
            .effect(Effect::Sidebar)
            .state(EffectState::FollowsWindowActiveState);
        if let Some(r) = radius {
            builder = builder.radius(r);
        }
        Some(builder.build())
    }

    #[cfg(target_os = "windows")]
    {
        let _ = radius;
        if !detect_windows_11() {
            return None;
        }
        let effect = match theme {
            Some(Theme::Dark) => Effect::MicaDark,
            Some(Theme::Light) => Effect::MicaLight,
            _ => Effect::Mica,
        };
        Some(EffectsBuilder::new().effect(effect).build())
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let _ = (theme, radius);
        None
    }
}

/// 为标准工作台窗口（`main` / `project-*` / `canvas`）统一应用原生顶栏风格与 Vibrancy/Mica。
pub fn configure_window_chrome<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
    theme: Option<Theme>,
) -> WebviewWindowBuilder<'a, R, M> {
    #[cfg(target_os = "macos")]
    {
        let mut b = builder
            .decorations(true)
            .hidden_title(true)
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .transparent(true);
        if let Some(effects) = platform_window_effects(theme, None) {
            b = b.effects(effects);
        }
        b
    }

    #[cfg(target_os = "windows")]
    {
        let mut b = builder.decorations(false);
        if let Some(effects) = platform_window_effects(theme, None) {
            b = b.transparent(true).effects(effects);
        }
        b
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let _ = theme;
        builder.decorations(true)
    }
}

/// 为 Quick Entry 浮窗应用原生毛玻璃/Mica（保持无边框）。
pub fn configure_quick_entry_vibrancy<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
    theme: Option<Theme>,
) -> WebviewWindowBuilder<'a, R, M> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        if let Some(effects) = platform_window_effects(theme, Some(QUICK_ENTRY_CORNER_RADIUS)) {
            builder.transparent(true).effects(effects)
        } else {
            builder
        }
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let _ = theme;
        builder
    }
}

/// 在窗口创建后应用当前主题（含 Windows Mica 明暗同步）。
pub fn apply_theme_to_window(window: &WebviewWindow, theme: Option<Theme>) {
    let _ = window.set_theme(theme);
    #[cfg(target_os = "windows")]
    {
        let radius = if window.label() == "quick-entry" {
            Some(QUICK_ENTRY_CORNER_RADIUS)
        } else {
            None
        };
        if let Some(effects) = platform_window_effects(theme, radius) {
            let _ = window.set_effects(effects);
        }
    }
}

/// 将主题同步到所有已打开窗口（`main`、`project-*`、`canvas`、`quick-entry`）。
pub fn sync_theme_to_all_windows(app: &AppHandle, theme: Option<Theme>) {
    for win in app.webview_windows().values() {
        apply_theme_to_window(win, theme);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_theme_values_cleanly() {
        assert_eq!(parse_theme(Some("light")), Some(Theme::Light));
        assert_eq!(parse_theme(Some(" dark ")), Some(Theme::Dark));
        assert_eq!(parse_theme(Some("system")), None);
        assert_eq!(parse_theme(None), None);
    }

    #[test]
    fn builds_platform_vibrancy_effects() {
        let cfg = platform_window_effects(Some(Theme::Dark), Some(14.0));
        #[cfg(target_os = "macos")]
        {
            let cfg = cfg.expect("macOS should produce sidebar vibrancy effects");
            assert_eq!(cfg.effects, vec![Effect::Sidebar]);
            assert_eq!(cfg.state, Some(EffectState::FollowsWindowActiveState));
            assert_eq!(cfg.radius, Some(14.0));
            assert!(is_vibrancy_supported());
        }
        #[cfg(target_os = "windows")]
        {
            if is_vibrancy_supported() {
                let cfg = cfg.expect("Windows 11 should produce Mica effects");
                assert_eq!(cfg.effects, vec![Effect::MicaDark]);
            } else {
                assert!(cfg.is_none());
            }
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            assert!(cfg.is_none());
            assert!(!is_vibrancy_supported());
        }
        assert!(!is_windows_11_build(10, 19045));
        assert!(is_windows_11_build(10, 22000));
        assert!(is_windows_11_build(11, 100));
    }
}
