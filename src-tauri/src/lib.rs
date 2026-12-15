use std::path::PathBuf;
use std::time::Duration;
use tauri::{Emitter, Manager};
use wechat_relay_core::clipboard::{read_clipboard, write_clipboard};
use wechat_relay_core::formatter::{estimate_tokens, render_batch};
use wechat_relay_core::skill::{install_agent_skills, SkillInstallReport};
use wechat_relay_core::{
    AppSettings, BatchSummary, ChatBatch, ImportOutcome, OutputFormat, RelayStore,
};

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
fn run_ocr(batch_id: String) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.run_ocr_for_batch(&batch_id, true).map_err(map_err)
}

#[tauri::command]
fn merge_batches(target_id: String, source_id: String) -> Result<ImportOutcome, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store
        .merge_batches(&target_id, &source_id, true)
        .map_err(map_err)
}

#[tauri::command]
fn delete_batch(batch_id: String) -> Result<(), String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.delete_batch(&batch_id).map_err(map_err)
}

#[tauri::command]
fn restore_text(batch_id: String, text: String) -> Result<String, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.restore_text(&batch_id, &text).map_err(map_err)
}

#[tauri::command]
fn get_settings() -> Result<AppSettings, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    Ok(store.load_settings())
}

#[tauri::command]
fn save_settings(settings: AppSettings) -> Result<(), String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.save_settings(&settings).map_err(map_err)
}

#[tauri::command]
fn install_skill() -> Result<SkillInstallReport, String> {
    install_agent_skills().map_err(map_err)
}

#[tauri::command]
fn consume_inbox() -> Result<Vec<ImportOutcome>, String> {
    let store = RelayStore::open_default().map_err(map_err)?;
    store.consume_inbox(true).map_err(map_err)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            // Auto-install ego-browser style Agent Skill on startup
            if let Ok(store) = RelayStore::open_default() {
                let settings = store.load_settings();
                if settings.auto_install_skill {
                    let _ = install_agent_skills();
                }
            }

            // Watch shared inbox directory for archives dropped by macOS ShareExtension / Windows ShareTarget
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_millis(800));
                if let Ok(store) = RelayStore::open_default() {
                    if let Ok(outcomes) = store.consume_inbox(true) {
                        if let Some(last) = outcomes.last() {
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
            set_message_selected,
            set_prompt_prefix,
            run_ocr,
            merge_batches,
            delete_batch,
            restore_text,
            get_settings,
            save_settings,
            install_skill,
            consume_inbox,
        ])
        .run(tauri::generate_context!())
        .expect("error while running WeChatRelay");
}
