import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Clipboard,
  Copy,
  Eye,
  FileText,
  HelpCircle,
  Layers,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  Shield,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type {
  AppSettings,
  BatchSummary,
  ChatBatch,
  CliInstallStatus,
  ImportOutcome,
  InboxImportError,
  OutputFormat,
  RestoreResult,
  SkillInstallReport,
  UpdateCheckResult,
} from "./types";
import { FeedbackModal } from "./FeedbackModal";
import pkgJson from "../package.json";

interface ContextMenuState {
  batch: BatchSummary;
  index: number;
  x: number;
  y: number;
}

type ConfirmDialogState =
  | { kind: "delete-batch"; batch: BatchSummary }
  | { kind: "clear-all" }
  | null;

export default function App() {
  const [batches, setBatches] = useState<BatchSummary[]>([]);
  const [activeBatch, setActiveBatch] = useState<ChatBatch | null>(null);
  const [format, setFormat] = useState<OutputFormat>("markdown");
  const [rendered, setRendered] = useState("");
  const [tokens, setTokens] = useState(0);
  const [statusMsg, setStatusMsg] = useState(
    "就绪：在微信中多选转发到 WeChatRelay，或直接拖入 .zip / .txt / .md 文件"
  );
  const [restoreInput, setRestoreInput] = useState("");
  const [restoreOutput, setRestoreOutput] = useState("");
  const [restoreRemaining, setRestoreRemaining] = useState<string[]>([]);
  const [restoreCopiedFlag, setRestoreCopiedFlag] = useState(false);

  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cliStatus, setCliStatus] = useState<CliInstallStatus | null>(null);
  const [installingCli, setInstallingCli] = useState(false);
  const [newTermInput, setNewTermInput] = useState("");
  const [quickTermInput, setQuickTermInput] = useState("");

  const [copiedFlag, setCopiedFlag] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);

  const [inboxErrors, setInboxErrors] = useState<InboxImportError[]>([]);
  const [ocrRunning, setOcrRunning] = useState(false);
  const [redactionExpanded, setRedactionExpanded] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState>(null);
  const [renameTarget, setRenameTarget] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const formatRef = useRef(format);
  formatRef.current = format;
  const activeBatchRef = useRef(activeBatch);
  activeBatchRef.current = activeBatch;

  const loadBatch = useCallback(async (batchId: string, fmt: OutputFormat) => {
    const batch = await invoke<ChatBatch>("get_batch", { batchId });
    const [out, est] = await invoke<[string, number]>("render_output", {
      batchId,
      format: fmt,
    });
    setActiveBatch(batch);
    setRendered(out);
    setTokens(est);
    setRestoreRemaining([]);
  }, []);

  const refreshList = useCallback(
    async (selectId?: string) => {
      const list = await invoke<BatchSummary[]>("list_batches", { limit: 30 });
      setBatches(list);
      const currentId = activeBatchRef.current?.id;
      const targetId =
        selectId ??
        (currentId && list.some((b) => b.id === currentId) ? currentId : list[0]?.id);
      if (targetId) {
        await loadBatch(targetId, formatRef.current);
      } else {
        setActiveBatch(null);
        setRendered("");
        setTokens(0);
      }
    },
    [loadBatch]
  );

  const refreshCliStatus = useCallback(async () => {
    try {
      const status = await invoke<CliInstallStatus>("check_cli_status");
      setCliStatus(status);
    } catch {
      // ignore
    }
  }, []);

  const syncOutcome = useCallback(
    async (outcome: ImportOutcome, customStatus?: string) => {
      setActiveBatch(outcome.batch);
      if (formatRef.current === (settings?.default_format ?? "markdown")) {
        setRendered(outcome.rendered_output);
        setTokens(outcome.estimated_tokens);
      } else {
        const [out, est] = await invoke<[string, number]>("render_output", {
          batchId: outcome.batch.id,
          format: formatRef.current,
        });
        setRendered(out);
        setTokens(est);
      }
      setStatusMsg(customStatus ?? outcome.summary_line);
    },
    [settings?.default_format]
  );

  useEffect(() => {
    void invoke<AppSettings>("get_settings").then((s) => {
      setSettings(s);
      setFormat(s.default_format);
    });
    void refreshList();
    void refreshCliStatus();
    void invoke<UpdateCheckResult>("check_update")
      .then((res) => {
        setUpdateInfo(res);
        if (res.has_update) {
          setUpdateBannerDismissed(false);
        }
      })
      .catch(() => {});

    const unlistenImport = listen<ImportOutcome>("inbox-imported", (event) => {
      const outcome = event.payload;
      setActiveBatch(outcome.batch);
      setRendered(outcome.rendered_output);
      setTokens(outcome.estimated_tokens);
      setStatusMsg(outcome.summary_line);
      void refreshList(outcome.batch.id);
    });

    const unlistenInboxErr = listen<InboxImportError>("inbox-import-error", (event) => {
      setInboxErrors((prev) => [event.payload, ...prev].slice(0, 5));
    });

    const unlistenUpdate = listen<UpdateCheckResult>("update-available", (event) => {
      setUpdateInfo(event.payload);
      if (event.payload.has_update) {
        setUpdateBannerDismissed(false);
      }
    });

    const unlistenDragDrop = getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === "enter" || payload.type === "over") {
        setIsDragOver(true);
      } else if (payload.type === "leave") {
        setIsDragOver(false);
      } else if (payload.type === "drop") {
        setIsDragOver(false);
        const paths = payload.paths ?? [];
        if (paths.length > 0) {
          void (async () => {
            try {
              const outcome = await invoke<ImportOutcome>("import_paths", { paths });
              setActiveBatch(outcome.batch);
              setRendered(outcome.rendered_output);
              setTokens(outcome.estimated_tokens);
              setStatusMsg(`已拖入导入 · ${outcome.summary_line}`);
              await refreshList(outcome.batch.id);
            } catch (e) {
              setStatusMsg(`拖入导入失败：${String(e)}`);
            }
          })();
        }
      }
    });

    return () => {
      void unlistenImport.then((fn) => fn());
      void unlistenInboxErr.then((fn) => fn());
      void unlistenUpdate.then((fn) => fn());
      void unlistenDragDrop.then((fn) => fn());
    };
  }, [refreshList, refreshCliStatus]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [contextMenu]);

  useEffect(() => {
    if (renameTarget) {
      setTimeout(() => renameInputRef.current?.select(), 40);
    }
  }, [renameTarget]);

  const handleToggleRedact = useCallback(async () => {
    const current = activeBatchRef.current;
    if (!current) return;
    const outcome = await invoke<ImportOutcome>("set_redacted", {
      batchId: current.id,
      redacted: !current.redacted,
    });
    await syncOutcome(outcome);
    await refreshList(outcome.batch.id);
  }, [refreshList, syncOutcome]);

  const handleCopy = useCallback(async () => {
    const current = activeBatchRef.current;
    if (!current) return;
    const text = await invoke<string>("copy_rendered", {
      batchId: current.id,
      format: formatRef.current,
    });
    setRendered(text);
    setCopiedFlag(true);
    setStatusMsg(`已复制 ${formatRef.current.toUpperCase()} 到剪贴板`);
    setTimeout(() => setCopiedFlag(false), 1200);
  }, []);

  // Global keyboard shortcuts (P1-7)
  useEffect(() => {
    const isEditableElement = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (contextMenu) {
          setContextMenu(null);
          return;
        }
        if (renameTarget) {
          setRenameTarget(null);
          return;
        }
        if (confirmDialog) {
          setConfirmDialog(null);
          return;
        }
        if (settingsOpen) {
          setSettingsOpen(false);
          return;
        }
        if (feedbackOpen) {
          setFeedbackOpen(false);
          return;
        }
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const hasModal = settingsOpen || feedbackOpen || Boolean(confirmDialog) || Boolean(renameTarget);

      // Cmd/Ctrl + Shift + R: toggle redaction
      if (e.shiftKey && e.key.toLowerCase() === "r" && !hasModal) {
        if (activeBatchRef.current) {
          e.preventDefault();
          void handleToggleRedact();
        }
        return;
      }

      // Cmd/Ctrl + C (only when not in input/textarea and no selected text)
      if (!e.shiftKey && !e.altKey && e.key.toLowerCase() === "c" && !hasModal) {
        if (isEditableElement(e.target)) return;
        const selection = window.getSelection()?.toString() ?? "";
        if (selection.length > 0) return;
        if (activeBatchRef.current) {
          e.preventDefault();
          void handleCopy();
        }
        return;
      }

      // Cmd/Ctrl + Backspace: delete current batch (with confirmation)
      if (e.key === "Backspace" && !hasModal) {
        if (isEditableElement(e.target)) return;
        const current = activeBatchRef.current;
        if (current) {
          const summary = batches.find((b) => b.id === current.id);
          if (summary) {
            e.preventDefault();
            setConfirmDialog({ kind: "delete-batch", batch: summary });
          }
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    batches,
    confirmDialog,
    contextMenu,
    feedbackOpen,
    handleCopy,
    handleToggleRedact,
    renameTarget,
    settingsOpen,
  ]);

  const handleToggleMessage = async (msgId: string, selected: boolean) => {
    if (!activeBatch) return;
    const outcome = await invoke<ImportOutcome>("set_message_selected", {
      batchId: activeBatch.id,
      messageId: msgId,
      selected,
    });
    await syncOutcome(outcome);
  };

  const handleToggleRedactionEntry = async (placeholder: string, excluded: boolean) => {
    if (!activeBatch) return;
    try {
      const outcome = await invoke<ImportOutcome>("toggle_redaction_entry", {
        batchId: activeBatch.id,
        placeholder,
        excluded,
      });
      await syncOutcome(outcome);
    } catch (e) {
      setStatusMsg(`更新脱敏条目失败：${String(e)}`);
    }
  };

  const handleQuickAddRedactTerm = async () => {
    const term = quickTermInput.trim();
    if (!term) return;
    try {
      const outcome = await invoke<ImportOutcome | null>("add_custom_redact_term", {
        batchId: activeBatch?.id ?? null,
        term,
      });
      setQuickTermInput("");
      const updatedSettings = await invoke<AppSettings>("get_settings");
      setSettings(updatedSettings);
      if (outcome) {
        await syncOutcome(outcome, `已添加敏感词「${term}」并重算脱敏`);
        await refreshList(outcome.batch.id);
      }
    } catch (e) {
      setStatusMsg(`添加敏感词失败：${String(e)}`);
    }
  };

  const handleRunOcr = async () => {
    if (!activeBatch || ocrRunning) return;
    setOcrRunning(true);
    setStatusMsg("正在使用系统离线 OCR 识别图片文字（单张上限 15 秒）…");
    try {
      const outcome = await invoke<ImportOutcome>("run_ocr", {
        batchId: activeBatch.id,
      });
      await syncOutcome(outcome, `OCR 完成 · ${outcome.summary_line}`);
    } catch (e) {
      setStatusMsg(`OCR 提示：${String(e)}`);
    } finally {
      setOcrRunning(false);
    }
  };

  const handleCancelOcr = async () => {
    try {
      await invoke("cancel_ocr");
      setStatusMsg("正在取消离线 OCR…");
    } catch {
      // ignore
    }
  };

  const handleFormatChange = async (next: OutputFormat) => {
    setFormat(next);
    if (activeBatch) {
      await loadBatch(activeBatch.id, next);
    }
  };

  const handleImportClipboard = async () => {
    try {
      const outcome = await invoke<ImportOutcome>("import_from_clipboard");
      await syncOutcome(outcome);
      await refreshList(outcome.batch.id);
    } catch (e) {
      setStatusMsg(`剪贴板导入失败: ${String(e)}`);
    }
  };

  const handleInstallSkill = async () => {
    try {
      const report = await invoke<SkillInstallReport>("install_skill");
      setStatusMsg(
        `Agent Skill v${report.version} 已安装到 ${report.installed_paths.join(", ")}`
      );
    } catch (e) {
      setStatusMsg(`安装 Skill 失败：${String(e)}`);
    }
  };

  const handleInstallCli = async () => {
    if (installingCli) return;
    setInstallingCli(true);
    try {
      const status = await invoke<CliInstallStatus>("install_cli_to_path");
      setCliStatus(status);
      setStatusMsg(
        status.in_path
          ? `wechat-relay CLI 已安装并可在 PATH 中使用（${status.resolved_path}）`
          : `已安装到 ${status.installed_path ?? "~/.local/bin/wechat-relay"}，请按提示将目录加入 PATH`
      );
    } catch (e) {
      setStatusMsg(`安装 CLI 失败：${String(e)}`);
    } finally {
      setInstallingCli(false);
    }
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    setStatusMsg("正在检查新版本…");
    try {
      const res = await invoke<UpdateCheckResult>("check_update");
      setUpdateInfo(res);
      if (res.has_update) {
        setUpdateBannerDismissed(false);
        setStatusMsg(`发现新版本 v${res.latest_version}（当前 v${res.current_version}）`);
      } else {
        setStatusMsg(`当前已是最新版本 v${res.current_version}`);
      }
    } catch (e) {
      setStatusMsg(`检查更新失败：${String(e)}`);
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleOpenExternal = async (url: string) => {
    await invoke("open_external_url", { url });
  };

  const handleRestoreAndCopy = async () => {
    if (!activeBatch || !restoreInput.trim()) return;
    try {
      const result = await invoke<RestoreResult>("restore_text_detailed", {
        batchId: activeBatch.id,
        text: restoreInput,
        copyToClipboard: true,
      });
      setRestoreOutput(result.restored_text);
      setRestoreRemaining(result.remaining_placeholders);
      setRestoreCopiedFlag(true);
      setStatusMsg(
        result.remaining_placeholders.length > 0
          ? `已还原 ${result.replaced_count} 处并复制到剪贴板（仍有 ${result.remaining_placeholders.length} 个未识别占位符）`
          : `已还原 ${result.replaced_count} 处并复制到剪贴板`
      );
      setTimeout(() => setRestoreCopiedFlag(false), 1500);
    } catch (e) {
      setStatusMsg(`还原失败：${String(e)}`);
    }
  };

  const handleMergeIntoPrevious = async (source: BatchSummary, index: number) => {
    if (index <= 0 || !batches[index - 1]) return;
    const target = batches[index - 1];
    try {
      const outcome = await invoke<ImportOutcome>("merge_batches", {
        targetId: target.id,
        sourceId: source.id,
      });
      await invoke("delete_batch", { batchId: source.id });
      await syncOutcome(outcome, `已将「${source.title}」合并到「${target.title}」`);
      await refreshList(target.id);
    } catch (e) {
      setStatusMsg(`合并批次失败：${String(e)}`);
    }
  };

  const handleRenameSubmit = async () => {
    if (!renameTarget) return;
    const trimmed = renameTarget.title.trim();
    if (!trimmed) return;
    try {
      await invoke("rename_batch", {
        batchId: renameTarget.id,
        newTitle: trimmed,
      });
      setRenameTarget(null);
      await refreshList(renameTarget.id);
      setStatusMsg(`已重命名为「${trimmed}」`);
    } catch (e) {
      setStatusMsg(`重命名失败：${String(e)}`);
    }
  };

  const handleConfirmAction = async () => {
    if (!confirmDialog) return;
    try {
      if (confirmDialog.kind === "delete-batch") {
        await invoke("delete_batch", { batchId: confirmDialog.batch.id });
        setStatusMsg(`已删除批次「${confirmDialog.batch.title}」`);
        setConfirmDialog(null);
        await refreshList();
      } else if (confirmDialog.kind === "clear-all") {
        const count = await invoke<number>("clear_all_batches");
        setStatusMsg(`已清空全部历史记录（共 ${count} 个批次）`);
        setConfirmDialog(null);
        await refreshList();
      }
    } catch (e) {
      setStatusMsg(`操作失败：${String(e)}`);
      setConfirmDialog(null);
    }
  };

  const updateSettings = async (patch: Partial<AppSettings>, message?: string) => {
    if (!settings) return;
    const next: AppSettings = { ...settings, ...patch };
    await invoke("save_settings", { settings: next });
    setSettings(next);
    if (message) setStatusMsg(message);
  };

  const handleAddSettingTerm = async () => {
    if (!settings) return;
    const trimmed = newTermInput.trim();
    if (!trimmed) return;
    if (settings.custom_redact_terms.includes(trimmed)) {
      setNewTermInput("");
      return;
    }
    await handleAddOrRemoveTerm([...settings.custom_redact_terms, trimmed]);
    setNewTermInput("");
  };

  const handleAddOrRemoveTerm = async (nextTerms: string[]) => {
    if (!settings) return;
    const next: AppSettings = { ...settings, custom_redact_terms: nextTerms };
    await invoke("save_settings", { settings: next });
    setSettings(next);
    if (activeBatch) {
      const outcome = await invoke<ImportOutcome>("set_redacted", {
        batchId: activeBatch.id,
        redacted: activeBatch.redacted,
      });
      await syncOutcome(outcome, "已更新自定义敏感词");
    }
  };

  const openBatchMenu = (
    e: React.MouseEvent,
    batch: BatchSummary,
    index: number
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const x = Math.min(e.clientX, window.innerWidth - 180);
    const y = Math.min(e.clientY, window.innerHeight - 140);
    setContextMenu({ batch, index, x, y });
  };

  const activeRedactionCount =
    activeBatch?.redaction_map.filter((e) => !e.excluded).length ?? 0;

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="sidebar-header">
          <div className="brand">
            <span className="brand-dot" />
            WeChatRelay
          </div>
          {updateInfo?.has_update && (
            <div style={{ display: "flex", gap: 5 }}>
              <button
                className="btn btn-sm btn-primary"
                onClick={() => {
                  if (updateBannerDismissed) {
                    setUpdateBannerDismissed(false);
                  } else {
                    void handleOpenExternal(updateInfo.download_url);
                  }
                }}
                title={`发现新版本 v${updateInfo.latest_version}，点击下载更新`}
              >
                <ArrowUpCircle size={13} />
                更新
              </button>
            </div>
          )}
        </div>

        <div className="sidebar-actions">
          <button className="btn" style={{ flex: 1 }} onClick={handleImportClipboard}>
            <Clipboard size={13} />
            从剪贴板导入
          </button>
          <button
            className="btn btn-icon"
            onClick={() => void refreshList()}
            title="刷新批次列表"
          >
            <RefreshCw size={13} />
          </button>
        </div>

        <div className="batch-list">
          {batches.map((item, idx) => (
            <div
              key={item.id}
              className={`batch-item ${activeBatch?.id === item.id ? "active" : ""}`}
              onClick={() => void loadBatch(item.id, format)}
              onContextMenu={(e) => openBatchMenu(e, item, idx)}
            >
              <div className="batch-title">
                <span className="batch-title-text" title={item.title}>
                  {item.title}
                </span>
                <div className="batch-title-right">
                  {item.redacted && <span className="badge badge-amber">脱敏</span>}
                  <button
                    type="button"
                    className="batch-more-btn"
                    title="更多操作"
                    onClick={(e) => openBatchMenu(e, item, idx)}
                  >
                    <MoreHorizontal size={14} />
                  </button>
                </div>
              </div>
              <div className="batch-meta">
                {item.selected_count}/{item.message_count} 条 · {item.attachment_count} 附件 · ~
                {item.estimated_tokens} tok
              </div>
            </div>
          ))}
        </div>
      </aside>

      <main className="main">
        <div className="topbar">
          <div className="toolbar-group">
            <button
              className={`btn ${activeBatch?.redacted ? "btn-active" : ""}`}
              onClick={() => void handleToggleRedact()}
              disabled={!activeBatch}
              title="快捷键 ⌘⇧R / Ctrl+Shift+R"
            >
              <Shield size={14} />
              {activeBatch?.redacted ? "已脱敏（切回原文）" : "一键脱敏"}
            </button>

            <button
              className="btn"
              onClick={() => void handleRunOcr()}
              disabled={
                !activeBatch || activeBatch.attachments.length === 0 || ocrRunning
              }
            >
              <Eye size={14} />
              {ocrRunning ? "识别中…" : "离线图片 OCR"}
            </button>

            {ocrRunning && (
              <button
                className="btn btn-danger btn-sm"
                onClick={() => void handleCancelOcr()}
              >
                取消 OCR
              </button>
            )}

            <select
              className="btn select-native"
              value={format}
              onChange={(e) => void handleFormatChange(e.target.value as OutputFormat)}
            >
              <option value="markdown">Markdown</option>
              <option value="xml">XML Context</option>
              <option value="plain">纯文本</option>
            </select>
          </div>

          <div className="toolbar-group">
            {settings && (
              <button
                className="btn"
                onClick={() =>
                  void updateSettings(
                    { auto_copy_markdown: !settings.auto_copy_markdown },
                    !settings.auto_copy_markdown
                      ? "已开启：转发后默认自动复制 Markdown 到剪贴板"
                      : "已关闭：转发后不自动覆盖剪贴板"
                  )
                }
              >
                {settings.auto_copy_markdown ? "✓ 自动复制 MD" : "自动复制已关"}
              </button>
            )}
            <button
              className="btn btn-primary"
              onClick={() => void handleCopy()}
              disabled={!activeBatch}
              title="快捷键 ⌘C / Ctrl+C"
            >
              {copiedFlag ? <Check size={14} /> : <Copy size={14} />}
              {copiedFlag ? "已复制" : "复制给 AI"}
            </button>
            <button
              className="btn btn-icon"
              onClick={() => {
                void refreshCliStatus();
                setSettingsOpen(true);
              }}
              title="设置"
              aria-label="设置"
            >
              <Settings size={14} />
            </button>
            <button
              className="btn btn-icon"
              onClick={() => setFeedbackOpen(true)}
              title="问题反馈"
              aria-label="问题反馈"
            >
              <HelpCircle size={14} />
            </button>
          </div>
        </div>

        {updateInfo?.has_update && !updateBannerDismissed && (
          <div className="update-banner">
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <ArrowUpCircle size={15} />
              <strong>发现新版本 v{updateInfo.latest_version}</strong>
              <span>
                （当前 v{updateInfo.current_version}）
                {updateInfo.notes ? ` · ${updateInfo.notes}` : ""}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button
                className="btn btn-primary btn-sm"
                onClick={() => void handleOpenExternal(updateInfo.download_url)}
              >
                立即下载更新
              </button>
              <button
                className="btn btn-sm"
                onClick={() => void handleOpenExternal(updateInfo.release_url)}
              >
                更新日志
              </button>
              <button
                className="btn btn-icon btn-sm"
                onClick={() => setUpdateBannerDismissed(true)}
                title="稍后提醒"
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}

        {inboxErrors.map((err, idx) => (
          <div key={`${err.file_name}-${idx}`} className="error-banner">
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                导入失败（已隔离到 inbox/failed）：<strong>{err.file_name}</strong> — {err.error}
              </span>
            </div>
            <button
              className="btn btn-icon btn-sm"
              onClick={() =>
                setInboxErrors((prev) => prev.filter((_, i) => i !== idx))
              }
              title="关闭提示"
            >
              <X size={13} />
            </button>
          </div>
        ))}

        <div className="status-banner">
          <span>{statusMsg}</span>
          <span>
            约 {tokens} tokens · CLI: <code>wechat-relay latest</code>
          </span>
        </div>

        {activeBatch ? (
          <>
            <div className="workspace">
              <section className="pane">
                <div className="pane-header">
                  <span>
                    <FileText size={12} style={{ verticalAlign: "-2px", marginRight: 6 }} />
                    消息筛选（勾选保留发给 AI）
                  </span>
                  <span>
                    {activeBatch.messages.filter((m) => m.selected).length}/
                    {activeBatch.messages.length} 条
                  </span>
                </div>
                <div className="pane-body">
                  {activeBatch.messages.map((msg) => (
                    <div
                      key={msg.id}
                      className={`msg-card ${msg.selected ? "" : "unchecked"}`}
                    >
                      <input
                        type="checkbox"
                        checked={msg.selected}
                        onChange={(e) =>
                          void handleToggleMessage(msg.id, e.target.checked)
                        }
                      />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        {(msg.speaker || msg.timestamp) && (
                          <div className="msg-head">
                            <span>{msg.speaker ?? "消息"}</span>
                            {msg.timestamp && (
                              <span className="msg-time">{msg.timestamp}</span>
                            )}
                            {msg.is_noise && (
                              <span className="badge badge-amber">已折叠噪音</span>
                            )}
                          </div>
                        )}
                        <div className="msg-content">{msg.content}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </section>

              <section className="pane">
                <div className="pane-header">
                  <span>AI 上下文预览（实时同步至剪贴板与 CLI）</span>
                  <span className="badge badge-green">
                    {activeBatch.redacted
                      ? `已启用 ${activeRedactionCount}/${activeBatch.redaction_map.length} 项脱敏`
                      : "原文"}
                  </span>
                </div>

                {(activeBatch.redacted || activeBatch.redaction_map.length > 0) && (
                  <div className="redaction-bar">
                    <button
                      type="button"
                      className="redaction-bar-toggle"
                      onClick={() => setRedactionExpanded((v) => !v)}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        {redactionExpanded ? (
                          <ChevronDown size={13} />
                        ) : (
                          <ChevronRight size={13} />
                        )}
                        <span>
                          脱敏映射明细（已启用 {activeRedactionCount} / 共{" "}
                          {activeBatch.redaction_map.length} 项）
                        </span>
                      </span>
                      <span style={{ color: "var(--muted)", fontSize: 11 }}>
                        {redactionExpanded ? "收起" : "展开查看 / 排除项"}
                      </span>
                    </button>

                    {redactionExpanded && (
                      <div className="redaction-bar-body">
                        {activeBatch.redaction_map.length > 0 ? (
                          <div className="redaction-list">
                            {activeBatch.redaction_map.map((entry) => (
                              <label
                                key={entry.placeholder}
                                className={`redaction-chip ${entry.excluded ? "excluded" : ""}`}
                                title={
                                  entry.excluded
                                    ? "已排除（勾选以恢复脱敏）"
                                    : "取消勾选以排除此项"
                                }
                              >
                                <input
                                  type="checkbox"
                                  checked={!entry.excluded}
                                  onChange={(e) =>
                                    void handleToggleRedactionEntry(
                                      entry.placeholder,
                                      !e.target.checked
                                    )
                                  }
                                />
                                <span>{entry.original}</span>
                                <span className="redaction-arrow">→</span>
                                <span className="redaction-placeholder">
                                  {entry.placeholder}
                                </span>
                                {entry.hit_count > 0 && (
                                  <span className="redaction-hits">
                                    ×{entry.hit_count}
                                  </span>
                                )}
                              </label>
                            ))}
                          </div>
                        ) : (
                          <div className="settings-desc">
                            当前批次暂未命中内置敏感词，可在下方添加自定义敏感词。
                          </div>
                        )}

                        <div className="redaction-add-row">
                          <input
                            type="text"
                            className="field-input"
                            style={{ height: 28, fontSize: 12 }}
                            placeholder="快速添加自定义敏感词（如项目代号、客户简称）…"
                            value={quickTermInput}
                            onChange={(e) => setQuickTermInput(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void handleQuickAddRedactTerm();
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={!quickTermInput.trim()}
                            onClick={() => void handleQuickAddRedactTerm()}
                          >
                            <Plus size={12} />
                            添加敏感词
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <div className="pane-body">
                  <textarea className="preview-box" readOnly value={rendered} />
                </div>
              </section>
            </div>

            {activeBatch.redaction_map.length > 0 && (
              <div className="restore-panel">
                <div className="restore-header">
                  <span>
                    AI 回复还原（支持 <code>[人物A]</code> 与全角 <code>【人物A】</code> 占位符）
                  </span>
                  {restoreRemaining.length > 0 && (
                    <span className="restore-warning">
                      仍有未还原占位符：{restoreRemaining.join("、")}
                    </span>
                  )}
                </div>
                <div className="restore-grid">
                  <textarea
                    className="restore-input"
                    placeholder="粘贴 AI 生成的含脱敏占位符的回复…"
                    value={restoreInput}
                    onChange={(e) => setRestoreInput(e.target.value)}
                  />
                  <button
                    className="btn btn-primary"
                    disabled={!restoreInput.trim()}
                    onClick={() => void handleRestoreAndCopy()}
                  >
                    {restoreCopiedFlag ? <Check size={13} /> : <RotateCcw size={13} />}
                    {restoreCopiedFlag ? "已还原并复制" : "还原并复制"}
                  </button>
                  <textarea
                    className="restore-input"
                    readOnly
                    placeholder="还原后的真实内容会显示在这里，并已自动写入剪贴板"
                    value={restoreOutput}
                  />
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="empty-state">
            <div className="empty-state-title">
              从微信多选转发 → 选择「WeChatRelay」，或拖入文件至此窗口
            </div>
            <div>
              自动解压聊天记录、以标准 Markdown 写入剪贴板，同时通过{" "}
              <code>wechat-relay latest</code> 供你的 AI Agent 直接调用。
            </div>
          </div>
        )}
      </main>

      {/* Drag & drop overlay */}
      {isDragOver && (
        <div className="drop-overlay">
          <Upload size={26} />
          <div>释放以导入 .zip / .txt / .md 聊天记录</div>
        </div>
      )}

      {/* Sidebar batch context menu */}
      {contextMenu && (
        <div
          className="context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="context-menu-item"
            disabled={contextMenu.index <= 0}
            onClick={() => {
              const target = contextMenu;
              setContextMenu(null);
              void handleMergeIntoPrevious(target.batch, target.index);
            }}
          >
            <Layers size={13} />
            合并到上一批
          </button>
          <button
            type="button"
            className="context-menu-item"
            onClick={() => {
              const target = contextMenu.batch;
              setContextMenu(null);
              setRenameTarget({ id: target.id, title: target.title });
            }}
          >
            <Pencil size={13} />
            重命名
          </button>
          <button
            type="button"
            className="context-menu-item danger"
            onClick={() => {
              const target = contextMenu.batch;
              setContextMenu(null);
              setConfirmDialog({ kind: "delete-batch", batch: target });
            }}
          >
            <Trash2 size={13} />
            删除批次
          </button>
        </div>
      )}

      {/* Minimal Settings Drawer (6 core items) */}
      {settingsOpen && settings && (
        <div
          className="drawer-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSettingsOpen(false);
          }}
        >
          <div className="settings-drawer" role="dialog" aria-label="设置">
            <div className="settings-header">
              <div className="modal-title">设置</div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setSettingsOpen(false)}
                aria-label="关闭设置"
              >
                ×
              </button>
            </div>

            <div className="settings-body">
              {/* 1. auto_redact_on_import */}
              <div className="settings-item">
                <label className="settings-row">
                  <div>
                    <div className="settings-label">导入时默认自动脱敏</div>
                    <div className="settings-desc">
                      开启后，微信转发与导入自动替换人名、手机号、金额、机构等敏感词，且 ShareExtension 不会泄露原文到剪贴板。
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.auto_redact_on_import}
                    onChange={(e) =>
                      void updateSettings(
                        { auto_redact_on_import: e.target.checked },
                        e.target.checked
                          ? "已开启：导入时默认自动脱敏"
                          : "已关闭：导入时保留原文"
                      )
                    }
                  />
                </label>
              </div>

              {/* 2. popup_on_import */}
              <div className="settings-item">
                <label className="settings-row">
                  <div>
                    <div className="settings-label">导入时自动弹出工作台</div>
                    <div className="settings-desc">
                      从微信转发新批次后自动唤起主窗口，便于核对脱敏结果或筛选消息。
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.popup_on_import}
                    onChange={(e) =>
                      void updateSettings({ popup_on_import: e.target.checked })
                    }
                  />
                </label>
              </div>

              {/* 3. auto_ocr_images */}
              <div className="settings-item">
                <label className="settings-row">
                  <div>
                    <div className="settings-label">导入时自动离线 OCR</div>
                    <div className="settings-desc">
                      自动使用本机系统引擎识别图片附件中的文字，全程零联网。
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.auto_ocr_images}
                    onChange={(e) =>
                      void updateSettings({ auto_ocr_images: e.target.checked })
                    }
                  />
                </label>
              </div>

              {/* 4. History retention & clear all */}
              <div className="settings-item">
                <div className="settings-row">
                  <div>
                    <div className="settings-label">历史自动清理</div>
                    <div className="settings-desc">
                      按天数自动清理过期的本地聊天批次。
                    </div>
                  </div>
                  <select
                    className="btn select-native btn-sm"
                    value={settings.history_retention_days}
                    onChange={(e) =>
                      void updateSettings(
                        { history_retention_days: Number(e.target.value) },
                        "已更新历史自动清理策略"
                      )
                    }
                  >
                    <option value={0}>关闭</option>
                    <option value={7}>7 天</option>
                    <option value={30}>30 天</option>
                  </select>
                </div>
                <div>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => setConfirmDialog({ kind: "clear-all" })}
                  >
                    <Trash2 size={12} />
                    清空全部历史
                  </button>
                </div>
              </div>

              {/* 5. custom_redact_terms */}
              <div className="settings-item">
                <div className="settings-label">自定义敏感词</div>
                <div className="settings-desc">
                  总是优先脱敏以下词条（如项目代号、客户简称、内部系统名）。
                </div>
                <div className="redaction-add-row">
                  <input
                    type="text"
                    className="field-input"
                    placeholder="输入敏感词后回车添加"
                    value={newTermInput}
                    onChange={(e) => setNewTermInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleAddSettingTerm();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!newTermInput.trim()}
                    onClick={() => void handleAddSettingTerm()}
                  >
                    添加
                  </button>
                </div>
                {settings.custom_redact_terms.length > 0 && (
                  <div className="term-chips">
                    {settings.custom_redact_terms.map((term) => (
                      <span key={term} className="term-chip">
                        {term}
                        <button
                          type="button"
                          aria-label={`移除 ${term}`}
                          onClick={() =>
                            void handleAddOrRemoveTerm(
                              settings.custom_redact_terms.filter((t) => t !== term)
                            )
                          }
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* 6. Agent Skill & CLI PATH */}
              <div className="settings-item">
                <div className="settings-label">Agent Skill 与 CLI</div>
                <div className="cli-status-box">
                  <div className="settings-row">
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Terminal size={13} />
                      <span>CLI PATH 状态</span>
                    </span>
                    <span
                      className={`badge ${
                        cliStatus?.in_path ? "badge-green" : "badge-amber"
                      }`}
                    >
                      {cliStatus?.in_path ? "已就绪" : "未在 PATH"}
                    </span>
                  </div>

                  {cliStatus?.resolved_path && (
                    <div className="settings-desc">
                      当前路径：<code>{cliStatus.resolved_path}</code>
                    </div>
                  )}
                  {!cliStatus?.in_path && cliStatus?.installed_path && (
                    <div className="settings-desc">
                      已安装至：<code>{cliStatus.installed_path}</code>
                    </div>
                  )}

                  {cliStatus?.path_hint && (
                    <div>
                      <div className="settings-desc" style={{ marginBottom: 4 }}>
                        在终端执行以下命令即可让 <code>wechat-relay</code> 全局生效：
                      </div>
                      <code className="cli-hint-code">{cliStatus.path_hint}</code>
                    </div>
                  )}

                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={installingCli}
                      onClick={() => void handleInstallCli()}
                    >
                      <Terminal size={12} />
                      {installingCli
                        ? "安装中…"
                        : cliStatus?.in_path
                        ? "重新安装 CLI"
                        : "一键安装 CLI"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleInstallSkill()}
                    >
                      <Sparkles size={12} />
                      安装/更新 Skill
                    </button>
                  </div>
                </div>
              </div>

              {/* 7. Software update */}
              <div className="settings-item">
                <div className="settings-row">
                  <div>
                    <div className="settings-label">软件更新</div>
                    <div className="settings-desc">
                      {updateInfo?.has_update
                        ? `发现新版本 v${updateInfo.latest_version}（当前 v${updateInfo.current_version}）`
                        : updateInfo
                          ? `当前已是最新版本 v${updateInfo.current_version}`
                          : "启动时会自动在后台检查新版本。"}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`btn btn-sm ${updateInfo?.has_update ? "btn-primary" : ""}`}
                    disabled={checkingUpdate}
                    onClick={() => {
                      if (updateInfo?.has_update) {
                        void handleOpenExternal(updateInfo.download_url);
                      } else {
                        void handleCheckUpdate();
                      }
                    }}
                  >
                    <ArrowUpCircle size={12} />
                    {checkingUpdate
                      ? "检查中…"
                      : updateInfo?.has_update
                        ? `下载 v${updateInfo.latest_version}`
                        : "检查更新"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Rename batch modal */}
      {renameTarget && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setRenameTarget(null);
          }}
        >
          <div className="modal-card modal-card-sm" role="dialog" aria-modal="true">
            <div className="modal-header">
              <div className="modal-title">重命名批次</div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setRenameTarget(null)}
              >
                ×
              </button>
            </div>
            <div className="modal-body">
              <input
                ref={renameInputRef}
                type="text"
                className="field-input"
                value={renameTarget.title}
                onChange={(e) =>
                  setRenameTarget({ ...renameTarget, title: e.target.value })
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleRenameSubmit();
                  }
                }}
              />
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn"
                onClick={() => setRenameTarget(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!renameTarget.title.trim()}
                onClick={() => void handleRenameSubmit()}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation modal (delete batch / clear all history) */}
      {confirmDialog && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfirmDialog(null);
          }}
        >
          <div className="modal-card modal-card-sm" role="dialog" aria-modal="true">
            <div className="modal-header">
              <div className="modal-title">
                {confirmDialog.kind === "clear-all" ? "清空全部历史" : "删除批次"}
              </div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setConfirmDialog(null)}
              >
                ×
              </button>
            </div>
            <div className="modal-body">
              <p className="modal-desc">
                {confirmDialog.kind === "clear-all"
                  ? "确定要永久删除本地所有聊天批次及临时导出文件吗？此操作不可撤销。"
                  : `确定要删除批次「${confirmDialog.batch.title}」吗？此操作不可撤销。`}
              </p>
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn"
                onClick={() => setConfirmDialog(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void handleConfirmAction()}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}

      {/* FeedbackModal: default empty screenshots (no auto-capture) */}
      <FeedbackModal
        open={feedbackOpen}
        siteId="relay"
        appVersion={pkgJson.version}
        initialScreenshots={[]}
        meta={{
          format,
          batchesCount: batches.length,
          hasActiveBatch: Boolean(activeBatch),
        }}
        onClose={() => setFeedbackOpen(false)}
        onSubmitted={(id, savedContact) =>
          setStatusMsg(
            `${id ? `感谢反馈！已收到（编号 #${id}）` : "感谢反馈，我们已收到！"}${
              savedContact ? "，联系方式已记住，下次无需重复填写" : ""
            }`
          )
        }
      />
    </div>
  );
}
