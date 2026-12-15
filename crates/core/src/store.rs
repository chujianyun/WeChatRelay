use crate::archive::{clean_text, ingest_paths};
use crate::clipboard::write_clipboard;
use crate::formatter::{estimate_tokens, render_batch};
use crate::models::{
    AppSettings, AttachmentKind, BatchSummary, ChatBatch, ImportOutcome, OutputFormat,
};
use crate::ocr::recognize_image_text;
use crate::parser::parse_transcript;
use crate::redactor::{build_redaction_map, restore_redacted_text};
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct RelayStore {
    root: PathBuf,
}

impl RelayStore {
    pub fn open_default() -> Result<Self> {
        let root = default_data_dir()?;
        Self::open_at(root)
    }

    pub fn open_at(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(root.join("batches"))?;
        fs::create_dir_all(root.join("inbox"))?;
        Ok(Self { root })
    }

    pub fn root_dir(&self) -> &Path {
        &self.root
    }

    pub fn inbox_dir(&self) -> PathBuf {
        self.root.join("inbox")
    }

    pub fn batches_dir(&self) -> PathBuf {
        self.root.join("batches")
    }

    pub fn settings_path(&self) -> PathBuf {
        self.root.join("settings.json")
    }

    pub fn load_settings(&self) -> AppSettings {
        let path = self.settings_path();
        fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<()> {
        let json = serde_json::to_string_pretty(settings)?;
        fs::write(self.settings_path(), json)?;
        Ok(())
    }

    pub fn import_paths(
        &self,
        paths: &[PathBuf],
        title: Option<String>,
        override_redact: Option<bool>,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        if paths.is_empty() {
            return Err(anyhow!("未提供可导入的文件或压缩包"));
        }
        let settings = self.load_settings();
        let now = Utc::now();
        let batch_id = format!(
            "{}-{}",
            now.format("%Y%m%d-%H%M%S"),
            &Uuid::new_v4().to_string()[..8]
        );
        let batch_dir = self.batches_dir().join(&batch_id);
        let files_dir = batch_dir.join("files");

        let payload = ingest_paths(paths, &files_dir)?;
        let messages = parse_transcript(&payload.raw_text);

        let inferred_title = title.unwrap_or_else(|| {
            if paths.len() == 1 {
                paths[0]
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .filter(|s| !s.is_empty() && !s.starts_with("wechat-export"))
                    .map(|s| format!("微信聊天 · {s}"))
                    .unwrap_or_else(|| "微信聊天记录".to_string())
            } else {
                "微信聊天记录".to_string()
            }
        });

        let mut batch = ChatBatch {
            id: batch_id,
            title: inferred_title,
            created_at: now,
            source_dir: Some(payload.extracted_dir),
            raw_text: payload.raw_text,
            messages,
            attachments: payload.attachments,
            redacted: false,
            redaction_map: Vec::new(),
            include_ocr: settings.auto_ocr_images,
            prompt_prefix: None,
        };

        if settings.auto_ocr_images {
            for att in &mut batch.attachments {
                if att.kind == AttachmentKind::Image {
                    if let Ok(text) = recognize_image_text(&att.path) {
                        if !text.trim().is_empty() {
                            att.ocr_text = Some(text);
                        }
                    }
                }
            }
        }

        let should_redact = override_redact.unwrap_or(settings.auto_redact_on_import);
        batch.redaction_map = build_redaction_map(
            &batch,
            settings.redact_speakers,
            &settings.custom_redact_terms,
        );
        batch.redacted = should_redact;

        self.save_batch(&batch)?;
        self.finalize_outcome(batch, settings.default_format, sync_clipboard && settings.auto_copy_markdown)
    }

    pub fn import_plain_text(
        &self,
        text: &str,
        title: Option<String>,
        override_redact: Option<bool>,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        let cleaned = clean_text(text);
        if cleaned.is_empty() {
            return Err(anyhow!("文本内容为空"));
        }
        let settings = self.load_settings();
        let now = Utc::now();
        let batch_id = format!(
            "{}-{}",
            now.format("%Y%m%d-%H%M%S"),
            &Uuid::new_v4().to_string()[..8]
        );
        let messages = parse_transcript(&cleaned);

        let mut batch = ChatBatch {
            id: batch_id,
            title: title.unwrap_or_else(|| "微信聊天记录".to_string()),
            created_at: now,
            source_dir: None,
            raw_text: cleaned,
            messages,
            attachments: Vec::new(),
            redacted: false,
            redaction_map: Vec::new(),
            include_ocr: false,
            prompt_prefix: None,
        };

        batch.redaction_map = build_redaction_map(
            &batch,
            settings.redact_speakers,
            &settings.custom_redact_terms,
        );
        batch.redacted = override_redact.unwrap_or(settings.auto_redact_on_import);

        self.save_batch(&batch)?;
        self.finalize_outcome(batch, settings.default_format, sync_clipboard && settings.auto_copy_markdown)
    }

    pub fn save_batch(&self, batch: &ChatBatch) -> Result<()> {
        let dir = self.batches_dir().join(&batch.id);
        fs::create_dir_all(&dir)?;
        let json = serde_json::to_string_pretty(batch)?;
        fs::write(dir.join("batch.json"), json)?;
        Ok(())
    }

    pub fn get_batch(&self, batch_id: &str) -> Result<ChatBatch> {
        let path = self.batches_dir().join(batch_id).join("batch.json");
        let content = fs::read_to_string(&path)
            .with_context(|| format!("找不到批次: {batch_id}"))?;
        let batch: ChatBatch = serde_json::from_str(&content)?;
        Ok(batch)
    }

    pub fn latest_batch(&self) -> Result<ChatBatch> {
        let list = self.list_batches(1)?;
        let first = list
            .into_iter()
            .next()
            .ok_or_else(|| anyhow!("还没有已导入的微信聊天批次"))?;
        self.get_batch(&first.id)
    }

    pub fn list_batches(&self, limit: usize) -> Result<Vec<BatchSummary>> {
        let mut batches = Vec::new();
        for entry in fs::read_dir(self.batches_dir())? {
            let entry = entry?;
            let meta_path = entry.path().join("batch.json");
            if !meta_path.is_file() {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(&meta_path) {
                if let Ok(batch) = serde_json::from_str::<ChatBatch>(&raw) {
                    let rendered = render_batch(&batch, OutputFormat::Markdown);
                    let selected_count = batch.messages.iter().filter(|m| m.selected).count();
                    batches.push(BatchSummary {
                        id: batch.id,
                        title: batch.title,
                        created_at: batch.created_at,
                        message_count: batch.messages.len(),
                        selected_count,
                        attachment_count: batch.attachments.len(),
                        redacted: batch.redacted,
                        char_count: rendered.chars().count(),
                        estimated_tokens: estimate_tokens(&rendered),
                    });
                }
            }
        }
        batches.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        if limit > 0 && batches.len() > limit {
            batches.truncate(limit);
        }
        Ok(batches)
    }

    pub fn delete_batch(&self, batch_id: &str) -> Result<()> {
        let dir = self.batches_dir().join(batch_id);
        if dir.exists() {
            fs::remove_dir_all(dir)?;
        }
        Ok(())
    }

    pub fn set_redacted(
        &self,
        batch_id: &str,
        redacted: bool,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        let settings = self.load_settings();
        let mut batch = self.get_batch(batch_id)?;
        batch.redaction_map = build_redaction_map(
            &batch,
            settings.redact_speakers,
            &settings.custom_redact_terms,
        );
        batch.redacted = redacted;
        self.save_batch(&batch)?;
        self.finalize_outcome(batch, settings.default_format, sync_clipboard && settings.auto_copy_markdown)
    }

    pub fn set_message_selected(
        &self,
        batch_id: &str,
        message_id: &str,
        selected: bool,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        let settings = self.load_settings();
        let mut batch = self.get_batch(batch_id)?;
        if let Some(msg) = batch.messages.iter_mut().find(|m| m.id == message_id) {
            msg.selected = selected;
        }
        self.save_batch(&batch)?;
        self.finalize_outcome(batch, settings.default_format, sync_clipboard && settings.auto_copy_markdown)
    }

    pub fn set_prompt_prefix(
        &self,
        batch_id: &str,
        prompt_prefix: Option<String>,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        let settings = self.load_settings();
        let mut batch = self.get_batch(batch_id)?;
        batch.prompt_prefix = prompt_prefix.filter(|s| !s.trim().is_empty());
        self.save_batch(&batch)?;
        self.finalize_outcome(batch, settings.default_format, sync_clipboard && settings.auto_copy_markdown)
    }

    pub fn run_ocr_for_batch(
        &self,
        batch_id: &str,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        let settings = self.load_settings();
        let mut batch = self.get_batch(batch_id)?;
        for att in &mut batch.attachments {
            if att.kind == AttachmentKind::Image && att.ocr_text.is_none() {
                if let Ok(text) = recognize_image_text(&att.path) {
                    if !text.trim().is_empty() {
                        att.ocr_text = Some(text);
                    }
                }
            }
        }
        batch.include_ocr = true;
        batch.redaction_map = build_redaction_map(
            &batch,
            settings.redact_speakers,
            &settings.custom_redact_terms,
        );
        self.save_batch(&batch)?;
        self.finalize_outcome(batch, settings.default_format, sync_clipboard && settings.auto_copy_markdown)
    }

    pub fn merge_batches(
        &self,
        target_id: &str,
        source_id: &str,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        let settings = self.load_settings();
        let mut target = self.get_batch(target_id)?;
        let source = self.get_batch(source_id)?;

        target.messages.extend(source.messages);
        target.attachments.extend(source.attachments);
        if !source.raw_text.is_empty() {
            if !target.raw_text.is_empty() {
                target.raw_text.push_str("\n\n");
            }
            target.raw_text.push_str(&source.raw_text);
        }
        target.redaction_map = build_redaction_map(
            &target,
            settings.redact_speakers,
            &settings.custom_redact_terms,
        );
        self.save_batch(&target)?;
        self.finalize_outcome(target, settings.default_format, sync_clipboard && settings.auto_copy_markdown)
    }

    pub fn restore_text(&self, batch_id: &str, text: &str) -> Result<String> {
        let batch = self.get_batch(batch_id)?;
        Ok(restore_redacted_text(text, &batch.redaction_map))
    }

    /// Scans the shared `inbox/` folder (and macOS sandboxed ShareExtension container inbox)
    /// for files dropped by macOS ShareExtension or Windows ShareTarget.
    pub fn consume_inbox(&self, sync_clipboard: bool) -> Result<Vec<ImportOutcome>> {
        let mut outcomes = Vec::new();
        let mut inbox_dirs = vec![self.inbox_dir()];

        #[cfg(target_os = "macos")]
        if let Some(home) = dirs::home_dir() {
            let ext_inbox = home
                .join("Library")
                .join("Containers")
                .join("xyz.wumingai.wechatrelay.ShareExtension")
                .join("Data")
                .join("Library")
                .join("Application Support")
                .join("WeChatRelay")
                .join("inbox");
            inbox_dirs.push(ext_inbox);
        }

        let mut pending: Vec<PathBuf> = Vec::new();
        for inbox in inbox_dirs {
            if !inbox.exists() {
                continue;
            }
            if let Ok(entries) = fs::read_dir(&inbox) {
                for e in entries.flatten() {
                    let p = e.path();
                    if p.is_file()
                        && !p
                            .file_name()
                            .and_then(|n| n.to_str())
                            .map(|n| n.starts_with('.'))
                            .unwrap_or(false)
                    {
                        pending.push(p);
                    }
                }
            }
        }
        pending.sort();

        for path in pending {
            if let Ok(outcome) = self.import_paths(&[path.clone()], None, None, sync_clipboard) {
                let _ = fs::remove_file(&path);
                outcomes.push(outcome);
            }
        }
        Ok(outcomes)
    }

    fn finalize_outcome(
        &self,
        batch: ChatBatch,
        format: OutputFormat,
        should_copy: bool,
    ) -> Result<ImportOutcome> {
        let rendered = render_batch(&batch, format);
        let tokens = estimate_tokens(&rendered);
        let copied = if should_copy {
            write_clipboard(&rendered).is_ok()
        } else {
            false
        };

        let status = if batch.redacted { "已脱敏" } else { "原文" };
        let summary_line = if batch.attachments.is_empty() {
            format!(
                "{}（{} 字 · 约 {} tokens · {}）",
                if copied { "已自动复制 Markdown" } else { "已就绪" },
                rendered.chars().count(),
                tokens,
                status
            )
        } else {
            format!(
                "{}（{} 字 · {} 个附件 · 约 {} tokens · {}）",
                if copied { "已自动复制 Markdown" } else { "已就绪" },
                rendered.chars().count(),
                batch.attachments.len(),
                tokens,
                status
            )
        };

        Ok(ImportOutcome {
            batch,
            rendered_output: rendered,
            copied_to_clipboard: copied,
            summary_line,
            estimated_tokens: tokens,
        })
    }
}

pub fn default_data_dir() -> Result<PathBuf> {
    if let Ok(custom) = std::env::var("WECHAT_RELAY_HOME") {
        if !custom.trim().is_empty() {
            return Ok(PathBuf::from(custom));
        }
    }
    let base = dirs::data_dir()
        .or_else(dirs::home_dir)
        .ok_or_else(|| anyhow!("无法定位应用数据目录"))?;
    Ok(base.join("WeChatRelay"))
}
