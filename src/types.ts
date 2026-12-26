export type AttachmentKind = "image" | "video" | "audio" | "file";
export type OutputFormat = "markdown" | "xml" | "plain";
export type ThemeMode = "system" | "light" | "dark";
export type RelayFeedbackEffect =
  | "quantum_portal"
  | "dynamic_island"
  | "paper_plane"
  | "none";

export interface RelayEffectPayload {
  id: number;
  effect: RelayFeedbackEffect;
  sound: boolean;
  message_count: number;
  estimated_tokens: number;
  redacted: boolean;
  redacted_count: number;
  title: string;
  summary_line: string;
  is_preview: boolean;
}

export type UpdateStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | {
      kind: "downloading";
      version: string;
      downloadedBytes: number;
      totalBytes: number | null;
    }
  | {
      kind: "ready_to_install";
      version: string;
      notes: string | null;
    }
  | {
      kind: "installing";
      version: string;
    }
  | {
      kind: "up_to_date";
      version: string;
    }
  | {
      kind: "error";
      message: string;
    };

export interface AttachmentItem {
  id: string;
  file_name: string;
  path: string;
  kind: AttachmentKind;
  ocr_text: string | null;
  selected: boolean;
}

export interface ChatMessage {
  id: string;
  speaker: string | null;
  timestamp: string | null;
  content: string;
  selected: boolean;
  is_noise: boolean;
  depth?: number;
  parent_id?: string | null;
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

export interface ClipboardRestoreResult {
  batch_id: string;
  batch_title: string;
  restored_text: string;
  replaced_count: number;
  remaining_placeholders: string[];
}

export interface MergeOutcome {
  outcome: ImportOutcome;
  deduplicated_count: number;
  reordered: boolean;
}

export interface OcrProgressPayload {
  batch_id: string;
  done: number;
  total: number;
  current_file: string;
}

export interface OcrErrorPayload {
  batch_id: string;
  error: string;
}

export interface InboxImportError {
  file_name: string;
  failed_path: string;
  error: string;
}

export type CliInstallState =
  | "not_installed"
  | "installed_not_in_path"
  | "configured_pending_shell"
  | "ready"
  | "bundled_missing";

export type CliInstallStrategy =
  | "existing_path_dir"
  | "shell_rc_updated"
  | "windows_user_path"
  | "local_bin_only";

export interface CliInstallStatus {
  in_path: boolean;
  state: CliInstallState;
  resolved_path: string | null;
  bundled_path: string | null;
  installed_path: string | null;
  local_bin_in_path: boolean;
  path_hint: string | null;
  shell_name: string | null;
  rc_file_path: string | null;
  install_strategy: CliInstallStrategy | null;
  manual_command: string | null;
  reload_command: string | null;
  error_message: string | null;
}

export interface ShareExtensionStatus {
  supported: boolean;
  appex_bundled: boolean;
  registered: boolean;
  enabled: boolean;
  state: "enabled" | "disabled" | "not_registered" | "not_bundled" | "unsupported";
  plugin_path: string | null;
  detail: string | null;
}

export interface SkillFileStatus {
  path: string;
  installed: boolean;
  version: string | null;
  user_modified: boolean;
}

export interface SkillStatusReport {
  current_version: string;
  files: SkillFileStatus[];
}

export interface SkillInstallReport {
  installed_paths: string[];
  skipped_user_modified: string[];
  version: string;
}

export interface SkillUninstallReport {
  removed_paths: string[];
  preserved_user_modified: string[];
}

export interface ChatBatch {
  id: string;
  title: string;
  created_at: string;
  source_dir: string | null;
  raw_text: string;
  messages: ChatMessage[];
  attachments: AttachmentItem[];
  missing_attachments?: string[];
  redacted: boolean;
  redaction_map: RedactionEntry[];
  include_ocr: boolean;
}

export interface BatchSummary {
  id: string;
  title: string;
  created_at: string;
  message_count: number;
  selected_count: number;
  attachment_count: number;
  selected_attachment_count: number;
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
  close_to_tray: boolean;
  theme: ThemeMode;
  relay_feedback_effect: RelayFeedbackEffect;
  relay_feedback_sound: boolean;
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
