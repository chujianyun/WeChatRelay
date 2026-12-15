use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Emitter, Manager};
use wechat_relay_core::clipboard::{read_clipboard, write_clipboard};
use wechat_relay_core::formatter::{estimate_tokens, render_batch};
use wechat_relay_core::skill::{install_agent_skills, SkillInstallReport};
use wechat_relay_core::store::SHARED_EXPORTS_MAX_AGE_SECS;
use wechat_relay_core::{
    check_cli_status as core_check_cli_status, check_for_updates,
    install_cli_to_path as core_install_cli_to_path, AppSettings, BatchSummary, ChatBatch,
    CliInstallStatus, ImportOutcome, OutputFormat, RelayStore, RestoreResult, UpdateCheckResult,
};

#[derive(Default)]
struct OcrCancelState(Mutex<Option<Arc<AtomicBool>>>);

fn map_err<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

#[tauri::command]
fn list_batches(limit: Option<usize>) -> Result<Vec<BatchSummary>, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.list_batches(limit.unwrap_or(30)).map_err(map_err)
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
fn import_paths(paths: Vec<String>) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    let path_bufs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    store
        .import_paths(&path_bufs, None, None, true)
        .map_err(map_err)
}

#[tauri::command]
fn import_plain_text(text: String, title: Option<String>) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store
        .import_plain_text(&text, title, None, true)
        .map_err(map_err)
}

#[tauri::command]
fn import_from_clipboard() -> Result<ImportOutcome, String> {
    let text = read_clipboard().map_err(map_err)?;
    let store = RelayStore::open_default().map_err(map_err)?;
    store
        .import_plain_text(&text, Some("剪贴板导入".to_string()), None, true)
        .map_err(map_err)
}

#[tauri::command]
fn set_redacted(batch_id: String, redacted: bool) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.set_redacted(&batch_id, redacted, true).map_err(map_err)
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
    batch_id: Option<String>,
    term: String,
) -> Result<Option<ImportOutcome>, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store
        .add_custom_redact_term(batch_id.as_deref(), &term, true)
        .map_err(map_err)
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
fn set_prompt_prefix(
    batch_id: String,
    prompt_prefix: Option<String>,
) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store
        .set_prompt_prefix(&batch_id, prompt_prefix, true)
        .map_err(map_err)
}

#[tauri::command]
async fn run_ocr(
    batch_id: String,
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
    let res = tauri::async_runtime::spawn_blocking(move || {
        let store = RelayStore::open_default().map_err(map_err)?;
        store
            .run_ocr_for_batch_with_cancel(&batch_id, true, Some(&worker_flag))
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
fn merge_batches(target_id: String, source_id: String) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store
        .merge_batches(&target_id, &source_id, true)
        .map_err(map_err)
}

#[tauri::command]
fn rename_batch(batch_id: String, new_title: String) -> Result<ChatBatch, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.rename_batch(&batch_id, &new_title).map_err(map_err)
}

#[tauri::command]
fn delete_batch(batch_id: String) -> Result<(), String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.delete_batch(&batch_id).map_err(map_err)
}

#[tauri::command]
fn clear_all_batches() -> Result<usize, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.clear_all_batches().map_err(map_err)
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
    let result = store.restore_text_detailed(&batch_id, &text).map_err(map_err)?;
    if copy_to_clipboard {
        write_clipboard(&result.restored_text).map_err(map_err)?;
    }
    Ok(result)
}

#[tauri::command]
fn get_settings() -> Result<AppSettings, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    Ok(store.load_settings())
}

#[tauri::command]
fn save_settings(settings: AppSettings) -> Result<(), String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.save_settings(&settings).map_err(map_err)?;
    let _ = store.prune_expired_batches();
    Ok(())
}

#[tauri::command]
fn install_skill() -> Result<SkillInstallReport, String> {
    install_agent_skills().map_err(map_err)
}

#[tauri::command]
fn check_cli_status() -> Result<CliInstallStatus, String> {
    Ok(core_check_cli_status())
}

#[tauri::command]
fn install_cli_to_path() -> Result<CliInstallStatus, String> {
    core_install_cli_to_path().map_err(map_err)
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
        std::process::Command::new("cmd")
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
fn consume_inbox() -> Result<Vec<ImportOutcome>, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.consume_inbox(true).map_err(map_err)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(OcrCancelState::default())
        .setup(|app| {
            // Startup housekeeping: install Agent Skill, mirror settings to ShareExtension,
            // prune expired history and stale SharedExports.
            let should_check_updates = if let Ok(store) = RelayStore::open_default() {
                let settings = store.load_settings();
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

            // Silent background update check shortly after launch
            if should_check_updates {
                let update_handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(2));
                    if let Ok(result) = check_for_updates() {
                        if result.has_update {
                            let _ = update_handle.emit("update-available", result);
                        }
                    }
                });
            }

            // Watch shared inbox directory for archives dropped by macOS ShareExtension / Windows ShareTarget
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_millis(800));
                if let Ok(store) = RelayStore::open_default() {
                    if let Ok(report) = store.consume_inbox_detailed(true) {
                        for err in report.failed {
                            let _ = handle.emit("inbox-import-error", err);
                        }
                        if let Some(last) = report.imported.last() {
                            let settings = store.load_settings();
                            if settings.popup_on_import {
                                if let Some(win) = handle.get_webview_window("main") {
                                    let _ = win.show();
                                    let _ = win.unminimize();
                                    let _ = win.set_focus();
                                }
                            }
                            let _ = handle.emit("inbox-imported", last);
                        }
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_batches,
            get_batch,
            render_output,
            copy_rendered,
            import_paths,
            import_plain_text,
            import_from_clipboard,
            set_redacted,
            toggle_redaction_entry,
            add_custom_redact_term,
            set_message_selected,
            set_prompt_prefix,
            run_ocr,
            cancel_ocr,
            merge_batches,
            rename_batch,
            delete_batch,
            clear_all_batches,
            restore_text,
            restore_text_detailed,
            get_settings,
            save_settings,
            install_skill,
            check_cli_status,
            install_cli_to_path,
            check_update,
            open_external_url,
            consume_inbox,
        ])
        .run(tauri::generate_context!())
        .expect("error while running WeChatRelay");
}
