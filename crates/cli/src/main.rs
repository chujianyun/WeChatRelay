use anyhow::{anyhow, Result};
use clap::{Parser, Subcommand, ValueEnum};
use std::io::{self, Read};
use std::path::PathBuf;
use wechat_relay_core::formatter::{render_batch, render_batch_with_redaction};
use wechat_relay_core::skill::{install_agent_skills, live_skill_guide};
use wechat_relay_core::{check_for_updates, OutputFormat, RelayStore};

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
    }

    Ok(())
}
