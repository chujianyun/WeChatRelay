use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AttachmentKind {
    Image,
    Video,
    Audio,
    File,
}

impl AttachmentKind {
    pub fn label_zh(self) -> &'static str {
        match self {
            AttachmentKind::Image => "图片",
            AttachmentKind::Video => "视频",
            AttachmentKind::Audio => "音频",
            AttachmentKind::File => "文件",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentItem {
    pub id: String,
    pub file_name: String,
    pub path: PathBuf,
    pub kind: AttachmentKind,
    pub ocr_text: Option<String>,
    #[serde(default = "default_true")]
    pub selected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub id: String,
    pub speaker: Option<String>,
    pub timestamp: Option<String>,
    pub content: String,
    pub selected: bool,
    pub is_noise: bool,
    #[serde(default)]
    pub depth: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RedactionEntry {
    pub placeholder: String,
    pub original: String,
    pub category: String,
    #[serde(default)]
    pub excluded: bool,
    #[serde(default)]
    pub hit_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RestoreResult {
    pub restored_text: String,
    pub replaced_count: usize,
    pub remaining_placeholders: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClipboardRestoreResult {
    pub batch_id: String,
    pub batch_title: String,
    pub restored_text: String,
    pub replaced_count: usize,
    pub remaining_placeholders: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MergeOutcome {
    pub outcome: ImportOutcome,
    pub deduplicated_count: usize,
    pub reordered: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InboxImportError {
    pub file_name: String,
    pub failed_path: PathBuf,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InboxConsumeReport {
    pub imported: Vec<ImportOutcome>,
    pub failed: Vec<InboxImportError>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutputFormat {
    Markdown,
    Xml,
    Plain,
}

impl Default for OutputFormat {
    fn default() -> Self {
        OutputFormat::Markdown
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    System,
    Light,
    Dark,
}

impl Default for ThemeMode {
    fn default() -> Self {
        ThemeMode::System
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatBatch {
    pub id: String,
    pub title: String,
    pub created_at: DateTime<Utc>,
    pub source_dir: Option<PathBuf>,
    pub raw_text: String,
    pub messages: Vec<ChatMessage>,
    pub attachments: Vec<AttachmentItem>,
    #[serde(default)]
    pub missing_attachments: Vec<String>,
    pub redacted: bool,
    pub redaction_map: Vec<RedactionEntry>,
    pub include_ocr: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchSummary {
    pub id: String,
    pub title: String,
    pub created_at: DateTime<Utc>,
    pub message_count: usize,
    pub selected_count: usize,
    pub attachment_count: usize,
    #[serde(default)]
    pub selected_attachment_count: usize,
    pub redacted: bool,
    pub char_count: usize,
    pub estimated_tokens: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RelayFeedbackEffect {
    #[default]
    QuantumPortal,
    DynamicIsland,
    PaperPlane,
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    pub auto_copy_markdown: bool,
    pub auto_redact_on_import: bool,
    pub auto_ocr_images: bool,
    pub popup_on_import: bool,
    pub default_format: OutputFormat,
    pub redact_speakers: bool,
    pub custom_redact_terms: Vec<String>,
    pub auto_install_skill: bool,
    #[serde(default = "default_true")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub history_retention_days: u32,
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    #[serde(default)]
    pub theme: ThemeMode,
    #[serde(default)]
    pub relay_feedback_effect: RelayFeedbackEffect,
    #[serde(default = "default_true")]
    pub relay_feedback_sound: bool,
}

fn default_true() -> bool {
    true
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            auto_copy_markdown: true,
            auto_redact_on_import: false,
            auto_ocr_images: false,
            popup_on_import: false,
            default_format: OutputFormat::Markdown,
            redact_speakers: true,
            custom_redact_terms: Vec::new(),
            auto_install_skill: true,
            auto_check_updates: true,
            history_retention_days: 0,
            close_to_tray: true,
            theme: ThemeMode::System,
            relay_feedback_effect: RelayFeedbackEffect::QuantumPortal,
            relay_feedback_sound: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportOutcome {
    pub batch: ChatBatch,
    pub rendered_output: String,
    pub copied_to_clipboard: bool,
    pub summary_line: String,
    pub estimated_tokens: usize,
}
