use anyhow::{anyhow, Result};
use clap::{Parser, Subcommand, ValueEnum};
use std::fs;
use std::io::{self, Read};
use std::path::PathBuf;
use wechat_relay_core::clipboard::write_clipboard;
use wechat_relay_core::formatter::{render_batch, render_batch_with_redaction};
use wechat_relay_core::skill::{
    install_agent_skills_with_options, live_skill_guide, uninstall_agent_skills,
};
use wechat_relay_core::{check_for_updates, AttachmentKind, OutputFormat, RelayStore};

#[derive(Parser)]
#[command(
    name = "wechat-relay",
    version,
    about = "WeChatRelay CLI: local WeChat chat context workbench & AI Agent Skill interface"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Copy, Clone, ValueEnum)]
enum FormatArg {
    Md,
    Xml,
    Plain,
}

impl From<FormatArg> for OutputFormat {
    fn from(value: FormatArg) -> Self {
        match value {
            FormatArg::Md => OutputFormat::Markdown,
            FormatArg::Xml => OutputFormat::Xml,
            FormatArg::Plain => OutputFormat::Plain,
        }
    }
}

#[derive(Subcommand)]
enum Commands {
    /// Print the live Agent usage guide (ego-browser skill pattern)
    Skill,

    /// Check whether a newer version of WeChatRelay is available
    CheckUpdate {
        #[arg(long)]
        json: bool,
    },

    /// Install or update the WeChatRelay Agent Skill (~/.agents/skills/wechat-relay/SKILL.md)
    InstallSkill {
        /// Overwrite even if user manually customized the SKILL.md file
        #[arg(long)]
        force: bool,
    },

    /// Uninstall the official WeChatRelay Agent Skill (preserves user-modified files unless --force)
    UninstallSkill {
        #[arg(long)]
        force: bool,
    },

    /// Print the latest forwarded WeChat batch (respects redaction state by default)
    Latest {
        #[arg(long, value_enum, default_value = "md")]
        format: FormatArg,
        /// Force unredacted original output (only when explicitly requested)
        #[arg(long)]
        raw: bool,
    },

    /// List recent forwarded batches
    List {
        #[arg(long, default_value_t = 10)]
        limit: usize,
        #[arg(long)]
        json: bool,
    },

    /// Show a specific batch by ID
    Show {
        batch_id: String,
        #[arg(long, value_enum, default_value = "md")]
        format: FormatArg,
        #[arg(long)]
        raw: bool,
    },

    /// List local attachment paths for a batch
    Attachments {
        batch_id: String,
        #[arg(long)]
        json: bool,
    },

    /// Import a WeChat exported ZIP/TXT/file into WeChatRelay (auto-copies Markdown by default)
    Import {
        paths: Vec<PathBuf>,
        #[arg(long)]
        redact: bool,
        #[arg(long)]
        no_clipboard: bool,
    },

    /// Toggle redaction on a batch and refresh clipboard
    Redact {
        batch_id: String,
        #[arg(long)]
        off: bool,
        #[arg(long)]
        no_clipboard: bool,
    },

    /// Restore redacted placeholders in AI output back to real values
    Restore {
        /// Batch ID or "latest"
        batch_id: String,
        #[arg(long)]
        text: Option<String>,
        /// Write restored plaintext directly to system clipboard and print only a safe summary (zero LLM plaintext leakage)
        #[arg(long)]
        to_clipboard: bool,
        /// Write restored plaintext to a local file and print only a safe summary (zero LLM plaintext leakage)
        #[arg(long)]
        out: Option<PathBuf>,
        /// Output safe JSON summary (never includes restored plaintext when --to-clipboard or --out is set)
        #[arg(long)]
        json: bool,
    },

    /// Merge source batch into target batch (bypass WeChat 100-message forward limit)
    Merge {
        target_batch_id: String,
        source_batch_id: String,
        #[arg(long, alias = "no-clipboard")]
        no_copy: bool,
        #[arg(long)]
        json: bool,
    },

    /// Run system-native offline OCR on image attachments of a batch
    Ocr {
        batch_id: String,
        /// Re-run OCR even on images that already have recognized text
        #[arg(long)]
        force: bool,
        #[arg(long)]
        json: bool,
    },
}

fn format_merge_output(
    store: &RelayStore,
    target_batch_id: &str,
    source_batch_id: &str,
    no_copy: bool,
    json: bool,
) -> Result<String> {
    let target_resolved = store.resolve_batch_id(target_batch_id)?;
    let source_resolved = store.resolve_batch_id(source_batch_id)?;
    let merged = store.merge_batches_detailed(&target_resolved, &source_resolved, !no_copy)?;
    if json {
        Ok(serde_json::to_string_pretty(&merged.outcome)?)
    } else {
        let dedup_note = if merged.deduplicated_count > 0 {
            format!(" · 自动去重 {} 条", merged.deduplicated_count)
        } else {
            String::new()
        };
        Ok(format!(
            "Batch ID: {}\n已按时间正序合并批次 {} -> {}（共 {} 条消息 · {} 个附件{}）\n{}",
            merged.outcome.batch.id,
            source_resolved,
            merged.outcome.batch.id,
            merged.outcome.batch.messages.len(),
            merged.outcome.batch.attachments.len(),
            dedup_note,
            merged.outcome.summary_line
        ))
    }
}

fn format_restore_safe_output(
    store: &RelayStore,
    batch_id: &str,
    input: &str,
    to_clipboard: bool,
    out_file: Option<&PathBuf>,
    json: bool,
) -> Result<String> {
    let resolved_id = store.resolve_batch_id(batch_id)?;
    let res = store.restore_text_detailed(&resolved_id, input)?;

    if to_clipboard || out_file.is_some() {
        if to_clipboard {
            write_clipboard(&res.restored_text)?;
        }
        if let Some(path) = out_file {
            if let Some(parent) = path.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent)?;
                }
            }
            fs::write(path, &res.restored_text)?;
        }
        if json {
            let summary = serde_json::json!({
                "batch_id": resolved_id,
                "replaced_count": res.replaced_count,
                "remaining_placeholders": res.remaining_placeholders,
                "copied_to_clipboard": to_clipboard,
                "output_file": out_file.map(|p| p.display().to_string()),
            });
            return Ok(serde_json::to_string_pretty(&summary)?);
        }
        let mut dests = Vec::new();
        if to_clipboard {
            dests.push("系统剪贴板".to_string());
        }
        if let Some(path) = out_file {
            dests.push(format!("文件 {}", path.display()));
        }
        let remain_note = if res.remaining_placeholders.is_empty() {
            "0 处遗漏".to_string()
        } else {
            format!(
                "仍有 {} 个未识别占位符：{}",
                res.remaining_placeholders.len(),
                res.remaining_placeholders.join("、")
            )
        };
        return Ok(format!(
            "已本机还原 {} 处并写入{}（{}；明文未回显到终端）",
            res.replaced_count,
            dests.join("与"),
            remain_note
        ));
    }

    Ok(res.restored_text)
}

fn format_ocr_output(
    store: &RelayStore,
    batch_id: &str,
    force: bool,
    sync_clipboard: bool,
    json: bool,
) -> Result<String> {
    let outcome = store.run_ocr(batch_id, force, sync_clipboard)?;
    if json {
        return Ok(serde_json::to_string_pretty(&outcome)?);
    }

    let images: Vec<_> = outcome
        .batch
        .attachments
        .iter()
        .filter(|a| a.kind == AttachmentKind::Image)
        .collect();

    if images.is_empty() {
        return Ok(format!(
            "Batch ID: {}\n该批次没有可识别的图片附件。\n{}",
            outcome.batch.id, outcome.summary_line
        ));
    }

    let recognized: Vec<_> = images
        .iter()
        .filter(|a| {
            a.ocr_text
                .as_deref()
                .map(|t| !t.trim().is_empty())
                .unwrap_or(false)
        })
        .collect();

    let mut lines = vec![
        format!("Batch ID: {}", outcome.batch.id),
        format!(
            "离线 OCR 完成：共 {} 张图片，识别到文字 {} 张",
            images.len(),
            recognized.len()
        ),
    ];

    for att in recognized {
        if let Some(text) = &att.ocr_text {
            lines.push(format!("\n[{}]\n{}", att.file_name, text.trim()));
        }
    }
    lines.push(format!("\n{}", outcome.summary_line));
    Ok(lines.join("\n"))
}

fn main() -> Result<()> {
    let cli = Cli::parse();

    match cli.command {
        Commands::Skill => {
            println!("{}", live_skill_guide());
        }
        Commands::CheckUpdate { json } => {
            let res = check_for_updates()?;
            if json {
                println!("{}", serde_json::to_string_pretty(&res)?);
            } else if res.has_update {
                println!(
                    "发现新版本 v{}（当前 v{}）\n下载地址：{}",
                    res.latest_version, res.current_version, res.download_url
                );
            } else {
                println!("已是最新版本 v{}", res.current_version);
            }
        }
        Commands::InstallSkill { force } => {
            let report = install_agent_skills_with_options(force)?;
            println!(
                "Installed WeChatRelay Skill v{} to:",
                report.version
            );
            for p in report.installed_paths {
                println!("  - {}", p.display());
            }
            if !report.skipped_user_modified.is_empty() {
                println!("Preserved user-modified Skill files (pass --force to overwrite):");
                for p in report.skipped_user_modified {
                    println!("  - {}", p.display());
                }
            }
        }
        Commands::UninstallSkill { force } => {
            let report = uninstall_agent_skills(force)?;
            if report.removed_paths.is_empty() {
                println!("未找到可移除的官方 WeChatRelay Skill 文件。");
            } else {
                println!("Removed WeChatRelay Skill from:");
                for p in report.removed_paths {
                    println!("  - {}", p.display());
                }
            }
            if !report.preserved_user_modified.is_empty() {
                println!("Preserved user-modified Skill files (pass --force to remove):");
                for p in report.preserved_user_modified {
                    println!("  - {}", p.display());
                }
            }
        }
        Commands::Latest { format, raw } => {
            let store = RelayStore::open_default()?;
            let _ = store.consume_inbox(false);
            let batch = store.latest_batch()?;
            let use_redaction = if raw { false } else { batch.redacted };
            println!(
                "{}",
                render_batch_with_redaction(&batch, format.into(), use_redaction)
            );
        }
        Commands::List { limit, json } => {
            let store = RelayStore::open_default()?;
            let _ = store.consume_inbox(false);
            let batches = store.list_batches(limit)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&batches)?);
            } else if batches.is_empty() {
                println!("暂无已导入的微信聊天批次。");
            } else {
                for b in batches {
                    println!(
                        "{} | {} | {}条消息 | {}附件 | ~{} tokens | {}",
                        b.id,
                        b.title,
                        b.selected_count,
                        b.attachment_count,
                        b.estimated_tokens,
                        if b.redacted { "已脱敏" } else { "原文" }
                    );
                }
            }
        }
        Commands::Show {
            batch_id,
            format,
            raw,
        } => {
            let store = RelayStore::open_default()?;
            let resolved_id = store.resolve_batch_id(&batch_id)?;
            let batch = store.get_batch(&resolved_id)?;
            let use_redaction = if raw { false } else { batch.redacted };
            println!(
                "{}",
                render_batch_with_redaction(&batch, format.into(), use_redaction)
            );
        }
        Commands::Attachments { batch_id, json } => {
            let store = RelayStore::open_default()?;
            let resolved_id = store.resolve_batch_id(&batch_id)?;
            let batch = store.get_batch(&resolved_id)?;
            let active_atts: Vec<_> = batch.attachments.into_iter().filter(|a| a.selected).collect();
            if json {
                println!("{}", serde_json::to_string_pretty(&active_atts)?);
            } else if active_atts.is_empty() {
                println!("该批次没有已选附件。");
            } else {
                for att in active_atts {
                    println!("[{}] {}", att.kind.label_zh(), att.path.display());
                }
            }
        }
        Commands::Import {
            paths,
            redact,
            no_clipboard,
        } => {
            let store = RelayStore::open_default()?;
            let outcome = store.import_paths(
                &paths,
                None,
                if redact { Some(true) } else { None },
                !no_clipboard,
            )?;
            println!("Batch ID: {}", outcome.batch.id);
            println!("{}", outcome.summary_line);
        }
        Commands::Redact {
            batch_id,
            off,
            no_clipboard,
        } => {
            let store = RelayStore::open_default()?;
            let resolved_id = store.resolve_batch_id(&batch_id)?;
            let outcome = store.set_redacted(&resolved_id, !off, !no_clipboard)?;
            println!("{}", outcome.summary_line);
            println!("\n{}", render_batch(&outcome.batch, OutputFormat::Markdown));
        }
        Commands::Restore {
            batch_id,
            text,
            to_clipboard,
            out,
            json,
        } => {
            let store = RelayStore::open_default()?;
            let input = match text {
                Some(t) => t,
                None => {
                    let mut buf = String::new();
                    io::stdin().read_to_string(&mut buf)?;
                    if buf.is_empty() {
                        return Err(anyhow!("请通过 --text 或标准输入提供需要还原的文本"));
                    }
                    buf
                }
            };
            let output = format_restore_safe_output(
                &store,
                &batch_id,
                &input,
                to_clipboard,
                out.as_ref(),
                json,
            )?;
            if to_clipboard || out.is_some() {
                println!("{output}");
            } else {
                print!("{output}");
            }
        }
        Commands::Merge {
            target_batch_id,
            source_batch_id,
            no_copy,
            json,
        } => {
            let store = RelayStore::open_default()?;
            let out = format_merge_output(&store, &target_batch_id, &source_batch_id, no_copy, json)?;
            println!("{out}");
        }
        Commands::Ocr {
            batch_id,
            force,
            json,
        } => {
            let store = RelayStore::open_default()?;
            let resolved_id = store.resolve_batch_id(&batch_id)?;
            let out = format_ocr_output(&store, &resolved_id, force, true, json)?;
            println!("{out}");
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn parses_merge_and_ocr_subcommands() {
        let cli = Cli::try_parse_from([
            "wechat-relay",
            "merge",
            "batch-target",
            "batch-source",
            "--no-copy",
            "--json",
        ])
        .unwrap();
        match cli.command {
            Commands::Merge {
                target_batch_id,
                source_batch_id,
                no_copy,
                json,
            } => {
                assert_eq!(target_batch_id, "batch-target");
                assert_eq!(source_batch_id, "batch-source");
                assert!(no_copy);
                assert!(json);
            }
            _ => panic!("expected Merge subcommand"),
        }

        let cli_ocr = Cli::try_parse_from([
            "wechat-relay",
            "ocr",
            "batch-123",
            "--force",
            "--json",
        ])
        .unwrap();
        match cli_ocr.command {
            Commands::Ocr {
                batch_id,
                force,
                json,
            } => {
                assert_eq!(batch_id, "batch-123");
                assert!(force);
                assert!(json);
            }
            _ => panic!("expected Ocr subcommand"),
        }
    }

    #[test]
    fn merge_command_merges_batches_and_outputs_json_and_text() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();
        let first = store
            .import_plain_text("张三: 第一批消息", None, Some(false), false)
            .unwrap();
        let second = store
            .import_plain_text("李四: 第二批消息", None, Some(false), false)
            .unwrap();

        let text_out = format_merge_output(&store, &first.batch.id, &second.batch.id, true, false)
            .unwrap();
        assert!(text_out.contains(&first.batch.id));
        assert!(text_out.contains("共 2 条消息"));

        let third = store
            .import_plain_text("王五: 第三批消息", None, Some(false), false)
            .unwrap();
        let json_out =
            format_merge_output(&store, &first.batch.id, &third.batch.id, true, true).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json_out).unwrap();
        assert_eq!(parsed["batch"]["id"], first.batch.id);
        assert_eq!(parsed["batch"]["messages"].as_array().unwrap().len(), 3);

        // Self-merge should fail
        assert!(format_merge_output(&store, &first.batch.id, &first.batch.id, true, false).is_err());
    }

    #[test]
    fn ocr_command_handles_text_only_batch_gracefully() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();
        let batch = store
            .import_plain_text("小明: 没有图片的纯文字批次", None, Some(false), false)
            .unwrap();

        let text_out = format_ocr_output(&store, &batch.batch.id, false, false, false).unwrap();
        assert!(text_out.contains("该批次没有可识别的图片附件"));

        let json_out = format_ocr_output(&store, &batch.batch.id, true, false, true).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json_out).unwrap();
        assert_eq!(parsed["batch"]["id"], batch.batch.id);
        assert_eq!(parsed["batch"]["include_ocr"], true);
    }

    #[test]
    fn restore_out_file_never_leaks_plaintext_to_stdout() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();
        let imported = store
            .import_plain_text(
                "张明远 10:01\n星河数科科技有限公司预算38.5万元",
                None,
                Some(true),
                false,
            )
            .unwrap();

        let out_file = tmp.path().join("restored.md");
        let stdout_summary = format_restore_safe_output(
            &store,
            "latest",
            "已与[人物A]确认[机构1]的[金额1]方案",
            false,
            Some(&out_file),
            false,
        )
        .unwrap();

        assert!(stdout_summary.contains("已本机还原 3 处"));
        assert!(!stdout_summary.contains("张明远"));
        assert!(!stdout_summary.contains("星河数科科技有限公司"));
        assert!(!stdout_summary.contains("38.5万元"));

        let saved = fs::read_to_string(&out_file).unwrap();
        assert_eq!(saved, "已与张明远确认星河数科科技有限公司的38.5万元方案");
        assert!(!imported.batch.id.is_empty());
    }
}
