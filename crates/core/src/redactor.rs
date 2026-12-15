use crate::models::{ChatBatch, RedactionEntry};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

struct Rule {
    category: &'static str,
    prefix: &'static str,
    regex: Regex,
}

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

pub fn build_redaction_map(
    batch: &ChatBatch,
    redact_speakers: bool,
    custom_terms: &[String],
) -> Vec<RedactionEntry> {
    let mut seen: HashMap<String, String> = HashMap::new();
    let mut entries: Vec<RedactionEntry> = Vec::new();
    let mut counters: HashMap<&'static str, usize> = HashMap::new();

    let mut register = |original: &str, category: &str, prefix: &'static str| {
        let orig = original.trim();
        if orig.is_empty() || seen.contains_key(orig) {
            return;
        }
        let next = counters.entry(prefix).or_insert(0);
        *next += 1;
        let label = if prefix == "人物" {
            let letter = char::from_u32('A' as u32 + ((*next - 1) % 26) as u32).unwrap_or('X');
            if *next <= 26 {
                format!("[人物{letter}]")
            } else {
                format!("[人物{}]", *next)
            }
        } else {
            format!("[{prefix}{}]", *next)
        };
        seen.insert(orig.to_string(), label.clone());
        entries.push(RedactionEntry {
            placeholder: label,
            original: orig.to_string(),
            category: category.to_string(),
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
                if !s.is_empty() && speaker_seen.insert(s.to_string()) {
                    register(s, "speaker", "人物");
                }
            }
        }
    }

    // 3. Builtin patterns across message contents and OCR text
    let mut corpus = String::new();
    for msg in &batch.messages {
        corpus.push_str(&msg.content);
        corpus.push('\n');
    }
    for att in &batch.attachments {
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

    entries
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

pub fn apply_redaction(text: &str, entries: &[RedactionEntry]) -> String {
    if entries.is_empty() {
        return text.to_string();
    }
    let mut sorted: Vec<&RedactionEntry> = entries.iter().collect();
    sorted.sort_by(|a, b| b.original.len().cmp(&a.original.len()));

    let mut out = text.to_string();
    for entry in sorted {
        if !entry.original.is_empty() {
            out = out.replace(&entry.original, &entry.placeholder);
        }
    }
    out
}

pub fn restore_redacted_text(text: &str, entries: &[RedactionEntry]) -> String {
    if entries.is_empty() {
        return text.to_string();
    }
    let mut sorted: Vec<&RedactionEntry> = entries.iter().collect();
    sorted.sort_by(|a, b| b.placeholder.len().cmp(&a.placeholder.len()));

    let mut out = text.to_string();
    for entry in sorted {
        out = out.replace(&entry.placeholder, &entry.original);
    }
    out
}
