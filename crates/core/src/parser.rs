use crate::models::ChatMessage;
use regex::Regex;
use std::sync::OnceLock;
use uuid::Uuid;

fn header_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // Matches e.g.:
        // "张三 10:01"
        // "张三 2026-12-15 10:01:23"
        // "张三 2026/12/15 10:01"
        Regex::new(r"^(.+?)\s+((?:\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+)?\d{1,2}:\d{2}(?::\d{2})?)$")
            .unwrap()
    })
}

fn inline_colon_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // Matches e.g. "小明: 明天下午三点开会" or "小明：明天下午三点开会"
        Regex::new(r"^([^\s:：]{1,24})\s*[:：]\s*(.+)$").unwrap()
    })
}

pub fn parse_transcript(raw_text: &str) -> Vec<ChatMessage> {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let lines: Vec<&str> = trimmed.lines().collect();
    let header_re = header_regex();

    // Strategy 1: Standard WeChat export blocks ("Speaker HH:MM\nBody...")
    let header_hits = lines.iter().filter(|l| header_re.is_match(l.trim())).count();
    if header_hits >= 1 {
        let mut messages = Vec::new();
        let mut current_speaker: Option<String> = None;
        let mut current_ts: Option<String> = None;
        let mut body_lines: Vec<String> = Vec::new();

        let flush = |messages: &mut Vec<ChatMessage>,
                     speaker: &mut Option<String>,
                     ts: &mut Option<String>,
                     body: &mut Vec<String>| {
            let content = body.join("\n").trim().to_string();
            if !content.is_empty() || speaker.is_some() {
                let is_noise = detect_noise(&content);
                messages.push(ChatMessage {
                    id: Uuid::new_v4().to_string(),
                    speaker: speaker.take(),
                    timestamp: ts.take(),
                    content,
                    selected: !is_noise,
                    is_noise,
                });
            }
            body.clear();
        };

        for line in &lines {
            let l = line.trim();
            if let Some(caps) = header_re.captures(l) {
                if current_speaker.is_some() || !body_lines.is_empty() {
                    flush(&mut messages, &mut current_speaker, &mut current_ts, &mut body_lines);
                }
                current_speaker = Some(caps[1].trim().to_string());
                current_ts = Some(caps[2].trim().to_string());
            } else {
                body_lines.push(line.to_string());
            }
        }
        flush(&mut messages, &mut current_speaker, &mut current_ts, &mut body_lines);
        if !messages.is_empty() {
            return messages;
        }
    }

    // Strategy 2: Line-by-line "Speaker: content"
    let colon_re = inline_colon_regex();
    let colon_hits = lines
        .iter()
        .filter(|l| !l.trim().is_empty() && colon_re.is_match(l.trim()))
        .count();
    let non_empty = lines.iter().filter(|l| !l.trim().is_empty()).count();

    if non_empty > 0 && colon_hits * 2 >= non_empty {
        let mut messages = Vec::new();
        for line in &lines {
            let l = line.trim();
            if l.is_empty() {
                continue;
            }
            if let Some(caps) = colon_re.captures(l) {
                let content = caps[2].trim().to_string();
                let is_noise = detect_noise(&content);
                messages.push(ChatMessage {
                    id: Uuid::new_v4().to_string(),
                    speaker: Some(caps[1].trim().to_string()),
                    timestamp: None,
                    content,
                    selected: !is_noise,
                    is_noise,
                });
            } else if let Some(last) = messages.last_mut() {
                last.content.push('\n');
                last.content.push_str(l);
            } else {
                messages.push(ChatMessage {
                    id: Uuid::new_v4().to_string(),
                    speaker: None,
                    timestamp: None,
                    content: l.to_string(),
                    selected: true,
                    is_noise: false,
                });
            }
        }
        return messages;
    }

    // Strategy 3: Fallback single/paragraph blocks
    trimmed
        .split("\n\n")
        .filter_map(|block| {
            let content = block.trim();
            if content.is_empty() {
                None
            } else {
                let is_noise = detect_noise(content);
                Some(ChatMessage {
                    id: Uuid::new_v4().to_string(),
                    speaker: None,
                    timestamp: None,
                    content: content.to_string(),
                    selected: !is_noise,
                    is_noise,
                })
            }
        })
        .collect()
}

pub fn detect_noise(content: &str) -> bool {
    let c = content.trim();
    matches!(
        c,
        "[动画表情]" | "[表情]" | "[Sticker]" | "[Emoji]" | "[图片]" | "[语音]" | "[视频]"
    ) || c.contains("撤回了一条消息")
        || c.contains("拍了拍")
}
