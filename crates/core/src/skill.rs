use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub const SKILL_NAME: &str = "wechat-relay";
pub const SKILL_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const MACOS_BUNDLED_CLI_PATH: &str = "/Applications/WeChatRelay.app/Contents/MacOS/wechat-relay";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillInstallReport {
    pub installed_paths: Vec<PathBuf>,
    #[serde(default)]
    pub skipped_user_modified: Vec<PathBuf>,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillFileStatus {
    pub path: String,
    pub installed: bool,
    pub version: Option<String>,
    pub user_modified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillStatusReport {
    pub current_version: String,
    pub files: Vec<SkillFileStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillUninstallReport {
    pub removed_paths: Vec<PathBuf>,
    pub preserved_user_modified: Vec<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliInstallStatus {
    pub in_path: bool,
    pub resolved_path: Option<String>,
    pub bundled_path: Option<String>,
    pub installed_path: Option<String>,
    pub local_bin_in_path: bool,
    pub path_hint: Option<String>,
}

/// Minimal bootstrap SKILL.md following the ego-browser pattern:
/// resolves `wechat-relay` from PATH first and falls back to the macOS app bundle path
/// so Agents work out of the box even before the user adds CLI to PATH.
pub fn bootstrap_skill_markdown() -> String {
    format!(
        r#"---
name: {SKILL_NAME}
description: Read, clean, redact, and restore WeChat chat records forwarded via WeChatRelay. Use whenever the user refers to recently forwarded WeChat chats, asks to summarize or draft replies from WeChat messages, or wants to restore redacted placeholders like [人物A] or [金额1] back to original values.
metadata:
  version: "{SKILL_VERSION}"
  bootstrap: "true"
---

# WeChatRelay

Before reading or restoring forwarded WeChat chat context, resolve the CLI binary (preferring `PATH`, falling back to the macOS app bundle) and run `skill`:

```bash
RELAY_BIN="$(command -v wechat-relay || ([ -x "{MACOS_BUNDLED_CLI_PATH}" ] && echo "{MACOS_BUNDLED_CLI_PATH}"))"
"$RELAY_BIN" skill
```

Follow the printed live guide matching the installed WeChatRelay version.

Quick commands (using `"$RELAY_BIN"`):
- `"$RELAY_BIN" latest` — get the latest forwarded WeChat chat as Markdown (automatically redacted if the user enabled redaction)
- `"$RELAY_BIN" list` — list recent forwarded batches
- `"$RELAY_BIN" attachments <batch-id|latest>` — get local file paths for images/files in a batch
- `"$RELAY_BIN" ocr <batch-id|latest>` — run system-native offline OCR on image attachments in a batch
- `"$RELAY_BIN" merge <target-batch-id> <source-batch-id>` — merge two batches chronologically with dedup to bypass WeChat's 100-message forward limit
- `"$RELAY_BIN" restore <batch-id|latest> --to-clipboard --text "<reply>"` — restore redacted placeholders directly to the user's clipboard without printing real names/amounts back to the LLM context
"#
    )
}

/// Full live guide printed by `wechat-relay skill`.
pub fn live_skill_guide() -> String {
    format!(
        r#"[wechat-relay:skill] version {SKILL_VERSION}

# WeChatRelay Agent Usage Guide

WeChatRelay is a local, zero-cloud WeChat chat context workbench. When the user forwards messages from WeChat to WeChatRelay, it extracts the ZIP archive locally, formats it as clean Markdown, optionally redacts sensitive entities (names, phones, companies, amounts), and makes it available both in the clipboard and via this CLI.

## Resolving the CLI Binary

Prefer `wechat-relay` from `PATH`; if not found on macOS, fall back to the bundled binary inside WeChatRelay.app:

```bash
RELAY_BIN="$(command -v wechat-relay || ([ -x "{MACOS_BUNDLED_CLI_PATH}" ] && echo "{MACOS_BUNDLED_CLI_PATH}"))"
```

## Commands

1. Read the latest forwarded chat batch (Markdown by default):
   ```bash
   "$RELAY_BIN" latest
   "$RELAY_BIN" latest --format xml
   "$RELAY_BIN" latest --raw   # only use if user explicitly asks for unredacted original
   ```
   - Respect redaction: if the user enabled redaction in WeChatRelay, `latest` outputs the redacted version automatically (`[人物A]`, `[金额1]`, `[机构1]`, etc.). Keep those placeholders intact in your analysis/draft unless asked to restore.

2. List recent forwarded batches:
   ```bash
   "$RELAY_BIN" list --limit 10 --json
   ```

3. Read a specific batch:
   ```bash
   "$RELAY_BIN" show <batch-id> --format md
   ```

4. Inspect image / document attachment paths (so you can read images or PDFs directly):
   ```bash
   "$RELAY_BIN" attachments <batch-id> --json
   ```

5. Restore redacted placeholders in a generated reply or summary (**IMPORTANT PRIVACY RULE**: always use `--to-clipboard` or `--out <file>` so real names/phones/amounts are NEVER printed back to stdout / LLM context):
   ```bash
   "$RELAY_BIN" restore latest --to-clipboard --text "已和[人物A]确认[金额1]方案"
   # or via stdin into clipboard:
   printf "%s" "<generated text>" | "$RELAY_BIN" restore <batch-id> --to-clipboard
   # or write restored final text to a local file:
   printf "%s" "<generated text>" | "$RELAY_BIN" restore latest --out /tmp/reply.md
   ```
   - `--to-clipboard` and `--out` only print a safe summary count to stdout (zero plaintext leakage).

6. Import a WeChat exported `.zip` or `.txt` directly from CLI:
   ```bash
   "$RELAY_BIN" import /path/to/export.zip --redact
   ```

7. Merge two batches chronologically with automatic boundary deduplication (to bypass WeChat's 100-message multi-select forward limit):
   ```bash
   "$RELAY_BIN" merge <target-batch-id> <source-batch-id>
   "$RELAY_BIN" merge <target-batch-id> <source-batch-id> --no-copy --json
   ```

8. Run system-native offline OCR on selected image attachments in a batch:
   ```bash
   "$RELAY_BIN" ocr <batch-id|latest>
   "$RELAY_BIN" ocr <batch-id|latest> --force --json
   ```

[wechat-relay:skill] end of guide
"#
    )
}

fn is_official_bootstrap_skill(content: &str) -> bool {
    content.contains(r#"bootstrap: "true""#) || content.contains("bootstrap: true")
}

fn extract_skill_version(content: &str) -> Option<String> {
    for line in content.lines().take(20) {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("version:") {
            let v = rest.trim().trim_matches('"').trim_matches('\'');
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

fn candidate_skill_paths_in_home(home: &Path) -> Vec<PathBuf> {
    let mut paths = vec![home
        .join(".agents")
        .join("skills")
        .join(SKILL_NAME)
        .join("SKILL.md")];
    let claude_root = home.join(".claude");
    if claude_root.exists() {
        paths.push(claude_root.join("skills").join(SKILL_NAME).join("SKILL.md"));
    }
    paths
}

pub fn check_skill_status_in_home(home: &Path) -> SkillStatusReport {
    let files = candidate_skill_paths_in_home(home)
        .into_iter()
        .map(|path| {
            if let Ok(content) = fs::read_to_string(&path) {
                SkillFileStatus {
                    path: path.display().to_string(),
                    installed: true,
                    version: extract_skill_version(&content),
                    user_modified: !is_official_bootstrap_skill(&content),
                }
            } else {
                SkillFileStatus {
                    path: path.display().to_string(),
                    installed: false,
                    version: None,
                    user_modified: false,
                }
            }
        })
        .collect();
    SkillStatusReport {
        current_version: SKILL_VERSION.to_string(),
        files,
    }
}

pub fn check_skill_status() -> Result<SkillStatusReport> {
    let home = dirs::home_dir().ok_or_else(|| anyhow!("无法定位用户主目录"))?;
    Ok(check_skill_status_in_home(&home))
}

/// Installs the bootstrap SKILL.md into `~/.agents/skills/wechat-relay/SKILL.md`
/// and mirrors into `~/.claude/skills/wechat-relay/SKILL.md` when `~/.claude` exists.
/// Preserves user-modified files unless `force` is true.
pub fn install_agent_skills_in_home(home: &Path, force: bool) -> Result<SkillInstallReport> {
    let content = bootstrap_skill_markdown();
    let mut installed_paths = Vec::new();
    let mut skipped_user_modified = Vec::new();

    for target in candidate_skill_paths_in_home(home) {
        if !force {
            if let Ok(existing) = fs::read_to_string(&target) {
                if !is_official_bootstrap_skill(&existing) {
                    skipped_user_modified.push(target);
                    continue;
                }
            }
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&target, &content)?;
        installed_paths.push(target);
    }

    Ok(SkillInstallReport {
        installed_paths,
        skipped_user_modified,
        version: SKILL_VERSION.to_string(),
    })
}

pub fn install_agent_skills_with_options(force: bool) -> Result<SkillInstallReport> {
    let home = dirs::home_dir().ok_or_else(|| anyhow!("无法定位用户主目录"))?;
    install_agent_skills_in_home(&home, force)
}

pub fn install_agent_skills() -> Result<SkillInstallReport> {
    install_agent_skills_with_options(false)
}

pub fn uninstall_agent_skills_in_home(home: &Path, force: bool) -> Result<SkillUninstallReport> {
    let mut removed_paths = Vec::new();
    let mut preserved_user_modified = Vec::new();

    for target in candidate_skill_paths_in_home(home) {
        if !target.exists() {
            continue;
        }
        if !force {
            if let Ok(existing) = fs::read_to_string(&target) {
                if !is_official_bootstrap_skill(&existing) {
                    preserved_user_modified.push(target);
                    continue;
                }
            }
        }
        fs::remove_file(&target)?;
        if let Some(parent) = target.parent() {
            let _ = fs::remove_dir(parent); // remove dir only if empty
        }
        removed_paths.push(target);
    }

    Ok(SkillUninstallReport {
        removed_paths,
        preserved_user_modified,
    })
}

pub fn uninstall_agent_skills(force: bool) -> Result<SkillUninstallReport> {
    let home = dirs::home_dir().ok_or_else(|| anyhow!("无法定位用户主目录"))?;
    uninstall_agent_skills_in_home(&home, force)
}

fn cli_binary_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "wechat-relay.exe"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "wechat-relay"
    }
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn find_in_path(binary: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(binary);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn dir_is_in_path(target_dir: &Path) -> bool {
    let Some(path_var) = env::var_os("PATH") else {
        return false;
    };
    let target_canon = fs::canonicalize(target_dir).ok();
    for dir in env::split_paths(&path_var) {
        if dir == target_dir {
            return true;
        }
        if let (Some(tc), Ok(dc)) = (&target_canon, fs::canonicalize(&dir)) {
            if &dc == tc {
                return true;
            }
        }
    }
    false
}

pub fn find_bundled_cli_binary() -> Option<PathBuf> {
    let bin_name = cli_binary_name();
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join(bin_name);
            if is_executable_file(&sibling) {
                return Some(sibling);
            }
            let in_resources = dir.join("resources").join(bin_name);
            if is_executable_file(&in_resources) {
                return Some(in_resources);
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let app_bundle = PathBuf::from(MACOS_BUNDLED_CLI_PATH);
        if is_executable_file(&app_bundle) {
            return Some(app_bundle);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(local_app_data) = env::var_os("LOCALAPPDATA") {
            let candidate = PathBuf::from(local_app_data)
                .join("WeChatRelay")
                .join(bin_name);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn check_cli_status() -> CliInstallStatus {
    let bin_name = cli_binary_name();
    let resolved = find_in_path(bin_name);
    let bundled = find_bundled_cli_binary();

    let local_bin_dir = dirs::home_dir().map(|h| h.join(".local").join("bin"));
    let local_bin_in_path = local_bin_dir
        .as_deref()
        .map(dir_is_in_path)
        .unwrap_or(false);

    let local_candidate = local_bin_dir.as_ref().map(|d| d.join(bin_name));
    let usr_local_candidate = PathBuf::from("/usr/local/bin").join(bin_name);

    let installed = if let Some(p) = &resolved {
        Some(p.clone())
    } else if local_candidate
        .as_ref()
        .map(|p| is_executable_file(p))
        .unwrap_or(false)
    {
        local_candidate
    } else if is_executable_file(&usr_local_candidate) {
        Some(usr_local_candidate)
    } else {
        None
    };

    let path_hint = if resolved.is_none() && !local_bin_in_path {
        #[cfg(target_os = "windows")]
        {
            Some("请将 %USERPROFILE%\\.local\\bin 加入系统 PATH 后重新打开终端".to_string())
        }
        #[cfg(not(target_os = "windows"))]
        {
            Some(r#"echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc"#.to_string())
        }
    } else {
        None
    };

    CliInstallStatus {
        in_path: resolved.is_some(),
        resolved_path: resolved.map(|p| p.display().to_string()),
        bundled_path: bundled.map(|p| p.display().to_string()),
        installed_path: installed.map(|p| p.display().to_string()),
        local_bin_in_path,
        path_hint,
    }
}

fn link_or_copy_binary(src: &Path, dst: &Path) -> Result<()> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    if dst.exists() || fs::symlink_metadata(dst).is_ok() {
        fs::remove_file(dst)?;
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(src, dst)?;
    }
    #[cfg(not(unix))]
    {
        fs::copy(src, dst)?;
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn ensure_windows_user_path(dir: &Path) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let script = r#"
param([string]$TargetDir)
$current = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = @()
if ($current) {
    $parts = $current.Split(';') | Where-Object { $_ -and $_.Trim() -ne '' }
}
$normTarget = $TargetDir.TrimEnd('\').ToLowerInvariant()
$exists = $false
foreach ($p in $parts) {
    if ($p.TrimEnd('\').ToLowerInvariant() -eq $normTarget) {
        $exists = $true
        break
    }
}
if (-not $exists) {
    $newPath = ($parts + $TargetDir) -join ';'
    [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
}
"#;

    let _ = std::process::Command::new("powershell")
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            script,
            "-TargetDir",
            &dir.to_string_lossy(),
        ])
        .status();
}

/// Installs `wechat-relay` to a user-writable directory without prompting for admin privileges:
/// prefers `~/.local/bin/wechat-relay`, and also checks `/usr/local/bin` if user-writable.
pub fn install_cli_to_path() -> Result<CliInstallStatus> {
    let source = find_bundled_cli_binary().ok_or_else(|| {
        #[cfg(target_os = "windows")]
        {
            anyhow!("未找到内置 wechat-relay.exe 可执行文件，请重新安装 WeChatRelay")
        }
        #[cfg(not(target_os = "windows"))]
        {
            anyhow!("未找到内置 wechat-relay 可执行文件，请先将 WeChatRelay.app 拖入「应用程序」目录")
        }
    })?;
    let bin_name = cli_binary_name();
    let home = dirs::home_dir().ok_or_else(|| anyhow!("无法定位用户主目录"))?;
    let local_bin_dir = home.join(".local").join("bin");
    let local_target = local_bin_dir.join(bin_name);

    let mut installed_at: Option<PathBuf> = None;

    // 1. Primary: user-space ~/.local/bin/wechat-relay
    if link_or_copy_binary(&source, &local_target).is_ok() {
        installed_at = Some(local_target);
        #[cfg(target_os = "windows")]
        ensure_windows_user_path(&local_bin_dir);
    }

    // 2. Secondary: if ~/.local/bin is not in PATH and /usr/local/bin is writable by current user,
    // also install there without ever requesting sudo/admin password.
    #[cfg(unix)]
    {
        let usr_local_bin = Path::new("/usr/local/bin");
        if (!dir_is_in_path(&local_bin_dir) || installed_at.is_none()) && usr_local_bin.is_dir() {
            let probe = usr_local_bin.join(format!(".wechat-relay-probe-{}", std::process::id()));
            if fs::write(&probe, b"").is_ok() {
                let _ = fs::remove_file(&probe);
                let usr_target = usr_local_bin.join(bin_name);
                if link_or_copy_binary(&source, &usr_target).is_ok() {
                    installed_at = Some(usr_target);
                }
            }
        }
    }

    if installed_at.is_none() {
        return Err(anyhow!("无法写入 ~/.local/bin 或 /usr/local/bin，请检查目录权限"));
    }

    let mut status = check_cli_status();
    if status.installed_path.is_none() {
        status.installed_path = installed_at.map(|p| p.display().to_string());
    }
    Ok(status)
}
