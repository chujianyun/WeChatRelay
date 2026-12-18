use serde::{Deserialize, Serialize};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Emitter;
use tauri_plugin_updater::UpdaterExt;

pub const APP_UPDATE_STATUS_EVENT: &str = "app-update-status";
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(80);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum UpdateStatus {
    Idle,
    Checking,
    Downloading {
        version: String,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
    },
    ReadyToInstall {
        version: String,
        notes: Option<String>,
    },
    Installing {
        version: String,
    },
    UpToDate {
        version: String,
    },
    Error {
        message: String,
    },
}

pub enum CheckOutcome<P> {
    UpToDate,
    Ready {
        version: String,
        notes: Option<String>,
        pending: P,
    },
    Error(String),
}

pub struct PendingTauriUpdate {
    pub update: tauri_plugin_updater::Update,
    pub downloaded_bytes: Option<Vec<u8>>,
}

struct UpdateState<P> {
    status: UpdateStatus,
    pending: Option<P>,
    in_flight: bool,
}

pub struct UpdateManager<P = PendingTauriUpdate> {
    inner: Mutex<UpdateState<P>>,
}

struct InFlightGuard<'a, P> {
    manager: &'a UpdateManager<P>,
}

impl<P> Drop for InFlightGuard<'_, P> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.manager.inner.lock() {
            guard.in_flight = false;
        }
    }
}

impl<P> Default for UpdateManager<P> {
    fn default() -> Self {
        Self::new()
    }
}

impl<P> UpdateManager<P> {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(UpdateState {
                status: UpdateStatus::Idle,
                pending: None,
                in_flight: false,
            }),
        }
    }

    pub fn status(&self) -> UpdateStatus {
        self.inner
            .lock()
            .map(|g| g.status.clone())
            .unwrap_or(UpdateStatus::Idle)
    }

    pub fn take_pending(&self) -> Option<P> {
        self.inner.lock().ok().and_then(|mut g| g.pending.take())
    }

    pub fn restore_pending(&self, pending: P) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.pending = Some(pending);
        }
    }

    pub fn set_status<E>(&self, status: UpdateStatus, emit: E) -> UpdateStatus
    where
        E: Fn(&UpdateStatus),
    {
        if let Ok(mut guard) = self.inner.lock() {
            guard.status = status.clone();
        }
        emit(&status);
        status
    }

    pub fn report_downloading<E>(
        &self,
        version: &str,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        emit: E,
    ) where
        E: Fn(&UpdateStatus),
    {
        let status = UpdateStatus::Downloading {
            version: version.to_string(),
            downloaded_bytes,
            total_bytes,
        };
        let _ = self.set_status(status, emit);
    }

    pub async fn check_with<E, F, Fut>(
        &self,
        current_version: &str,
        emit: E,
        run_check: F,
    ) -> UpdateStatus
    where
        E: Fn(&UpdateStatus),
        F: FnOnce() -> Fut,
        Fut: Future<Output = CheckOutcome<P>>,
    {
        {
            let mut guard = match self.inner.lock() {
                Ok(g) => g,
                Err(_) => {
                    return self.set_status(
                        UpdateStatus::Error {
                            message: "更新器内部锁异常".to_string(),
                        },
                        &emit,
                    );
                }
            };
            if guard.in_flight {
                return guard.status.clone();
            }
            guard.in_flight = true;
            guard.status = UpdateStatus::Checking;
        }
        let _guard = InFlightGuard { manager: self };
        emit(&UpdateStatus::Checking);

        let outcome = run_check().await;

        let next_status = match outcome {
            CheckOutcome::UpToDate => {
                let status = UpdateStatus::UpToDate {
                    version: current_version.to_string(),
                };
                if let Ok(mut guard) = self.inner.lock() {
                    guard.pending = None;
                    guard.status = status.clone();
                }
                status
            }
            CheckOutcome::Ready {
                version,
                notes,
                pending,
            } => {
                let status = UpdateStatus::ReadyToInstall { version, notes };
                if let Ok(mut guard) = self.inner.lock() {
                    guard.pending = Some(pending);
                    guard.status = status.clone();
                }
                status
            }
            CheckOutcome::Error(message) => {
                let status = UpdateStatus::Error { message };
                if let Ok(mut guard) = self.inner.lock() {
                    guard.status = status.clone();
                }
                status
            }
        };

        emit(&next_status);
        next_status
    }
}

pub fn global_updater() -> &'static UpdateManager<PendingTauriUpdate> {
    static INSTANCE: OnceLock<UpdateManager<PendingTauriUpdate>> = OnceLock::new();
    INSTANCE.get_or_init(UpdateManager::new)
}

fn emit_status(app: &tauri::AppHandle, status: &UpdateStatus) {
    let _ = app.emit(APP_UPDATE_STATUS_EVENT, status);
}

pub async fn check_for_update_tauri(
    app: &tauri::AppHandle,
    auto_download: bool,
) -> UpdateStatus {
    let manager = global_updater();
    let app_for_emit = app.clone();
    let app_for_check = app.clone();
    let current_ver = app.package_info().version.to_string();

    manager
        .check_with(
            &current_ver,
            move |status| emit_status(&app_for_emit, status),
            move || async move {
                let updater = match app_for_check.updater() {
                    Ok(u) => u,
                    Err(e) => return CheckOutcome::Error(format!("初始化更新器失败：{e}")),
                };

                let maybe_update = match updater.check().await {
                    Ok(u) => u,
                    Err(e) => return CheckOutcome::Error(format!("检查更新失败：{e}")),
                };

                let Some(update) = maybe_update else {
                    return CheckOutcome::UpToDate;
                };

                let version = update.version.clone();
                let notes = update.body.clone();

                if !auto_download {
                    return CheckOutcome::Ready {
                        version,
                        notes,
                        pending: PendingTauriUpdate {
                            update,
                            downloaded_bytes: None,
                        },
                    };
                }

                manager.report_downloading(&version, 0, None, |status| {
                    emit_status(&app_for_check, status);
                });

                let downloaded = Arc::new(AtomicU64::new(0));
                let total = Arc::new(Mutex::new(None::<u64>));
                let mut last_emit = Instant::now();
                let downloaded_chunk = Arc::clone(&downloaded);
                let total_chunk = Arc::clone(&total);
                let downloaded_finish = Arc::clone(&downloaded);
                let total_finish = Arc::clone(&total);
                let version_for_chunk = version.clone();
                let app_for_chunk = app_for_check.clone();
                let version_for_finish = version.clone();
                let app_for_finish = app_for_check.clone();

                let download_res = update
                    .download(
                        move |chunk_len, content_len| {
                            let next_downloaded = downloaded_chunk
                                .fetch_add(chunk_len as u64, Ordering::SeqCst)
                                .saturating_add(chunk_len as u64);
                            let current_total = if let Ok(mut t) = total_chunk.lock() {
                                if content_len.is_some() {
                                    *t = content_len;
                                }
                                *t
                            } else {
                                content_len
                            };
                            if last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                                last_emit = Instant::now();
                                manager.report_downloading(
                                    &version_for_chunk,
                                    next_downloaded,
                                    current_total,
                                    |status| emit_status(&app_for_chunk, status),
                                );
                            }
                        },
                        move || {
                            let final_downloaded = downloaded_finish.load(Ordering::SeqCst);
                            let final_total = total_finish
                                .lock()
                                .ok()
                                .and_then(|t| *t)
                                .or(Some(final_downloaded));
                            manager.report_downloading(
                                &version_for_finish,
                                final_downloaded,
                                final_total,
                                |status| emit_status(&app_for_finish, status),
                            );
                        },
                    )
                    .await;

                match download_res {
                    Ok(bytes) => CheckOutcome::Ready {
                        version,
                        notes,
                        pending: PendingTauriUpdate {
                            update,
                            downloaded_bytes: Some(bytes),
                        },
                    },
                    Err(e) => CheckOutcome::Error(format!("下载或校验更新包失败：{e}")),
                }
            },
        )
        .await
}

pub async fn install_ready_update_tauri(app: &tauri::AppHandle) -> Result<(), String> {
    let manager = global_updater();
    let pending = manager
        .take_pending()
        .ok_or_else(|| "当前没有已就绪的更新包可安装".to_string())?;
    let version = pending.update.version.clone();

    let bytes = match pending.downloaded_bytes {
        Some(b) => b,
        None => {
            manager.report_downloading(&version, 0, None, |s| emit_status(app, s));
            let mut downloaded: u64 = 0;
            let mut total: Option<u64> = None;
            let mut last_emit = Instant::now();
            match pending
                .update
                .download(
                    |chunk_len, content_len| {
                        downloaded = downloaded.saturating_add(chunk_len as u64);
                        if content_len.is_some() {
                            total = content_len;
                        }
                        if last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                            last_emit = Instant::now();
                            manager.report_downloading(&version, downloaded, total, |s| {
                                emit_status(app, s)
                            });
                        }
                    },
                    || {},
                )
                .await
            {
                Ok(b) => b,
                Err(e) => {
                    let msg = format!("下载或校验更新包失败：{e}");
                    manager.restore_pending(PendingTauriUpdate {
                        update: pending.update,
                        downloaded_bytes: None,
                    });
                    manager.set_status(UpdateStatus::Error { message: msg.clone() }, |s| {
                        emit_status(app, s)
                    });
                    return Err(msg);
                }
            }
        }
    };

    manager.set_status(
        UpdateStatus::Installing {
            version: version.clone(),
        },
        |s| emit_status(app, s),
    );

    if let Err(e) = pending.update.install(&bytes) {
        let msg = format!("安装更新失败：{e}");
        manager.restore_pending(PendingTauriUpdate {
            update: pending.update,
            downloaded_bytes: Some(bytes),
        });
        manager.set_status(UpdateStatus::Error { message: msg.clone() }, |s| {
            emit_status(app, s)
        });
        return Err(msg);
    }

    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_manager_transitions_and_preserves_pending_on_restore() {
        let mgr = UpdateManager::<String>::new();
        assert_eq!(mgr.status(), UpdateStatus::Idle);

        let events = Mutex::new(Vec::<UpdateStatus>::new());
        let final_status = tauri::async_runtime::block_on(mgr.check_with(
            "0.2.1",
            |s| {
                events.lock().unwrap().push(s.clone());
            },
            || async {
                CheckOutcome::Ready {
                    version: "0.2.2".to_string(),
                    notes: Some("自动安装测试".to_string()),
                    pending: "mock-pkg".to_string(),
                }
            },
        ));

        assert_eq!(
            final_status,
            UpdateStatus::ReadyToInstall {
                version: "0.2.2".to_string(),
                notes: Some("自动安装测试".to_string()),
            }
        );
        let history = events.lock().unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0], UpdateStatus::Checking);
        assert_eq!(history[1], final_status);

        // Take and restore pending
        let taken = mgr.take_pending();
        assert_eq!(taken.as_deref(), Some("mock-pkg"));
        assert!(mgr.take_pending().is_none());
        mgr.restore_pending("mock-pkg".to_string());
        assert_eq!(mgr.take_pending().as_deref(), Some("mock-pkg"));
    }

    #[test]
    fn update_manager_handles_up_to_date_and_error_cleanly() {
        let mgr = UpdateManager::<String>::new();
        let up = tauri::async_runtime::block_on(mgr.check_with(
            "0.2.1",
            |_| {},
            || async { CheckOutcome::UpToDate },
        ));
        assert_eq!(
            up,
            UpdateStatus::UpToDate {
                version: "0.2.1".to_string()
            }
        );

        let err = tauri::async_runtime::block_on(mgr.check_with(
            "0.2.1",
            |_| {},
            || async { CheckOutcome::Error("网络超时".to_string()) },
        ));
        assert_eq!(
            err,
            UpdateStatus::Error {
                message: "网络超时".to_string()
            }
        );
    }
}
