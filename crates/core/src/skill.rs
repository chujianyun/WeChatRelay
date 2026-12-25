use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub const SKILL_NAME: &str = "wechat-relay";
pub const SKILL_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const MACOS_BUNDLED_CLI_PATH: &str = "/Applications/WeChatRelay.app/Contents/MacOS/wechat-relay";
pub const CLI_RC_BLOCK_START: &str = "# >>> WeChatRelay CLI >>>";
pub const CLI_RC_BLOCK_END: &str = "# <<< WeChatRelay CLI <<<";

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CliInstallState {
    NotInstalled,
    InstalledNotInPath,
    ConfiguredPendingShell,
    Ready,
    BundledMissing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CliInstallStrategy {
    ExistingPathDir,
    ShellRcUpdated,
    WindowsUserPath,
    LocalBinOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliInstallStatus {
    pub in_path: bool,
    pub state: CliInstallState,
    pub resolved_path: Option<String>,
    pub bundled_path: Option<String>,
    pub installed_path: Option<String>,
    pub local_bin_in_path: bool,
    pub path_hint: Option<String>,
    pub shell_name: Option<String>,
    pub rc_file_path: Option<String>,
    pub install_strategy: Option<CliInstallStrategy>,
    pub manual_command: Option<String>,
    pub reload_command: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CliEnvContext {
    pub home_dir: Option<PathBuf>,
    pub process_path: Vec<PathBuf>,
    pub login_shell_path: Vec<PathBuf>,
    pub shell_path: Option<String>,
    pub bundled_cli_path: Option<PathBuf>,
    pub system_bin_dirs: Vec<PathBuf>,
    pub windows_registry_path: Vec<PathBuf>,
}

impl CliEnvContext {
    pub fn detect_current() -> Self {
        let home_dir = dirs::home_dir();
        let process_path = env::var_os("PATH")
            .map(|v| env::split_paths(&v).collect())
            .unwrap_or_default();
        let shell_path = env::var("SHELL").ok();

        #[cfg(unix)]
        let login_shell_path =
            probe_login_shell_path(shell_path.as_deref(), home_dir.as_deref());
        #[cfg(not(unix))]
        let login_shell_path = Vec::new();

        #[cfg(target_os = "macos")]
        let system_bin_dirs = vec![
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ];
        #[cfg(all(unix, not(target_os = "macos")))]
        let system_bin_dirs = vec![PathBuf::from("/usr/local/bin")];
        #[cfg(not(unix))]
        let system_bin_dirs = Vec::new();

        #[cfg(target_os = "windows")]
        let windows_registry_path = read_windows_registry_path();
        #[cfg(not(target_os = "windows"))]
        let windows_registry_path = Vec::new();

        Self {
            home_dir,
            process_path,
            login_shell_path,
            shell_path,
            bundled_cli_path: find_bundled_cli_binary(),
            system_bin_dirs,
            windows_registry_path,
        }
    }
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShellKind {
    Zsh,
    Bash,
    Fish,
    Sh,
    #[cfg(target_os = "windows")]
    PowerShell,
}

impl ShellKind {
    fn detect(shell_path: Option<&str>) -> Self {
        #[cfg(target_os = "windows")]
        {
            let _ = shell_path;
            return ShellKind::PowerShell;
        }
        #[cfg(not(target_os = "windows"))]
        {
            let name = shell_path
                .and_then(|s| Path::new(s).file_name().and_then(|f| f.to_str()))
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            match name.as_str() {
                "zsh" => ShellKind::Zsh,
                "bash" => ShellKind::Bash,
                "fish" => ShellKind::Fish,
                "sh" | "dash" => ShellKind::Sh,
                _ => {
                    if cfg!(target_os = "macos") {
                        ShellKind::Zsh
                    } else {
                        ShellKind::Bash
                    }
                }
            }
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            ShellKind::Zsh => "zsh",
            ShellKind::Bash => "bash",
            ShellKind::Fish => "fish",
            ShellKind::Sh => "sh",
            #[cfg(target_os = "windows")]
            ShellKind::PowerShell => "powershell",
        }
    }

    fn primary_rc_path(self, home: &Path) -> Option<PathBuf> {
        match self {
            ShellKind::Zsh => Some(home.join(".zshrc")),
            ShellKind::Bash => {
                if cfg!(target_os = "macos") {
                    Some(home.join(".bash_profile"))
                } else {
                    Some(home.join(".bashrc"))
                }
            }
            ShellKind::Fish => Some(home.join(".config").join("fish").join("config.fish")),
            ShellKind::Sh => Some(home.join(".profile")),
            #[cfg(target_os = "windows")]
            ShellKind::PowerShell => None,
        }
    }

    fn candidate_rc_paths(self, home: &Path) -> Vec<PathBuf> {
        match self {
            ShellKind::Zsh => vec![
                home.join(".zshrc"),
                home.join(".zprofile"),
                home.join(".zshenv"),
            ],
            ShellKind::Bash => {
                if cfg!(target_os = "macos") {
                    vec![
                        home.join(".bash_profile"),
                        home.join(".bashrc"),
                        home.join(".profile"),
                    ]
                } else {
                    vec![
                        home.join(".bashrc"),
                        home.join(".bash_profile"),
                        home.join(".profile"),
                    ]
                }
            }
            ShellKind::Fish => vec![home.join(".config").join("fish").join("config.fish")],
            ShellKind::Sh => vec![home.join(".profile")],
            #[cfg(target_os = "windows")]
            ShellKind::PowerShell => Vec::new(),
        }
    }

    fn managed_block(self) -> String {
        match self {
            ShellKind::Fish => format!(
                "{CLI_RC_BLOCK_START}\nfish_add_path -m \"$HOME/.local/bin\"\n{CLI_RC_BLOCK_END}"
            ),
            ShellKind::Zsh | ShellKind::Bash | ShellKind::Sh => format!(
                "{CLI_RC_BLOCK_START}\nexport PATH=\"$HOME/.local/bin:$PATH\"\n{CLI_RC_BLOCK_END}"
            ),
            #[cfg(target_os = "windows")]
            ShellKind::PowerShell => String::new(),
        }
    }

    fn rc_display_tilde(self) -> Option<&'static str> {
        match self {
            ShellKind::Zsh => Some("~/.zshrc"),
            ShellKind::Bash => {
                if cfg!(target_os = "macos") {
                    Some("~/.bash_profile")
                } else {
                    Some("~/.bashrc")
                }
            }
            ShellKind::Fish => Some("~/.config/fish/config.fish"),
            ShellKind::Sh => Some("~/.profile"),
            #[cfg(target_os = "windows")]
            ShellKind::PowerShell => None,
        }
    }

    fn reload_command(self) -> Option<String> {
        self.rc_display_tilde().map(|rc| format!("source {rc}"))
    }

    fn manual_command(self) -> String {
        match self {
            ShellKind::Zsh => {
                r#"echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc"#
                    .to_string()
            }
            ShellKind::Bash => {
                if cfg!(target_os = "macos") {
                    r#"echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bash_profile && source ~/.bash_profile"#
                        .to_string()
                } else {
                    r#"echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc && source ~/.bashrc"#
                        .to_string()
                }
            }
            ShellKind::Fish => {
                r#"fish_add_path -m "$HOME/.local/bin""#.to_string()
            }
            ShellKind::Sh => {
                r#"echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.profile && . ~/.profile"#
                    .to_string()
            }
            #[cfg(target_os = "windows")]
            ShellKind::PowerShell => {
                "请将 %USERPROFILE%\\.local\\bin 加入用户环境变量 Path 后重新打开终端".to_string()
            }
        }
    }
}

#[cfg(unix)]
pub fn probe_login_shell_path(shell_path: Option<&str>, home_dir: Option<&Path>) -> Vec<PathBuf> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    let shell = shell_path
        .map(str::trim)
        .filter(|s| !s.is_empty() && Path::new(s).is_file())
        .unwrap_or(if cfg!(target_os = "macos") {
            "/bin/zsh"
        } else {
            "/bin/sh"
        });
    let shell_kind = ShellKind::detect(Some(shell));
    let cmd_str = match shell_kind {
        ShellKind::Fish => {
            r#"printf "__WR_PATH_START__%s__WR_PATH_END__" (string join ":" $PATH)"#
        }
        _ => r#"printf "__WR_PATH_START__%s__WR_PATH_END__" "$PATH""#,
    };

    let mut command = Command::new(shell);
    command
        .args(["-lc", cmd_str])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(home) = home_dir {
        command.env("HOME", home);
    }

    let Ok(mut child) = command.spawn() else {
        return Vec::new();
    };

    let deadline = Instant::now() + Duration::from_millis(1000);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Vec::new();
                }
                let mut stdout_buf = String::new();
                if let Some(mut stdout) = child.stdout.take() {
                    let _ = stdout.read_to_string(&mut stdout_buf);
                }
                let Some(start) = stdout_buf.find("__WR_PATH_START__") else {
                    return Vec::new();
                };
                let rest = &stdout_buf[start + "__WR_PATH_START__".len()..];
                let Some(end) = rest.find("__WR_PATH_END__") else {
                    return Vec::new();
                };
                let extracted = &rest[..end];
                return env::split_paths(extracted)
                    .filter(|p| !p.as_os_str().is_empty())
                    .collect();
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Vec::new();
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Vec::new();
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn read_windows_registry_path() -> Vec<PathBuf> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let script = r#"
$u = [Environment]::GetEnvironmentVariable('Path', 'User')
$m = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$combined = @($u, $m) | Where-Object { $_ -and $_.Trim() -ne '' }
[Console]::Out.Write(($combined -join ';'))
"#;
    let Ok(output) = std::process::Command::new("powershell")
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            script,
        ])
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    env::split_paths(raw.trim())
        .filter(|p| !p.as_os_str().is_empty())
        .collect()
}

fn merge_path_dirs(slices: &[&[PathBuf]]) -> Vec<PathBuf> {
    let mut merged = Vec::new();
    for slice in slices {
        for dir in *slice {
            if dir.as_os_str().is_empty() {
                continue;
            }
            if !merged.iter().any(|existing: &PathBuf| existing == dir) {
                merged.push(dir.clone());
            }
        }
    }
    merged
}

fn find_in_path_dirs(binary: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    for dir in dirs {
        let candidate = dir.join(binary);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn dir_is_in_path_dirs(target_dir: &Path, dirs: &[PathBuf]) -> bool {
    let target_canon = fs::canonicalize(target_dir).ok();
    for dir in dirs {
        if dir == target_dir {
            return true;
        }
        if let (Some(tc), Ok(dc)) = (&target_canon, fs::canonicalize(dir)) {
            if &dc == tc {
                return true;
            }
        }
    }
    false
}

fn rc_content_configures_dir(content: &str, home: &Path, target_dir: &Path) -> bool {
    let local_bin = home.join(".local").join("bin");
    let is_local_bin = target_dir == local_bin;
    let target_str = target_dir.to_string_lossy();
    let home_str = home.to_string_lossy();
    let is_homebrew_bin = target_str == "/opt/homebrew/bin";

    if is_local_bin && content.contains(CLI_RC_BLOCK_START) && content.contains(".local/bin") {
        return true;
    }

    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        // Strip trailing inline comments preceded by whitespace
        let line = trimmed.split(" #").next().unwrap_or(trimmed);

        if is_homebrew_bin && line.contains("brew shellenv") {
            return true;
        }

        let mentions_target = if is_local_bin {
            line.contains("$HOME/.local/bin")
                || line.contains("${HOME}/.local/bin")
                || line.contains("~/.local/bin")
                || line.contains(target_str.as_ref())
        } else {
            let tilde_variant = target_str
                .strip_prefix(home_str.as_ref())
                .map(|rest| format!("~{rest}"));
            let home_var_variant = target_str
                .strip_prefix(home_str.as_ref())
                .map(|rest| format!("$HOME{rest}"));
            line.contains(target_str.as_ref())
                || tilde_variant.as_deref().is_some_and(|v| line.contains(v))
                || home_var_variant
                    .as_deref()
                    .is_some_and(|v| line.contains(v))
        };

        if !mentions_target {
            continue;
        }

        let configures_path = line.contains("PATH")
            || line.contains("path=")
            || line.contains("path+=")
            || line.contains("fish_add_path")
            || (is_local_bin && line.contains(".local/bin/env"));
        if configures_path {
            return true;
        }
    }

    false
}

fn find_rc_configuring_dir(
    home: &Path,
    target_dir: &Path,
    shell_kind: ShellKind,
) -> Option<PathBuf> {
    for rc_path in shell_kind.candidate_rc_paths(home) {
        if let Ok(content) = fs::read_to_string(&rc_path) {
            if rc_content_configures_dir(&content, home, target_dir) {
                return Some(rc_path);
            }
        }
    }
    None
}

fn collapse_path_with_home(path: &Path, home: &Path) -> String {
    let p_str = path.to_string_lossy();
    let h_str = home.to_string_lossy();
    if let Some(rest) = p_str.strip_prefix(h_str.as_ref()) {
        if rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\') {
            return format!("~{rest}");
        }
    }
    p_str.to_string()
}

fn is_dir_writable(dir: &Path, create_if_missing: bool) -> bool {
    if !dir.exists() {
        if !create_if_missing {
            return false;
        }
        if fs::create_dir_all(dir).is_err() {
            return false;
        }
    }
    if !dir.is_dir() {
        return false;
    }
    let probe = dir.join(format!(
        ".wechat-relay-probe-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0)
    ));
    if fs::write(&probe, b"").is_ok() {
        let _ = fs::remove_file(&probe);
        true
    } else {
        false
    }
}

#[cfg(not(target_os = "windows"))]
enum RcUpdateOutcome {
    AlreadyConfigured(PathBuf),
    Updated(PathBuf),
}

#[cfg(not(target_os = "windows"))]
fn ensure_shell_rc_path(
    home: &Path,
    local_bin_dir: &Path,
    shell_kind: ShellKind,
) -> std::io::Result<RcUpdateOutcome> {
    if let Some(existing_rc) = find_rc_configuring_dir(home, local_bin_dir, shell_kind) {
        return Ok(RcUpdateOutcome::AlreadyConfigured(existing_rc));
    }

    let Some(target_rc) = shell_kind.primary_rc_path(home) else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "unsupported shell rc target",
        ));
    };

    if let Some(parent) = target_rc.parent() {
        fs::create_dir_all(parent)?;
    }

    let existing = match fs::read_to_string(&target_rc) {
        Ok(s) => s,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(err),
    };

    let block = shell_kind.managed_block();
    let updated = if existing.is_empty() {
        format!("{block}\n")
    } else if existing.ends_with('\n') {
        format!("{existing}\n{block}\n")
    } else {
        format!("{existing}\n\n{block}\n")
    };

    fs::write(&target_rc, updated)?;
    Ok(RcUpdateOutcome::Updated(target_rc))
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

pub fn check_cli_status_with_env(env_ctx: &CliEnvContext) -> CliInstallStatus {
    let bin_name = cli_binary_name();
    let shell_kind = ShellKind::detect(env_ctx.shell_path.as_deref());
    let bundled = env_ctx.bundled_cli_path.clone();

    let active_path_dirs = merge_path_dirs(&[
        &env_ctx.process_path,
        &env_ctx.login_shell_path,
        &env_ctx.windows_registry_path,
    ]);

    let local_bin_dir = env_ctx.home_dir.as_ref().map(|h| h.join(".local").join("bin"));
    let local_target = local_bin_dir.as_ref().map(|d| d.join(bin_name));

    let local_bin_in_active = local_bin_dir
        .as_deref()
        .map(|d| dir_is_in_path_dirs(d, &active_path_dirs))
        .unwrap_or(false);
    let local_bin_rc = match (&env_ctx.home_dir, &local_bin_dir) {
        (Some(home), Some(dir)) => find_rc_configuring_dir(home, dir, shell_kind),
        _ => None,
    };
    let local_bin_in_path = local_bin_in_active || local_bin_rc.is_some();

    let mut resolved = find_in_path_dirs(bin_name, &active_path_dirs);
    let mut matched_rc: Option<PathBuf> = None;

    if resolved.is_none() {
        if let (Some(target), Some(rc)) = (&local_target, &local_bin_rc) {
            if is_executable_file(target) {
                resolved = Some(target.clone());
                matched_rc = Some(rc.clone());
            }
        }
    }

    if resolved.is_none() {
        if let Some(home) = &env_ctx.home_dir {
            for sys_dir in &env_ctx.system_bin_dirs {
                let candidate = sys_dir.join(bin_name);
                if is_executable_file(&candidate) {
                    if let Some(rc) = find_rc_configuring_dir(home, sys_dir, shell_kind) {
                        resolved = Some(candidate);
                        matched_rc = Some(rc);
                        break;
                    }
                }
            }
        }
    }

    let installed = if let Some(p) = &resolved {
        Some(p.clone())
    } else if local_target
        .as_ref()
        .map(|p| is_executable_file(p))
        .unwrap_or(false)
    {
        local_target
    } else {
        env_ctx
            .system_bin_dirs
            .iter()
            .map(|d| d.join(bin_name))
            .find(|p| is_executable_file(p))
    };

    let primary_rc = env_ctx
        .home_dir
        .as_deref()
        .and_then(|h| shell_kind.primary_rc_path(h));
    let rc_file_path = matched_rc
        .or(local_bin_rc)
        .or(primary_rc)
        .map(|p| p.display().to_string());

    let manual_cmd = shell_kind.manual_command();
    let in_path = resolved.is_some();
    let state = if in_path {
        CliInstallState::Ready
    } else if installed.is_some() {
        CliInstallState::InstalledNotInPath
    } else if bundled.is_none() {
        CliInstallState::BundledMissing
    } else {
        CliInstallState::NotInstalled
    };

    let path_hint = if !in_path && !local_bin_in_path {
        Some(manual_cmd.clone())
    } else {
        None
    };

    CliInstallStatus {
        in_path,
        state,
        resolved_path: resolved.map(|p| p.display().to_string()),
        bundled_path: bundled.map(|p| p.display().to_string()),
        installed_path: installed.map(|p| p.display().to_string()),
        local_bin_in_path,
        path_hint,
        shell_name: Some(shell_kind.as_str().to_string()),
        rc_file_path,
        install_strategy: None,
        manual_command: if !in_path { Some(manual_cmd) } else { None },
        reload_command: shell_kind.reload_command(),
        error_message: None,
    }
}

pub fn check_cli_status() -> CliInstallStatus {
    check_cli_status_with_env(&CliEnvContext::detect_current())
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
fn ensure_windows_user_path(dir: &Path) -> Result<bool> {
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
    Write-Output 'UPDATED'
} else {
    Write-Output 'EXISTS'
}
"#;

    let output = std::process::Command::new("powershell")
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
        .output()?;
    if !output.status.success() {
        return Err(anyhow!(
            "写入用户环境变量 Path 失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(stdout.contains("UPDATED"))
}

/// Installs `wechat-relay` without requiring admin/sudo privileges:
/// 1. Prefers an already-configured, user-writable directory in the user's terminal PATH
///    (e.g. `/opt/homebrew/bin`, `/usr/local/bin`, or `~/.local/bin` if already in PATH/rc)
///    so no shell rc files are modified unnecessarily.
/// 2. Otherwise installs to `~/.local/bin/wechat-relay` and idempotently adds a managed
///    PATH block to the user's shell rc file (or User PATH on Windows).
/// 3. If the shell rc file is read-only/unwritable, degrades gracefully with an actionable
///    error message and shell-matched manual command.
pub fn install_cli_to_path_with_env(env_ctx: &CliEnvContext) -> Result<CliInstallStatus> {
    let source = env_ctx.bundled_cli_path.clone().ok_or_else(|| {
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
    let home = env_ctx
        .home_dir
        .clone()
        .ok_or_else(|| anyhow!("无法定位用户主目录"))?;
    let shell_kind = ShellKind::detect(env_ctx.shell_path.as_deref());
    let local_bin_dir = home.join(".local").join("bin");

    let active_path_dirs = merge_path_dirs(&[
        &env_ctx.process_path,
        &env_ctx.login_shell_path,
        &env_ctx.windows_registry_path,
    ]);

    // Priority 1: reuse an existing, writable directory that is already on the user's terminal PATH
    let mut existing_candidates: Vec<(PathBuf, bool)> = env_ctx
        .system_bin_dirs
        .iter()
        .cloned()
        .map(|d| (d, false))
        .collect();
    existing_candidates.push((local_bin_dir.clone(), true));

    for (dir, create_if_missing) in existing_candidates {
        let in_active = dir_is_in_path_dirs(&dir, &active_path_dirs);
        let in_rc = find_rc_configuring_dir(&home, &dir, shell_kind);
        if (in_active || in_rc.is_some()) && is_dir_writable(&dir, create_if_missing) {
            let target = dir.join(bin_name);
            link_or_copy_binary(&source, &target)?;
            let target_str = target.display().to_string();
            return Ok(CliInstallStatus {
                in_path: true,
                state: CliInstallState::Ready,
                resolved_path: Some(target_str.clone()),
                bundled_path: Some(source.display().to_string()),
                installed_path: Some(target_str),
                local_bin_in_path: dir == local_bin_dir
                    || dir_is_in_path_dirs(&local_bin_dir, &active_path_dirs)
                    || find_rc_configuring_dir(&home, &local_bin_dir, shell_kind).is_some(),
                path_hint: None,
                shell_name: Some(shell_kind.as_str().to_string()),
                rc_file_path: in_rc.map(|p| p.display().to_string()),
                install_strategy: Some(CliInstallStrategy::ExistingPathDir),
                manual_command: None,
                reload_command: shell_kind.reload_command(),
                error_message: None,
            });
        }
    }

    // Priority 2: install to ~/.local/bin and idempotently configure user's shell PATH
    let local_target = local_bin_dir.join(bin_name);
    link_or_copy_binary(&source, &local_target).map_err(|err| {
        anyhow!(
            "无法写入 {}，请检查目录权限（{}）",
            collapse_path_with_home(&local_target, &home),
            err
        )
    })?;
    let target_str = local_target.display().to_string();
    let bundled_str = source.display().to_string();

    #[cfg(target_os = "windows")]
    {
        match ensure_windows_user_path(&local_bin_dir) {
            Ok(updated) => {
                let in_process = dir_is_in_path_dirs(&local_bin_dir, &env_ctx.process_path);
                let state = if updated && !in_process {
                    CliInstallState::ConfiguredPendingShell
                } else {
                    CliInstallState::Ready
                };
                Ok(CliInstallStatus {
                    in_path: true,
                    state,
                    resolved_path: Some(target_str.clone()),
                    bundled_path: Some(bundled_str),
                    installed_path: Some(target_str),
                    local_bin_in_path: true,
                    path_hint: None,
                    shell_name: Some(shell_kind.as_str().to_string()),
                    rc_file_path: None,
                    install_strategy: Some(CliInstallStrategy::WindowsUserPath),
                    manual_command: None,
                    reload_command: None,
                    error_message: None,
                })
            }
            Err(err) => {
                let manual_cmd = shell_kind.manual_command();
                Ok(CliInstallStatus {
                    in_path: false,
                    state: CliInstallState::InstalledNotInPath,
                    resolved_path: None,
                    bundled_path: Some(bundled_str),
                    installed_path: Some(target_str),
                    local_bin_in_path: false,
                    path_hint: Some(manual_cmd.clone()),
                    shell_name: Some(shell_kind.as_str().to_string()),
                    rc_file_path: None,
                    install_strategy: Some(CliInstallStrategy::LocalBinOnly),
                    manual_command: Some(manual_cmd),
                    reload_command: None,
                    error_message: Some(err.to_string()),
                })
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        match ensure_shell_rc_path(&home, &local_bin_dir, shell_kind) {
            Ok(RcUpdateOutcome::Updated(rc_path)) => Ok(CliInstallStatus {
                in_path: true,
                state: CliInstallState::ConfiguredPendingShell,
                resolved_path: Some(target_str.clone()),
                bundled_path: Some(bundled_str),
                installed_path: Some(target_str),
                local_bin_in_path: true,
                path_hint: None,
                shell_name: Some(shell_kind.as_str().to_string()),
                rc_file_path: Some(rc_path.display().to_string()),
                install_strategy: Some(CliInstallStrategy::ShellRcUpdated),
                manual_command: None,
                reload_command: shell_kind.reload_command(),
                error_message: None,
            }),
            Ok(RcUpdateOutcome::AlreadyConfigured(rc_path)) => Ok(CliInstallStatus {
                in_path: true,
                state: CliInstallState::Ready,
                resolved_path: Some(target_str.clone()),
                bundled_path: Some(bundled_str),
                installed_path: Some(target_str),
                local_bin_in_path: true,
                path_hint: None,
                shell_name: Some(shell_kind.as_str().to_string()),
                rc_file_path: Some(rc_path.display().to_string()),
                install_strategy: Some(CliInstallStrategy::ExistingPathDir),
                manual_command: None,
                reload_command: shell_kind.reload_command(),
                error_message: None,
            }),
            Err(err) => {
                let manual_cmd = shell_kind.manual_command();
                let rc_target = shell_kind.primary_rc_path(&home);
                let rc_label = rc_target
                    .as_deref()
                    .map(|p| collapse_path_with_home(p, &home))
                    .unwrap_or_else(|| "Shell 配置文件".to_string());
                Ok(CliInstallStatus {
                    in_path: false,
                    state: CliInstallState::InstalledNotInPath,
                    resolved_path: None,
                    bundled_path: Some(bundled_str),
                    installed_path: Some(target_str),
                    local_bin_in_path: false,
                    path_hint: Some(manual_cmd.clone()),
                    shell_name: Some(shell_kind.as_str().to_string()),
                    rc_file_path: rc_target.map(|p| p.display().to_string()),
                    install_strategy: Some(CliInstallStrategy::LocalBinOnly),
                    manual_command: Some(manual_cmd),
                    reload_command: shell_kind.reload_command(),
                    error_message: Some(format!(
                        "CLI 已安装，但无法自动写入 {rc_label}（{err}），请复制下方命令手动配置"
                    )),
                })
            }
        }
    }
}

pub fn install_cli_to_path() -> Result<CliInstallStatus> {
    install_cli_to_path_with_env(&CliEnvContext::detect_current())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn make_fake_cli_binary(dir: &Path) -> PathBuf {
        fs::create_dir_all(dir).unwrap();
        let bin = dir.join(cli_binary_name());
        fs::write(&bin, "#!/bin/sh\necho 'wechat-relay 0.3.0'\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&bin).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&bin, perms).unwrap();
        }
        bin
    }

    fn minimal_gui_path() -> Vec<PathBuf> {
        vec![
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
            PathBuf::from("/usr/sbin"),
            PathBuf::from("/sbin"),
        ]
    }

    #[cfg(unix)]
    #[test]
    fn detects_cli_in_user_shell_path_under_minimal_gui_path() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        let bundled = make_fake_cli_binary(&tmp.path().join("bundle"));
        let local_bin = home.join(".local").join("bin");
        fs::create_dir_all(&local_bin).unwrap();
        link_or_copy_binary(&bundled, &local_bin.join(cli_binary_name())).unwrap();
        fs::write(
            home.join(".zshrc"),
            "export PATH=\"$HOME/.local/bin:$PATH\"\n",
        )
        .unwrap();

        let ctx = CliEnvContext {
            home_dir: Some(home),
            process_path: minimal_gui_path(),
            login_shell_path: minimal_gui_path(),
            shell_path: Some("/bin/zsh".to_string()),
            bundled_cli_path: Some(bundled),
            system_bin_dirs: vec![],
            windows_registry_path: vec![],
        };

        let status = check_cli_status_with_env(&ctx);
        assert!(status.in_path, "expected in_path=true when ~/.zshrc exports ~/.local/bin");
        assert_eq!(status.state, CliInstallState::Ready);
        assert_eq!(
            status.resolved_path.as_deref(),
            Some(local_bin.join(cli_binary_name()).to_string_lossy().as_ref())
        );
    }

    #[test]
    fn detects_cli_in_homebrew_bin_under_minimal_gui_path() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let bundled = make_fake_cli_binary(&tmp.path().join("bundle"));
        let brew_bin = tmp.path().join("opt_homebrew_bin");
        fs::create_dir_all(&brew_bin).unwrap();
        let brew_target = brew_bin.join(cli_binary_name());
        link_or_copy_binary(&bundled, &brew_target).unwrap();

        let mut login_path = vec![brew_bin.clone()];
        login_path.extend(minimal_gui_path());

        let ctx = CliEnvContext {
            home_dir: Some(home),
            process_path: minimal_gui_path(),
            login_shell_path: login_path,
            shell_path: Some("/bin/zsh".to_string()),
            bundled_cli_path: Some(bundled),
            system_bin_dirs: vec![brew_bin],
            windows_registry_path: vec![],
        };

        let status = check_cli_status_with_env(&ctx);
        assert!(status.in_path, "expected in_path=true for homebrew bin in login_shell_path");
        assert_eq!(status.state, CliInstallState::Ready);
        assert_eq!(
            status.resolved_path.as_deref(),
            Some(brew_target.to_string_lossy().as_ref())
        );
    }

    #[test]
    fn install_prefers_writable_dir_already_in_user_path_without_editing_rc() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let bundled = make_fake_cli_binary(&tmp.path().join("bundle"));
        let brew_bin = tmp.path().join("opt_homebrew_bin");
        fs::create_dir_all(&brew_bin).unwrap();

        let mut login_path = vec![brew_bin.clone()];
        login_path.extend(minimal_gui_path());

        let ctx = CliEnvContext {
            home_dir: Some(home.clone()),
            process_path: minimal_gui_path(),
            login_shell_path: login_path,
            shell_path: Some("/bin/zsh".to_string()),
            bundled_cli_path: Some(bundled),
            system_bin_dirs: vec![brew_bin.clone()],
            windows_registry_path: vec![],
        };

        let status = install_cli_to_path_with_env(&ctx).unwrap();
        assert!(status.in_path);
        assert_eq!(status.state, CliInstallState::Ready);
        assert_eq!(
            status.install_strategy,
            Some(CliInstallStrategy::ExistingPathDir)
        );
        assert!(is_executable_file(&brew_bin.join(cli_binary_name())));
        assert!(
            !home.join(".zshrc").exists(),
            "should not touch ~/.zshrc when writable PATH dir already exists"
        );
    }

    #[test]
    fn detects_cli_in_windows_registry_path_under_minimal_process_path() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        let local_bin = home.join(".local").join("bin");
        fs::create_dir_all(&local_bin).unwrap();
        let bundled = make_fake_cli_binary(&tmp.path().join("bundle"));
        let target = local_bin.join(cli_binary_name());
        link_or_copy_binary(&bundled, &target).unwrap();

        let ctx = CliEnvContext {
            home_dir: Some(home),
            process_path: minimal_gui_path(),
            login_shell_path: vec![],
            shell_path: None,
            bundled_cli_path: Some(bundled),
            system_bin_dirs: vec![],
            windows_registry_path: vec![local_bin],
        };

        let status = check_cli_status_with_env(&ctx);
        assert!(
            status.in_path,
            "expected in_path=true when windows_registry_path includes ~/.local/bin"
        );
        assert_eq!(status.state, CliInstallState::Ready);
        assert_eq!(
            status.resolved_path.as_deref(),
            Some(target.to_string_lossy().as_ref())
        );
    }

    #[cfg(unix)]
    #[test]
    fn install_falls_back_to_local_bin_and_updates_zshrc_idempotently() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let bundled = make_fake_cli_binary(&tmp.path().join("bundle"));

        let ctx = CliEnvContext {
            home_dir: Some(home.clone()),
            process_path: minimal_gui_path(),
            login_shell_path: minimal_gui_path(),
            shell_path: Some("/bin/zsh".to_string()),
            bundled_cli_path: Some(bundled),
            system_bin_dirs: vec![],
            windows_registry_path: vec![],
        };

        let first = install_cli_to_path_with_env(&ctx).unwrap();
        assert!(first.in_path);
        assert_eq!(first.state, CliInstallState::ConfiguredPendingShell);
        assert_eq!(
            first.install_strategy,
            Some(CliInstallStrategy::ShellRcUpdated)
        );
        assert_eq!(first.shell_name.as_deref(), Some("zsh"));
        assert_eq!(first.reload_command.as_deref(), Some("source ~/.zshrc"));

        let zshrc = fs::read_to_string(home.join(".zshrc")).unwrap();
        assert_eq!(zshrc.matches("# >>> WeChatRelay CLI >>>").count(), 1);
        assert!(zshrc.contains(r#"export PATH="$HOME/.local/bin:$PATH""#));

        // Second call must be strictly idempotent
        let second = install_cli_to_path_with_env(&ctx).unwrap();
        assert!(second.in_path);
        let zshrc_after = fs::read_to_string(home.join(".zshrc")).unwrap();
        assert_eq!(
            zshrc_after.matches("# >>> WeChatRelay CLI >>>").count(),
            1,
            "managed block must not duplicate on repeated installs"
        );
    }

    #[cfg(unix)]
    #[test]
    fn install_preserves_existing_user_local_bin_export_without_duplicate() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let bundled = make_fake_cli_binary(&tmp.path().join("bundle"));
        let existing_rc = "# user config\n. \"$HOME/.local/bin/env\"\n";
        fs::write(home.join(".zshrc"), existing_rc).unwrap();

        let ctx = CliEnvContext {
            home_dir: Some(home.clone()),
            process_path: minimal_gui_path(),
            login_shell_path: minimal_gui_path(),
            shell_path: Some("/bin/zsh".to_string()),
            bundled_cli_path: Some(bundled),
            system_bin_dirs: vec![],
            windows_registry_path: vec![],
        };

        let status = install_cli_to_path_with_env(&ctx).unwrap();
        assert!(status.in_path);
        assert_eq!(status.state, CliInstallState::Ready);
        let after = fs::read_to_string(home.join(".zshrc")).unwrap();
        assert_eq!(
            after, existing_rc,
            "must not duplicate export when user already sources ~/.local/bin/env"
        );
    }

    #[cfg(unix)]
    #[test]
    fn install_supports_bash_and_fish_config_syntax() {
        // Bash case
        let tmp_bash = TempDir::new().unwrap();
        let home_bash = tmp_bash.path().join("home");
        fs::create_dir_all(&home_bash).unwrap();
        let bundled_bash = make_fake_cli_binary(&tmp_bash.path().join("bundle"));
        let bash_rc = if cfg!(target_os = "macos") {
            home_bash.join(".bash_profile")
        } else {
            home_bash.join(".bashrc")
        };
        fs::write(&bash_rc, "alias ll='ls -la'").unwrap(); // intentionally no trailing newline

        let ctx_bash = CliEnvContext {
            home_dir: Some(home_bash.clone()),
            process_path: minimal_gui_path(),
            login_shell_path: minimal_gui_path(),
            shell_path: Some("/bin/bash".to_string()),
            bundled_cli_path: Some(bundled_bash),
            system_bin_dirs: vec![],
            windows_registry_path: vec![],
        };
        let status_bash = install_cli_to_path_with_env(&ctx_bash).unwrap();
        assert_eq!(status_bash.state, CliInstallState::ConfiguredPendingShell);
        assert_eq!(status_bash.shell_name.as_deref(), Some("bash"));
        let content_bash = fs::read_to_string(&bash_rc).unwrap();
        assert!(content_bash.starts_with("alias ll='ls -la'\n"));
        assert!(content_bash.contains("# >>> WeChatRelay CLI >>>"));

        // Fish case
        let tmp_fish = TempDir::new().unwrap();
        let home_fish = tmp_fish.path().join("home");
        fs::create_dir_all(&home_fish).unwrap();
        let bundled_fish = make_fake_cli_binary(&tmp_fish.path().join("bundle"));

        let ctx_fish = CliEnvContext {
            home_dir: Some(home_fish.clone()),
            process_path: minimal_gui_path(),
            login_shell_path: minimal_gui_path(),
            shell_path: Some("/opt/homebrew/bin/fish".to_string()),
            bundled_cli_path: Some(bundled_fish),
            system_bin_dirs: vec![],
            windows_registry_path: vec![],
        };
        let status_fish = install_cli_to_path_with_env(&ctx_fish).unwrap();
        assert_eq!(status_fish.state, CliInstallState::ConfiguredPendingShell);
        assert_eq!(status_fish.shell_name.as_deref(), Some("fish"));
        let fish_rc = home_fish.join(".config").join("fish").join("config.fish");
        let content_fish = fs::read_to_string(&fish_rc).unwrap();
        assert!(content_fish.contains("fish_add_path"));
        assert!(content_fish.contains("$HOME/.local/bin"));
    }

    #[cfg(unix)]
    #[test]
    fn install_degrades_gracefully_when_rc_is_readonly() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let bundled = make_fake_cli_binary(&tmp.path().join("bundle"));
        let zshrc = home.join(".zshrc");
        fs::write(&zshrc, "# readonly rc\n").unwrap();
        let mut perms = fs::metadata(&zshrc).unwrap().permissions();
        perms.set_mode(0o444);
        fs::set_permissions(&zshrc, perms).unwrap();

        let ctx = CliEnvContext {
            home_dir: Some(home.clone()),
            process_path: minimal_gui_path(),
            login_shell_path: minimal_gui_path(),
            shell_path: Some("/bin/zsh".to_string()),
            bundled_cli_path: Some(bundled),
            system_bin_dirs: vec![],
            windows_registry_path: vec![],
        };

        let status = install_cli_to_path_with_env(&ctx).unwrap();
        // Restore writable perms so TempDir cleans up cleanly
        let mut rw = fs::metadata(&zshrc).unwrap().permissions();
        rw.set_mode(0o644);
        fs::set_permissions(&zshrc, rw).unwrap();

        assert!(!status.in_path);
        assert_eq!(status.state, CliInstallState::InstalledNotInPath);
        assert!(status.installed_path.is_some());
        assert!(
            status.error_message.is_some(),
            "should report rc write permission failure"
        );
        assert!(
            status
                .manual_command
                .as_deref()
                .unwrap_or("")
                .contains(".zshrc"),
            "should provide shell-matched manual fallback command"
        );
    }

    #[cfg(unix)]
    #[test]
    fn broken_symlink_is_not_reported_ready_and_gets_repaired_on_install() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        let local_bin = home.join(".local").join("bin");
        fs::create_dir_all(&local_bin).unwrap();
        let target = local_bin.join(cli_binary_name());
        std::os::unix::fs::symlink("/nonexistent/stale/wechat-relay", &target).unwrap();

        let bundled = make_fake_cli_binary(&tmp.path().join("bundle"));
        let mut login_path = vec![local_bin.clone()];
        login_path.extend(minimal_gui_path());

        let ctx = CliEnvContext {
            home_dir: Some(home),
            process_path: minimal_gui_path(),
            login_shell_path: login_path,
            shell_path: Some("/bin/zsh".to_string()),
            bundled_cli_path: Some(bundled.clone()),
            system_bin_dirs: vec![],
            windows_registry_path: vec![],
        };

        let before = check_cli_status_with_env(&ctx);
        assert!(!before.in_path);
        assert_eq!(before.state, CliInstallState::NotInstalled);
        assert!(before.installed_path.is_none());

        let after = install_cli_to_path_with_env(&ctx).unwrap();
        assert!(after.in_path);
        assert_eq!(after.state, CliInstallState::Ready);
        assert!(is_executable_file(&target));
        assert_eq!(fs::read_link(&target).unwrap(), bundled);
    }
}
