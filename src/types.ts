export type AttachmentKind = "image" | "video" | "audio" | "file";
export type OutputFormat = "markdown" | "xml" | "plain";

export interface AttachmentItem {
  id: string;
  file_name: string;
  path: string;
  kind: AttachmentKind;
  ocr_text: string | null;
}

export interface ChatMessage {
  id: string;
  speaker: string | null;
  timestamp: string | null;
  content: string;
  selected: boolean;
  is_noise: boolean;
}

export interface RedactionEntry {
  placeholder: string;
  original: string;
  category: string;
  excluded: boolean;
  hit_count: number;
}

export interface RestoreResult {
  restored_text: string;
  replaced_count: number;
  remaining_placeholders: string[];
}

export interface InboxImportError {
  file_name: string;
  failed_path: string;
  error: string;
}

export interface CliInstallStatus {
  in_path: boolean;
  resolved_path: string | null;
  bundled_path: string | null;
  installed_path: string | null;
  local_bin_in_path: boolean;
  path_hint: string | null;
}

export interface ChatBatch {
  id: string;
  title: string;
  created_at: string;
  source_dir: string | null;
  raw_text: string;
  messages: ChatMessage[];
  attachments: AttachmentItem[];
  redacted: boolean;
  redaction_map: RedactionEntry[];
  include_ocr: boolean;
  prompt_prefix: string | null;
}

export interface BatchSummary {
  id: string;
  title: string;
  created_at: string;
  message_count: number;
  selected_count: number;
  attachment_count: number;
  redacted: boolean;
  char_count: number;
  estimated_tokens: number;
}

export interface ImportOutcome {
  batch: ChatBatch;
  rendered_output: string;
  copied_to_clipboard: boolean;
  summary_line: string;
  estimated_tokens: number;
}

export interface AppSettings {
  auto_copy_markdown: boolean;
  auto_redact_on_import: boolean;
  auto_ocr_images: boolean;
  popup_on_import: boolean;
  default_format: OutputFormat;
  redact_speakers: boolean;
  custom_redact_terms: string[];
  auto_install_skill: boolean;
  auto_check_updates: boolean;
  history_retention_days: number;
}

export interface UpdateCheckResult {
  current_version: string;
  latest_version: string;
  has_update: boolean;
  released_at: string | null;
  notes: string | null;
  download_url: string;
  release_url: string;
}

export interface SkillInstallReport {
  installed_paths: string[];
  version: string;
}
