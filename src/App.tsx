import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  FolderOpen,
  HelpCircle,
  Layers,
  Moon,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  Shield,
  Sparkles,
  Sun,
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
  ClipboardRestoreResult,
  ImportOutcome,
  InboxImportError,
  MergeOutcome,
  OcrErrorPayload,
  OcrProgressPayload,
  OutputFormat,
  RedactionEntry,
  RestoreResult,
  SkillInstallReport,
  SkillStatusReport,
  SkillUninstallReport,
  ThemeMode,
  UpdateStatus,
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

interface SelectionPopoverState {
  text: string;
  x: number;
  y: number;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderHighlightedPreview(
  text: string,
  redacted: boolean,
  entries: RedactionEntry[]
) {
  if (!redacted || !text) {
    return text;
  }
  const active = entries.filter((e) => !e.excluded && e.placeholder.trim().length > 0);
  if (active.length === 0) {
    return text;
  }
  const byPlaceholder = new Map<string, RedactionEntry>();
  for (const e of active) {
    byPlaceholder.set(e.placeholder, e);
  }
  const pattern = active
    .map((e) => escapeRegExp(e.placeholder))
    .sort((a, b) => b.length - a.length)
    .join("|");
  if (!pattern) return text;

  const regex = new RegExp(`(${pattern})`, "g");
  const parts = text.split(regex);
  return parts.map((part, idx) => {
    const entry = byPlaceholder.get(part);
    if (!entry) return part;
    return (
      <mark
        key={`${idx}-${part}`}
        className="placeholder-mark"
        title={`原词：${entry.original}`}
      >
        {part}
      </mark>
    );
  });
}

function formatRelativeSeconds(sec: number): string {
  if (sec < 60) return `${Math.max(1, Math.round(sec))} 秒前`;
  const mins = Math.round(sec / 60);
  return `${mins} 分钟前`;
}

function formatBytesMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resolveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyDomTheme(mode: ThemeMode): "light" | "dark" {
  const resolved = resolveTheme(mode);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  try {
    localStorage.setItem("wr-theme", mode);
  } catch {
    // ignore
  }
  return resolved;
}

const RELEASES_PAGE_URL = "https://relay.wumingai.xyz/releases/";

export default function App() {
  const [batches, setBatches] = useState<BatchSummary[]>([]);
  const [activeBatch, setActiveBatch] = useState<ChatBatch | null>(null);
  const [format, setFormat] = useState<OutputFormat>("markdown");
  const [rendered, setRendered] = useState("");
  const [tokens, setTokens] = useState(0);
  const [statusMsg, setStatusMsg] = useState(
    "就绪：微信多选转发到 WeChatRelay，或拖入 .zip / .txt / .md 文件"
  );

  // Restore states
  const [manualRestoreOpen, setManualRestoreOpen] = useState(false);
  const [restoreInput, setRestoreInput] = useState("");
  const [restoreOutput, setRestoreOutput] = useState("");
  const [restoreRemaining, setRestoreRemaining] = useState<string[]>([]);
  const [restoreCopiedFlag, setRestoreCopiedFlag] = useState(false);
  const [clipRestoreBanner, setClipRestoreBanner] =
    useState<ClipboardRestoreResult | null>(null);

  // Filters & selection quick-redact
  const [speakerFilter, setSpeakerFilter] = useState<string>("all");
  const [showNoise, setShowNoise] = useState(false);
  const [selectionPopover, setSelectionPopover] =
    useState<SelectionPopoverState | null>(null);

  // Continuous forward merge suggestion
  const [dismissedMergePair, setDismissedMergePair] = useState<string | null>(null);

  // Settings, CLI & Skill status
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cliStatus, setCliStatus] = useState<CliInstallStatus | null>(null);
  const [skillStatus, setSkillStatus] = useState<SkillStatusReport | null>(null);
  const [installingCli, setInstallingCli] = useState(false);
  const [newTermInput, setNewTermInput] = useState("");
  const [quickTermInput, setQuickTermInput] = useState("");

  // OCR progress
  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrProgress, setOcrProgress] = useState<OcrProgressPayload | null>(null);

  // Theme & in-app auto-updater
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem("wr-theme");
      if (saved === "light" || saved === "dark" || saved === "system") return saved;
    } catch {
      // ignore
    }
    return "system";
  });
  const [resolvedTheme, setResolvedTheme] = useState<"light" | "dark">(() =>
    resolveTheme(themeMode)
  );
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>({ kind: "idle" });
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);

  // UI flags & modals
  const [copiedFlag, setCopiedFlag] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [inboxErrors, setInboxErrors] = useState<InboxImportError[]>([]);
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
    setSpeakerFilter("all");
    setShowNoise(false);
    setSelectionPopover(null);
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

  const refreshCliAndSkillStatus = useCallback(async () => {
    try {
      const [cli, skill] = await Promise.all([
        invoke<CliInstallStatus>("check_cli_status"),
        invoke<SkillStatusReport>("check_skill_status"),
      ]);
      setCliStatus(cli);
      setSkillStatus(skill);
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

  // Sync DOM theme & listen to OS theme changes when in "system" mode
  useEffect(() => {
    setResolvedTheme(applyDomTheme(themeMode));
    if (themeMode !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setResolvedTheme(applyDomTheme("system"));
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [themeMode]);

  const handleSetTheme = useCallback(
    async (next: ThemeMode) => {
      setThemeMode(next);
      const resolved = applyDomTheme(next);
      setResolvedTheme(resolved);
      try {
        await invoke("set_window_theme", { theme: next });
        setSettings((prev) => (prev ? { ...prev, theme: next } : prev));
        const label =
          next === "system"
            ? `跟随系统（当前${resolved === "dark" ? "深色" : "浅色"}）`
            : next === "dark"
              ? "深色模式"
              : "浅色模式";
        setStatusMsg(`外观主题已切换为：${label}`);
      } catch (e) {
        setStatusMsg(`切换主题失败：${String(e)}`);
      }
    },
    []
  );

  const handleToggleLightDark = useCallback(() => {
    const next: ThemeMode = resolvedTheme === "dark" ? "light" : "dark";
    void handleSetTheme(next);
  }, [handleSetTheme, resolvedTheme]);

  useEffect(() => {
    void invoke<AppSettings>("get_settings").then((s) => {
      setSettings(s);
      setFormat(s.default_format);
      if (s.theme) {
        setThemeMode(s.theme);
        setResolvedTheme(applyDomTheme(s.theme));
      }
    });
    void refreshList();
    void refreshCliAndSkillStatus();
    void invoke<UpdateStatus>("get_update_status")
      .then((st) => {
        setUpdateStatus(st);
        if (st.kind === "ready_to_install" || st.kind === "downloading") {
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

    const unlistenUpdateStatus = listen<UpdateStatus>("app-update-status", (event) => {
      const st = event.payload;
      setUpdateStatus(st);
      if (
        st.kind === "downloading" ||
        st.kind === "ready_to_install" ||
        st.kind === "installing"
      ) {
        setUpdateBannerDismissed(false);
      }
    });

    const unlistenOcrProgress = listen<OcrProgressPayload>("ocr-progress", (event) => {
      setOcrRunning(true);
      setOcrProgress(event.payload);
      setStatusMsg(
        `后台离线 OCR（${event.payload.done}/${event.payload.total}）：${event.payload.current_file}`
      );
    });

    const unlistenOcrFinished = listen<ImportOutcome>("ocr-finished", (event) => {
      setOcrRunning(false);
      setOcrProgress(null);
      const outcome = event.payload;
      if (activeBatchRef.current?.id === outcome.batch.id) {
        void syncOutcome(outcome, `离线 OCR 完成 · ${outcome.summary_line}`);
      } else {
        setStatusMsg(`后台离线 OCR 完成 · ${outcome.summary_line}`);
      }
      void refreshList();
    });

    const unlistenOcrError = listen<OcrErrorPayload>("ocr-error", (event) => {
      setOcrRunning(false);
      setOcrProgress(null);
      setStatusMsg(`OCR 提示：${event.payload.error}`);
      if (activeBatchRef.current?.id === event.payload.batch_id) {
        void loadBatch(event.payload.batch_id, formatRef.current);
      }
    });

    const unlistenSettings = listen<AppSettings>("settings-updated", (event) => {
      setSettings(event.payload);
    });

    const unlistenClipRestored = listen<ClipboardRestoreResult>(
      "clipboard-restored",
      (event) => {
        const res = event.payload;
        setClipRestoreBanner(res);
        setStatusMsg(
          res.replaced_count > 0
            ? `托盘一键还原完成：替换 ${res.replaced_count} 处并写回剪贴板（匹配「${res.batch_title}」）`
            : "剪贴板中未检测到可还原的脱敏占位符"
        );
      }
    );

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
      void unlistenUpdateStatus.then((fn) => fn());
      void unlistenOcrProgress.then((fn) => fn());
      void unlistenOcrFinished.then((fn) => fn());
      void unlistenOcrError.then((fn) => fn());
      void unlistenSettings.then((fn) => fn());
      void unlistenClipRestored.then((fn) => fn());
      void unlistenDragDrop.then((fn) => fn());
    };
  }, [loadBatch, refreshCliAndSkillStatus, refreshList, syncOutcome]);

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

  const handleRestoreClipboard = useCallback(async () => {
    try {
      const result = await invoke<ClipboardRestoreResult>("restore_clipboard", {
        batchId: activeBatchRef.current?.id ?? null,
      });
      setClipRestoreBanner(result);
      if (result.replaced_count > 0) {
        setRestoreCopiedFlag(true);
        setStatusMsg(
          result.remaining_placeholders.length > 0
            ? `已一键还原剪贴板 ${result.replaced_count} 处（仍有 ${result.remaining_placeholders.length} 个未识别占位符）`
            : `已一键还原剪贴板 ${result.replaced_count} 处（0 处遗漏，可直接回微信 ⌘V）`
        );
        setTimeout(() => setRestoreCopiedFlag(false), 1500);
      } else {
        setStatusMsg("剪贴板中未找到当前批次的脱敏占位符");
      }
    } catch (e) {
      setStatusMsg(`一键还原剪贴板失败：${String(e)}`);
    }
  }, []);

  const handleFormatChange = useCallback(
    async (next: OutputFormat) => {
      setFormat(next);
      if (activeBatchRef.current) {
        await loadBatch(activeBatchRef.current.id, next);
      }
    },
    [loadBatch]
  );

  // Native keyboard shortcuts
  useEffect(() => {
    const isEditableElement = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (selectionPopover) {
          setSelectionPopover(null);
          return;
        }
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

      const hasModal =
        settingsOpen || feedbackOpen || Boolean(confirmDialog) || Boolean(renameTarget);
      const mod = e.metaKey || e.ctrlKey;

      // Up / Down arrows to navigate history batches when not editing text
      if (!mod && !hasModal && !isEditableElement(e.target)) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          if (batches.length > 1 && activeBatchRef.current) {
            const idx = batches.findIndex((b) => b.id === activeBatchRef.current?.id);
            if (idx >= 0) {
              const nextIdx =
                e.key === "ArrowDown"
                  ? Math.min(batches.length - 1, idx + 1)
                  : Math.max(0, idx - 1);
              if (nextIdx !== idx) {
                e.preventDefault();
                void loadBatch(batches[nextIdx].id, formatRef.current);
              }
            }
          }
          return;
        }
      }

      if (!mod) return;

      // Cmd/Ctrl + , : toggle settings drawer
      if (e.key === ",") {
        e.preventDefault();
        if (!settingsOpen) {
          void refreshCliAndSkillStatus();
        }
        setSettingsOpen((v) => !v);
        return;
      }

      if (hasModal) return;

      // Cmd/Ctrl + 1/2/3 : switch output format
      if (!e.shiftKey && !e.altKey && !isEditableElement(e.target)) {
        if (e.key === "1") {
          e.preventDefault();
          void handleFormatChange("markdown");
          return;
        }
        if (e.key === "2") {
          e.preventDefault();
          void handleFormatChange("xml");
          return;
        }
        if (e.key === "3") {
          e.preventDefault();
          void handleFormatChange("plain");
          return;
        }
      }

      // Cmd/Ctrl + Shift + R: toggle redaction
      if (e.shiftKey && e.key.toLowerCase() === "r") {
        if (activeBatchRef.current) {
          e.preventDefault();
          void handleToggleRedact();
        }
        return;
      }

      // Cmd/Ctrl + Shift + V: one-click restore clipboard
      if (e.shiftKey && e.key.toLowerCase() === "v" && !isEditableElement(e.target)) {
        e.preventDefault();
        void handleRestoreClipboard();
        return;
      }

      // Cmd/Ctrl + C (only when not in input/textarea and no selected text)
      if (!e.shiftKey && !e.altKey && e.key.toLowerCase() === "c") {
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
      if (e.key === "Backspace") {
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
    handleFormatChange,
    handleRestoreClipboard,
    handleToggleRedact,
    loadBatch,
    refreshCliAndSkillStatus,
    renameTarget,
    selectionPopover,
    settingsOpen,
  ]);

  // Continuous forward merge candidate (within 180s between top two batches)
  const mergeCandidate = useMemo(() => {
    if (batches.length < 2) return null;
    const newest = batches[0];
    const previous = batches[1];
    const pairKey = `${newest.id}:${previous.id}`;
    if (dismissedMergePair === pairKey) return null;
    if (activeBatch && activeBatch.id !== newest.id && activeBatch.id !== previous.id) {
      return null;
    }
    const diffSec =
      (new Date(newest.created_at).getTime() - new Date(previous.created_at).getTime()) /
      1000;
    if (diffSec < 0 || diffSec > 180) return null;
    return { newest, previous, diffSec, pairKey };
  }, [activeBatch, batches, dismissedMergePair]);

  const speakers = useMemo(() => {
    if (!activeBatch) return [];
    const set = new Set<string>();
    for (const m of activeBatch.messages) {
      if (m.speaker && m.speaker.trim()) set.add(m.speaker.trim());
    }
    return Array.from(set);
  }, [activeBatch]);

  const noiseCount = useMemo(
    () => activeBatch?.messages.filter((m) => m.is_noise).length ?? 0,
    [activeBatch]
  );

  const visibleMessages = useMemo(() => {
    if (!activeBatch) return [];
    return activeBatch.messages.filter((m) => {
      if (!showNoise && m.is_noise) return false;
      if (speakerFilter !== "all" && m.speaker?.trim() !== speakerFilter) return false;
      return true;
    });
  }, [activeBatch, showNoise, speakerFilter]);

  const selectedImageCount = useMemo(
    () =>
      activeBatch?.attachments.filter((a) => a.selected && a.kind === "image").length ?? 0,
    [activeBatch]
  );

  const handleToggleMessage = async (msgId: string, selected: boolean) => {
    if (!activeBatch) return;
    const outcome = await invoke<ImportOutcome>("set_message_selected", {
      batchId: activeBatch.id,
      messageId: msgId,
      selected,
    });
    await syncOutcome(outcome);
  };

  const handleBulkToggleVisible = async () => {
    if (!activeBatch || visibleMessages.length === 0) return;
    const allSelected = visibleMessages.every((m) => m.selected);
    const updates: [string, boolean][] = visibleMessages.map((m) => [m.id, !allSelected]);
    const outcome = await invoke<ImportOutcome>("set_messages_selected_bulk", {
      batchId: activeBatch.id,
      updates,
    });
    await syncOutcome(
      outcome,
      !allSelected
        ? `已全选当前视图 ${updates.length} 条消息`
        : `已取消勾选当前视图 ${updates.length} 条消息`
    );
  };

  const handleToggleAttachment = async (attachmentId: string, selected: boolean) => {
    if (!activeBatch) return;
    try {
      const outcome = await invoke<ImportOutcome>("set_attachment_selected", {
        batchId: activeBatch.id,
        attachmentId,
        selected,
      });
      await syncOutcome(
        outcome,
        selected ? "已将附件纳入 AI 上下文" : "已排除该附件（不会发给 AI）"
      );
      await refreshList(outcome.batch.id);
    } catch (e) {
      setStatusMsg(`更新附件状态失败：${String(e)}`);
    }
  };

  const handleRevealAttachment = async (path: string) => {
    try {
      await invoke("reveal_in_finder", { path });
    } catch (e) {
      setStatusMsg(`定位附件失败：${String(e)}`);
    }
  };

  const handleMessageMouseUp = () => {
    const sel = window.getSelection();
    const text = sel?.toString().trim() ?? "";
    if (!text || text.length > 40 || text.includes("\n") || !sel || sel.rangeCount === 0) {
      setSelectionPopover(null);
      return;
    }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setSelectionPopover(null);
      return;
    }
    setSelectionPopover({
      text,
      x: Math.min(Math.max(rect.left + rect.width / 2, 80), window.innerWidth - 80),
      y: Math.max(rect.top - 8, 44),
    });
  };

  const handleQuickAddTermValue = async (rawTerm: string) => {
    const term = rawTerm.trim();
    if (!term) return;
    try {
      const outcome = await invoke<ImportOutcome | null>("add_custom_redact_term", {
        batchId: activeBatch?.id ?? null,
        term,
      });
      setQuickTermInput("");
      setSelectionPopover(null);
      window.getSelection()?.removeAllRanges();
      const updatedSettings = await invoke<AppSettings>("get_settings");
      setSettings(updatedSettings);
      if (outcome) {
        await syncOutcome(outcome, `已将「${term}」加入脱敏（原有占位符编号已锁定）`);
        await refreshList(outcome.batch.id);
      }
    } catch (e) {
      setStatusMsg(`添加敏感词失败：${String(e)}`);
    }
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

  const handleRunOcr = async () => {
    if (!activeBatch || ocrRunning) return;
    setOcrRunning(true);
    setOcrProgress({
      batch_id: activeBatch.id,
      done: 0,
      total: selectedImageCount,
      current_file: "",
    });
    setStatusMsg("正在后台运行系统离线 OCR（不阻塞新转发，可随时取消）…");
    try {
      const outcome = await invoke<ImportOutcome>("run_ocr", {
        batchId: activeBatch.id,
        force: false,
      });
      await syncOutcome(outcome, `离线 OCR 完成 · ${outcome.summary_line}`);
    } catch (e) {
      setStatusMsg(`OCR 提示：${String(e)}`);
      await loadBatch(activeBatch.id, formatRef.current);
    } finally {
      setOcrRunning(false);
      setOcrProgress(null);
    }
  };

  const handleCancelOcr = async () => {
    try {
      await invoke("cancel_ocr");
      setStatusMsg("正在取消离线 OCR（已识别图片结果将保留）…");
    } catch {
      // ignore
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

  const handleInstallSkill = async (force = false) => {
    try {
      const report = await invoke<SkillInstallReport>("install_skill", { force });
      await refreshCliAndSkillStatus();
      if (report.skipped_user_modified.length > 0 && report.installed_paths.length === 0) {
        setStatusMsg("检测到你手动修改过 Skill 文件，已保留原内容未覆盖");
      } else {
        setStatusMsg(
          `Agent Skill v${report.version} 已同步${
            report.skipped_user_modified.length > 0
              ? `（已保护 ${report.skipped_user_modified.length} 个手改文件）`
              : ""
          }`
        );
      }
    } catch (e) {
      setStatusMsg(`同步 Skill 失败：${String(e)}`);
    }
  };

  const handleUninstallSkill = async () => {
    try {
      const report = await invoke<SkillUninstallReport>("uninstall_skill", {
        force: false,
      });
      await refreshCliAndSkillStatus();
      setStatusMsg(
        report.removed_paths.length > 0
          ? `已移除 ${report.removed_paths.length} 个官方 Skill 文件${
              report.preserved_user_modified.length > 0
                ? `（已保留 ${report.preserved_user_modified.length} 个手改文件）`
                : ""
            }`
          : "未找到可移除的官方 Skill 文件（手改文件已受保护）"
      );
    } catch (e) {
      setStatusMsg(`移除 Skill 失败：${String(e)}`);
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
    setUpdateBannerDismissed(false);
    setStatusMsg("正在检查新版本…");
    try {
      const st = await invoke<UpdateStatus>("check_app_update", {
        autoDownload: true,
      });
      setUpdateStatus(st);
      if (st.kind === "ready_to_install") {
        setStatusMsg(`新版本 v${st.version} 已下载并校验就绪，点击「立即重启安装」即可升级`);
      } else if (st.kind === "up_to_date") {
        setStatusMsg(`当前已是最新版本 v${st.version}`);
      } else if (st.kind === "error") {
        setStatusMsg(`检查更新失败：${st.message}`);
      }
    } catch (e) {
      const msg = String(e);
      setUpdateStatus({ kind: "error", message: msg });
      setStatusMsg(`检查更新失败：${msg}`);
    }
  };

  const handleInstallReadyUpdate = async () => {
    if (installingUpdate) return;
    setInstallingUpdate(true);
    setStatusMsg("正在应用内安装新版本并重启 WeChatRelay…");
    try {
      await invoke("install_ready_update");
    } catch (e) {
      setInstallingUpdate(false);
      setStatusMsg(`安装更新失败：${String(e)}`);
    }
  };

  const handleOpenExternal = async (url: string) => {
    await invoke("open_external_url", { url });
  };

  const handleRestoreManual = async () => {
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

  const handleMergePair = async (target: BatchSummary, source: BatchSummary) => {
    try {
      const merged = await invoke<MergeOutcome>("merge_batches_detailed", {
        targetId: target.id,
        sourceId: source.id,
      });
      await invoke("delete_batch", { batchId: source.id });
      const dedupText =
        merged.deduplicated_count > 0
          ? `，自动去重 ${merged.deduplicated_count} 条重叠消息`
          : "";
      await syncOutcome(
        merged.outcome,
        `已按时间正序合并「${source.title}」与「${target.title}」${dedupText}`
      );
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
    const x = Math.min(e.clientX, window.innerWidth - 190);
    const y = Math.min(e.clientY, window.innerHeight - 150);
    setContextMenu({ batch, index, x, y });
  };

  const activeRedactionCount =
    activeBatch?.redaction_map.filter((e) => !e.excluded).length ?? 0;

  const downloadPercent =
    updateStatus.kind === "downloading" &&
    updateStatus.totalBytes &&
    updateStatus.totalBytes > 0
      ? Math.min(
          100,
          Math.round((updateStatus.downloadedBytes / updateStatus.totalBytes) * 100)
        )
      : null;

  const showUpdateBanner =
    !updateBannerDismissed &&
    (updateStatus.kind === "downloading" ||
      updateStatus.kind === "ready_to_install" ||
      updateStatus.kind === "installing" ||
      updateStatus.kind === "error");

  const ocrButtonLabel = ocrRunning
    ? ocrProgress && ocrProgress.total > 0
      ? `OCR ${ocrProgress.done}/${ocrProgress.total}…`
      : "识别中…"
    : `离线 OCR (${selectedImageCount}图)`;

  return (
    <div className="app-shell">
      <div className="layout">
        <aside className="sidebar">
          <div className="sidebar-header">
            <div className="brand">
              <span className="brand-dot" />
              WeChatRelay
            </div>
            {(updateStatus.kind === "ready_to_install" ||
              updateStatus.kind === "downloading") && (
              <button
                className="btn btn-sm btn-ok"
                disabled={installingUpdate || updateStatus.kind === "downloading"}
                onClick={() => {
                  if (updateStatus.kind === "ready_to_install") {
                    if (updateBannerDismissed) {
                      setUpdateBannerDismissed(false);
                    } else {
                      void handleInstallReadyUpdate();
                    }
                  }
                }}
                title={
                  updateStatus.kind === "ready_to_install"
                    ? `新版本 v${updateStatus.version} 已下载就绪，点击立即重启安装`
                    : `正在后台下载 v${updateStatus.version}`
                }
              >
                <ArrowUpCircle size={13} />
                {updateStatus.kind === "downloading"
                  ? downloadPercent !== null
                    ? `${downloadPercent}%`
                    : "下载中"
                  : installingUpdate
                    ? "安装中…"
                    : "重启更新"}
              </button>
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
                  {item.selected_count}/{item.message_count} 条 ·{" "}
                  {item.selected_attachment_count ?? item.attachment_count} 附件 · ~
                  {item.estimated_tokens} tok
                </div>
              </div>
            ))}
          </div>
        </aside>

        <main className="main">
          {/* Minimal 4-action topbar */}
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

              {(selectedImageCount > 0 || ocrRunning) && (
                <>
                  <button
                    className="btn"
                    onClick={() => void handleRunOcr()}
                    disabled={!activeBatch || selectedImageCount === 0 || ocrRunning}
                  >
                    <Eye size={14} />
                    {ocrButtonLabel}
                  </button>
                  {ocrRunning && (
                    <button
                      className="btn btn-danger btn-sm"
                      onClick={() => void handleCancelOcr()}
                    >
                      取消
                    </button>
                  )}
                </>
              )}

              <div className="segmented" role="group" aria-label="输出格式">
                {(
                  [
                    ["markdown", "MD"],
                    ["xml", "XML"],
                    ["plain", "纯文本"],
                  ] as [OutputFormat, string][]
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`seg-btn ${format === val ? "active" : ""}`}
                    onClick={() => void handleFormatChange(val)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="toolbar-group">
              <button
                className="btn btn-primary"
                onClick={() => void handleCopy()}
                disabled={!activeBatch}
                title="快捷键 ⌘C / Ctrl+C"
              >
                {copiedFlag ? (
                  <Check size={14} style={{ color: "var(--ok)" }} />
                ) : (
                  <Copy size={14} />
                )}
                {copiedFlag ? "已复制" : "复制给 AI"}
              </button>
              <button
                className="btn btn-icon"
                onClick={handleToggleLightDark}
                title={
                  resolvedTheme === "dark" ? "切换到浅色主题" : "切换到深色主题"
                }
                aria-label="切换浅色或深色主题"
              >
                {resolvedTheme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
              </button>
              <button
                className="btn btn-icon"
                onClick={() => {
                  void refreshCliAndSkillStatus();
                  setSettingsOpen(true);
                }}
                title="设置 (⌘,)"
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

          {showUpdateBanner && (
            <div
              className={`update-banner ${
                updateStatus.kind === "ready_to_install" ||
                updateStatus.kind === "installing"
                  ? "is-ready"
                  : updateStatus.kind === "error"
                    ? "is-error"
                    : ""
              }`}
            >
              <div className="update-banner-row">
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <ArrowUpCircle size={15} />
                  {updateStatus.kind === "downloading" && (
                    <>
                      <strong className="nums">
                        正在应用内下载 v{updateStatus.version}
                        {downloadPercent !== null ? ` · ${downloadPercent}%` : "…"}
                      </strong>
                      <span className="nums" style={{ color: "var(--muted)" }}>
                        {formatBytesMb(updateStatus.downloadedBytes)}
                        {updateStatus.totalBytes
                          ? ` / ${formatBytesMb(updateStatus.totalBytes)}`
                          : ""}
                        （不打开浏览器）
                      </span>
                    </>
                  )}
                  {updateStatus.kind === "ready_to_install" && (
                    <>
                      <strong>发现新版本 v{updateStatus.version} 并已下载就绪</strong>
                      <span style={{ color: "var(--text-secondary)" }}>
                        已完成签名校验，点击即可自动替换安装并重启
                      </span>
                    </>
                  )}
                  {updateStatus.kind === "installing" && (
                    <strong>正在自动替换安装 v{updateStatus.version} 并重启…</strong>
                  )}
                  {updateStatus.kind === "error" && (
                    <>
                      <strong>自动更新失败</strong>
                      <span>{updateStatus.message}</span>
                    </>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  {updateStatus.kind === "ready_to_install" && (
                    <>
                      <button
                        className="btn btn-primary btn-sm"
                        disabled={installingUpdate}
                        onClick={() => void handleInstallReadyUpdate()}
                      >
                        {installingUpdate ? "正在重启安装…" : "立即重启安装"}
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={() =>
                          void handleOpenExternal(
                            `${RELEASES_PAGE_URL}#v${updateStatus.version}`
                          )
                        }
                      >
                        更新日志 ↗
                      </button>
                    </>
                  )}
                  {updateStatus.kind === "error" && (
                    <>
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => void handleCheckUpdate()}
                      >
                        重试自动更新
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={() => void handleOpenExternal(RELEASES_PAGE_URL)}
                      >
                        官网手动下载 ↗
                      </button>
                    </>
                  )}
                  {updateStatus.kind !== "installing" && (
                    <button
                      className="btn btn-icon btn-sm"
                      onClick={() => setUpdateBannerDismissed(true)}
                      title="稍后提醒"
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              </div>

              {updateStatus.kind === "downloading" && (
                <div className="update-progress-track">
                  <div
                    className="update-progress-fill"
                    style={{ width: `${downloadPercent ?? 15}%` }}
                  />
                </div>
              )}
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

          {mergeCandidate && (
            <div className="merge-suggestion-bar">
              <span>
                检测到 <strong>{formatRelativeSeconds(mergeCandidate.diffSec)}</strong>{" "}
                有一批微信记录，按时间正序合并为同一上下文（自动去重重叠消息）？
              </span>
              <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() =>
                    void handleMergePair(mergeCandidate.newest, mergeCandidate.previous)
                  }
                >
                  <Layers size={12} />
                  正序合并
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setDismissedMergePair(mergeCandidate.pairKey)}
                >
                  忽略
                </button>
              </div>
            </div>
          )}

          {activeBatch ? (
            <>
              <div className="workspace">
                {/* Left pane: messages + quick filters + controllable attachments */}
                <section className="pane">
                  <div className="pane-header">
                    <span>
                      <FileText size={12} style={{ verticalAlign: "-2px", marginRight: 6 }} />
                      消息筛选（划选正文可一键脱敏）
                    </span>
                    <span className="nums">
                      {activeBatch.messages.filter((m) => m.selected).length}/
                      {activeBatch.messages.length} 条
                    </span>
                  </div>

                  {(speakers.length > 1 || noiseCount > 0 || visibleMessages.length > 0) && (
                    <div className="filter-strip">
                      <div className="filter-chip-row">
                        {speakers.length > 1 && (
                          <>
                            <button
                              type="button"
                              className={`filter-chip ${speakerFilter === "all" ? "active" : ""}`}
                              onClick={() => setSpeakerFilter("all")}
                            >
                              全部
                            </button>
                            {speakers.slice(0, 6).map((sp) => (
                              <button
                                key={sp}
                                type="button"
                                className={`filter-chip ${speakerFilter === sp ? "active" : ""}`}
                                onClick={() =>
                                  setSpeakerFilter((cur) => (cur === sp ? "all" : sp))
                                }
                              >
                                {sp}
                              </button>
                            ))}
                          </>
                        )}
                      </div>
                      <div style={{ display: "flex", gap: 5 }}>
                        {visibleMessages.length > 1 && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void handleBulkToggleVisible()}
                          >
                            {visibleMessages.every((m) => m.selected) ? "取消全选" : "全选"}
                          </button>
                        )}
                        {noiseCount > 0 && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setShowNoise((v) => !v)}
                          >
                            {showNoise
                              ? `隐藏噪音 (${noiseCount})`
                              : `折叠噪音 (${noiseCount})`}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="pane-body" onMouseUp={handleMessageMouseUp}>
                    {visibleMessages.map((msg) => (
                      <div
                        key={msg.id}
                        className={`msg-card ${msg.selected ? "" : "unchecked"} ${
                          msg.is_noise ? "noise-card" : ""
                        }`}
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

                  {/* Controllable Attachments Tray */}
                  {activeBatch.attachments.length > 0 && (
                    <div className="attach-tray">
                      <div className="attach-head">
                        <span>附件控制（取消勾选即排除出 AI 上下文）</span>
                        <span className="nums">
                          {activeBatch.attachments.filter((a) => a.selected).length}/
                          {activeBatch.attachments.length} 已选
                        </span>
                      </div>
                      <div className="attach-list">
                        {activeBatch.attachments.map((att) => (
                          <div
                            key={att.id}
                            className={`attach-row ${att.selected ? "" : "excluded"}`}
                          >
                            <label className="attach-left">
                              <input
                                type="checkbox"
                                checked={att.selected}
                                onChange={(e) =>
                                  void handleToggleAttachment(att.id, e.target.checked)
                                }
                              />
                              <span className="attach-kind-pill">
                                {att.kind === "image"
                                  ? "图"
                                  : att.kind === "video"
                                    ? "视频"
                                    : att.kind === "audio"
                                      ? "语音"
                                      : "文件"}
                              </span>
                              <span className="attach-name" title={att.file_name}>
                                {att.file_name}
                              </span>
                            </label>
                            <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                              {att.kind === "image" && att.selected && (
                                <span
                                  className={`badge ${att.ocr_text ? "badge-green" : ""}`}
                                >
                                  {att.ocr_text ? "OCR 已识别" : "待 OCR"}
                                </span>
                              )}
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void handleRevealAttachment(att.path)}
                                title="在访达/资源管理器中定位"
                              >
                                <FolderOpen size={11} />
                                定位
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </section>

                {/* Right pane: white-box redaction chips + highlighted preview + restore dock */}
                <section className="pane">
                  <div className="pane-header">
                    <span>AI 上下文预览（实时同步至剪贴板与 CLI）</span>
                    <span
                      className={`badge ${activeBatch.redacted ? "badge-amber" : ""}`}
                    >
                      {activeBatch.redacted
                        ? `已脱敏 ${activeRedactionCount}/${activeBatch.redaction_map.length} 项`
                        : "原文模式"}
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
                              placeholder="添加自定义敏感词（如项目代号、客户简称）…"
                              value={quickTermInput}
                              onChange={(e) => setQuickTermInput(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  void handleQuickAddTermValue(quickTermInput);
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={!quickTermInput.trim()}
                              onClick={() => void handleQuickAddTermValue(quickTermInput)}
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
                    <div className="preview-rendered">
                      {renderHighlightedPreview(
                        rendered,
                        activeBatch.redacted,
                        activeBatch.redaction_map
                      )}
                    </div>
                  </div>

                  {/* One-click clipboard restore + optional manual box */}
                  {(activeBatch.redacted || activeBatch.redaction_map.length > 0) && (
                    <div className="restore-panel">
                      <div className="restore-header">
                        <span>AI 回复本机还原（不向模型回吐明文）</span>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            onClick={() => void handleRestoreClipboard()}
                            title="读取剪贴板中的 AI 回复，本机还原后直接写回剪贴板 (⌘⇧V)"
                          >
                            {restoreCopiedFlag ? (
                              <Check size={12} style={{ color: "var(--ok)" }} />
                            ) : (
                              <RotateCcw size={12} />
                            )}
                            {restoreCopiedFlag ? "剪贴板已还原" : "一键还原剪贴板 (⌘⇧V)"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setManualRestoreOpen((v) => !v)}
                          >
                            {manualRestoreOpen ? "收起手动框" : "手动粘贴"}
                          </button>
                        </div>
                      </div>

                      {clipRestoreBanner && clipRestoreBanner.replaced_count > 0 && (
                        <div className="restore-result-box">
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                            <strong>
                              已还原 {clipRestoreBanner.replaced_count} 处并写回剪贴板
                              {clipRestoreBanner.remaining_placeholders.length > 0
                                ? `（未识别：${clipRestoreBanner.remaining_placeholders.join("、")}）`
                                : "（0 处遗漏）"}
                            </strong>
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => setClipRestoreBanner(null)}
                            >
                              关闭
                            </button>
                          </div>
                        </div>
                      )}

                      {manualRestoreOpen && (
                        <>
                          {restoreRemaining.length > 0 && (
                            <div className="restore-warning" style={{ marginTop: 6 }}>
                              仍有未还原占位符：{restoreRemaining.join("、")}
                            </div>
                          )}
                          <div className="restore-grid">
                            <textarea
                              className="restore-input"
                              placeholder="粘贴 AI 生成的含 [人物A] / 【金额1】 回复…"
                              value={restoreInput}
                              onChange={(e) => setRestoreInput(e.target.value)}
                            />
                            <button
                              className="btn btn-primary btn-sm"
                              disabled={!restoreInput.trim()}
                              onClick={() => void handleRestoreManual()}
                            >
                              <RotateCcw size={12} />
                              还原并复制
                            </button>
                            <textarea
                              className="restore-input"
                              readOnly
                              placeholder="还原结果将显示于此并写入剪贴板"
                              value={restoreOutput}
                            />
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </section>
              </div>
            </>
          ) : (
            <div className="empty-state">
              <div className="empty-state-title">
                从微信多选转发 → 选择「WeChatRelay」，或拖入文件至此窗口
              </div>
              <div>
                自动整理聊天记录并写入剪贴板，同时通过 <code>wechat-relay latest</code>{" "}
                供你的 AI Agent 直接读取。
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Native 24px Status Bar */}
      <footer className="statusbar">
        <span className="statusbar-left">{statusMsg}</span>
        <div className="statusbar-right">
          <span>约 {tokens} tokens</span>
          <span>
            CLI: <code>wechat-relay latest</code>
          </span>
          <span>⌘C 复制 · ⌘⇧R 脱敏 · ⌘⇧V 还原 · ⌘, 设置</span>
        </div>
      </footer>

      {/* Floating selection quick-redact button */}
      {selectionPopover && (
        <button
          type="button"
          className="selection-popover"
          style={{ left: selectionPopover.x, top: selectionPopover.y }}
          onMouseDown={(e) => {
            e.preventDefault();
            void handleQuickAddTermValue(selectionPopover.text);
          }}
        >
          <Shield size={12} />
          加入脱敏「{selectionPopover.text.slice(0, 14)}
          {selectionPopover.text.length > 14 ? "…" : ""}」
        </button>
      )}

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
            disabled={batches.length < 2}
            onClick={() => {
              const { batch, index } = contextMenu;
              setContextMenu(null);
              const peer = index > 0 ? batches[index - 1] : batches[index + 1];
              if (peer) {
                void handleMergePair(batch, peer);
              }
            }}
          >
            <Layers size={13} />
            {contextMenu.index === 0 ? "合并下一批（按时间正序）" : "合并到上一批（按时间正序）"}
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

      {/* Settings Drawer */}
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
              {/* 0. Appearance Theme (System / Light / Dark) */}
              <div className="settings-item">
                <div className="settings-row">
                  <div>
                    <div className="settings-label">外观主题</div>
                    <div className="settings-desc">
                      支持浅色、深色或跟随系统，并同步原生窗口标题栏外观。
                    </div>
                  </div>
                </div>
                <div
                  className="segmented"
                  role="group"
                  aria-label="外观主题"
                  style={{ alignSelf: "flex-start" }}
                >
                  {(
                    [
                      ["system", "跟随系统"],
                      ["light", "浅色"],
                      ["dark", "深色"],
                    ] as [ThemeMode, string][]
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`seg-btn ${themeMode === val ? "active" : ""}`}
                      onClick={() => void handleSetTheme(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* 1. auto_copy_markdown (moved here from topbar) */}
              <div className="settings-item">
                <label className="settings-row">
                  <div>
                    <div className="settings-label">转发后自动复制 Markdown</div>
                    <div className="settings-desc">
                      微信转发或调整筛选后，自动将最新上下文写入系统剪贴板。
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.auto_copy_markdown}
                    onChange={(e) =>
                      void updateSettings(
                        { auto_copy_markdown: e.target.checked },
                        e.target.checked
                          ? "已开启：转发后自动复制 Markdown"
                          : "已关闭：转发后不自动覆盖剪贴板"
                      )
                    }
                  />
                </label>
              </div>

              {/* 2. close_to_tray */}
              <div className="settings-item">
                <label className="settings-row">
                  <div>
                    <div className="settings-label">关闭窗口时隐藏到菜单栏常驻</div>
                    <div className="settings-desc">
                      保留轻量后台监听微信转发，开启自动脱敏也能秒级静默复制；关闭则点红叉直接退出。
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.close_to_tray}
                    onChange={(e) =>
                      void updateSettings(
                        { close_to_tray: e.target.checked },
                        e.target.checked
                          ? "已开启：关闭窗口时隐藏到菜单栏"
                          : "已关闭：关闭窗口即退出程序"
                      )
                    }
                  />
                </label>
              </div>

              {/* 3. auto_redact_on_import */}
              <div className="settings-item">
                <label className="settings-row">
                  <div>
                    <div className="settings-label">导入时默认自动脱敏</div>
                    <div className="settings-desc">
                      自动替换人名、手机号、邮箱、金额与机构；脱敏编号稳定锁定不漂移。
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

              {/* 4. popup_on_import */}
              <div className="settings-item">
                <label className="settings-row">
                  <div>
                    <div className="settings-label">导入时自动弹出工作台</div>
                    <div className="settings-desc">
                      微信转发新批次后自动唤起主窗口，便于核对脱敏结果或筛选消息。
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

              {/* 5. auto_ocr_images (non-blocking async) */}
              <div className="settings-item">
                <label className="settings-row">
                  <div>
                    <div className="settings-label">导入时后台自动离线 OCR</div>
                    <div className="settings-desc">
                      先在百毫秒内完成文字复制，再于后台异步离线识别图片并增量更新，随时可取消。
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

              {/* 6. History retention */}
              <div className="settings-item">
                <div className="settings-row">
                  <div>
                    <div className="settings-label">历史自动清理</div>
                    <div className="settings-desc">按天数自动清理过期的本地聊天批次。</div>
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

              {/* 7. custom_redact_terms */}
              <div className="settings-item">
                <div className="settings-label">自定义敏感词</div>
                <div className="settings-desc">
                  优先脱敏以下词条（也可在左栏正文中划词一键添加）。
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

              {/* 8. Transparent Agent Skill & CLI */}
              <div className="settings-item">
                <label className="settings-row">
                  <div>
                    <div className="settings-label">启动时自动同步 Agent Skill</div>
                    <div className="settings-desc">
                      仅更新官方引导模板；若检测到你手动修改过 Skill 内容将跳过覆盖。
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.auto_install_skill}
                    onChange={(e) =>
                      void updateSettings({ auto_install_skill: e.target.checked })
                    }
                  />
                </label>

                <div className="cli-status-box">
                  {skillStatus &&
                    skillStatus.files.map((f) => (
                      <div key={f.path} className="skill-file-row">
                        <span className="skill-file-path" title={f.path}>
                          {f.path.replace(/^\/Users\/[^/]+/, "~")}
                        </span>
                        <span
                          className={`badge ${
                            f.user_modified
                              ? "badge-amber"
                              : f.installed
                                ? "badge-green"
                                : ""
                          }`}
                        >
                          {f.user_modified
                            ? "手改已保护"
                            : f.installed
                              ? `v${f.version ?? skillStatus.current_version}`
                              : "未安装"}
                        </span>
                      </div>
                    ))}

                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleInstallSkill(false)}
                    >
                      <Sparkles size={12} />
                      立即同步 Skill
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      onClick={() => void handleUninstallSkill()}
                    >
                      <Trash2 size={12} />
                      移除官方 Skill
                    </button>
                  </div>
                </div>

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
                  </div>
                </div>
              </div>

              {/* 9. Software update (in-app download + signature check + auto install) */}
              <div className="settings-item">
                <div className="settings-label">软件更新（应用内自动安装）</div>
                <div
                  className={`update-card ${
                    updateStatus.kind === "ready_to_install" ||
                    updateStatus.kind === "installing"
                      ? "is-ready"
                      : updateStatus.kind === "error"
                        ? "is-error"
                        : ""
                  }`}
                >
                  <div className="settings-desc" style={{ color: "var(--text)" }}>
                    {updateStatus.kind === "checking" && "正在检查新版本…"}
                    {updateStatus.kind === "downloading" && (
                      <span className="nums">
                        正在应用内下载 v{updateStatus.version}
                        {downloadPercent !== null ? `（${downloadPercent}%）` : "…"} ·{" "}
                        {formatBytesMb(updateStatus.downloadedBytes)}
                        {updateStatus.totalBytes
                          ? ` / ${formatBytesMb(updateStatus.totalBytes)}`
                          : ""}
                      </span>
                    )}
                    {updateStatus.kind === "ready_to_install" &&
                      `新版本 v${updateStatus.version} 已下载并校验就绪（当前 v${pkgJson.version}）`}
                    {updateStatus.kind === "installing" &&
                      `正在自动安装 v${updateStatus.version} 并重启…`}
                    {updateStatus.kind === "up_to_date" &&
                      `当前已是最新版本 v${updateStatus.version}`}
                    {updateStatus.kind === "error" &&
                      `自动更新失败：${updateStatus.message}`}
                    {updateStatus.kind === "idle" &&
                      `当前版本 v${pkgJson.version} · 启动时会自动检查并在应用内静默下载新版本`}
                  </div>

                  {updateStatus.kind === "downloading" && (
                    <div className="update-progress-track">
                      <div
                        className="update-progress-fill"
                        style={{ width: `${downloadPercent ?? 15}%` }}
                      />
                    </div>
                  )}

                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {updateStatus.kind === "ready_to_install" ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={installingUpdate}
                          onClick={() => void handleInstallReadyUpdate()}
                        >
                          <ArrowUpCircle size={12} />
                          {installingUpdate
                            ? "正在安装重启…"
                            : `立即重启安装 v${updateStatus.version}`}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            void handleOpenExternal(
                              `${RELEASES_PAGE_URL}#v${updateStatus.version}`
                            )
                          }
                        >
                          发行说明 ↗
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={
                          updateStatus.kind === "checking" ||
                          updateStatus.kind === "downloading" ||
                          updateStatus.kind === "installing"
                        }
                        onClick={() => void handleCheckUpdate()}
                      >
                        <ArrowUpCircle size={12} />
                        {updateStatus.kind === "checking"
                          ? "检查中…"
                          : updateStatus.kind === "downloading"
                            ? "下载中…"
                            : updateStatus.kind === "error"
                              ? "重试自动更新"
                              : "检查更新"}
                      </button>
                    )}
                  </div>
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
