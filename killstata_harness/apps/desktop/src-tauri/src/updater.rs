use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;
use tauri::Url;

const RELEASES_LATEST_API: &str = "https://api.github.com/repos/dean-create/Kausal/releases/latest";
const UPDATER_LATEST_JSON: &str =
    "https://github.com/dean-create/Kausal/releases/latest/download/latest.json";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateInfo {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: String,
    pub release_url: String,
    pub mode: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateCheckResponse {
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update: Option<DesktopUpdateInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateInstallResult {
    pub ok: bool,
    pub mode: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Deserialize)]
struct GithubRelease {
    tag_name: String,
    html_url: String,
}

#[derive(Debug, Deserialize)]
pub struct UpdaterPlatformAsset {
    pub signature: String,
    pub url: String,
}

#[derive(Debug, Deserialize)]
pub struct UpdaterManifest {
    pub version: String,
    pub notes: Option<String>,
    pub platforms: HashMap<String, UpdaterPlatformAsset>,
}

pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let clean = raw.trim().trim_start_matches(['v', 'V']);
    let core = clean.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().unwrap_or("0").parse().ok()?;
    let patch = parts.next().unwrap_or("0").parse().ok()?;
    Some((major, minor, patch))
}

pub fn updater_pubkey() -> Option<&'static str> {
    option_env!("KAUSAL_UPDATER_PUBKEY")
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub fn current_updater_target() -> &'static str {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "darwin-aarch64"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "darwin-x86_64"
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "windows-x86_64"
    } else if cfg!(all(target_os = "windows", target_arch = "aarch64")) {
        "windows-aarch64"
    } else {
        "linux-x86_64"
    }
}

/// 通过规范化 URL 解析严格校验更新来源，防止 `..` 路径穿越或非官方仓库跳转。
pub fn is_trusted_release_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return false;
    };
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.host_str() != Some("github.com")
    {
        return false;
    }
    let path = parsed.path();
    path.starts_with("/dean-create/Kausal/releases/")
        && !path.split('/').any(|seg| seg == "..")
}

pub fn evaluate_manifest_update(
    current: &str,
    target: &str,
    manifest: &UpdaterManifest,
) -> Option<DesktopUpdateInfo> {
    let cur = parse_semver(current)?;
    let latest = parse_semver(&manifest.version)?;
    if latest <= cur {
        return None;
    }
    let asset = manifest.platforms.get(target)?;
    if asset.signature.trim().is_empty() || !is_trusted_release_url(&asset.url) {
        return None;
    }
    let clean_ver = manifest.version.trim().trim_start_matches(['v', 'V']).to_string();
    // 严格诚实原则：尚未启用端到端签名替换安装前，统一返回 external 模式直接打开发布页，绝不假装下载。
    Some(DesktopUpdateInfo {
        has_update: true,
        current_version: current.to_string(),
        latest_version: clean_ver.clone(),
        release_url: format!("https://github.com/dean-create/Kausal/releases/tag/v{clean_ver}"),
        mode: "external",
        notes: manifest.notes.clone(),
    })
}

/// 检查更新：明确区分 `update` / `up_to_date` / `error`，离线或限流绝不误报「已是最新版本」。
pub fn check_for_update_blocking(current: &str) -> DesktopUpdateCheckResponse {
    let Some(current_tuple) = parse_semver(current) else {
        return DesktopUpdateCheckResponse {
            status: "error",
            update: None,
            error: Some("当前版本号格式无效".into()),
        };
    };
    let ua = format!("Kausal/{current}");

    if updater_pubkey().is_some() {
        if let Ok(resp) = ureq::get(UPDATER_LATEST_JSON)
            .set("Accept", "application/json")
            .set("User-Agent", &ua)
            .timeout(Duration::from_secs(5))
            .call()
        {
            if let Ok(manifest) = resp.into_json::<UpdaterManifest>() {
                if let Some(info) =
                    evaluate_manifest_update(current, current_updater_target(), &manifest)
                {
                    return DesktopUpdateCheckResponse {
                        status: "update",
                        update: Some(info),
                        error: None,
                    };
                }
                return DesktopUpdateCheckResponse {
                    status: "up_to_date",
                    update: None,
                    error: None,
                };
            }
        }
    }

    let resp = match ureq::get(RELEASES_LATEST_API)
        .set("Accept", "application/vnd.github+json")
        .set("User-Agent", &ua)
        .timeout(Duration::from_secs(5))
        .call()
    {
        Ok(r) => r,
        Err(_) => {
            return DesktopUpdateCheckResponse {
                status: "error",
                update: None,
                error: Some("暂时无法连接更新服务".into()),
            };
        }
    };
    let Ok(release) = resp.into_json::<GithubRelease>() else {
        return DesktopUpdateCheckResponse {
            status: "error",
            update: None,
            error: Some("无法解析版本信息".into()),
        };
    };
    let Some(latest_tuple) = parse_semver(&release.tag_name) else {
        return DesktopUpdateCheckResponse {
            status: "error",
            update: None,
            error: Some("远端版本号格式无效".into()),
        };
    };
    if latest_tuple > current_tuple && is_trusted_release_url(&release.html_url) {
        DesktopUpdateCheckResponse {
            status: "update",
            update: Some(DesktopUpdateInfo {
                has_update: true,
                current_version: current.to_string(),
                latest_version: release.tag_name.trim_start_matches(['v', 'V']).to_string(),
                release_url: release.html_url,
                mode: "external",
                notes: None,
            }),
            error: None,
        }
    } else {
        DesktopUpdateCheckResponse {
            status: "up_to_date",
            update: None,
            error: None,
        }
    }
}

/// 预留应用内安装入口：未启用验签替换安装链路前统一回退外部下载页，绝不执行未验签包。
pub fn install_update_blocking() -> DesktopUpdateInstallResult {
    DesktopUpdateInstallResult {
        ok: false,
        mode: "external",
        error: Some("当前构建尚未启用签名自动更新，请在发布页下载新版安装包。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_semver_tags() {
        assert_eq!(parse_semver("v0.2.20"), Some((0, 2, 20)));
        assert_eq!(parse_semver("0.2.19"), Some((0, 2, 19)));
        assert_eq!(parse_semver("v1.0.0-beta.1"), Some((1, 0, 0)));
        assert!(parse_semver("v0.2.20") > parse_semver("0.2.19"));
    }

    #[test]
    fn validates_release_url_and_blocks_path_traversal() {
        assert!(is_trusted_release_url(
            "https://github.com/dean-create/Kausal/releases/tag/v0.2.20"
        ));
        assert!(!is_trusted_release_url(
            "https://github.com/dean-create/Kausal/../../evil/repo"
        ));
        assert!(!is_trusted_release_url(
            "https://github.com/other/repo/releases/tag/v1.0.0"
        ));
        assert!(!is_trusted_release_url(
            "http://github.com/dean-create/Kausal/releases/tag/v0.2.20"
        ));
    }

    #[test]
    fn evaluates_signed_manifest_and_rejects_untrusted_urls() {
        let mut platforms = HashMap::new();
        platforms.insert(
            "darwin-aarch64".into(),
            UpdaterPlatformAsset {
                signature: "dW50cnVzdGVkIGNvbW1lbnQ=".into(),
                url: "https://github.com/dean-create/Kausal/releases/download/v0.2.21/Kausal-macOS-arm64.app.tar.gz".into(),
            },
        );
        let manifest = UpdaterManifest {
            version: "0.2.21".into(),
            notes: Some("修复与体验优化".into()),
            platforms,
        };
        let ok = evaluate_manifest_update("0.2.20", "darwin-aarch64", &manifest)
            .expect("should detect update");
        assert_eq!(ok.mode, "external");
        assert_eq!(ok.latest_version, "0.2.21");
        assert!(evaluate_manifest_update("0.2.21", "darwin-aarch64", &manifest).is_none());
        assert!(evaluate_manifest_update("0.2.20", "windows-x86_64", &manifest).is_none());

        let mut evil_platforms = HashMap::new();
        evil_platforms.insert(
            "darwin-aarch64".into(),
            UpdaterPlatformAsset {
                signature: "sig".into(),
                url: "https://evil.example/Kausal.tar.gz".into(),
            },
        );
        let evil = UpdaterManifest {
            version: "9.9.9".into(),
            notes: None,
            platforms: evil_platforms,
        };
        assert!(evaluate_manifest_update("0.2.20", "darwin-aarch64", &evil).is_none());
    }

    #[test]
    fn unsigned_build_falls_back_cleanly() {
        let res = install_update_blocking();
        assert!(!res.ok);
        assert_eq!(res.mode, "external");
    }
}
