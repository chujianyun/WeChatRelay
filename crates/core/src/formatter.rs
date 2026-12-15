use crate::models::{AttachmentKind, ChatBatch, OutputFormat, RedactionEntry};
use crate::redactor::{apply_redaction, apply_redaction_to_speaker};
use chrono::Local;
use std::path::Path;

pub fn render_batch(batch: &ChatBatch, format: OutputFormat) -> String {
    render_batch_with_redaction(batch, format, batch.redacted)
}

pub fn collapse_home_prefix(raw_path: &str) -> String {
    if let Some(home) = dirs::home_dir() {
        let home_str = home.to_string_lossy();
        let trimmed_home = home_str.trim_end_matches(['/', '\\']);
        if !trimmed_home.is_empty() && raw_path.starts_with(trimmed_home) {
            let rest = &raw_path[trimmed_home.len()..];
            if rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\') {
                return format!("~{rest}");
            }
        }
    }

    // Generic fallback for POSIX `/Users/<user>/...` or `/home/<user>/...`
    for prefix in ["/Users/", "/home/"] {
        if let Some(after) = raw_path.strip_prefix(prefix) {
            if let Some(slash_idx) = after.find('/') {
                return format!("~{}", &after[slash_idx..]);
            }
            if !after.is_empty() {
                return "~".to_string();
            }
        }
    }

    // Generic fallback for Windows `C:\Users\<user>\...` or `C:/Users/<user>/...`
    let bytes = raw_path.as_bytes();
    if bytes.len() > 10 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let sep = bytes[2] as char;
        if sep == '\\' || sep == '/' {
            let rest = &raw_path[3..];
            let lower = rest.to_ascii_lowercase();
            if lower.starts_with("users\\") || lower.starts_with("users/") {
                let after_users = &rest[6..];
                if let Some(next_sep) = after_users.find(['\\', '/']) {
                    return format!("~{}", &after_users[next_sep..]);
                }
                if !after_users.is_empty() {
                    return "~".to_string();
                }
            }
        }
    }

    raw_path.to_string()
}

pub fn format_attachment_path(
    path: &Path,
    use_redaction: bool,
    entries: &[RedactionEntry],
) -> String {
    let raw = path.display().to_string();
    if !use_redaction {
        return raw;
    }
    let collapsed = collapse_home_prefix(&raw);
    apply_redaction(&collapsed, entries)
}

pub fn render_batch_with_redaction(
    batch: &ChatBatch,
    format: OutputFormat,
    use_redaction: bool,
) -> String {
    let maybe_redact = |s: &str| -> String {
        if use_redaction {
            apply_redaction(s, &batch.redaction_map)
        } else {
            s.to_string()
        }
    };
    let maybe_redact_speaker = |s: &str| -> String {
        if use_redaction {
            apply_redaction_to_speaker(s, &batch.redaction_map)
        } else {
            s.to_string()
        }
    };

    let selected_msgs: Vec<_> = batch.messages.iter().filter(|m| m.selected).collect();
    let local_time = batch.created_at.with_timezone(&Local).format("%Y-%m-%d %H:%M");

    let body = match format {
        OutputFormat::Markdown => {
            let mut sections = Vec::new();

            if let Some(prefix) = &batch.prompt_prefix {
                let p = prefix.trim();
                if !p.is_empty() {
                    sections.push(p.to_string());
                }
            }

            let status = if use_redaction { "已脱敏" } else { "原文" };
            let header = format!(
                "# {}（{}）\n\n> 消息数：{} 条｜附件：{} 个｜状态：{}",
                maybe_redact(&batch.title),
                local_time,
                selected_msgs.len(),
                batch.attachments.len(),
                status
            );
            sections.push(header);

            if !selected_msgs.is_empty() {
                let mut msg_blocks = Vec::new();
                for msg in &selected_msgs {
                    let content = maybe_redact(&msg.content);
                    let block = match (&msg.speaker, &msg.timestamp) {
                        (Some(sp), Some(ts)) => {
                            format!("**{}** `{}`\n{}", maybe_redact_speaker(sp), ts, content)
                        }
                        (Some(sp), None) => {
                            format!("**{}**\n{}", maybe_redact_speaker(sp), content)
                        }
                        (None, Some(ts)) => format!("`{}`\n{}", ts, content),
                        (None, None) => content,
                    };
                    msg_blocks.push(block);
                }
                sections.push(msg_blocks.join("\n\n"));
            }

            if batch.include_ocr {
                let ocr_blocks: Vec<String> = batch
                    .attachments
                    .iter()
                    .filter(|a| a.kind == AttachmentKind::Image)
                    .filter_map(|a| {
                        let text = a.ocr_text.as_deref()?.trim();
                        if text.is_empty() {
                            return None;
                        }
                        let cleaned = maybe_redact(text).replace('\n', "\n> ");
                        let file_name = maybe_redact(&a.file_name);
                        Some(format!("> **[图片 OCR · {}]**\n> {}", file_name, cleaned))
                    })
                    .collect();
                if !ocr_blocks.is_empty() {
                    sections.push(format!("### 图片文字识别（OCR）\n\n{}", ocr_blocks.join("\n\n")));
                }
            }

            if !batch.attachments.is_empty() {
                let lines: Vec<String> = batch
                    .attachments
                    .iter()
                    .map(|att| {
                        let display_path =
                            format_attachment_path(&att.path, use_redaction, &batch.redaction_map);
                        format!("- [{}] `{}`", att.kind.label_zh(), display_path)
                    })
                    .collect();
                sections.push(format!("---\n\n### 附件（本地路径）\n{}", lines.join("\n")));
            }

            sections.join("\n\n")
        }
        OutputFormat::Xml => {
            let mut out = String::new();
            if let Some(prefix) = &batch.prompt_prefix {
                let p = prefix.trim();
                if !p.is_empty() {
                    out.push_str(p);
                    out.push_str("\n\n");
                }
            }
            out.push_str(&format!(
                "<wechat_context title=\"{}\" created_at=\"{}\" redacted=\"{}\">\n",
                xml_escape(&maybe_redact(&batch.title)),
                local_time,
                use_redaction
            ));
            out.push_str("  <messages>\n");
            for msg in &selected_msgs {
                let sp = msg
                    .speaker
                    .as_deref()
                    .map(&maybe_redact_speaker)
                    .unwrap_or_default();
                let ts = msg.timestamp.as_deref().unwrap_or_default();
                let body = maybe_redact(&msg.content);
                out.push_str(&format!(
                    "    <message speaker=\"{}\" time=\"{}\">{}</message>\n",
                    xml_escape(&sp),
                    xml_escape(ts),
                    xml_escape(&body)
                ));
            }
            out.push_str("  </messages>\n");

            if batch.include_ocr {
                let ocr_items: Vec<_> = batch
                    .attachments
                    .iter()
                    .filter_map(|a| a.ocr_text.as_deref().map(|t| (a, t.trim())))
                    .filter(|(_, t)| !t.is_empty())
                    .collect();
                if !ocr_items.is_empty() {
                    out.push_str("  <image_ocr>\n");
                    for (att, text) in ocr_items {
                        out.push_str(&format!(
                            "    <item file=\"{}\">{}</item>\n",
                            xml_escape(&maybe_redact(&att.file_name)),
                            xml_escape(&maybe_redact(text))
                        ));
                    }
                    out.push_str("  </image_ocr>\n");
                }
            }

            if !batch.attachments.is_empty() {
                out.push_str("  <attachments>\n");
                for att in &batch.attachments {
                    let display_path =
                        format_attachment_path(&att.path, use_redaction, &batch.redaction_map);
                    out.push_str(&format!(
                        "    <attachment kind=\"{}\" name=\"{}\" path=\"{}\" />\n",
                        att.kind.label_zh(),
                        xml_escape(&maybe_redact(&att.file_name)),
                        xml_escape(&display_path)
                    ));
                }
                out.push_str("  </attachments>\n");
            }
            out.push_str("</wechat_context>");
            out
        }
        OutputFormat::Plain => {
            let mut parts = Vec::new();
            for msg in &selected_msgs {
                let content = maybe_redact(&msg.content);
                let line = match (&msg.speaker, &msg.timestamp) {
                    (Some(sp), Some(ts)) => {
                        format!("{} {}\n{}", maybe_redact_speaker(sp), ts, content)
                    }
                    (Some(sp), None) => format!("{}: {}", maybe_redact_speaker(sp), content),
                    (None, Some(ts)) => format!("[{}] {}", ts, content),
                    (None, None) => content,
                };
                parts.push(line);
            }
            let mut text = parts.join("\n\n");
            if !batch.attachments.is_empty() {
                let lines: Vec<String> = batch
                    .attachments
                    .iter()
                    .map(|att| {
                        let display_path =
                            format_attachment_path(&att.path, use_redaction, &batch.redaction_map);
                        format!("- [{}] {}", att.kind.label_zh(), display_path)
                    })
                    .collect();
                if !text.is_empty() {
                    text.push_str("\n\n---\n");
                }
                text.push_str("附件（本地路径）：\n");
                text.push_str(&lines.join("\n"));
            }
            text
        }
    };

    body
}

pub fn estimate_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let mut cjk = 0usize;
    let mut other = 0usize;
    for ch in text.chars() {
        if ('\u{4E00}'..='\u{9FFF}').contains(&ch) || ('\u{3000}'..='\u{303F}').contains(&ch) {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    // Heuristic: ~1.5 CJK chars per token (or ~0.75 tokens/char), ~4 ASCII chars per token
    ((cjk as f64 * 0.7) + (other as f64 / 4.0)).ceil() as usize
}

fn xml_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
