use crate::models::ChatMessage;
use regex::Regex;
use std::sync::OnceLock;
use uuid::Uuid;

fn standalone_timestamp_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // Matches standalone timestamp lines from WeChat merged-forward / Share exports, e.g.:
        // "2026年12月15日 14:18"
        // "2026年12月15日 14:18:05"
        // "12月15日 14:18"
        // "2026-12-15 14:18:05"
        // "2026/12/15 14:18"
        // "昨天 14:18"
        // "14:18"
        Regex::new(
            r"^(?:(?:\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/]\d{1,2}|今天|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|上午|下午|晚上|凌晨|中午|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*[APap][Mm])?$",
        )
        .unwrap()
    })
}

fn date_only_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^(?:\d{4}年\d{1,2}月\d{1,2}日|\d{4}年\d{1,2}月|\d{1,2}月\d{1,2}日|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/]\d{1,2}|今天|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|上午|下午|晚上|凌晨|中午|\d{1,2}:\d{2}(?::\d{2})?)$",
        )
        .unwrap()
    })
}

fn header_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // Matches single-line WeChat export headers e.g.:
        // "张三 10:01"
        // "张三 2026-12-15 10:01:23"
        // "张三 2026/12/15 10:01"
        // "张三 2026年12月15日 10:01"
        // "张三 12月15日 10:01"
        // "张三 昨天 10:01"
        Regex::new(
            r"^(.+?)\s+((?:(?:\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/]\d{1,2}|今天|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天])\s+)?\d{1,2}:\d{2}(?::\d{2})?)$",
        )
        .unwrap()
    })
}

pub fn is_date_or_time_like(text: &str) -> bool {
    let trimmed = text.trim();
    !trimmed.is_empty()
        && (date_only_regex().is_match(trimmed) || standalone_timestamp_regex().is_match(trimmed))
}

fn clean_speaker_name(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = trimmed.trim_start_matches(['·', '•']).trim();
    if stripped.is_empty() {
        trimmed.to_string()
    } else {
        stripped.to_string()
    }
}

fn is_candidate_speaker_line(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() || t.chars().count() > 48 {
        return false;
    }
    if is_date_or_time_like(t) {
        return false;
    }
    const BODY_PREFIXES: &[&str] = &[
        "http://",
        "https://",
        "[图片]",
        "[链接]",
        "[文件]",
        "[视频]",
        "[语音]",
        "[动画表情]",
        "[表情]",
        "> ",
    ];
    if BODY_PREFIXES.iter().any(|p| t.starts_with(p)) {
        return false;
    }
    let cleaned = clean_speaker_name(t);
    !cleaned.is_empty() && !is_date_or_time_like(&cleaned)
}

fn is_two_line_header(speaker_line: &str, ts_line: &str) -> bool {
    let ts = ts_line.trim();
    !ts.is_empty()
        && standalone_timestamp_regex().is_match(ts)
        && is_candidate_speaker_line(speaker_line)
}

fn parse_single_line_header(line: &str) -> Option<(String, String)> {
    let l = line.trim();
    let caps = header_regex().captures(l)?;
    let raw_speaker = caps[1].trim();
    if is_date_or_time_like(raw_speaker) {
        return None;
    }
    let speaker = clean_speaker_name(raw_speaker);
    if speaker.is_empty() || is_date_or_time_like(&speaker) {
        return None;
    }
    Some((speaker, caps[2].trim().to_string()))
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

    // Strategy 1: Two-line WeChat merged-forward / Share export blocks
    // e.g.
    // "·悟鸣"
    // "2026年12月15日 14:19"
    // "消息正文..."
    let two_line_hits = (0..lines.len().saturating_sub(1))
        .filter(|&i| is_two_line_header(lines[i], lines[i + 1]))
        .count();
    if two_line_hits >= 1 {
        let mut messages = Vec::new();
        let mut current_speaker: Option<String> = None;
        let mut current_ts: Option<String> = None;
        let mut body_lines: Vec<String> = Vec::new();

        let mut i = 0;
        while i < lines.len() {
            if i + 1 < lines.len() && is_two_line_header(lines[i], lines[i + 1]) {
                if current_speaker.is_some() || !body_lines.is_empty() {
                    flush(
                        &mut messages,
                        &mut current_speaker,
                        &mut current_ts,
                        &mut body_lines,
                    );
                }
                current_speaker = Some(clean_speaker_name(lines[i]));
                current_ts = Some(lines[i + 1].trim().to_string());
                i += 2;
            } else {
                body_lines.push(lines[i].to_string());
                i += 1;
            }
        }
        flush(
            &mut messages,
            &mut current_speaker,
            &mut current_ts,
            &mut body_lines,
        );
        if !messages.is_empty() {
            return messages;
        }
    }

    // Strategy 2: Single-line WeChat export blocks ("Speaker HH:MM\nBody...")
    let header_hits = lines
        .iter()
        .filter(|l| parse_single_line_header(l).is_some())
        .count();
    if header_hits >= 1 {
        let mut messages = Vec::new();
        let mut current_speaker: Option<String> = None;
        let mut current_ts: Option<String> = None;
        let mut body_lines: Vec<String> = Vec::new();

        for line in &lines {
            if let Some((speaker, ts)) = parse_single_line_header(line) {
                if current_speaker.is_some() || !body_lines.is_empty() {
                    flush(
                        &mut messages,
                        &mut current_speaker,
                        &mut current_ts,
                        &mut body_lines,
                    );
                }
                current_speaker = Some(speaker);
                current_ts = Some(ts);
            } else {
                body_lines.push(line.to_string());
            }
        }
        flush(
            &mut messages,
            &mut current_speaker,
            &mut current_ts,
            &mut body_lines,
        );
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
