mod share_extension;
mod updater;

use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Size, Theme, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};
use updater::{check_for_update_tauri, global_updater, install_ready_update_tauri, UpdateStatus};
use wechat_relay_core::clipboard::{read_clipboard, write_clipboard};
use wechat_relay_core::formatter::{estimate_tokens, render_batch};
use wechat_relay_core::store::SHARED_EXPORTS_MAX_AGE_SECS;
use wechat_relay_core::{
    check_cli_status as core_check_cli_status, check_for_updates,
    check_skill_status as core_check_skill_status, install_agent_skills,
    install_agent_skills_with_options, install_cli_to_path as core_install_cli_to_path,
    uninstall_agent_skills, AppSettings, AttachmentKind, BatchSummary, ChatBatch,
    CliInstallStatus, ClipboardRestoreResult, ImportOutcome, MergeOutcome, OutputFormat,
    RelayFeedbackEffect, RelayStore, RestoreResult, SkillInstallReport, SkillStatusReport,
    SkillUninstallReport, ThemeMode, UpdateCheckResult,
};

const TRAY_ID: &str = "main-tray";
const RELAY_EFFECT_WINDOW_LABEL: &str = "relay-effect";

#[derive(Default)]
struct OcrCancelState(Mutex<Option<Arc<AtomicBool>>>);

#[derive(Default)]
struct PendingRelayEffect(Mutex<Option<RelayEffectPayload>>);

#[derive(Default)]
struct RelayEffectSeq(AtomicU64);

#[derive(Debug, Clone, Serialize)]
struct RelayEffectPayload {
    id: u64,
    effect: RelayFeedbackEffect,
    sound: bool,
    message_count: usize,
    estimated_tokens: usize,
    redacted: bool,
    redacted_count: usize,
    title: String,
    summary_line: String,
    is_preview: bool,
}

#[derive(Debug, Clone, Serialize)]
struct OcrProgressPayload {
    batch_id: String,
    done: usize,
    total: usize,
    current_file: String,
}

#[derive(Debug, Clone, Serialize)]
struct OcrErrorPayload {
    batch_id: String,
    error: String,
}

fn map_err<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

fn apply_window_theme(app: &AppHandle, mode: ThemeMode) {
    if let Some(win) = app.get_webview_window("main") {
        let target = match mode {
            ThemeMode::System => None,
            ThemeMode::Light => Some(Theme::Light),
            ThemeMode::Dark => Some(Theme::Dark),
        };
        let _ = win.set_theme(target);
    }
}

fn ensure_relay_effect_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(existing) = app.get_webview_window(RELAY_EFFECT_WINDOW_LABEL) {
        return Some(existing);
    }
    let builder = WebviewWindowBuilder::new(
        app,
        RELAY_EFFECT_WINDOW_LABEL,
        WebviewUrl::App("index.html?window=relay-effect".into()),
    )
    .title("WeChatRelay Effect")
    .transparent(true)
    .decorations(false)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .focused(false)
    .visible(false)
    .visible_on_all_workspaces(true)
    .inner_size(460.0, 112.0);
    builder.build().ok()
}

fn next_relay_effect_id(app: &AppHandle) -> u64 {
    app.state::<RelayEffectSeq>()
        .0
        .fetch_add(1, Ordering::Relaxed)
        .wrapping_add(1)
}

fn trigger_relay_effect(app: &AppHandle, payload: RelayEffectPayload) {
    if payload.effect == RelayFeedbackEffect::None {
        if let Some(win) = app.get_webview_window(RELAY_EFFECT_WINDOW_LABEL) {
            let _ = win.hide();
        }
        return;
    }

    {
        let pending = app.state::<PendingRelayEffect>();
        if let Ok(mut guard) = pending.0.lock() {
            *guard = Some(payload.clone());
        };
    }

    let Some(win) = ensure_relay_effect_window(app) else {
        return;
    };

    let (mon_x, mon_y, mon_w, mon_h) = match win.primary_monitor().ok().flatten() {
        Some(mon) => {
            let scale = mon.scale_factor();
            let pos = mon.position();
            let size = mon.size();
            (
                pos.x as f64 / scale,
                pos.y as f64 / scale,
                size.width as f64 / scale,
                size.height as f64 / scale,
            )
        }
        None => (0.0, 0.0, 1440.0, 900.0),
    };

    match payload.effect {
        RelayFeedbackEffect::DynamicIsland => {
            let w = 460.0;
            let h = 112.0;
            let _ = win.set_size(Size::Logical(LogicalSize::new(w, h)));
            let _ = win.set_position(Position::Logical(LogicalPosition::new(
                mon_x + (mon_w - w) / 2.0,
                mon_y,
            )));
            let _ = win.set_ignore_cursor_events(false);
        }
        RelayFeedbackEffect::QuantumPortal | RelayFeedbackEffect::PaperPlane => {
            let _ = win.set_size(Size::Logical(LogicalSize::new(mon_w, mon_h)));
            let _ = win.set_position(Position::Logical(LogicalPosition::new(mon_x, mon_y)));
            let _ = win.set_ignore_cursor_events(true);
        }
        RelayFeedbackEffect::None => return,
    }

    let _ = win.show();
    let _ = app.emit_to(RELAY_EFFECT_WINDOW_LABEL, "relay-effect-play", &payload);
}

fn trigger_relay_effect_for_outcome(
    app: &AppHandle,
    settings: &AppSettings,
    outcome: &ImportOutcome,
) {
    if settings.relay_feedback_effect == RelayFeedbackEffect::None {
        return;
    }
    let selected_count = outcome.batch.messages.iter().filter(|m| m.selected).count();
    let message_count = if selected_count > 0 {
        selected_count
    } else {
        outcome.batch.messages.len()
    };
    let redacted_count = outcome
        .batch
        .redaction_map
        .iter()
        .filter(|e| !e.excluded)
        .count();
    let payload = RelayEffectPayload {
        id: next_relay_effect_id(app),
        effect: settings.relay_feedback_effect,
        sound: settings.relay_feedback_sound,
        message_count,
        estimated_tokens: outcome.estimated_tokens,
        redacted: outcome.batch.redacted,
        redacted_count: if outcome.batch.redacted {
            redacted_count
        } else {
            0
        },
        title: outcome.batch.title.clone(),
        summary_line: outcome.summary_line.clone(),
        is_preview: false,
    };
    trigger_relay_effect(app, payload);
}

fn build_tray_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let (auto_redact, recent_batches) = if let Ok(store) = RelayStore::open_default() {
        let settings = store.load_settings();
        let list = store.list_batches(3).unwrap_or_default();
        (settings.auto_redact_on_import, list)
    } else {
        (false, Vec::new())
    };

    let menu = Menu::new(app)?;
    let open_item = MenuItem::with_id(app, "open-workbench", "打开工作台", true, None::<&str>)?;
    let redact_label = if auto_redact {
        "✓ 导入自动脱敏"
    } else {
        "导入自动脱敏"
    };
    let toggle_redact_item =
        MenuItem::with_id(app, "toggle-auto-redact", redact_label, true, None::<&str>)?;
    let restore_item = MenuItem::with_id(
        app,
        "restore-clipboard",
        "一键还原剪贴板",
        true,
        None::<&str>,
    )?;

    menu.append(&open_item)?;
    menu.append(&toggle_redact_item)?;
    menu.append(&restore_item)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;

    if recent_batches.is_empty() {
        let empty = MenuItem::with_id(app, "empty-recent", "暂无历史转发记录", false, None::<&str>)?;
        menu.append(&empty)?;
    } else {
        let header = MenuItem::with_id(
            app,
            "recent-header",
            "最近转发（点击直接复制）",
            false,
            None::<&str>,
        )?;
        menu.append(&header)?;
        for batch in recent_batches {
            let short_title: String = batch.title.chars().take(18).collect();
            let tag = if batch.redacted { " [脱敏]" } else { "" };
            let label = format!("{short_title}{tag} ({}条)", batch.selected_count);
            let item = MenuItem::with_id(
                app,
                format!("copy-batch::{}", batch.id),
                label,
                true,
                None::<&str>,
            )?;
            menu.append(&item)?;
        }
    }

    menu.append(&PredefinedMenuItem::separator(app)?)?;
    let quit_item = MenuItem::with_id(app, "quit-app", "退出 WeChatRelay", true, None::<&str>)?;
    menu.append(&quit_item)?;
    Ok(menu)
}

fn refresh_tray_menu(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_tray_menu(app) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

fn spawn_background_ocr(app: AppHandle, batch_id: String, force: bool) {
    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
        let state = app.state::<OcrCancelState>();
        if let Ok(mut guard) = state.0.lock() {
            if let Some(prev) = guard.replace(cancel_flag.clone()) {
                prev.store(true, Ordering::Relaxed);
            }
        };
    }

    let handle_for_task = app.clone();
    let flag_for_task = cancel_flag.clone();
    let batch_id_for_task = batch_id.clone();

    tauri::async_runtime::spawn(async move {
        let emit_handle = handle_for_task.clone();
        let emit_batch_id = batch_id_for_task.clone();
        let worker_flag = flag_for_task.clone();

        let res = tauri::async_runtime::spawn_blocking(move || {
            let store = RelayStore::open_default().map_err(map_err)?;
            store
                .run_ocr_for_batch_with_progress(
                    &emit_batch_id,
                    force,
                    true,
                    Some(&worker_flag),
                    |done, total, file_name| {
                        let _ = emit_handle.emit(
                            "ocr-progress",
                            OcrProgressPayload {
                                batch_id: emit_batch_id.clone(),
                                done,
                                total,
                                current_file: file_name.to_string(),
                            },
                        );
                    },
                )
                .map_err(map_err)
        })
        .await
        .map_err(map_err)
        .and_then(|r| r);

        let state = handle_for_task.state::<OcrCancelState>();
        if let Ok(mut guard) = state.0.lock() {
            if guard
                .as_ref()
                .map(|f| Arc::ptr_eq(f, &flag_for_task))
                .unwrap_or(false)
            {
                *guard = None;
            }
        }

        match res {
            Ok(outcome) => {
                let _ = handle_for_task.emit("ocr-finished", outcome);
                refresh_tray_menu(&handle_for_task);
            }
            Err(err) => {
                let _ = handle_for_task.emit(
                    "ocr-error",
                    OcrErrorPayload {
                        batch_id: batch_id_for_task,
                        error: err,
                    },
                );
            }
        }
    });
}

fn maybe_trigger_auto_ocr(app: &AppHandle, outcome: &ImportOutcome) {
    let Ok(store) = RelayStore::open_default() else {
        return;
    };
    let settings = store.load_settings();
    if !settings.auto_ocr_images {
        return;
    }
    let has_images = outcome
        .batch
        .attachments
        .iter()
        .any(|a| a.selected && a.kind == AttachmentKind::Image && a.ocr_text.is_none());
    if has_images {
        spawn_background_ocr(app.clone(), outcome.batch.id.clone(), false);
    }
}

#[tauri::command]
fn list_batches(limit: Option<usize>) -> Result<Vec<BatchSummary>, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.list_batches(limit.unwrap_or(30)).map_err(map_err)
}

#[tauri::command]
fn count_batches() -> Result<usize, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.count_batches().map_err(map_err)
}

#[tauri::command]
fn get_batch(batch_id: String) -> Result<ChatBatch, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.get_batch(&batch_id).map_err(map_err)
}

#[tauri::command]
fn render_output(batch_id: String, format: OutputFormat) -> Result<(String, usize), String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let batch = store.get_batch(&batch_id).map_err(map_err)?;
    let rendered = render_batch(&batch, format);
    let tokens = estimate_tokens(&rendered);
    Ok((rendered, tokens))
}

#[tauri::command]
fn copy_rendered(batch_id: String, format: OutputFormat) -> Result<String, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let batch = store.get_batch(&batch_id).map_err(map_err)?;
    let rendered = render_batch(&batch, format);
    write_clipboard(&rendered).map_err(map_err)?;
    Ok(rendered)
}

#[tauri::command]
fn copy_text(text: String) -> Result<(), String> {
    write_clipboard(&text).map_err(map_err)
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[tauri::command]
fn read_attachment_preview(path: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("图片文件不存在".to_string());
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        _ => return Err("暂不支持预览该图片格式".to_string()),
    };
    let store = RelayStore::open_default().map_err(map_err)?;
    let canonical = p.canonicalize().map_err(map_err)?;
    let allowed_root = store
        .root_dir()
        .canonicalize()
        .unwrap_or_else(|_| store.root_dir().to_path_buf());
    if !canonical.starts_with(&allowed_root) {
        return Err("不允许读取工作区外的图片".to_string());
    }
    let meta = std::fs::metadata(&canonical).map_err(map_err)?;
    if meta.len() > 8 * 1024 * 1024 {
        return Err("图片超过 8MB，请点击「定位」使用系统预览".to_string());
    }
    let bytes = std::fs::read(&canonical).map_err(map_err)?;
    Ok(format!("data:{mime};base64,{}", encode_base64(&bytes)))
}

#[tauri::command]
async fn pick_import_files() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let script = r#"
set chosen to choose file with prompt "选择要导入 WeChatRelay 的聊天导出文件（.zip / .txt / .md / 图片）" with multiple selections allowed
set out to ""
repeat with f in chosen
    set out to out & (POSIX path of f) & linefeed
end repeat
return out
"#;
            let output = std::process::Command::new("osascript")
                .arg("-e")
                .arg(script)
                .output()
                .map_err(map_err)?;
            if !output.status.success() {
                // User cancelled dialog (-128)
                return Ok(Vec::new());
            }
            let stdout = String::from_utf8_lossy(&output.stdout);
            let paths: Vec<String> = stdout
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty())
                .collect();
            Ok(paths)
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let script = r#"
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Multiselect = $true
$dlg.Title = '选择要导入 WeChatRelay 的文件'
$dlg.Filter = '支持的文件 (*.zip;*.txt;*.md;*.png;*.jpg;*.jpeg)|*.zip;*.txt;*.md;*.png;*.jpg;*.jpeg|所有文件 (*.*)|*.*'
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    $dlg.FileNames -join "`n"
}
"#;
            let output = std::process::Command::new("powershell")
                .creation_flags(CREATE_NO_WINDOW)
                .args(["-NoProfile", "-STA", "-Command", script])
                .output()
                .map_err(map_err)?;
            let stdout = String::from_utf8_lossy(&output.stdout);
            let paths: Vec<String> = stdout
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty())
                .collect();
            Ok(paths)
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            Err("当前平台请直接将文件拖入窗口导入".to_string())
        }
    })
    .await
    .map_err(map_err)?
}

#[tauri::command]
fn import_paths(app: AppHandle, paths: Vec<String>) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let path_bufs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    let outcome = store
        .import_paths(&path_bufs, None, None, true)
        .map_err(map_err)?;
    refresh_tray_menu(&app);
    maybe_trigger_auto_ocr(&app, &outcome);
    Ok(outcome)
}

#[tauri::command]
fn import_plain_text(
    app: AppHandle,
    text: String,
    title: Option<String>,
) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let outcome = store
        .import_plain_text(&text, title, None, true)
        .map_err(map_err)?;
    refresh_tray_menu(&app);
    Ok(outcome)
}

#[tauri::command]
fn import_from_clipboard(app: AppHandle) -> Result<ImportOutcome, String> {
    let text = read_clipboard().map_err(map_err)?;
    let store = RelayStore::open_default().map_err(map_err)?;
    let outcome = store
        .import_plain_text(&text, Some("剪贴板导入".to_string()), None, true)
        .map_err(map_err)?;
    refresh_tray_menu(&app);
    Ok(outcome)
}

#[tauri::command]
fn set_redacted(app: AppHandle, batch_id: String, redacted: bool) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let outcome = store
        .set_redacted(&batch_id, redacted, true)
        .map_err(map_err)?;
    refresh_tray_menu(&app);
    Ok(outcome)
}

#[tauri::command]
fn toggle_redaction_entry(
    batch_id: String,
    placeholder: String,
    excluded: bool,
) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store
        .toggle_redaction_entry(&batch_id, &placeholder, excluded, true)
        .map_err(map_err)
}

#[tauri::command]
fn add_custom_redact_term(
    app: AppHandle,
    batch_id: Option<String>,
    term: String,
) -> Result<Option<ImportOutcome>, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let outcome = store
        .add_custom_redact_term(batch_id.as_deref(), &term, true)
        .map_err(map_err)?;
    refresh_tray_menu(&app);
    Ok(outcome)
}

#[tauri::command]
fn set_message_selected(
    batch_id: String,
    message_id: String,
    selected: bool,
) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store
        .set_message_selected(&batch_id, &message_id, selected, true)
        .map_err(map_err)
}

#[tauri::command]
fn set_messages_selected_bulk(
    batch_id: String,
    updates: Vec<(String, bool)>,
) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store
        .set_messages_selected_bulk(&batch_id, &updates, true)
        .map_err(map_err)
}

#[tauri::command]
fn set_attachment_selected(
    app: AppHandle,
    batch_id: String,
    attachment_id: String,
    selected: bool,
) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let outcome = store
        .set_attachment_selected(&batch_id, &attachment_id, selected, true)
        .map_err(map_err)?;
    refresh_tray_menu(&app);
    Ok(outcome)
}

#[tauri::command]
fn set_attachments_selected_bulk(
    app: AppHandle,
    batch_id: String,
    selected: bool,
) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let outcome = store
        .set_attachments_selected_bulk(&batch_id, selected, true)
        .map_err(map_err)?;
    refresh_tray_menu(&app);
    Ok(outcome)
}

#[tauri::command]
async fn run_ocr(
    app: AppHandle,
    batch_id: String,
    force: Option<bool>,
    state: tauri::State<'_, OcrCancelState>,
) -> Result<ImportOutcome, String> {
    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
        let mut guard = state.0.lock().map_err(map_err)?;
        if let Some(prev) = guard.replace(cancel_flag.clone()) {
            prev.store(true, Ordering::Relaxed);
        }
    }

    let worker_flag = cancel_flag.clone();
    let emit_handle = app.clone();
    let emit_batch_id = batch_id.clone();
    let force_run = force.unwrap_or(false);

    let res = tauri::async_runtime::spawn_blocking(move || {
        let store = RelayStore::open_default().map_err(map_err)?;
        store
            .run_ocr_for_batch_with_progress(
                &emit_batch_id,
                force_run,
                true,
                Some(&worker_flag),
                |done, total, file_name| {
                    let _ = emit_handle.emit(
                        "ocr-progress",
                        OcrProgressPayload {
                            batch_id: emit_batch_id.clone(),
                            done,
                            total,
                            current_file: file_name.to_string(),
                        },
                    );
                },
            )
            .map_err(map_err)
    })
    .await
    .map_err(map_err)?;

    if let Ok(mut guard) = state.0.lock() {
        if guard
            .as_ref()
            .map(|f| Arc::ptr_eq(f, &cancel_flag))
            .unwrap_or(false)
        {
            *guard = None;
        }
    }
    if res.is_ok() {
        refresh_tray_menu(&app);
    }
    res
}

#[tauri::command]
fn cancel_ocr(state: tauri::State<'_, OcrCancelState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(map_err)?;
    if let Some(flag) = guard.as_ref() {
        flag.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
fn merge_batches(
    app: AppHandle,
    target_id: String,
    source_id: String,
) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let outcome = store
        .merge_batches(&target_id, &source_id, true)
        .map_err(map_err)?;
    refresh_tray_menu(&app);
    Ok(outcome)
}

#[tauri::command]
fn merge_batches_detailed(
    app: AppHandle,
    target_id: String,
    source_id: String,
) -> Result<MergeOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let merged = store
        .merge_batches_detailed(&target_id, &source_id, true)
        .map_err(map_err)?;
    refresh_tray_menu(&app);
    Ok(merged)
}

#[tauri::command]
fn merge_batches_multi(
    app: AppHandle,
    batch_ids: Vec<String>,
) -> Result<MergeOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let merged = store
        .merge_batches_multi(&batch_ids, true)
        .map_err(map_err)?;
    refresh_tray_menu(&app);
    Ok(merged)
}

#[tauri::command]
fn rename_batch(app: AppHandle, batch_id: String, new_title: String) -> Result<ChatBatch, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let batch = store.rename_batch(&batch_id, &new_title).map_err(map_err)?;
    refresh_tray_menu(&app);
    Ok(batch)
}

#[tauri::command]
fn delete_batch(app: AppHandle, batch_id: String) -> Result<(), String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.delete_batch(&batch_id).map_err(map_err)?;
    refresh_tray_menu(&app);
    Ok(())
}

#[tauri::command]
fn clear_all_batches(app: AppHandle) -> Result<usize, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let removed = store.clear_all_batches().map_err(map_err)?;
    refresh_tray_menu(&app);
    Ok(removed)
}

#[tauri::command]
fn restore_text(batch_id: String, text: String) -> Result<String, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.restore_text(&batch_id, &text).map_err(map_err)
}

#[tauri::command]
fn restore_text_detailed(
    batch_id: String,
    text: String,
    copy_to_clipboard: bool,
) -> Result<RestoreResult, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let result = store
        .restore_text_detailed(&batch_id, &text)
        .map_err(map_err)?;
    if copy_to_clipboard {
        write_clipboard(&result.restored_text).map_err(map_err)?;
    }
    Ok(result)
}

#[tauri::command]
fn restore_clipboard(batch_id: Option<String>) -> Result<ClipboardRestoreResult, String> {
    let clip = read_clipboard().map_err(map_err)?;
    let store = RelayStore::open_default().map_err(map_err)?;
    let result = store
        .restore_text_auto(batch_id.as_deref(), &clip)
        .map_err(map_err)?;
    if result.replaced_count > 0 {
        write_clipboard(&result.restored_text).map_err(map_err)?;
    }
    Ok(result)
}

#[tauri::command]
fn reveal_in_finder(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err(format!("文件不存在：{}", p.display()));
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&p)
            .spawn()
            .map_err(map_err)?;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("explorer")
            .creation_flags(CREATE_NO_WINDOW)
            .arg(format!("/select,{}", p.display()))
            .spawn()
            .map_err(map_err)?;
    }
    #[cfg(target_os = "linux")]
    {
        let target = p.parent().unwrap_or(&p);
        std::process::Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(map_err)?;
    }
    Ok(())
}

#[tauri::command]
fn get_settings() -> Result<AppSettings, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    Ok(store.load_settings())
}

#[tauri::command]
fn save_settings(app: AppHandle, settings: AppSettings) -> Result<(), String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.save_settings(&settings).map_err(map_err)?;
    let _ = store.prune_expired_batches();
    apply_window_theme(&app, settings.theme);
    refresh_tray_menu(&app);
    Ok(())
}

#[tauri::command]
fn set_window_theme(app: AppHandle, theme: ThemeMode) -> Result<(), String> {
    apply_window_theme(&app, theme);
    if let Ok(store) = RelayStore::open_default() {
        let mut settings = store.load_settings();
        if settings.theme != theme {
            settings.theme = theme;
            let _ = store.save_settings(&settings);
        }
    }
    Ok(())
}

#[tauri::command]
fn get_update_status() -> UpdateStatus {
    global_updater().status()
}

#[tauri::command]
async fn check_app_update(app: AppHandle, auto_download: Option<bool>) -> UpdateStatus {
    check_for_update_tauri(&app, auto_download.unwrap_or(true)).await
}

#[tauri::command]
async fn install_ready_update(app: AppHandle) -> Result<(), String> {
    install_ready_update_tauri(&app).await
}

#[tauri::command]
fn check_skill_status() -> Result<SkillStatusReport, String> {
    core_check_skill_status().map_err(map_err)
}

#[tauri::command]
fn install_skill(force: Option<bool>) -> Result<SkillInstallReport, String> {
    install_agent_skills_with_options(force.unwrap_or(false)).map_err(map_err)
}

#[tauri::command]
fn uninstall_skill(force: Option<bool>) -> Result<SkillUninstallReport, String> {
    uninstall_agent_skills(force.unwrap_or(false)).map_err(map_err)
}

#[tauri::command]
async fn check_cli_status() -> Result<CliInstallStatus, String> {
    tauri::async_runtime::spawn_blocking(core_check_cli_status)
        .await
        .map_err(map_err)
}

#[tauri::command]
async fn install_cli_to_path() -> Result<CliInstallStatus, String> {
    tauri::async_runtime::spawn_blocking(core_install_cli_to_path)
        .await
        .map_err(map_err)?
        .map_err(map_err)
}

#[tauri::command]
fn check_share_extension_status() -> share_extension::ShareExtensionStatus {
    share_extension::check_status()
}

#[tauri::command]
fn enable_share_extension() -> Result<share_extension::ShareExtensionStatus, String> {
    share_extension::enable_extension()
}

#[tauri::command]
fn open_share_extension_settings() -> Result<(), String> {
    share_extension::open_system_settings()
}

#[tauri::command]
fn check_update() -> Result<UpdateCheckResult, String> {
    check_for_updates().map_err(map_err)
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return Err("仅支持打开 http/https 链接".to_string());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(map_err)?;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("cmd")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["/C", "start", "", trimmed])
            .spawn()
            .map_err(map_err)?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(map_err)?;
    }
    Ok(())
}

#[tauri::command]
fn consume_inbox(app: AppHandle) -> Result<Vec<ImportOutcome>, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let outcomes = store.consume_inbox(true).map_err(map_err)?;
    if let Some(last) = outcomes.last() {
        refresh_tray_menu(&app);
        maybe_trigger_auto_ocr(&app, last);
    }
    Ok(outcomes)
}

#[tauri::command]
fn take_pending_relay_effect(app: AppHandle) -> Option<RelayEffectPayload> {
    let pending = app.state::<PendingRelayEffect>();
    pending.0.lock().ok().and_then(|mut guard| guard.take())
}

#[tauri::command]
fn hide_relay_effect_overlay(app: AppHandle) {
    if let Some(win) = app.get_webview_window(RELAY_EFFECT_WINDOW_LABEL) {
        let _ = win.hide();
    }
}

#[tauri::command]
fn open_workbench_from_overlay(app: AppHandle) {
    if let Some(win) = app.get_webview_window(RELAY_EFFECT_WINDOW_LABEL) {
        let _ = win.hide();
    }
    show_main_window(&app);
}

#[tauri::command]
fn preview_relay_effect(
    app: AppHandle,
    effect: Option<RelayFeedbackEffect>,
    sound: Option<bool>,
) -> Result<(), String> {
    let settings = RelayStore::open_default()
        .map(|s| s.load_settings())
        .unwrap_or_default();
    let chosen_effect = effect.unwrap_or(settings.relay_feedback_effect);
    let chosen_sound = sound.unwrap_or(settings.relay_feedback_sound);
    let payload = RelayEffectPayload {
        id: next_relay_effect_id(&app),
        effect: chosen_effect,
        sound: chosen_sound,
        message_count: 18,
        estimated_tokens: 1240,
        redacted: true,
        redacted_count: 5,
        title: "示例预览 · 客户沟通群".to_string(),
        summary_line: "已脱敏 5 处 · 约 1,240 tokens".to_string(),
        is_preview: true,
    };
    trigger_relay_effect(&app, payload);
    Ok(())
}

#[cfg(target_os = "windows")]
fn ensure_windows_sendto_shortcut() {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let Some(app_data) = std::env::var_os("APPDATA") else {
        return;
    };
    let sendto_dir = PathBuf::from(app_data)
        .join("Microsoft")
        .join("Windows")
        .join("SendTo");
    if !sendto_dir.is_dir() {
        return;
    }
    let lnk_path = sendto_dir.join("WeChatRelay.lnk");
    let script = r#"
param([string]$LnkPath, [string]$TargetPath)
$shell = New-Object -ComObject WScript.Shell
if (Test-Path $LnkPath) {
    try {
        $existing = $shell.CreateShortcut($LnkPath)
        if ($existing.TargetPath -ieq $TargetPath) { exit 0 }
    } catch {}
}
$sc = $shell.CreateShortcut($LnkPath)
$sc.TargetPath = $TargetPath
$sc.WorkingDirectory = Split-Path -Parent $TargetPath
$sc.Description = '转发微信聊天压缩包或文本到 WeChatRelay'
$sc.Save()
"#;
    let _ = std::process::Command::new("powershell")
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            script,
            "-LnkPath",
            &lnk_path.to_string_lossy(),
            "-TargetPath",
            &exe.to_string_lossy(),
        ])
        .spawn();
}

fn collect_launch_file_args() -> Vec<PathBuf> {
    std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .collect()
}

fn import_external_files_async(app_handle: AppHandle, files: Vec<PathBuf>, delay_ms: u64) {
    if files.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        if delay_ms > 0 {
            std::thread::sleep(Duration::from_millis(delay_ms));
        }
        if let Ok(store) = RelayStore::open_default() {
            match store.import_paths(&files, None, None, true) {
                Ok(outcome) => {
                    let settings = store.load_settings();
                    if settings.popup_on_import {
                        show_main_window(&app_handle);
                    }
                    refresh_tray_menu(&app_handle);
                    trigger_relay_effect_for_outcome(&app_handle, &settings, &outcome);
                    maybe_trigger_auto_ocr(&app_handle, &outcome);
                    let _ = app_handle.emit("inbox-imported", outcome);
                }
                Err(err) => {
                    let first = files.first();
                    let _ = app_handle.emit(
                        "inbox-import-error",
                        wechat_relay_core::InboxImportError {
                            file_name: first
                                .and_then(|p| p.file_name())
                                .map(|n| n.to_string_lossy().to_string())
                                .unwrap_or_else(|| "启动参数文件".to_string()),
                            failed_path: first.cloned().unwrap_or_default(),
                            error: err.to_string(),
                        },
                    );
                }
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let launch_files = collect_launch_file_args();

    tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(OcrCancelState::default())
        .manage(PendingRelayEffect::default())
        .manage(RelayEffectSeq::default())
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == RELAY_EFFECT_WINDOW_LABEL {
                    api.prevent_close();
                    let _ = window.hide();
                    return;
                }
                let close_to_tray = RelayStore::open_default()
                    .map(|s| s.load_settings().close_to_tray)
                    .unwrap_or(true);
                if close_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                } else if window.label() == "main" {
                    window.app_handle().exit(0);
                }
            }
        })
        .setup(move |app| {
            // Startup housekeeping: install Agent Skill (preserving user edits), mirror settings,
            // apply persisted window theme, prune expired history and stale SharedExports.
            let should_check_updates = if let Ok(store) = RelayStore::open_default() {
                let settings = store.load_settings();
                apply_window_theme(app.handle(), settings.theme);
                if settings.auto_install_skill {
                    let _ = install_agent_skills();
                }
                store.sync_settings_mirror();
                let _ = store.prune_expired_batches();
                store.cleanup_shared_exports(SHARED_EXPORTS_MAX_AGE_SECS);
                settings.auto_check_updates
            } else {
                true
            };

            // System menu bar / tray icon for lightweight background relay
            if let Ok(menu) = build_tray_menu(app.handle()) {
                let mut builder = TrayIconBuilder::with_id(TRAY_ID)
                    .menu(&menu)
                    .tooltip("WeChatRelay · 微信 AI 上下文工作台")
                    .on_menu_event(|app_handle, event| {
                        let id = event.id().as_ref();
                        if id == "open-workbench" {
                            show_main_window(app_handle);
                        } else if id == "quit-app" {
                            app_handle.exit(0);
                        } else if id == "toggle-auto-redact" {
                            if let Ok(store) = RelayStore::open_default() {
                                let mut s = store.load_settings();
                                s.auto_redact_on_import = !s.auto_redact_on_import;
                                let _ = store.save_settings(&s);
                                let _ = app_handle.emit("settings-updated", s);
                                refresh_tray_menu(app_handle);
                            }
                        } else if id == "restore-clipboard" {
                            if let Ok(clip) = read_clipboard() {
                                if let Ok(store) = RelayStore::open_default() {
                                    if let Ok(res) = store.restore_text_auto(None, &clip) {
                                        if res.replaced_count > 0 {
                                            let _ = write_clipboard(&res.restored_text);
                                        }
                                        let _ = app_handle.emit("clipboard-restored", res);
                                    }
                                }
                            }
                        } else if let Some(batch_id) = id.strip_prefix("copy-batch::") {
                            if let Ok(store) = RelayStore::open_default() {
                                if let Ok(batch) = store.get_batch(batch_id) {
                                    let fmt = store.load_settings().default_format;
                                    let rendered = render_batch(&batch, fmt);
                                    let _ = write_clipboard(&rendered);
                                }
                            }
                        }
                    });
                if let Some(icon) = app.default_window_icon().cloned() {
                    builder = builder.icon(icon);
                }
                let _ = builder.build(app);
            }

            #[cfg(target_os = "windows")]
            ensure_windows_sendto_shortcut();

            // Automatically register & enable macOS Share Extension (pluginkit -e use) so WeChat's
            // "合并转发 → 其他应用 → 选择电脑中的应用" lists WeChatRelay out of the box.
            #[cfg(target_os = "macos")]
            {
                let ext_handle = app.handle().clone();
                std::thread::spawn(move || {
                    let status = share_extension::ensure_enabled_on_startup();
                    let _ = ext_handle.emit("share-extension-status", status);
                });
            }

            // Import any files passed via command line (Windows SendTo / drag onto exe / file association)
            if !launch_files.is_empty() {
                import_external_files_async(app.handle().clone(), launch_files.clone(), 350);
            }

            // Silent background update check & auto-download shortly after launch
            if should_check_updates {
                let update_handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(2));
                    tauri::async_runtime::spawn(async move {
                        let _ = check_for_update_tauri(&update_handle, true).await;
                    });
                });
            }

            // Pre-warm hidden overlay window so the first forward plays without WebView cold-start lag
            let prewarm_handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1200));
                let _ = ensure_relay_effect_window(&prewarm_handle);
            });

            // Fast-polling shared inbox watcher (200ms) for archives dropped by ShareExtension / ShareTarget
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_millis(200));
                if let Ok(store) = RelayStore::open_default() {
                    if let Ok(report) = store.consume_inbox_detailed(true) {
                        for err in report.failed {
                            let _ = handle.emit("inbox-import-error", err);
                        }
                        if let Some(last) = report.imported.last() {
                            let settings = store.load_settings();
                            if settings.popup_on_import {
                                show_main_window(&handle);
                            }
                            trigger_relay_effect_for_outcome(&handle, &settings, last);
                            refresh_tray_menu(&handle);
                            let _ = handle.emit("inbox-imported", last);
                            maybe_trigger_auto_ocr(&handle, last);
                        }
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_batches,
            count_batches,
            get_batch,
            render_output,
            copy_rendered,
            copy_text,
            read_attachment_preview,
            pick_import_files,
            import_paths,
            import_plain_text,
            import_from_clipboard,
            set_redacted,
            toggle_redaction_entry,
            add_custom_redact_term,
            set_message_selected,
            set_messages_selected_bulk,
            set_attachment_selected,
            set_attachments_selected_bulk,
            run_ocr,
            cancel_ocr,
            merge_batches,
            merge_batches_detailed,
            merge_batches_multi,
            rename_batch,
            delete_batch,
            clear_all_batches,
            restore_text,
            restore_text_detailed,
            restore_clipboard,
            reveal_in_finder,
            get_settings,
            save_settings,
            set_window_theme,
            get_update_status,
            check_app_update,
            install_ready_update,
            check_skill_status,
            install_skill,
            uninstall_skill,
            check_cli_status,
            install_cli_to_path,
            check_share_extension_status,
            enable_share_extension,
            open_share_extension_settings,
            check_update,
            open_external_url,
            consume_inbox,
            take_pending_relay_effect,
            hide_relay_effect_overlay,
            open_workbench_from_overlay,
            preview_relay_effect,
        ])
        .build(tauri::generate_context!())
        .expect("error while building WeChatRelay")
        .run(|_app_handle, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                let files: Vec<PathBuf> = urls
                    .into_iter()
                    .filter_map(|u| u.to_file_path().ok())
                    .filter(|p| p.is_file())
                    .collect();
                if !files.is_empty() {
                    import_external_files_async(_app_handle.clone(), files, 0);
                }
            }
        });
}
