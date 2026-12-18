use crate::models::{ChatBatch, RedactionEntry, RestoreResult};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

struct Rule {
    category: &'static str,
    prefix: &'static str,
    regex: Regex,
}

const SPEAKER_STOPWORDS: &[&str] = &[
    "我", "你", "他", "她", "它", "我们", "你们", "他们", "大家", "自己", "这里", "那里",
    "公司", "团队", "群主", "管理员", "客户", "老板", "同事", "朋友", "老师", "同学", "助手",
    "测试", "系统", "消息", "好的", "收到", "可以", "谢谢", "你好", "哈哈", "哈哈哈", "微信",
    "文件", "图片", "视频", "语音", "链接", "群聊", "工作", "项目", "时间", "今天", "明天",
    "昨天", "问题", "方案", "会议", "通知", "确认", "一下", "什么", "这个", "那个", "没有",
];

fn builtin_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            Rule {
                category: "id_card",
                prefix: "身份证",
                regex: Regex::new(r"\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b").unwrap(),
            },
            Rule {
                category: "phone",
                prefix: "手机号",
                regex: Regex::new(r"(?:^|\D)(1[3-9]\d{9})(?:\D|$)").unwrap(),
            },
            Rule {
                category: "email",
                prefix: "邮箱",
                regex: Regex::new(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}").unwrap(),
            },
            Rule {
                category: "bank_card",
                prefix: "账号",
                regex: Regex::new(r"\b\d{16,19}\b").unwrap(),
            },
            Rule {
                category: "amount",
                prefix: "金额",
                regex: Regex::new(r"(?:[¥￥$]\s*\d+(?:[.,]\d+)?(?:\s*[万千kKwW])?|\d+(?:\.\d+)?\s*(?:万元|千元|亿元|块钱|元|万|千|RMB|CNY|USD))").unwrap(),
            },
            Rule {
                category: "company",
                prefix: "机构",
                regex: Regex::new(r"[\p{Han}A-Za-z0-9]{2,16}(?:有限责任公司|股份有限公司|有限公司|科技有限公司|集团|学院|大学|银行|医院)").unwrap(),
            },
        ]
    })
}

fn remaining_placeholder_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"[\[\u{3010}](?:人物|手机号|身份证|邮箱|账号|金额|机构|敏感词)[^\]\u{3011}\r\n]{1,12}[\]\u{3011}]")
            .unwrap()
    })
}

pub fn should_guard_speaker_in_body(entry: &RedactionEntry) -> bool {
    if entry.category != "speaker" {
        return false;
    }
    let trimmed = entry.original.trim();
    trimmed.chars().count() < 2 || SPEAKER_STOPWORDS.contains(&trimmed)
}

fn parse_placeholder_index(placeholder: &str, prefix: &str) -> Option<usize> {
    let inner = placeholder.strip_prefix('[')?.strip_suffix(']')?;
    let suffix = inner.strip_prefix(prefix)?;
    if suffix.is_empty() {
        return None;
    }
    if prefix == "人物" && suffix.len() == 1 {
        let ch = suffix.chars().next()?;
        if ch.is_ascii_uppercase() {
            return Some((ch as u8 - b'A') as usize + 1);
        }
    }
    suffix.parse::<usize>().ok()
}

fn format_placeholder(prefix: &str, index: usize) -> String {
    if prefix == "人物" && index >= 1 && index <= 26 {
        let letter = char::from_u32('A' as u32 + (index - 1) as u32).unwrap_or('X');
        format!("[人物{letter}]")
    } else {
        format!("[{prefix}{index}]")
    }
}

pub fn build_redaction_map(
    batch: &ChatBatch,
    redact_speakers: bool,
    custom_terms: &[String],
) -> Vec<RedactionEntry> {
    let excluded_originals: HashSet<String> = batch
        .redaction_map
        .iter()
        .filter(|e| e.excluded)
        .map(|e| e.original.clone())
        .collect();
    build_redaction_map_sticky(
        batch,
        redact_speakers,
        custom_terms,
        &excluded_originals,
        &batch.redaction_map,
    )
}

pub fn build_redaction_map_with_exclusions(
    batch: &ChatBatch,
    redact_speakers: bool,
    custom_terms: &[String],
    excluded_originals: &HashSet<String>,
) -> Vec<RedactionEntry> {
    build_redaction_map_sticky(
        batch,
        redact_speakers,
        custom_terms,
        excluded_originals,
        &batch.redaction_map,
    )
}

/// Sticky redaction map builder: preserves existing `original -> placeholder` assignments
/// so adding custom terms or merging batches never shifts placeholders already sent to an AI.
pub fn build_redaction_map_sticky(
    batch: &ChatBatch,
    redact_speakers: bool,
    custom_terms: &[String],
    excluded_originals: &HashSet<String>,
    existing_entries: &[RedactionEntry],
) -> Vec<RedactionEntry> {
    let mut existing_by_orig: HashMap<String, String> = HashMap::new();
    let mut used_placeholders: HashSet<String> = HashSet::new();
    let mut counters: HashMap<&'static str, usize> = HashMap::new();

    const KNOWN_PREFIXES: &[&str] = &[
        "人物", "敏感词", "身份证", "手机号", "邮箱", "账号", "金额", "机构",
    ];

    for prev in existing_entries {
        let orig = prev.original.trim();
        let ph = prev.placeholder.trim();
        if orig.is_empty() || ph.is_empty() {
            continue;
        }
        if !existing_by_orig.contains_key(orig) && used_placeholders.insert(ph.to_string()) {
            existing_by_orig.insert(orig.to_string(), ph.to_string());
            for &prefix in KNOWN_PREFIXES {
                if let Some(idx) = parse_placeholder_index(ph, prefix) {
                    let entry = counters.entry(prefix).or_insert(0);
                    if idx > *entry {
                        *entry = idx;
                    }
                    break;
                }
            }
        }
    }

    let mut seen: HashMap<String, String> = HashMap::new();
    let mut entries: Vec<RedactionEntry> = Vec::new();

    let mut register = |original: &str, category: &str, prefix: &'static str| {
        let orig = original.trim();
        if orig.is_empty() || seen.contains_key(orig) {
            return;
        }
        let label = if let Some(sticky) = existing_by_orig.get(orig) {
            sticky.clone()
        } else {
            let next = counters.entry(prefix).or_insert(0);
            loop {
                *next += 1;
                let candidate = format_placeholder(prefix, *next);
                if used_placeholders.insert(candidate.clone()) {
                    break candidate;
                }
            }
        };
        seen.insert(orig.to_string(), label.clone());
        entries.push(RedactionEntry {
            placeholder: label,
            original: orig.to_string(),
            category: category.to_string(),
            excluded: excluded_originals.contains(orig),
            hit_count: 0,
        });
    };

    // 1. Custom terms first (highest user intent)
    for term in custom_terms {
        register(term, "custom", "敏感词");
    }

    // 2. Speaker names
    if redact_speakers {
        let mut speaker_seen = HashSet::new();
        for msg in &batch.messages {
            if let Some(speaker) = &msg.speaker {
                let s = speaker.trim();
                if !s.is_empty()
                    && !crate::parser::is_date_or_time_like(s)
                    && speaker_seen.insert(s.to_string())
                {
                    register(s, "speaker", "人物");
                }
            }
        }
    }

    // 3. Builtin patterns across message contents, OCR text, and attachment names
    let mut corpus = String::new();
    for msg in &batch.messages {
        corpus.push_str(&msg.content);
        corpus.push('\n');
    }
    for att in &batch.attachments {
        corpus.push_str(&att.file_name);
        corpus.push('\n');
        if let Some(ocr) = &att.ocr_text {
            corpus.push_str(ocr);
            corpus.push('\n');
        }
    }

    for rule in builtin_rules() {
        for caps in rule.regex.captures_iter(&corpus) {
            let mut matched = caps
                .get(1)
                .or_else(|| caps.get(0))
                .map(|m| m.as_str())
                .unwrap_or("");
            if rule.category == "company" {
                matched = trim_company_leading_particles(matched);
            }
            register(matched, rule.category, rule.prefix);
        }
    }

    // 4. Compute accurate hit counts per entry across batch
    for entry in &mut entries {
        entry.hit_count = count_entry_hits(batch, entry);
    }

    entries
}

fn count_entry_hits(batch: &ChatBatch, entry: &RedactionEntry) -> usize {
    if entry.original.is_empty() {
        return 0;
    }
    let mut hits = 0usize;
    let guarded = should_guard_speaker_in_body(entry);

    hits += count_text_hits(&batch.title, &entry.original, guarded);
    for msg in &batch.messages {
        if let Some(sp) = &msg.speaker {
            if sp.trim() == entry.original {
                hits += 1;
            } else if !guarded {
                hits += sp.matches(&entry.original).count();
            }
        }
        hits += count_text_hits(&msg.content, &entry.original, guarded);
    }
    for att in &batch.attachments {
        hits += count_text_hits(&att.file_name, &entry.original, guarded);
        if let Some(ocr) = &att.ocr_text {
            hits += count_text_hits(ocr, &entry.original, guarded);
        }
    }
    hits
}

fn count_text_hits(text: &str, needle: &str, mention_only: bool) -> usize {
    if !mention_only {
        return text.matches(needle).count();
    }
    let mention = format!("@{needle}");
    let mut count = 0usize;
    let mut offset = 0usize;
    while let Some(pos) = text[offset..].find(&mention) {
        let end = offset + pos + mention.len();
        if is_mention_boundary(text, end) {
            count += 1;
        }
        offset = end;
    }
    count
}

fn is_mention_boundary(text: &str, byte_idx: usize) -> bool {
    match text[byte_idx..].chars().next() {
        None => true,
        Some(ch) => !ch.is_alphanumeric() && ch != '_',
    }
}

fn replace_mention_only(text: &str, needle: &str, placeholder: &str) -> String {
    let mention = format!("@{needle}");
    if !text.contains(&mention) {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    while let Some(rel) = text[cursor..].find(&mention) {
        let start = cursor + rel;
        let end = start + mention.len();
        out.push_str(&text[cursor..start]);
        if is_mention_boundary(text, end) {
            out.push('@');
            out.push_str(placeholder);
        } else {
            out.push_str(&text[start..end]);
        }
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    out
}

fn trim_company_leading_particles(mut s: &str) -> &str {
    const PREFIXES: &[&str] = &[
        "我跟", "我和", "我与", "我在", "我向", "我给", "跟", "和", "与", "在", "向", "给", "由",
        "从", "对", "把", "被", "为", "是", "的", "去", "到",
    ];
    loop {
        let mut trimmed = false;
        for p in PREFIXES {
            if let Some(rest) = s.strip_prefix(p) {
                if rest.chars().count() >= 4 {
                    s = rest;
                    trimmed = true;
                    break;
                }
            }
        }
        if !trimmed {
            break;
        }
    }
    s
}

/// Applies redaction to a speaker header field (always maps speaker names directly,
/// including single-character nicknames or common words, unless excluded).
pub fn apply_redaction_to_speaker(speaker: &str, entries: &[RedactionEntry]) -> String {
    if entries.is_empty() {
        return speaker.to_string();
    }
    let trimmed = speaker.trim();
    for entry in entries {
        if !entry.excluded && entry.category == "speaker" && entry.original == trimmed {
            return entry.placeholder.clone();
        }
    }
    let mut sorted: Vec<&RedactionEntry> = entries
        .iter()
        .filter(|e| !e.excluded && !e.original.is_empty())
        .collect();
    sorted.sort_by(|a, b| b.original.len().cmp(&a.original.len()));

    let mut out = speaker.to_string();
    for entry in sorted {
        out = out.replace(&entry.original, &entry.placeholder);
    }
    out
}

/// Applies redaction to message body / title / OCR / attachment names.
/// Single-character or stopword speaker nicknames are only replaced in `@nickname` form
/// to avoid corrupting Chinese sentences.
pub fn apply_redaction(text: &str, entries: &[RedactionEntry]) -> String {
    if entries.is_empty() {
        return text.to_string();
    }
    let mut sorted: Vec<&RedactionEntry> = entries
        .iter()
        .filter(|e| !e.excluded && !e.original.is_empty())
        .collect();
    sorted.sort_by(|a, b| b.original.len().cmp(&a.original.len()));

    let mut out = text.to_string();
    for entry in sorted {
        if should_guard_speaker_in_body(entry) {
            out = replace_mention_only(&out, &entry.original, &entry.placeholder);
        } else {
            out = out.replace(&entry.original, &entry.placeholder);
        }
    }
    out
}

fn fullwidth_placeholder_variant(placeholder: &str) -> Option<String> {
    let inner = placeholder.strip_prefix('[')?.strip_suffix(']')?;
    Some(format!("【{inner}】"))
}

pub fn restore_redacted_text_detailed(text: &str, entries: &[RedactionEntry]) -> RestoreResult {
    let mut sorted: Vec<&RedactionEntry> = entries
        .iter()
        .filter(|e| !e.excluded && !e.placeholder.is_empty())
        .collect();
    sorted.sort_by(|a, b| b.placeholder.len().cmp(&a.placeholder.len()));

    let mut out = text.to_string();
    let mut replaced_count = 0usize;

    for entry in sorted {
        let count_half = out.matches(&entry.placeholder).count();
        if count_half > 0 {
            out = out.replace(&entry.placeholder, &entry.original);
            replaced_count += count_half;
        }
        if let Some(fullwidth) = fullwidth_placeholder_variant(&entry.placeholder) {
            let count_full = out.matches(&fullwidth).count();
            if count_full > 0 {
                out = out.replace(&fullwidth, &entry.original);
                replaced_count += count_full;
            }
        }
    }

    let mut remaining_seen = HashSet::new();
    let mut remaining_placeholders = Vec::new();
    for m in remaining_placeholder_regex().find_iter(&out) {
        let token = m.as_str().to_string();
        if remaining_seen.insert(token.clone()) {
            remaining_placeholders.push(token);
        }
    }

    RestoreResult {
        restored_text: out,
        replaced_count,
        remaining_placeholders,
    }
}

pub fn restore_redacted_text(text: &str, entries: &[RedactionEntry]) -> String {
    restore_redacted_text_detailed(text, entries).restored_text
}
