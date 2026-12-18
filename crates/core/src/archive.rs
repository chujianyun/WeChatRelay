use crate::models::{AttachmentItem, AttachmentKind};
use anyhow::{anyhow, Context, Result};
use encoding_rs::GB18030;
use std::fs::{self, File};
use std::io;
use std::path::{Component, Path, PathBuf};
use uuid::Uuid;
use zip::ZipArchive;

const TEXT_EXTS: &[&str] = &["txt", "md", "markdown", "log", "json", "csv"];
const IMAGE_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tiff", "tif",
];
const VIDEO_EXTS: &[&str] = &["mp4", "mov", "m4v", "avi", "mkv", "webm"];
const AUDIO_EXTS: &[&str] = &["mp3", "m4a", "wav", "aac", "amr", "silk", "ogg", "flac"];

#[derive(Debug, Clone)]
pub struct ExtractedPayload {
    pub raw_text: String,
    pub attachments: Vec<AttachmentItem>,
    pub extracted_dir: PathBuf,
}

pub fn extract_zip_safely(archive_path: &Path, dest_dir: &Path) -> Result<Vec<PathBuf>> {
    fs::create_dir_all(dest_dir)
        .with_context(|| format!("failed to create extract dir: {}", dest_dir.display()))?;
    let canonical_dest = fs::canonicalize(dest_dir)?;

    let file = File::open(archive_path)
        .with_context(|| format!("failed to open archive: {}", archive_path.display()))?;
    let mut archive = ZipArchive::new(file)
        .with_context(|| format!("invalid zip archive: {}", archive_path.display()))?;

    let mut extracted = Vec::new();

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        if entry.is_dir() {
            continue;
        }

        let Some(rel_path) = sanitize_relative_path(entry.name()) else {
            // Reject Zip Slip path traversal entries silently (same safety guarantee as WPaste)
            continue;
        };

        // Skip macOS resource fork junk
        if rel_path.components().any(|c| {
            matches!(c, Component::Normal(name) if name == "__MACOSX" || name.to_string_lossy().starts_with("._"))
        }) {
            continue;
        }

        let out_path = canonical_dest.join(&rel_path);
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }

        let mut out_file = File::create(&out_path)?;
        io::copy(&mut entry, &mut out_file)?;
        extracted.push(out_path);
    }

    if extracted.is_empty() {
        return Err(anyhow!("压缩包中没有可提取的有效文件"));
    }

    Ok(extracted)
}

fn sanitize_relative_path(raw_name: &str) -> Option<PathBuf> {
    let normalized = raw_name.replace('\\', "/");
    let path = Path::new(&normalized);
    let mut clean = PathBuf::new();

    for comp in path.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }

    if clean.as_os_str().is_empty() {
        None
    } else {
        Some(clean)
    }
}

pub fn ingest_paths(paths: &[PathBuf], batch_dir: &Path) -> Result<ExtractedPayload> {
    fs::create_dir_all(batch_dir)?;
    let mut all_files = Vec::new();

    for path in paths {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();

        if ext == "zip" {
            let target = if paths.len() == 1 {
                batch_dir.to_path_buf()
            } else {
                let stem = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("archive");
                batch_dir.join(stem)
            };
            let extracted = extract_zip_safely(path, &target)?;
            all_files.extend(extracted);
        } else if path.is_file() {
            let file_name = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("attachment");
            let dest = unique_file_path(batch_dir, file_name);
            fs::copy(path, &dest)?;
            all_files.push(dest);
        }
    }

    build_extracted_payload(all_files, batch_dir.to_path_buf())
}

fn unique_file_path(dir: &Path, file_name: &str) -> PathBuf {
    let initial = dir.join(file_name);
    if !initial.exists() {
        return initial;
    }
    let path = Path::new(file_name);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
    for idx in 2..999 {
        let candidate = if ext.is_empty() {
            dir.join(format!("{stem}-{idx}"))
        } else {
            dir.join(format!("{stem}-{idx}.{ext}"))
        };
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(format!("{}-{}", Uuid::new_v4(), file_name))
}

pub fn build_extracted_payload(files: Vec<PathBuf>, extracted_dir: PathBuf) -> Result<ExtractedPayload> {
    let mut text_files = Vec::new();
    let mut attachment_files = Vec::new();

    for file in files {
        let ext = file
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if TEXT_EXTS.contains(&ext.as_str()) {
            text_files.push(file);
        } else {
            attachment_files.push(file);
        }
    }

    text_files.sort_by(|a, b| {
        let pa = transcript_priority(a);
        let pb = transcript_priority(b);
        pa.cmp(&pb).then_with(|| a.cmp(b))
    });
    attachment_files.sort();

    let mut decoded_blocks = Vec::new();
    for tf in &text_files {
        if let Ok(raw) = decode_text_file(tf) {
            let cleaned = clean_text(&raw);
            if !cleaned.is_empty() {
                let name = tf
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("chat.txt")
                    .to_string();
                decoded_blocks.push((name, cleaned));
            }
        }
    }

    let raw_text = match decoded_blocks.len() {
        0 => String::new(),
        1 => decoded_blocks.remove(0).1,
        _ => decoded_blocks
            .into_iter()
            .map(|(name, body)| format!("### {name}\n{body}"))
            .collect::<Vec<_>>()
            .join("\n\n"),
    };

    let attachments = attachment_files
        .into_iter()
        .map(|path| {
            let file_name = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("attachment")
                .to_string();
            let kind = classify_attachment(&path);
            AttachmentItem {
                id: Uuid::new_v4().to_string(),
                file_name,
                path,
                kind,
                ocr_text: None,
                selected: true,
            }
        })
        .collect();

    Ok(ExtractedPayload {
        raw_text,
        attachments,
        extracted_dir,
    })
}

fn transcript_priority(path: &Path) -> u8 {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("txt") => 0,
        Some("md") | Some("markdown") => 1,
        _ => 2,
    }
}

pub fn classify_attachment(path: &Path) -> AttachmentKind {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if IMAGE_EXTS.contains(&ext.as_str()) {
        AttachmentKind::Image
    } else if VIDEO_EXTS.contains(&ext.as_str()) {
        AttachmentKind::Video
    } else if AUDIO_EXTS.contains(&ext.as_str()) {
        AttachmentKind::Audio
    } else {
        AttachmentKind::File
    }
}

pub fn decode_text_file(path: &Path) -> Result<String> {
    let bytes = fs::read(path)?;
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return Ok(String::from_utf8_lossy(&bytes[3..]).into_owned());
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let u16s: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return Ok(String::from_utf16_lossy(&u16s));
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let u16s: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return Ok(String::from_utf16_lossy(&u16s));
    }
    if let Ok(s) = std::str::from_utf8(&bytes) {
        return Ok(s.to_string());
    }
    let (decoded, _, _) = GB18030.decode(&bytes);
    Ok(decoded.into_owned())
}

pub fn clean_text(raw: &str) -> String {
    let mut text = raw.trim_start_matches('\u{FEFF}').replace("\r\n", "\n").replace('\r', "\n");
    while text.contains("\n\n\n") {
        text = text.replace("\n\n\n", "\n\n");
    }
    text.trim().to_string()
}
