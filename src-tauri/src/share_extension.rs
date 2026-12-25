use serde::Serialize;
use std::path::{Path, PathBuf};

pub const SHARE_EXTENSION_BUNDLE_ID: &str = "xyz.wumingai.wechatrelay.ShareExtension";
#[cfg(target_os = "macos")]
const SHARE_EXTENSION_APPEX_NAME: &str = "WeChatRelayShareExtension.appex";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ShareExtensionStatus {
    pub supported: bool,
    pub appex_bundled: bool,
    pub registered: bool,
    pub enabled: bool,
    /// One of: "enabled", "disabled", "not_registered", "not_bundled", "unsupported"
    pub state: String,
    pub plugin_path: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginkitRecord {
    pub prefix: String,
    pub bundle_id: String,
    pub version: Option<String>,
    pub path: Option<String>,
    pub enabled: bool,
    pub explicitly_disabled: bool,
}

/// Parses output from `pluginkit -m -i <bundle_id> -A -D -v`.
///
/// Example lines:
/// - Unelected (newly installed third-party Share Extension, default OFF on macOS):
///   `     xyz.wumingai.wechatrelay.ShareExtension(0.3.0)\t<UUID>\t<timestamp>\t/Applications/WeChatRelay.app/...`
/// - Enabled:
///   `+    xyz.wumingai.wechatrelay.ShareExtension(0.3.0)\t<UUID>\t<timestamp>\t/Applications/WeChatRelay.app/...`
/// - Explicitly disabled:
///   `-    xyz.wumingai.wechatrelay.ShareExtension(0.3.0)\t<UUID>\t<timestamp>\t/Applications/WeChatRelay.app/...`
pub fn parse_pluginkit_output(stdout: &str, bundle_id: &str) -> Vec<PluginkitRecord> {
    let mut records = Vec::new();
    for line in stdout.lines() {
        if line.trim().is_empty() || line.trim_start().starts_with('(') {
            continue;
        }
        // Find where the bundle identifier begins in the line.
        let Some(id_pos) = line.find(bundle_id) else {
            continue;
        };
        let prefix = line[..id_pos].to_string();
        let rest = &line[id_pos..];

        // Extract optional "(version)" immediately following bundle_id
        let after_id = &rest[bundle_id.len()..];
        let version = if let Some(stripped) = after_id.strip_prefix('(') {
            stripped.split(')').next().map(|s| s.to_string())
        } else {
            None
        };

        // Tab-separated columns in `-v` output put the bundle path in the last column
        let path = line
            .split('\t')
            .rev()
            .find(|col| col.trim().starts_with('/'))
            .map(|s| s.trim().to_string());

        let enabled = prefix.contains('+');
        let explicitly_disabled = prefix.contains('-');

        records.push(PluginkitRecord {
            prefix,
            bundle_id: bundle_id.to_string(),
            version,
            path,
            enabled,
            explicitly_disabled,
        });
    }
    records
}

/// Evaluates the effective `ShareExtensionStatus` on macOS from the detected `.appex` path
/// and parsed `pluginkit` records.
pub fn evaluate_macos_status(
    bundled_appex: Option<&Path>,
    records: &[PluginkitRecord],
) -> ShareExtensionStatus {
    let appex_bundled = bundled_appex.is_some();
    let bundled_str = bundled_appex.map(|p| p.to_string_lossy().to_string());

    if records.is_empty() {
        return if appex_bundled {
            ShareExtensionStatus {
                supported: true,
                appex_bundled: true,
                registered: false,
                enabled: false,
                state: "not_registered".to_string(),
                plugin_path: bundled_str,
                detail: Some("共享扩展尚未注册到系统 PlugInKit，可点击「一键启用」自动注册并开启。".to_string()),
            }
        } else {
            ShareExtensionStatus {
                supported: true,
                appex_bundled: false,
                registered: false,
                enabled: false,
                state: "not_bundled".to_string(),
                plugin_path: None,
                detail: Some("当前运行环境未包含内嵌的 ShareExtension.appex（开发模式或未完整打包）。".to_string()),
            }
        };
    }

    // Prefer the record matching the bundled appex path, then /Applications, then any enabled record.
    let chosen = records
        .iter()
        .find(|r| {
            bundled_str
                .as_deref()
                .zip(r.path.as_deref())
                .map(|(a, b)| a == b)
                .unwrap_or(false)
        })
        .or_else(|| {
            records
                .iter()
                .find(|r| r.path.as_deref().map(|p| p.starts_with("/Applications/")).unwrap_or(false))
        })
        .or_else(|| records.iter().find(|r| r.enabled))
        .unwrap_or(&records[0]);

    let plugin_path = chosen.path.clone().or(bundled_str);
    if chosen.enabled {
        ShareExtensionStatus {
            supported: true,
            appex_bundled: appex_bundled || chosen.path.is_some(),
            registered: true,
            enabled: true,
            state: "enabled".to_string(),
            plugin_path,
            detail: Some("已在 macOS 共享菜单中启用，可在微信「合并转发 → 其他应用 → 选择电脑中的应用」直接选择 WeChatRelay。".to_string()),
        }
    } else {
        let reason = if chosen.explicitly_disabled {
            "共享扩展在系统设置中处于关闭状态，微信转发菜单不会显示 WeChatRelay。"
        } else {
            "共享扩展已注册但尚未启用（macOS 默认不自动勾选新安装扩展），微信转发菜单暂不显示 WeChatRelay。"
        };
        ShareExtensionStatus {
            supported: true,
            appex_bundled: appex_bundled || chosen.path.is_some(),
            registered: true,
            enabled: false,
            state: "disabled".to_string(),
            plugin_path,
            detail: Some(reason.to_string()),
        }
    }
}

#[cfg(target_os = "macos")]
pub fn find_bundled_appex() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        // Expected layout: WeChatRelay.app/Contents/MacOS/wechat-relay-app
        if let Some(contents_dir) = exe.parent().and_then(|p| p.parent()) {
            let candidate = contents_dir
                .join("PlugIns")
                .join(SHARE_EXTENSION_APPEX_NAME);
            if candidate.is_dir() {
                return Some(candidate);
            }
        }
    }
    let fallback = PathBuf::from("/Applications/WeChatRelay.app")
        .join("Contents")
        .join("PlugIns")
        .join(SHARE_EXTENSION_APPEX_NAME);
    if fallback.is_dir() {
        return Some(fallback);
    }
    None
}

#[cfg(target_os = "macos")]
fn query_pluginkit_records() -> Vec<PluginkitRecord> {
    let output = std::process::Command::new("/usr/bin/pluginkit")
        .args(["-m", "-i", SHARE_EXTENSION_BUNDLE_ID, "-A", "-D", "-v"])
        .output();
    match output {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            parse_pluginkit_output(&stdout, SHARE_EXTENSION_BUNDLE_ID)
        }
        Err(_) => Vec::new(),
    }
}

#[cfg(target_os = "macos")]
pub fn check_status() -> ShareExtensionStatus {
    let bundled = find_bundled_appex();
    let records = query_pluginkit_records();
    evaluate_macos_status(bundled.as_deref(), &records)
}

#[cfg(not(target_os = "macos"))]
pub fn check_status() -> ShareExtensionStatus {
    ShareExtensionStatus {
        supported: false,
        appex_bundled: false,
        registered: false,
        enabled: false,
        state: "unsupported".to_string(),
        plugin_path: None,
        detail: None,
    }
}

#[cfg(target_os = "macos")]
pub fn enable_extension() -> Result<ShareExtensionStatus, String> {
    let bundled = find_bundled_appex();
    let current = evaluate_macos_status(bundled.as_deref(), &query_pluginkit_records());

    if !current.registered {
        if let Some(ref appex) = bundled {
            let _ = std::process::Command::new("/usr/bin/pluginkit")
                .arg("-a")
                .arg(appex)
                .output();
        }
    }

    let mut elect = std::process::Command::new("/usr/bin/pluginkit")
        .args(["-e", "use", "-i", SHARE_EXTENSION_BUNDLE_ID])
        .output()
        .map_err(|e| format!("无法执行 pluginkit：{e}"))?;

    // If election failed and we have an embedded appex, try registering first then retrying.
    if !elect.status.success() {
        if let Some(ref appex) = bundled {
            let _ = std::process::Command::new("/usr/bin/pluginkit")
                .arg("-a")
                .arg(appex)
                .output();
            elect = std::process::Command::new("/usr/bin/pluginkit")
                .args(["-e", "use", "-i", SHARE_EXTENSION_BUNDLE_ID])
                .output()
                .map_err(|e| format!("无法执行 pluginkit：{e}"))?;
        }
    }

    if !elect.status.success() {
        let stderr = String::from_utf8_lossy(&elect.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "pluginkit 启用共享扩展失败，请前往「系统设置 → 通用 → 登录项与扩展 → 共享」手动勾选 WeChatRelay。".to_string()
        } else {
            format!("启用共享扩展失败：{stderr}")
        });
    }

    Ok(check_status())
}

#[cfg(not(target_os = "macos"))]
pub fn enable_extension() -> Result<ShareExtensionStatus, String> {
    Ok(check_status())
}

/// Called quietly during macOS app startup: ensures the embedded ShareExtension is registered
/// and elected (`+`) in PlugInKit so WeChat's "其他应用 → 选择电脑中的应用" shows WeChatRelay immediately.
#[cfg(target_os = "macos")]
pub fn ensure_enabled_on_startup() -> ShareExtensionStatus {
    let Some(appex) = find_bundled_appex() else {
        return check_status();
    };
    let status = evaluate_macos_status(Some(&appex), &query_pluginkit_records());
    if status.enabled {
        return status;
    }
    enable_extension().unwrap_or_else(|_| check_status())
}

#[cfg(not(target_os = "macos"))]
pub fn ensure_enabled_on_startup() -> ShareExtensionStatus {
    check_status()
}

#[cfg(target_os = "macos")]
pub fn open_system_settings() -> Result<(), String> {
    let primary = std::process::Command::new("open")
        .arg("x-apple.systempreferences:com.apple.ExtensionsPreferences?Sharing")
        .status();
    if matches!(primary, Ok(s) if s.success()) {
        return Ok(());
    }
    std::process::Command::new("open")
        .arg("x-apple.systempreferences:com.apple.LoginItems-Settings.extension")
        .spawn()
        .map_err(|e| format!("无法打开系统设置：{e}"))?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub fn open_system_settings() -> Result<(), String> {
    Err("仅 macOS 支持打开共享扩展系统设置".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_unelected_newly_installed_extension_as_disabled() {
        // Real pluginkit output captured on macOS after fresh DMG install (prefix is spaces, not '+')
        let sample = "     xyz.wumingai.wechatrelay.ShareExtension(0.3.0)\t06B57CC6-B1CD-4657-BD3A-E3F26535B91A\t2026-12-25 05:32:18 +0000\t/Applications/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex\n (1 plug-in)\n";
        let records = parse_pluginkit_output(sample, SHARE_EXTENSION_BUNDLE_ID);
        assert_eq!(records.len(), 1);
        assert!(!records[0].enabled);
        assert!(!records[0].explicitly_disabled);
        assert_eq!(records[0].version.as_deref(), Some("0.3.0"));
        assert_eq!(
            records[0].path.as_deref(),
            Some("/Applications/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex")
        );

        let appex = Path::new("/Applications/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex");
        let status = evaluate_macos_status(Some(appex), &records);
        assert!(status.registered);
        assert!(!status.enabled);
        assert_eq!(status.state, "disabled");
    }

    #[test]
    fn parses_enabled_extension_with_plus_prefix() {
        let sample = "+    xyz.wumingai.wechatrelay.ShareExtension(0.3.0)\t06B57CC6-B1CD-4657-BD3A-E3F26535B91A\t2026-12-25 05:32:18 +0000\t/Applications/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex\n";
        let records = parse_pluginkit_output(sample, SHARE_EXTENSION_BUNDLE_ID);
        assert_eq!(records.len(), 1);
        assert!(records[0].enabled);

        let appex = Path::new("/Applications/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex");
        let status = evaluate_macos_status(Some(appex), &records);
        assert!(status.registered);
        assert!(status.enabled);
        assert_eq!(status.state, "enabled");
    }

    #[test]
    fn parses_explicitly_disabled_extension_with_minus_prefix() {
        let sample = "-    xyz.wumingai.wechatrelay.ShareExtension(0.3.0)\t06B57CC6-B1CD-4657-BD3A-E3F26535B91A\t2026-12-25 05:32:18 +0000\t/Applications/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex\n";
        let records = parse_pluginkit_output(sample, SHARE_EXTENSION_BUNDLE_ID);
        assert_eq!(records.len(), 1);
        assert!(!records[0].enabled);
        assert!(records[0].explicitly_disabled);

        let status = evaluate_macos_status(None, &records);
        assert_eq!(status.state, "disabled");
        assert!(status.detail.unwrap().contains("关闭状态"));
    }

    #[test]
    fn prefers_applications_bundle_when_dmg_duplicate_exists() {
        let sample = concat!(
            "     xyz.wumingai.wechatrelay.ShareExtension(0.3.0)\tAAAA\t2026-12-25 05:31:00 +0000\t/Volumes/WeChatRelay/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex\n",
            "+    xyz.wumingai.wechatrelay.ShareExtension(0.3.0)\tBBBB\t2026-12-25 05:32:18 +0000\t/Applications/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex\n",
        );
        let records = parse_pluginkit_output(sample, SHARE_EXTENSION_BUNDLE_ID);
        assert_eq!(records.len(), 2);
        let appex = Path::new("/Applications/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex");
        let status = evaluate_macos_status(Some(appex), &records);
        assert!(status.enabled);
        assert_eq!(
            status.plugin_path.as_deref(),
            Some("/Applications/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex")
        );
    }

    #[test]
    fn reports_not_registered_when_appex_exists_but_pluginkit_is_empty() {
        let appex = Path::new("/Applications/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex");
        let status = evaluate_macos_status(Some(appex), &[]);
        assert!(status.appex_bundled);
        assert!(!status.registered);
        assert!(!status.enabled);
        assert_eq!(status.state, "not_registered");
    }
}
