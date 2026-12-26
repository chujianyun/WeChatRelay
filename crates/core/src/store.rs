use crate::archive::{clean_text, ingest_paths};
use crate::clipboard::write_clipboard;
use crate::formatter::{estimate_tokens, render_batch};
use crate::models::{
    AppSettings, AttachmentKind, BatchSummary, ChatBatch, ClipboardRestoreResult, ImportOutcome,
    InboxConsumeReport, InboxImportError, MergeOutcome, OutputFormat, RestoreResult,
};
use crate::ocr::{recognize_image_text_with_cancel, DEFAULT_OCR_TIMEOUT};
use crate::parser::{find_missing_attachments, is_date_or_time_like, parse_transcript};
use crate::redactor::{build_redaction_map, restore_redacted_text_detailed};
use anyhow::{anyhow, Context, Result};
use chrono::{Duration as ChronoDuration, Utc};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};
use uuid::Uuid;

pub const SHARED_EXPORTS_MAX_AGE_SECS: u64 = 24 * 3600;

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

    fn is_default_store(&self) -> bool {
        if std::env::var("WECHAT_RELAY_HOME")
            .ok()
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false)
        {
            return false;
        }
        default_data_dir()
            .map(|d| d == self.root)
            .unwrap_or(false)
    }

    #[cfg(target_os = "macos")]
    fn share_extension_data_dir(&self) -> Option<PathBuf> {
        if !self.is_default_store() {
            return None;
        }
        let home = dirs::home_dir()?;
        Some(
            home.join("Library")
                .join("Containers")
                .join("xyz.wumingai.wechatrelay.ShareExtension")
                .join("Data")
                .join("Library")
                .join("Application Support")
                .join("WeChatRelay"),
        )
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
        fs::write(self.settings_path(), &json)?;
        self.sync_settings_to_share_extension(&json);
        Ok(())
    }

    pub fn sync_settings_mirror(&self) {
        let settings = self.load_settings();
        if let Ok(json) = serde_json::to_string_pretty(&settings) {
            self.sync_settings_to_share_extension(&json);
        }
    }

    fn sync_settings_to_share_extension(&self, _json: &str) {
        #[cfg(target_os = "macos")]
        if let Some(ext_dir) = self.share_extension_data_dir() {
            if fs::create_dir_all(&ext_dir).is_ok() {
                let _ = fs::write(ext_dir.join("settings.json"), _json);
            }
        }
    }

    /// Removes stale temporary directories/files under `SharedExports/`.
    /// Passing `max_age_secs == 0` removes all entries immediately.
    pub fn cleanup_shared_exports(&self, max_age_secs: u64) -> usize {
        let mut dirs_to_clean = vec![self.root.join("SharedExports")];
        #[cfg(target_os = "macos")]
        if let Some(ext_dir) = self.share_extension_data_dir() {
            dirs_to_clean.push(ext_dir.join("SharedExports"));
        }

        let now = SystemTime::now();
        let max_age = Duration::from_secs(max_age_secs);
        let mut removed = 0usize;

        for dir in dirs_to_clean {
            if !dir.exists() {
                continue;
            }
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let should_remove = if max_age_secs == 0 {
                    true
                } else {
                    entry
                        .metadata()
                        .ok()
                        .and_then(|m| m.modified().ok())
                        .and_then(|mtime| now.duration_since(mtime).ok())
                        .map(|age| age >= max_age)
                        .unwrap_or(false)
                };
                if should_remove {
                    let res = if path.is_dir() {
                        fs::remove_dir_all(&path)
                    } else {
                        fs::remove_file(&path)
                    };
                    if res.is_ok() {
                        removed += 1;
                    }
                }
            }
        }
        removed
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

        let payload = match ingest_paths(paths, &files_dir) {
            Ok(p) => p,
            Err(err) => {
                let _ = fs::remove_dir_all(&batch_dir);
                return Err(err);
            }
        };
        let messages = parse_transcript(&payload.raw_text);
        let missing_attachments = find_missing_attachments(&messages, &payload.attachments);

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
            missing_attachments,
            redacted: false,
            redaction_map: Vec::new(),
            include_ocr: false,
        };

        let should_redact = override_redact.unwrap_or(settings.auto_redact_on_import);
        batch.redaction_map = build_redaction_map(
            &batch,
            settings.redact_speakers,
            &settings.custom_redact_terms,
        );
        batch.redacted = should_redact;

        self.save_batch(&batch)?;
        self.finalize_outcome(
            batch,
            settings.default_format,
            sync_clipboard && settings.auto_copy_markdown,
        )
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
            missing_attachments: Vec::new(),
            redacted: false,
            redaction_map: Vec::new(),
            include_ocr: false,
        };

        batch.redaction_map = build_redaction_map(
            &batch,
            settings.redact_speakers,
            &settings.custom_redact_terms,
        );
        batch.redacted = override_redact.unwrap_or(settings.auto_redact_on_import);

        self.save_batch(&batch)?;
        self.finalize_outcome(
            batch,
            settings.default_format,
            sync_clipboard && settings.auto_copy_markdown,
        )
    }

    pub fn save_batch(&self, batch: &ChatBatch) -> Result<()> {
        let dir = self.batches_dir().join(&batch.id);
        fs::create_dir_all(&dir)?;
        let json = serde_json::to_string_pretty(batch)?;
        fs::write(dir.join("batch.json"), json)?;
        Ok(())
    }

    fn repair_legacy_misparse(&self, batch: &mut ChatBatch) -> bool {
        let mut changed = false;

        if !batch.raw_text.trim().is_empty() {
            let has_date_speaker = batch.messages.iter().any(|m| {
                m.speaker
                    .as_deref()
                    .map(is_date_or_time_like)
                    .unwrap_or(false)
            });
            let needs_nested_repair = batch.messages.iter().all(|m| m.depth == 0)
                && (batch.raw_text.contains("[聊天记录]")
                    || batch.raw_text.contains("[合并转发]"));

            if has_date_speaker || needs_nested_repair {
                let mut reparsed = parse_transcript(&batch.raw_text);
                let reparsed_valid = !reparsed.is_empty()
                    && !reparsed.iter().any(|m| {
                        m.speaker
                            .as_deref()
                            .map(is_date_or_time_like)
                            .unwrap_or(false)
                    });
                let should_replace = if has_date_speaker {
                    reparsed_valid
                } else {
                    reparsed_valid && reparsed.iter().any(|m| m.depth > 0)
                };

                if should_replace {
                    // Preserve user selection states by matching (speaker, timestamp, content)
                    let mut prev_selected: HashMap<(Option<String>, Option<String>, String), Vec<bool>> =
                        HashMap::new();
                    for old in &batch.messages {
                        let key = (
                            old.speaker.clone(),
                            old.timestamp.clone(),
                            old.content.trim().to_string(),
                        );
                        prev_selected.entry(key).or_default().push(old.selected);
                    }
                    let mut consumed: HashMap<(Option<String>, Option<String>, String), usize> =
                        HashMap::new();
                    for msg in &mut reparsed {
                        let key = (
                            msg.speaker.clone(),
                            msg.timestamp.clone(),
                            msg.content.trim().to_string(),
                        );
                        if let Some(flags) = prev_selected.get(&key) {
                            let idx = consumed.entry(key).or_insert(0);
                            if *idx < flags.len() {
                                msg.selected = flags[*idx];
                                *idx += 1;
                            }
                        }
                    }

                    let settings = self.load_settings();
                    batch.messages = reparsed;
                    batch.redaction_map = build_redaction_map(
                        batch,
                        settings.redact_speakers,
                        &settings.custom_redact_terms,
                    );
                    changed = true;
                }
            }
        }

        if batch.source_dir.is_some() {
            let computed = find_missing_attachments(&batch.messages, &batch.attachments);
            if batch.missing_attachments != computed {
                batch.missing_attachments = computed;
                changed = true;
            }
        }

        changed
    }

    pub fn get_batch(&self, batch_id: &str) -> Result<ChatBatch> {
        let path = self.batches_dir().join(batch_id).join("batch.json");
        let content =
            fs::read_to_string(&path).with_context(|| format!("找不到批次: {batch_id}"))?;
        let mut batch: ChatBatch = serde_json::from_str(&content)?;
        if self.repair_legacy_misparse(&mut batch) {
            let _ = self.save_batch(&batch);
        }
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
                if let Ok(mut batch) = serde_json::from_str::<ChatBatch>(&raw) {
                    if self.repair_legacy_misparse(&mut batch) {
                        let _ = self.save_batch(&batch);
                    }
                    let rendered = render_batch(&batch, OutputFormat::Markdown);
                    let selected_count = batch.messages.iter().filter(|m| m.selected).count();
                    let selected_attachment_count =
                        batch.attachments.iter().filter(|a| a.selected).count();
                    batches.push(BatchSummary {
                        id: batch.id,
                        title: batch.title,
                        created_at: batch.created_at,
                        message_count: batch.messages.len(),
                        selected_count,
                        attachment_count: batch.attachments.len(),
                        selected_attachment_count,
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

    pub fn count_batches(&self) -> Result<usize> {
        let mut count = 0usize;
        for entry in fs::read_dir(self.batches_dir())? {
            let entry = entry?;
            if entry.path().join("batch.json").is_file() {
                count += 1;
            }
        }
        Ok(count)
    }

    pub fn delete_batch(&self, batch_id: &str) -> Result<()> {
        if let Ok(batch) = self.get_batch(batch_id) {
            if let Some(src) = batch.source_dir {
                if src
                    .components()
                    .any(|c| c.as_os_str() == "SharedExports")
                    && src.exists()
                {
                    let _ = fs::remove_dir_all(&src);
                }
            }
        }
        let dir = self.batches_dir().join(batch_id);
        if dir.exists() {
            fs::remove_dir_all(dir)?;
        }
        self.cleanup_shared_exports(SHARED_EXPORTS_MAX_AGE_SECS);
        Ok(())
    }

    pub fn rename_batch(&self, batch_id: &str, new_title: &str) -> Result<ChatBatch> {
        let trimmed = new_title.trim();
        if trimmed.is_empty() {
            return Err(anyhow!("批次名称不能为空"));
        }
        let mut batch = self.get_batch(batch_id)?;
        batch.title = trimmed.to_string();
        self.save_batch(&batch)?;
        Ok(batch)
    }

    pub fn clear_all_batches(&self) -> Result<usize> {
        let mut removed = 0usize;
        for entry in fs::read_dir(self.batches_dir())? {
            let entry = entry?;
            let path = entry.path();
            if path.is_dir() {
                if fs::remove_dir_all(&path).is_ok() {
                    removed += 1;
                }
            }
        }
        self.cleanup_shared_exports(0);
        Ok(removed)
    }

    pub fn prune_expired_batches(&self) -> Result<usize> {
        let settings = self.load_settings();
        if settings.history_retention_days == 0 {
            return Ok(0);
        }
        let cutoff = Utc::now() - ChronoDuration::days(settings.history_retention_days as i64);
        let mut removed = 0usize;
        for entry in fs::read_dir(self.batches_dir())? {
            let entry = entry?;
            let meta_path = entry.path().join("batch.json");
            if !meta_path.is_file() {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(&meta_path) {
                if let Ok(batch) = serde_json::from_str::<ChatBatch>(&raw) {
                    if batch.created_at < cutoff && fs::remove_dir_all(entry.path()).is_ok() {
                        removed += 1;
                    }
                }
            }
        }
        Ok(removed)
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
        self.finalize_outcome(
            batch,
            settings.default_format,
            sync_clipboard && settings.auto_copy_markdown,
        )
    }

    pub fn toggle_redaction_entry(
        &self,
        batch_id: &str,
        placeholder: &str,
        excluded: bool,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        let settings = self.load_settings();
        let mut batch = self.get_batch(batch_id)?;
        let mut found = false;
        for entry in &mut batch.redaction_map {
            if entry.placeholder == placeholder {
                entry.excluded = excluded;
                found = true;
                break;
            }
        }
        if !found {
            return Err(anyhow!("未找到脱敏映射条目: {placeholder}"));
        }
        self.save_batch(&batch)?;
        self.finalize_outcome(
            batch,
            settings.default_format,
            sync_clipboard && settings.auto_copy_markdown,
        )
    }

    pub fn add_custom_redact_term(
        &self,
        batch_id: Option<&str>,
        term: &str,
        sync_clipboard: bool,
    ) -> Result<Option<ImportOutcome>> {
        let trimmed = term.trim();
        if trimmed.is_empty() {
            return Err(anyhow!("自定义敏感词不能为空"));
        }
        let mut settings = self.load_settings();
        if !settings.custom_redact_terms.iter().any(|t| t == trimmed) {
            settings.custom_redact_terms.push(trimmed.to_string());
            self.save_settings(&settings)?;
        }

        if let Some(id) = batch_id {
            let mut batch = self.get_batch(id)?;
            batch.redaction_map = build_redaction_map(
                &batch,
                settings.redact_speakers,
                &settings.custom_redact_terms,
            );
            // Auto-enable redaction when user explicitly adds a sensitive term to an active batch
            batch.redacted = true;
            self.save_batch(&batch)?;
            let outcome = self.finalize_outcome(
                batch,
                settings.default_format,
                sync_clipboard && settings.auto_copy_markdown,
            )?;
            Ok(Some(outcome))
        } else {
            Ok(None)
        }
    }

    pub fn set_message_selected(
        &self,
        batch_id: &str,
        message_id: &str,
        selected: bool,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        self.set_messages_selected_bulk(
            batch_id,
            &[(message_id.to_string(), selected)],
            sync_clipboard,
        )
    }

    pub fn set_messages_selected_bulk(
        &self,
        batch_id: &str,
        updates: &[(String, bool)],
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        let settings = self.load_settings();
        let mut batch = self.get_batch(batch_id)?;
        let update_map: HashMap<&str, bool> =
            updates.iter().map(|(id, sel)| (id.as_str(), *sel)).collect();
        for msg in &mut batch.messages {
            if let Some(&sel) = update_map.get(msg.id.as_str()) {
                msg.selected = sel;
            }
        }
        self.save_batch(&batch)?;
        self.finalize_outcome(
            batch,
            settings.default_format,
            sync_clipboard && settings.auto_copy_markdown,
        )
    }

    pub fn set_attachment_selected(
        &self,
        batch_id: &str,
        attachment_id: &str,
        selected: bool,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        let settings = self.load_settings();
        let mut batch = self.get_batch(batch_id)?;
        let mut found = false;
        for att in &mut batch.attachments {
            if att.id == attachment_id {
                att.selected = selected;
                found = true;
                break;
            }
        }
        if !found {
            return Err(anyhow!("未找到附件: {attachment_id}"));
        }
        self.save_batch(&batch)?;
        self.finalize_outcome(
            batch,
            settings.default_format,
            sync_clipboard && settings.auto_copy_markdown,
        )
    }

    pub fn set_attachments_selected_bulk(
        &self,
        batch_id: &str,
        selected: bool,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        let settings = self.load_settings();
        let mut batch = self.get_batch(batch_id)?;
        for att in &mut batch.attachments {
            att.selected = selected;
        }
        self.save_batch(&batch)?;
        self.finalize_outcome(
            batch,
            settings.default_format,
            sync_clipboard && settings.auto_copy_markdown,
        )
    }

    pub fn run_ocr(
        &self,
        batch_id: &str,
        force: bool,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        self.run_ocr_for_batch_with_progress(
            batch_id,
            force,
            sync_clipboard,
            None,
            |_, _, _| {},
        )
    }

    pub fn run_ocr_for_batch(
        &self,
        batch_id: &str,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        self.run_ocr_for_batch_with_progress(
            batch_id,
            false,
            sync_clipboard,
            None,
            |_, _, _| {},
        )
    }

    pub fn run_ocr_for_batch_with_cancel(
        &self,
        batch_id: &str,
        sync_clipboard: bool,
        cancel: Option<&AtomicBool>,
    ) -> Result<ImportOutcome> {
        self.run_ocr_for_batch_with_progress(
            batch_id,
            false,
            sync_clipboard,
            cancel,
            |_, _, _| {},
        )
    }

    pub fn run_ocr_for_batch_with_progress<F>(
        &self,
        batch_id: &str,
        force: bool,
        sync_clipboard: bool,
        cancel: Option<&AtomicBool>,
        mut on_progress: F,
    ) -> Result<ImportOutcome>
    where
        F: FnMut(usize, usize, &str),
    {
        let settings = self.load_settings();
        let mut batch = self.get_batch(batch_id)?;
        let target_indices: Vec<usize> = batch
            .attachments
            .iter()
            .enumerate()
            .filter(|(_, a)| {
                a.selected && a.kind == AttachmentKind::Image && (force || a.ocr_text.is_none())
            })
            .map(|(idx, _)| idx)
            .collect();

        let total = target_indices.len();
        let mut attempted = 0usize;
        let mut succeeded = 0usize;
        let mut cancelled = false;
        let mut last_error: Option<String> = None;

        for (step, idx) in target_indices.into_iter().enumerate() {
            if let Some(flag) = cancel {
                if flag.load(Ordering::Relaxed) {
                    cancelled = true;
                    break;
                }
            }
            let att_path = batch.attachments[idx].path.clone();
            let att_name = batch.attachments[idx].file_name.clone();
            on_progress(step, total, &att_name);
            attempted += 1;
            match recognize_image_text_with_cancel(&att_path, DEFAULT_OCR_TIMEOUT, cancel) {
                Ok(text) => {
                    succeeded += 1;
                    if !text.trim().is_empty() {
                        batch.attachments[idx].ocr_text = Some(text);
                    } else if force {
                        batch.attachments[idx].ocr_text = None;
                    }
                    on_progress(step + 1, total, &att_name);
                }
                Err(err) => {
                    if let Some(flag) = cancel {
                        if flag.load(Ordering::Relaxed) {
                            cancelled = true;
                            break;
                        }
                    }
                    last_error = Some(err.to_string());
                    on_progress(step + 1, total, &att_name);
                }
            }
        }

        // Preserve any partial OCR progress even if cancelled midway
        if succeeded > 0 {
            batch.include_ocr = true;
            batch.redaction_map = build_redaction_map(
                &batch,
                settings.redact_speakers,
                &settings.custom_redact_terms,
            );
            let _ = self.save_batch(&batch);
        }

        if cancelled {
            return Err(anyhow!(
                if succeeded > 0 {
                    format!("已取消离线 OCR（已保留前 {succeeded} 张图片识别结果）")
                } else {
                    "已取消离线 OCR 识别".to_string()
                }
            ));
        }

        if attempted > 0 && succeeded == 0 {
            if let Some(err) = last_error {
                return Err(anyhow!("{err}"));
            }
        }

        batch.include_ocr = true;
        batch.redaction_map = build_redaction_map(
            &batch,
            settings.redact_speakers,
            &settings.custom_redact_terms,
        );
        self.save_batch(&batch)?;
        self.finalize_outcome(
            batch,
            settings.default_format,
            sync_clipboard && settings.auto_copy_markdown,
        )
    }

    pub fn merge_batches(
        &self,
        target_id: &str,
        source_id: &str,
        sync_clipboard: bool,
    ) -> Result<ImportOutcome> {
        Ok(self
            .merge_batches_detailed(target_id, source_id, sync_clipboard)?
            .outcome)
    }

    /// Chronologically merges two batches (earlier messages first, later messages second),
    /// deduplicating overlapping boundary messages while preserving target's sticky redaction placeholders.
    pub fn merge_batches_detailed(
        &self,
        target_id: &str,
        source_id: &str,
        sync_clipboard: bool,
    ) -> Result<MergeOutcome> {
        if target_id == source_id {
            return Err(anyhow!("不能将同一批次合并到自身"));
        }
        let settings = self.load_settings();
        let mut target = self.get_batch(target_id)?;
        let source = self.get_batch(source_id)?;

        let reordered = source.created_at < target.created_at;
        let (first_msgs, second_msgs, first_raw, second_raw, first_atts, second_atts) =
            if reordered {
                (
                    source.messages,
                    target.messages,
                    source.raw_text,
                    target.raw_text,
                    source.attachments,
                    target.attachments,
                )
            } else {
                (
                    target.messages,
                    source.messages,
                    target.raw_text,
                    source.raw_text,
                    target.attachments,
                    source.attachments,
                )
            };

        // Deduplicate overlapping messages across batch boundaries while preserving order
        let mut merged_msgs = first_msgs;
        let mut existing_sigs: HashSet<(Option<String>, Option<String>, String, u8)> = merged_msgs
            .iter()
            .map(|m| {
                (
                    m.speaker.clone(),
                    m.timestamp.clone(),
                    m.content.trim().to_string(),
                    m.depth,
                )
            })
            .collect();
        let mut deduplicated_count = 0usize;
        for msg in second_msgs {
            let sig = (
                msg.speaker.clone(),
                msg.timestamp.clone(),
                msg.content.trim().to_string(),
                msg.depth,
            );
            if existing_sigs.contains(&sig) {
                deduplicated_count += 1;
                continue;
            }
            existing_sigs.insert(sig);
            merged_msgs.push(msg);
        }

        // Deduplicate attachments by path
        let mut merged_atts = first_atts;
        let mut seen_att_paths: HashSet<PathBuf> =
            merged_atts.iter().map(|a| a.path.clone()).collect();
        for att in second_atts {
            if seen_att_paths.insert(att.path.clone()) {
                merged_atts.push(att);
            }
        }

        let mut merged_raw = first_raw;
        if !second_raw.is_empty() {
            if !merged_raw.is_empty() {
                merged_raw.push_str("\n\n");
            }
            merged_raw.push_str(&second_raw);
        }

        // Keep target's sticky redaction_map entries as highest priority, then source's non-conflicting entries
        let mut sticky_seed = target.redaction_map.clone();
        let mut used_orig: HashSet<String> =
            sticky_seed.iter().map(|e| e.original.clone()).collect();
        let mut used_ph: HashSet<String> =
            sticky_seed.iter().map(|e| e.placeholder.clone()).collect();
        for entry in source.redaction_map {
            if !used_orig.contains(&entry.original) && !used_ph.contains(&entry.placeholder) {
                used_orig.insert(entry.original.clone());
                used_ph.insert(entry.placeholder.clone());
                sticky_seed.push(entry);
            }
        }

        target.messages = merged_msgs;
        target.attachments = merged_atts;
        target.raw_text = merged_raw;
        if target.source_dir.is_some() || source.source_dir.is_some() {
            target.missing_attachments =
                find_missing_attachments(&target.messages, &target.attachments);
        }
        target.include_ocr = target.include_ocr || source.include_ocr;
        target.redaction_map = sticky_seed;
        target.redaction_map = build_redaction_map(
            &target,
            settings.redact_speakers,
            &settings.custom_redact_terms,
        );
        self.save_batch(&target)?;
        let outcome = self.finalize_outcome(
            target,
            settings.default_format,
            sync_clipboard && settings.auto_copy_markdown,
        )?;
        Ok(MergeOutcome {
            outcome,
            deduplicated_count,
            reordered,
        })
    }

    /// Chronologically merges 2 or more batches into the newest one and deletes the merged sources.
    pub fn merge_batches_multi(
        &self,
        batch_ids: &[String],
        sync_clipboard: bool,
    ) -> Result<MergeOutcome> {
        let mut unique_ids = Vec::new();
        for id in batch_ids {
            if !unique_ids.contains(id) {
                unique_ids.push(id.clone());
            }
        }
        if unique_ids.len() < 2 {
            return Err(anyhow!("请至少选择 2 个批次进行合并"));
        }

        let mut loaded: Vec<ChatBatch> = Vec::with_capacity(unique_ids.len());
        for id in &unique_ids {
            loaded.push(self.get_batch(id)?);
        }
        // Sort newest -> oldest so target is the newest batch
        loaded.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        let target_id = loaded[0].id.clone();
        // Merge remaining batches from newest-next down to oldest (each merge_batches_detailed orders chronologically)
        let mut total_dedup = 0usize;
        let mut any_reordered = false;
        let mut last_outcome: Option<ImportOutcome> = None;

        for idx in 1..loaded.len() {
            let source_id = &loaded[idx].id;
            let is_last = idx + 1 == loaded.len();
            let merged = self.merge_batches_detailed(
                &target_id,
                source_id,
                sync_clipboard && is_last,
            )?;
            total_dedup += merged.deduplicated_count;
            any_reordered = any_reordered || merged.reordered;
            last_outcome = Some(merged.outcome);
            let _ = self.delete_batch(source_id);
        }

        let outcome = last_outcome.ok_or_else(|| anyhow!("合并批次失败"))?;
        Ok(MergeOutcome {
            outcome,
            deduplicated_count: total_dedup,
            reordered: any_reordered,
        })
    }

    pub fn resolve_batch_id(&self, batch_id: &str) -> Result<String> {
        if batch_id.eq_ignore_ascii_case("latest") {
            Ok(self.latest_batch()?.id)
        } else {
            Ok(batch_id.to_string())
        }
    }

    pub fn restore_text(&self, batch_id: &str, text: &str) -> Result<String> {
        Ok(self.restore_text_detailed(batch_id, text)?.restored_text)
    }

    pub fn restore_text_detailed(&self, batch_id: &str, text: &str) -> Result<RestoreResult> {
        let resolved_id = self.resolve_batch_id(batch_id)?;
        let batch = self.get_batch(&resolved_id)?;
        Ok(restore_redacted_text_detailed(text, &batch.redaction_map))
    }

    /// Restores placeholders in `text` using the specified batch, or automatically
    /// matches the best recent batch containing the most matching placeholders.
    pub fn restore_text_auto(
        &self,
        batch_id: Option<&str>,
        text: &str,
    ) -> Result<ClipboardRestoreResult> {
        if text.trim().is_empty() {
            return Err(anyhow!("剪贴板文本为空，没有可还原的内容"));
        }

        if let Some(id) = batch_id {
            let resolved = self.resolve_batch_id(id)?;
            let batch = self.get_batch(&resolved)?;
            let res = restore_redacted_text_detailed(text, &batch.redaction_map);
            return Ok(ClipboardRestoreResult {
                batch_id: batch.id,
                batch_title: batch.title,
                restored_text: res.restored_text,
                replaced_count: res.replaced_count,
                remaining_placeholders: res.remaining_placeholders,
            });
        }

        let recent = self.list_batches(15)?;
        let mut best: Option<ClipboardRestoreResult> = None;
        for summary in recent {
            if let Ok(batch) = self.get_batch(&summary.id) {
                if batch.redaction_map.is_empty() {
                    continue;
                }
                let res = restore_redacted_text_detailed(text, &batch.redaction_map);
                let is_better = match &best {
                    None => true,
                    Some(prev) => res.replaced_count > prev.replaced_count,
                };
                if is_better {
                    best = Some(ClipboardRestoreResult {
                        batch_id: batch.id,
                        batch_title: batch.title,
                        restored_text: res.restored_text,
                        replaced_count: res.replaced_count,
                        remaining_placeholders: res.remaining_placeholders,
                    });
                }
            }
        }

        best.ok_or_else(|| anyhow!("暂无含脱敏映射的历史批次可供还原"))
    }

    /// Scans the shared `inbox/` folder (and macOS sandboxed ShareExtension container inbox)
    /// for files dropped by macOS ShareExtension or Windows ShareTarget.
    pub fn consume_inbox(&self, sync_clipboard: bool) -> Result<Vec<ImportOutcome>> {
        Ok(self.consume_inbox_detailed(sync_clipboard)?.imported)
    }

    /// Detailed inbox consumption that isolates broken files into `inbox/failed/`
    /// with an `.error.txt` sidecar so they never trigger an infinite retry loop.
    pub fn consume_inbox_detailed(&self, sync_clipboard: bool) -> Result<InboxConsumeReport> {
        let mut imported = Vec::new();
        let mut failed = Vec::new();
        let mut inbox_dirs = vec![self.inbox_dir()];

        #[cfg(target_os = "macos")]
        if let Some(ext_dir) = self.share_extension_data_dir() {
            inbox_dirs.push(ext_dir.join("inbox"));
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
            match self.import_paths(&[path.clone()], None, None, sync_clipboard) {
                Ok(outcome) => {
                    let _ = fs::remove_file(&path);
                    imported.push(outcome);
                }
                Err(err) => {
                    let file_name = path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("unknown")
                        .to_string();
                    let failed_dir = path
                        .parent()
                        .unwrap_or(&self.inbox_dir())
                        .join("failed");
                    let _ = fs::create_dir_all(&failed_dir);
                    let mut dest = failed_dir.join(&file_name);
                    if dest.exists() {
                        let ts = Utc::now().format("%Y%m%d-%H%M%S");
                        dest = failed_dir.join(format!("{ts}-{file_name}"));
                    }
                    if fs::rename(&path, &dest).is_err() {
                        if fs::copy(&path, &dest).is_ok() {
                            let _ = fs::remove_file(&path);
                        }
                    }
                    let err_msg = err.to_string();
                    let err_note_path = PathBuf::from(format!("{}.error.txt", dest.display()));
                    let _ = fs::write(
                        &err_note_path,
                        format!("time: {}\nfile: {}\nerror: {}\n", Utc::now().to_rfc3339(), file_name, err_msg),
                    );
                    failed.push(InboxImportError {
                        file_name,
                        failed_path: dest,
                        error: err_msg,
                    });
                }
            }
        }

        if !imported.is_empty() {
            self.cleanup_shared_exports(SHARED_EXPORTS_MAX_AGE_SECS);
        }

        Ok(InboxConsumeReport { imported, failed })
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
                if copied {
                    "已自动复制 Markdown"
                } else {
                    "已就绪"
                },
                rendered.chars().count(),
                tokens,
                status
            )
        } else {
            format!(
                "{}（{} 字 · {} 个附件 · 约 {} tokens · {}）",
                if copied {
                    "已自动复制 Markdown"
                } else {
                    "已就绪"
                },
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
