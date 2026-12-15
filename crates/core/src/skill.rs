use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

pub const SKILL_NAME: &str = "wechat-relay";
pub const SKILL_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillInstallReport {
    pub installed_paths: Vec<PathBuf>,
    pub version: String,
}

/// Minimal bootstrap SKILL.md following the ego-browser pattern:
/// points the Agent to run `wechat-relay skill` so instructions always match the installed version.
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

Before reading or restoring forwarded WeChat chat context, run:

```bash
wechat-relay skill
```

and follow its output. It prints the exact CLI usage guide matching the installed WeChatRelay version.

Quick commands:
- `wechat-relay latest` — get the latest forwarded WeChat chat as Markdown (automatically redacted if the user enabled redaction)
- `wechat-relay list` — list recent forwarded batches
- `wechat-relay attachments <batch-id>` — get local file paths for images/files in a batch
- `wechat-relay restore <batch-id> --text "<reply>"` — restore redacted placeholders back to real values
"#
    )
}

/// Full live guide printed by `wechat-relay skill`.
pub fn live_skill_guide() -> String {
    format!(
        r#"[wechat-relay:skill] version {SKILL_VERSION}

# WeChatRelay Agent Usage Guide

WeChatRelay is a local, zero-cloud WeChat chat context workbench. When the user forwards messages from WeChat to WeChatRelay, it extracts the ZIP archive locally, formats it as clean Markdown, optionally redacts sensitive entities (names, phones, companies, amounts), and makes it available both in the clipboard and via this CLI.

## Commands

1. Read the latest forwarded chat batch (Markdown by default):
   ```bash
   wechat-relay latest
   wechat-relay latest --format xml
   wechat-relay latest --raw   # only use if user explicitly asks for unredacted original
   ```
   - Respect redaction: if the user enabled redaction in WeChatRelay, `wechat-relay latest` outputs the redacted version automatically (`[人物A]`, `[金额1]`, `[机构1]`, etc.). Keep those placeholders intact in your analysis/draft unless asked to restore.

2. List recent forwarded batches:
   ```bash
   wechat-relay list --limit 10 --json
   ```

3. Read a specific batch:
   ```bash
   wechat-relay show <batch-id> --format md
   ```

4. Inspect image / document attachment paths (so you can read images or PDFs directly):
   ```bash
   wechat-relay attachments <batch-id> --json
   ```

5. Restore redacted placeholders in a generated reply or summary:
   ```bash
   wechat-relay restore <batch-id> --text "已和[人物A]确认[金额1]方案"
   # or via stdin:
   printf "%s" "<generated text>" | wechat-relay restore <batch-id>
   ```

6. Import a WeChat exported `.zip` or `.txt` directly from CLI:
   ```bash
   wechat-relay import /path/to/export.zip --redact
   ```

[wechat-relay:skill] end of guide
"#
    )
}

/// Installs the bootstrap SKILL.md into `~/.agents/skills/wechat-relay/SKILL.md`
/// and also mirrors into `~/.claude/skills/wechat-relay/SKILL.md` when `~/.claude` exists.
pub fn install_agent_skills() -> Result<SkillInstallReport> {
    let home = dirs::home_dir().ok_or_else(|| anyhow::anyhow!("无法定位用户主目录"))?;
    let content = bootstrap_skill_markdown();
    let mut installed_paths = Vec::new();

    let agents_skill = home
        .join(".agents")
        .join("skills")
        .join(SKILL_NAME)
        .join("SKILL.md");
    if let Some(parent) = agents_skill.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&agents_skill, &content)?;
    installed_paths.push(agents_skill);

    let claude_root = home.join(".claude");
    if claude_root.exists() {
        let claude_skill = claude_root.join("skills").join(SKILL_NAME).join("SKILL.md");
        if let Some(parent) = claude_skill.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&claude_skill, &content)?;
        installed_paths.push(claude_skill);
    }

    Ok(SkillInstallReport {
        installed_paths,
        version: SKILL_VERSION.to_string(),
    })
}
