use anyhow::{anyhow, Result};
use clap::{Parser, Subcommand, ValueEnum};
use std::io::{self, Read};
use std::path::PathBuf;
use wechat_relay_core::formatter::{render_batch, render_batch_with_redaction};
use wechat_relay_core::skill::{install_agent_skills, live_skill_guide};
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
    InstallSkill,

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
        batch_id: String,
        #[arg(long)]
        text: Option<String>,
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
    let outcome = store.merge_batches(target_batch_id, source_batch_id, !no_copy)?;
    if json {
        Ok(serde_json::to_string_pretty(&outcome)?)
    } else {
        Ok(format!(
            "Batch ID: {}\n已合并批次 {} -> {}（共 {} 条消息 · {} 个附件）\n{}",
            outcome.batch.id,
            source_batch_id,
            outcome.batch.id,
            outcome.batch.messages.len(),
            outcome.batch.attachments.len(),
            outcome.summary_line
        ))
    }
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
        Commands::InstallSkill => {
            let report = install_agent_skills()?;
            println!(
                "Installed WeChatRelay Skill v{} to:",
                report.version
            );
            for p in report.installed_paths {
                println!("  - {}", p.display());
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
            let batch = store.get_batch(&batch_id)?;
            let use_redaction = if raw { false } else { batch.redacted };
            println!(
                "{}",
                render_batch_with_redaction(&batch, format.into(), use_redaction)
            );
        }
        Commands::Attachments { batch_id, json } => {
            let store = RelayStore::open_default()?;
            let batch = store.get_batch(&batch_id)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&batch.attachments)?);
            } else if batch.attachments.is_empty() {
                println!("该批次没有附件。");
            } else {
                for att in batch.attachments {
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
            let outcome = store.set_redacted(&batch_id, !off, !no_clipboard)?;
            println!("{}", outcome.summary_line);
            println!("\n{}", render_batch(&outcome.batch, OutputFormat::Markdown));
        }
        Commands::Restore { batch_id, text } => {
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
            let restored = store.restore_text(&batch_id, &input)?;
            print!("{restored}");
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
            let out = format_ocr_output(&store, &batch_id, force, true, json)?;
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
}
