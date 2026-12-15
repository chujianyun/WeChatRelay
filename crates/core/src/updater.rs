use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const DEFAULT_UPDATE_MANIFEST_URL: &str = "https://relay.wumingai.xyz/releases.json";
pub const DEFAULT_RELEASES_PAGE_URL: &str = "https://relay.wumingai.xyz/releases/";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub released_at: Option<String>,
    pub notes: Option<String>,
    pub download_url: String,
    pub release_url: String,
}

#[derive(Debug, Deserialize)]
struct RemoteManifest {
    version: String,
    #[serde(rename = "releasedAt")]
    released_at: Option<String>,
    #[serde(rename = "releaseUrl")]
    release_url: Option<String>,
    notes: Option<String>,
    #[serde(default)]
    artifacts: Vec<RemoteArtifact>,
}

#[derive(Debug, Deserialize)]
struct RemoteArtifact {
    id: String,
    url: Option<String>,
}

pub fn current_artifact_id() -> &'static str {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "macos-arm64"
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        "macos-x86_64"
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        "windows-x64"
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        "windows-arm64"
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "aarch64")
    )))]
    {
        "unknown"
    }
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    let parse = |v: &str| -> (u64, u64, u64) {
        let clean = v.trim().trim_start_matches(['v', 'V']);
        let core = clean.split(['-', '+']).next().unwrap_or("");
        let mut parts = core.split('.').map(|p| p.parse::<u64>().unwrap_or(0));
        (
            parts.next().unwrap_or(0),
            parts.next().unwrap_or(0),
            parts.next().unwrap_or(0),
        )
    };
    parse(latest) > parse(current)
}

pub fn check_for_updates() -> Result<UpdateCheckResult> {
    let url = std::env::var("WECHAT_RELAY_UPDATE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_UPDATE_MANIFEST_URL.to_string());
    check_for_updates_from(&url, CURRENT_VERSION)
}

pub fn check_for_updates_from(manifest_url: &str, current_version: &str) -> Result<UpdateCheckResult> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(4))
        .timeout_read(Duration::from_secs(6))
        .user_agent(&format!("WeChatRelay/{current_version}"))
        .build();

    let resp = agent
        .get(manifest_url)
        .call()
        .map_err(|e| anyhow!("无法连接更新服务器: {e}"))?;

    let manifest: RemoteManifest = resp
        .into_json()
        .map_err(|e| anyhow!("解析更新清单失败: {e}"))?;

    let latest = manifest.version.trim().to_string();
    let has_update = is_newer_version(current_version, &latest);
    let release_url = manifest
        .release_url
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_RELEASES_PAGE_URL.to_string());

    let target_id = current_artifact_id();
    let download_url = manifest
        .artifacts
        .iter()
        .find(|a| a.id == target_id)
        .and_then(|a| a.url.as_deref())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| release_url.clone());

    Ok(UpdateCheckResult {
        current_version: current_version.to_string(),
        latest_version: latest,
        has_update,
        released_at: manifest.released_at,
        notes: manifest.notes,
        download_url,
        release_url,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_cleanly() {
        assert!(is_newer_version("0.1.1", "0.1.2"));
        assert!(is_newer_version("0.1.9", "0.2.0"));
        assert!(is_newer_version("v0.1.1", "v1.0.0"));
        assert!(!is_newer_version("0.1.2", "0.1.2"));
        assert!(!is_newer_version("0.2.0", "0.1.9"));
    }
}
