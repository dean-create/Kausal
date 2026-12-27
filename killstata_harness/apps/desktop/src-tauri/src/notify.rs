use std::process::{Command, Stdio};

const MAX_TITLE_CHARS: usize = 80;
const MAX_BODY_CHARS: usize = 240;

/// 清洗通知标题与正文：折叠换行与控制字符、去首尾空白并按 UTF-8 字符安全截断。
pub fn sanitize_notification_text(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut prev_space = true;
    for ch in raw.chars() {
        if ch == '\0' {
            continue;
        }
        let normalized = if ch.is_control() || ch.is_whitespace() {
            ' '
        } else {
            ch
        };
        if normalized == ' ' {
            if prev_space {
                continue;
            }
            prev_space = true;
            out.push(' ');
        } else {
            prev_space = false;
            out.push(normalized);
        }
        if out.chars().count() >= max_chars {
            break;
        }
    }
    out.trim().to_string()
}

/// 跨平台发送原生系统通知（零 shell 拼接，同步回收子进程避免僵尸进程，文本仅经参数数组或环境变量传递）。
pub fn send_os_notification(title: &str, body: &str) -> Result<(), String> {
    if std::env::var("KAUSAL_NO_NOTIFY").as_deref() == Ok("1") {
        return Ok(());
    }
    let clean_title = sanitize_notification_text(title, MAX_TITLE_CHARS);
    let clean_body = sanitize_notification_text(body, MAX_BODY_CHARS);
    if clean_title.is_empty() && clean_body.is_empty() {
        return Err("通知内容为空".into());
    }
    let final_title = if clean_title.is_empty() {
        "Kausal".to_string()
    } else {
        clean_title
    };

    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("/usr/bin/osascript");
        cmd.arg("-e")
            .arg("on run argv")
            .arg("-e")
            .arg("display notification (item 2 of argv) with title (item 1 of argv)")
            .arg("-e")
            .arg("end run")
            .arg("--")
            .arg(&final_title)
            .arg(&clean_body)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = cmd.status().map_err(|e| format!("无法发送系统通知：{e}"))?;
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // 优先使用 PowerShell 已注册 AUMID 确保未从带 AUMID 快捷方式启动时也能正常弹出 Windows 10/11 Toast。
        let ps_script = concat!(
            "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; ",
            "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null; ",
            "$t = [System.Security.SecurityElement]::Escape($env:KAUSAL_NOTIFY_TITLE); ",
            "$b = [System.Security.SecurityElement]::Escape($env:KAUSAL_NOTIFY_BODY); ",
            "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument; ",
            "$xml.LoadXml(\"<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$b</text></binding></visual></toast>\"); ",
            "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml); ",
            "$aumid = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'; ",
            "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast)"
        );
        let mut cmd = Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            ps_script,
        ])
        .env("KAUSAL_NOTIFY_TITLE", &final_title)
        .env("KAUSAL_NOTIFY_BODY", &clean_body)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.status().map_err(|e| format!("无法发送系统通知：{e}"))?;
        return Ok(());
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let mut cmd = Command::new("notify-send");
        cmd.arg("--app-name=Kausal")
            .arg("--")
            .arg(&final_title)
            .arg(&clean_body)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = cmd.status().map_err(|e| format!("无法发送系统通知：{e}"))?;
        return Ok(());
    }
}

#[cfg(test)]
mod tests {
    use super::sanitize_notification_text;

    #[test]
    fn sanitizes_control_chars_and_preserves_utf8_boundaries() {
        assert_eq!(
            sanitize_notification_text("  Kausal\n\r\t\"提示\"  ", 80),
            "Kausal \"提示\""
        );
        assert_eq!(sanitize_notification_text("研究已完成\0测试", 4), "研究已完");
        assert_eq!(sanitize_notification_text("   \n\t  ", 20), "");
    }
}
