import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  Image as ImageIcon,
  Layers,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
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
  AttachmentItem,
  BatchSummary,
  ChatBatch,
  ChatMessage,
  CliInstallStatus,
  ClipboardRestoreResult,
  ImportOutcome,
  InboxImportError,
  MergeOutcome,
  OcrErrorPayload,
  OcrProgressPayload,
  OutputFormat,
  RedactionEntry,
  RelayFeedbackEffect,
  RestoreResult,
  ShareExtensionStatus,
  SkillInstallReport,
  SkillStatusReport,
  SkillUninstallReport,
  ThemeMode,
  UpdateStatus,
} from "./types";
import { FeedbackModal } from "./FeedbackModal";
import { PreviewPane, type PreviewMode } from "./components/PreviewPane";
import { RelayEffectOverlay } from "./components/RelayEffectOverlay";
import { invokeCmd, listenDragDrop, listenEvent } from "./tauriBridge";
import {
  formatBatchTime,
  isMacPlatform,
  isTauriRuntime,
  SHORTCUTS,
} from "./utils/platform";
import pkgJson from "../package.json";

function collapseHomePath(path: string | null | undefined): string {
  if (!path) return "";
  return path
    .replace(/^\/Users\/[^/]+(?=\/|$)/, "~")
    .replace(/^\/home\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, "~");
}

function isChatRecordPlaceholder(content: string): boolean {
  const t = content.trim();
  return t === "[聊天记录]" || t === "[合并转发]" || t === "[Chat History]";
}

function extractFileRefName(content: string): string | null {
  const t = content.trim();
  for (const prefix of ["[文件] ", "[图片] ", "[视频] ", "[语音] "]) {
    if (t.startsWith(prefix)) {
      const rest = t.slice(prefix.length).trim();
      return rest.length > 0 && !rest.includes("\n") ? rest : null;
    }
  }
  return null;
}

function getDescendantMessages(parentId: string, messages: ChatMessage[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  const queue = [parentId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const m of messages) {
      if (m.parent_id === cur) {
        result.push(m);
        queue.push(m.id);
      }
    }
  }
  return result;
}

interface ContextMenuState {
  batch: BatchSummary;
  index: number;
  x: number;
  y: number;
}

type ConfirmDialogState =
  | { kind: "delete-batch"; batch: BatchSummary }
  | { kind: "delete-multi"; ids: string[] }
  | { kind: "clear-all" }
  | null;

interface SelectionPopoverState {
  text: string;
  x: number;
  y: number;
}

interface PlaceholderPopoverState {
  entry: RedactionEntry;
  x: number;
  y: number;
}

interface ToastItem {
  id: number;
  message: string;
  kind: "ok" | "warn" | "err";
  actionLabel?: string;
  onAction?: () => void;
}

const RELAY_EFFECT_OPTIONS: {
  id: RelayFeedbackEffect;
  icon: string;
  label: string;
  badge?: string;
  desc: string;
}[] = [
  {
    id: "quantum_portal",
    icon: "🌀",
    label: "量子传送门",
    badge: "默认",
    desc: "卡片吸入漩涡压缩成晶体",
  },
  {
    id: "dynamic_island",
    icon: "🏝️",
    label: "顶部灵动岛胶囊",
    desc: "顶部展开，悬停暂停 + 打开工作台",
  },
  {
    id: "paper_plane",
    icon: "✈️",
    label: "纸飞机接力发射",
    desc: "弧线飞向菜单栏 + 光轨拖尾 + 弹跳",
  },
  {
    id: "none",
    icon: "🫧",
    label: "关闭特效",
    desc: "仅使用极简原版提示弹窗",
  },
];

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

function renderRestoredHighlights(
  restoredText: string,
  entries: RedactionEntry[]
) {
  if (!restoredText) return null;
  const originals = entries
    .filter((e) => !e.excluded && e.original.trim().length > 0)
    .map((e) => e.original)
    .sort((a, b) => b.length - a.length);
  if (originals.length === 0) return restoredText;
  const escaped = originals.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const regex = new RegExp(`(${escaped.join("|")})`, "g");
  const set = new Set(originals);
  return restoredText.split(regex).map((part, idx) =>
    set.has(part) ? (
      <span key={`${idx}-${part}`} className="restored-word">
        {part}
      </span>
    ) : (
      part
    )
  );
}

const RELEASES_PAGE_URL = "https://relay.wumingai.xyz/releases/";
const NARROW_BREAKPOINT = 900;

export default function App() {
  const [batches, setBatches] = useState<BatchSummary[]>([]);
  const [totalBatchCount, setTotalBatchCount] = useState<number>(0);
  const [batchLimit, setBatchLimit] = useState<number>(30);
  const [activeBatch, setActiveBatch] = useState<ChatBatch | null>(null);
  const [format, setFormat] = useState<OutputFormat>("markdown");
  const [rendered, setRendered] = useState("");
  const [tokens, setTokens] = useState(0);

  // Default to "preview" per user preference
  const [previewMode, setPreviewMode] = useState<PreviewMode>("preview");

  // Layout states: collapsible sidebar, draggable split, narrow tab mode
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [leftPanePct, setLeftPanePct] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("wr-left-pane-pct"));
      if (saved >= 28 && saved <= 72) return saved;
    } catch {
      // ignore
    }
    return 50;
  });
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const [isNarrow, setIsNarrow] = useState<boolean>(
    () => typeof window !== "undefined" && window.innerWidth <= NARROW_BREAKPOINT
  );
  const [narrowPane, setNarrowPane] = useState<"left" | "right">("left");

  // Sidebar search & multi-select mode
  const [batchSearch, setBatchSearch] = useState("");
  const [multiMode, setMultiMode] = useState(false);
  const [multiSelectedIds, setMultiSelectedIds] = useState<string[]>([]);

  // Inline title rename
  const [inlineRenaming, setInlineRenaming] = useState(false);
  const [inlineRenameValue, setInlineRenameValue] = useState("");
  const inlineRenameRef = useRef<HTMLInputElement | null>(null);

  // Restore states (auto-reset on batch switch)
  const [manualRestoreOpen, setManualRestoreOpen] = useState(false);
  const [restoreInput, setRestoreInput] = useState("");
  const [restoreOutput, setRestoreOutput] = useState("");
  const [restoreRemaining, setRestoreRemaining] = useState<string[]>([]);
  const [restoreCopiedFlag, setRestoreCopiedFlag] = useState(false);
  const [clipRestoreBanner, setClipRestoreBanner] =
    useState<ClipboardRestoreResult | null>(null);

  // Left pane filters, Shift range select, speaker overflow dropdown
  const [speakerFilter, setSpeakerFilter] = useState<string>("all");
  const [moreSpeakersOpen, setMoreSpeakersOpen] = useState(false);
  const [msgSearch, setMsgSearch] = useState("");
  const [showNoise, setShowNoise] = useState(false);
  const lastCheckedIdxRef = useRef<number | null>(null);

  // Popovers (selection quick-redact & placeholder white-box inspection)
  const [selectionPopover, setSelectionPopover] =
    useState<SelectionPopoverState | null>(null);
  const [placeholderPopover, setPlaceholderPopover] =
    useState<PlaceholderPopoverState | null>(null);

  // Attachment previews cache & lightbox
  const [thumbCache, setThumbCache] = useState<Record<string, string>>({});
  const [lightboxAtt, setLightboxAtt] = useState<AttachmentItem | null>(null);

  // Continuous forward merge suggestion
  const [dismissedMergePair, setDismissedMergePair] = useState<string | null>(null);

  // Settings, CLI & Skill status
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cliStatus, setCliStatus] = useState<CliInstallStatus | null>(null);
  const [skillStatus, setSkillStatus] = useState<SkillStatusReport | null>(null);
  const [shareExtStatus, setShareExtStatus] = useState<ShareExtensionStatus | null>(null);
  const [enablingShareExt, setEnablingShareExt] = useState(false);
  const [shareExtBannerDismissed, setShareExtBannerDismissed] = useState(false);
  const [installingCli, setInstallingCli] = useState(false);
  const [cliError, setCliError] = useState<string | null>(null);
  const [copiedCliKey, setCopiedCliKey] = useState<string | null>(null);
  const [cliCardHighlighted, setCliCardHighlighted] = useState(false);
  const cliCardRef = useRef<HTMLDivElement | null>(null);
  const copiedCliTimerRef = useRef<number | null>(null);
  const [newTermInput, setNewTermInput] = useState("");
  const [quickTermInput, setQuickTermInput] = useState("");

  // OCR progress
  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrProgress, setOcrProgress] = useState<OcrProgressPayload | null>(null);

  // Theme & updater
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

  // UI flags, modals & toasts
  const [copiedFlag, setCopiedFlag] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [inboxErrors, setInboxErrors] = useState<InboxImportError[]>([]);
  const [redactionExpanded, setRedactionExpanded] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState>(null);
  const [renameTarget, setRenameTarget] = useState<{ id: string; title: string } | null>(
    null
  );
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeqRef = useRef(0);

  const formatRef = useRef(format);
  formatRef.current = format;
  const activeBatchRef = useRef(activeBatch);
  activeBatchRef.current = activeBatch;
  const batchLimitRef = useRef(batchLimit);
  batchLimitRef.current = batchLimit;

  const pushToast = useCallback(
    (
      message: string,
      kind: ToastItem["kind"] = "ok",
      action?: { label: string; onClick: () => void }
    ) => {
      const id = ++toastSeqRef.current;
      const item: ToastItem = {
        id,
        message,
        kind,
        actionLabel: action?.label,
        onAction: action?.onClick,
      };
      setToasts((prev) => [...prev.slice(-2), item]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, action ? 4500 : 2800);
    },
    []
  );

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const loadBatch = useCallback(async (batchId: string, fmt: OutputFormat) => {
    const batch = await invokeCmd<ChatBatch>("get_batch", { batchId });
    const [out, est] = await invokeCmd<[string, number]>("render_output", {
      batchId,
      format: fmt,
    });
    setActiveBatch(batch);
    setRendered(out);
    setTokens(est);
    // Fix #2: Always clear restore states & popovers when switching batch
    setClipRestoreBanner(null);
    setRestoreInput("");
    setRestoreOutput("");
    setRestoreRemaining([]);
    setSpeakerFilter("all");
    setMoreSpeakersOpen(false);
    setMsgSearch("");
    setShowNoise(false);
    setSelectionPopover(null);
    setPlaceholderPopover(null);
    setInlineRenaming(false);
    lastCheckedIdxRef.current = null;
  }, []);

  const refreshList = useCallback(
    async (selectId?: string, overrideLimit?: number) => {
      const lim = overrideLimit ?? batchLimitRef.current;
      const [list, total] = await Promise.all([
        invokeCmd<BatchSummary[]>("list_batches", { limit: lim }),
        invokeCmd<number>("count_batches").catch(() => 0),
      ]);
      setBatches(list);
      setTotalBatchCount(Math.max(total, list.length));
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
      const [cli, skill, shareExt] = await Promise.all([
        invokeCmd<CliInstallStatus>("check_cli_status"),
        invokeCmd<SkillStatusReport>("check_skill_status"),
        isMacPlatform
          ? invokeCmd<ShareExtensionStatus>("check_share_extension_status").catch(() => null)
          : Promise.resolve(null),
      ]);
      setCliStatus(cli);
      setSkillStatus(skill);
      if (shareExt) {
        setShareExtStatus(shareExt);
      }
    } catch {
      // ignore
    }
  }, []);

  const syncOutcome = useCallback(
    async (
      outcome: ImportOutcome,
      toastMessage?: string,
      toastKind: ToastItem["kind"] = "ok"
    ) => {
      setActiveBatch(outcome.batch);
      if (formatRef.current === (settings?.default_format ?? "markdown")) {
        setRendered(outcome.rendered_output);
        setTokens(outcome.estimated_tokens);
      } else {
        const [out, est] = await invokeCmd<[string, number]>("render_output", {
          batchId: outcome.batch.id,
          format: formatRef.current,
        });
        setRendered(out);
        setTokens(est);
      }
      if (toastMessage) {
        pushToast(toastMessage, toastKind);
      }
    },
    [pushToast, settings?.default_format]
  );

  // Track narrow window resize & auto-collapse sidebar on narrow screens for maximum breathing room
  useEffect(() => {
    const onResize = () => {
      const narrow = window.innerWidth <= NARROW_BREAKPOINT;
      setIsNarrow((prev) => {
        if (!prev && narrow) setSidebarCollapsed(true);
        if (prev && !narrow) setSidebarCollapsed(false);
        return narrow;
      });
    };
    if (window.innerWidth <= NARROW_BREAKPOINT) {
      setSidebarCollapsed(true);
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Draggable split pane mouse handlers
  useEffect(() => {
    if (!isDraggingSplit) return;
    const onMove = (e: MouseEvent) => {
      const el = workspaceRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = Math.min(72, Math.max(28, ((e.clientX - rect.left) / rect.width) * 100));
      setLeftPanePct(pct);
    };
    const onUp = () => {
      setIsDraggingSplit(false);
      try {
        localStorage.setItem("wr-left-pane-pct", String(Math.round(leftPanePct)));
      } catch {
        // ignore
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [isDraggingSplit, leftPanePct]);

  // Load image attachment thumbnails asynchronously for active batch
  useEffect(() => {
    if (!activeBatch) return;
    const imgAtts = activeBatch.attachments.filter((a) => a.kind === "image");
    for (const att of imgAtts) {
      if (thumbCache[att.path]) continue;
      void invokeCmd<string>("read_attachment_preview", { path: att.path })
        .then((dataUrl) => {
          if (dataUrl) {
            setThumbCache((prev) =>
              prev[att.path] ? prev : { ...prev, [att.path]: dataUrl }
            );
          }
        })
        .catch(() => {
          // ignore unreadable thumbnails
        });
    }
  }, [activeBatch, thumbCache]);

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
        await invokeCmd("set_window_theme", { theme: next });
        setSettings((prev) => (prev ? { ...prev, theme: next } : prev));
        const label =
          next === "system"
            ? `跟随系统（当前${resolved === "dark" ? "深色" : "浅色"}）`
            : next === "dark"
              ? "深色模式"
              : "浅色模式";
        pushToast(`外观主题已切换为：${label}`);
      } catch (e) {
        pushToast(`切换主题失败：${String(e)}`, "err");
      }
    },
    [pushToast]
  );

  const handleToggleLightDark = useCallback(() => {
    const next: ThemeMode = resolvedTheme === "dark" ? "light" : "dark";
    void handleSetTheme(next);
  }, [handleSetTheme, resolvedTheme]);

  // Initial load & Tauri event listeners
  useEffect(() => {
    void invokeCmd<AppSettings>("get_settings")
      .then((s) => {
        if (!s) return;
        setSettings(s);
        setFormat(s.default_format);
        if (s.theme) {
          setThemeMode(s.theme);
          setResolvedTheme(applyDomTheme(s.theme));
        }
      })
      .catch(() => {});
    void refreshList();
    void refreshCliAndSkillStatus();
    void invokeCmd<UpdateStatus>("get_update_status")
      .then((st) => {
        if (!st) return;
        setUpdateStatus(st);
        if (st.kind === "ready_to_install" || st.kind === "downloading") {
          setUpdateBannerDismissed(false);
        }
      })
      .catch(() => {});

    const unlistenImport = listenEvent<ImportOutcome>("inbox-imported", (event) => {
      const outcome = event.payload;
      setActiveBatch(outcome.batch);
      setRendered(outcome.rendered_output);
      setTokens(outcome.estimated_tokens);
      pushToast(outcome.summary_line, "ok");
      void refreshList(outcome.batch.id);
    });

    const unlistenInboxErr = listenEvent<InboxImportError>("inbox-import-error", (event) => {
      setInboxErrors((prev) => [event.payload, ...prev].slice(0, 5));
      pushToast(`导入失败：${event.payload.file_name}`, "err");
    });

    const unlistenUpdateStatus = listenEvent<UpdateStatus>("app-update-status", (event) => {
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

    const unlistenOcrProgress = listenEvent<OcrProgressPayload>("ocr-progress", (event) => {
      setOcrRunning(true);
      setOcrProgress(event.payload);
    });

    const unlistenOcrFinished = listenEvent<ImportOutcome>("ocr-finished", (event) => {
      setOcrRunning(false);
      setOcrProgress(null);
      const outcome = event.payload;
      if (activeBatchRef.current?.id === outcome.batch.id) {
        void syncOutcome(outcome, `离线 OCR 完成 · ${outcome.summary_line}`);
      } else {
        pushToast(`后台离线 OCR 完成 · ${outcome.summary_line}`);
      }
      void refreshList();
    });

    const unlistenOcrError = listenEvent<OcrErrorPayload>("ocr-error", (event) => {
      setOcrRunning(false);
      setOcrProgress(null);
      pushToast(`OCR 提示：${event.payload.error}`, "warn");
      if (activeBatchRef.current?.id === event.payload.batch_id) {
        void loadBatch(event.payload.batch_id, formatRef.current);
      }
    });

    const unlistenSettings = listenEvent<AppSettings>("settings-updated", (event) => {
      setSettings(event.payload);
    });

    const unlistenShareExt = listenEvent<ShareExtensionStatus>(
      "share-extension-status",
      (event) => {
        setShareExtStatus(event.payload);
      }
    );

    const unlistenClipRestored = listenEvent<ClipboardRestoreResult>(
      "clipboard-restored",
      (event) => {
        const res = event.payload;
        setClipRestoreBanner(res);
        pushToast(
          res.replaced_count > 0
            ? `托盘一键还原完成：替换 ${res.replaced_count} 处并写回剪贴板（匹配「${res.batch_title}」）`
            : "剪贴板中未检测到可还原的脱敏占位符",
          res.replaced_count > 0 ? "ok" : "warn"
        );
      }
    );

    const unlistenDragDrop = listenDragDrop((event) => {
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
              const outcome = await invokeCmd<ImportOutcome>("import_paths", { paths });
              setActiveBatch(outcome.batch);
              setRendered(outcome.rendered_output);
              setTokens(outcome.estimated_tokens);
              pushToast(`已拖入导入 · ${outcome.summary_line}`);
              await refreshList(outcome.batch.id);
            } catch (e) {
              pushToast(`拖入导入失败：${String(e)}`, "err");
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
      void unlistenShareExt.then((fn) => fn());
      void unlistenClipRestored.then((fn) => fn());
      void unlistenDragDrop.then((fn) => fn());
    };
  }, [loadBatch, pushToast, refreshCliAndSkillStatus, refreshList, syncOutcome]);

  // Global click-outside & selectionchange dismissal for popovers/menus
  useEffect(() => {
    const onGlobalClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (contextMenu) setContextMenu(null);
      if (
        moreSpeakersOpen &&
        !target?.closest(".dropdown-anchor")
      ) {
        setMoreSpeakersOpen(false);
      }
      if (
        placeholderPopover &&
        !target?.closest(".placeholder-popover") &&
        !target?.closest(".placeholder-mark")
      ) {
        setPlaceholderPopover(null);
      }
      if (
        selectionPopover &&
        !target?.closest(".selection-popover")
      ) {
        const sel = window.getSelection()?.toString().trim() ?? "";
        if (!sel) setSelectionPopover(null);
      }
    };
    const onSelectionChange = () => {
      const sel = window.getSelection()?.toString().trim() ?? "";
      if (!sel) setSelectionPopover(null);
    };
    window.addEventListener("click", onGlobalClick);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      window.removeEventListener("click", onGlobalClick);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [contextMenu, moreSpeakersOpen, placeholderPopover, selectionPopover]);

  useEffect(() => {
    if (renameTarget) {
      setTimeout(() => renameInputRef.current?.select(), 40);
    }
  }, [renameTarget]);

  useEffect(() => {
    if (inlineRenaming) {
      setTimeout(() => {
        inlineRenameRef.current?.focus();
        inlineRenameRef.current?.select();
      }, 20);
    }
  }, [inlineRenaming]);

  const handleToggleRedact = useCallback(async () => {
    const current = activeBatchRef.current;
    if (!current) return;
    const nextRedacted = !current.redacted;
    const outcome = await invokeCmd<ImportOutcome>("set_redacted", {
      batchId: current.id,
      redacted: nextRedacted,
    });
    await syncOutcome(
      outcome,
      nextRedacted ? "已开启脱敏并同步剪贴板" : "已切回原文模式",
      nextRedacted ? "ok" : "warn"
    );
    await refreshList(outcome.batch.id);
  }, [refreshList, syncOutcome]);

  const handleCopy = useCallback(async () => {
    const current = activeBatchRef.current;
    if (!current) return;
    const text = await invokeCmd<string>("copy_rendered", {
      batchId: current.id,
      format: formatRef.current,
    });
    setRendered(text);
    setCopiedFlag(true);
    pushToast(`已复制 ${formatRef.current.toUpperCase()} 到剪贴板，可直接粘贴给 AI`);
    setTimeout(() => setCopiedFlag(false), 1400);
  }, [pushToast]);

  const handleRestoreClipboard = useCallback(async () => {
    try {
      const result = await invokeCmd<ClipboardRestoreResult>("restore_clipboard", {
        batchId: activeBatchRef.current?.id ?? null,
      });
      setClipRestoreBanner(result);
      if (result.replaced_count > 0) {
        setRestoreCopiedFlag(true);
        pushToast(
          result.remaining_placeholders.length > 0
            ? `已还原剪贴板 ${result.replaced_count} 处（仍有 ${result.remaining_placeholders.length} 个未识别占位符）`
            : `已一键还原剪贴板 ${result.replaced_count} 处（0 处遗漏，可直接回微信 ${SHORTCUTS.paste}）`,
          result.remaining_placeholders.length > 0 ? "warn" : "ok"
        );
        setTimeout(() => setRestoreCopiedFlag(false), 1500);
      } else {
        pushToast("剪贴板中未找到可还原的脱敏占位符", "warn");
      }
    } catch (e) {
      pushToast(`一键还原剪贴板失败：${String(e)}`, "err");
    }
  }, [pushToast]);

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
        if (lightboxAtt) {
          setLightboxAtt(null);
          return;
        }
        if (placeholderPopover) {
          setPlaceholderPopover(null);
          return;
        }
        if (selectionPopover) {
          setSelectionPopover(null);
          return;
        }
        if (moreSpeakersOpen) {
          setMoreSpeakersOpen(false);
          return;
        }
        if (contextMenu) {
          setContextMenu(null);
          return;
        }
        if (inlineRenaming) {
          setInlineRenaming(false);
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
        settingsOpen ||
        feedbackOpen ||
        Boolean(confirmDialog) ||
        Boolean(renameTarget) ||
        Boolean(lightboxAtt);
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

      if (e.key === ",") {
        e.preventDefault();
        if (!settingsOpen) void refreshCliAndSkillStatus();
        setSettingsOpen((v) => !v);
        return;
      }

      if (hasModal) return;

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

      if (e.shiftKey && e.key.toLowerCase() === "r") {
        if (activeBatchRef.current) {
          e.preventDefault();
          void handleToggleRedact();
        }
        return;
      }

      if (e.shiftKey && e.key.toLowerCase() === "v" && !isEditableElement(e.target)) {
        e.preventDefault();
        void handleRestoreClipboard();
        return;
      }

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
    inlineRenaming,
    lightboxAtt,
    loadBatch,
    moreSpeakersOpen,
    placeholderPopover,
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

  const filteredBatches = useMemo(() => {
    const q = batchSearch.trim().toLowerCase();
    if (!q) return batches;
    return batches.filter((b) => b.title.toLowerCase().includes(q));
  }, [batchSearch, batches]);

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
    const q = msgSearch.trim().toLowerCase();
    return activeBatch.messages.filter((m) => {
      if (!showNoise && m.is_noise) return false;
      if (speakerFilter !== "all" && m.speaker?.trim() !== speakerFilter) return false;
      if (q) {
        const hay = `${m.speaker ?? ""} ${m.content}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activeBatch, msgSearch, showNoise, speakerFilter]);

  const selectedImageCount = useMemo(
    () =>
      activeBatch?.attachments.filter((a) => a.selected && a.kind === "image").length ?? 0,
    [activeBatch]
  );

  const missingAttachmentSet = useMemo(
    () => new Set(activeBatch?.missing_attachments ?? []),
    [activeBatch]
  );

  // Message single / Shift-range selection (#8) with parent-child nested record cascading
  const handleMessageClickToggle = async (
    idx: number,
    msgId: string,
    nextSelected: boolean,
    shiftKey: boolean
  ) => {
    if (!activeBatch) return;
    if (shiftKey && lastCheckedIdxRef.current !== null) {
      const start = Math.min(lastCheckedIdxRef.current, idx);
      const end = Math.max(lastCheckedIdxRef.current, idx);
      const updates: [string, boolean][] = visibleMessages
        .slice(start, end + 1)
        .map((m) => [m.id, nextSelected]);
      lastCheckedIdxRef.current = idx;
      const outcome = await invokeCmd<ImportOutcome>("set_messages_selected_bulk", {
        batchId: activeBatch.id,
        updates,
      });
      await syncOutcome(
        outcome,
        `已连续${nextSelected ? "勾选" : "取消"} ${updates.length} 条消息`
      );
      return;
    }

    lastCheckedIdxRef.current = idx;
    const allMsgs = activeBatch.messages;
    const target = allMsgs.find((m) => m.id === msgId);
    if (!target) return;

    const descendants = isChatRecordPlaceholder(target.content)
      ? getDescendantMessages(target.id, allMsgs)
      : [];

    if (descendants.length > 0 || target.parent_id) {
      const nextMap = new Map<string, boolean>(allMsgs.map((m) => [m.id, m.selected]));

      let cascadeToast: string | undefined;
      if (descendants.length > 0) {
        const allDescSelected = descendants.every((d) => d.selected);
        const desired = !allDescSelected;
        nextMap.set(target.id, desired);
        for (const d of descendants) {
          nextMap.set(d.id, desired);
        }
        cascadeToast = desired
          ? `已联动勾选嵌套记录及 ${descendants.length} 条子消息`
          : `已联动取消嵌套记录及 ${descendants.length} 条子消息`;
      } else {
        nextMap.set(target.id, nextSelected);
      }

      // Sync ancestor [聊天记录] parents bottom-up
      const parents = allMsgs
        .filter((m) => isChatRecordPlaceholder(m.content))
        .reverse();
      for (const p of parents) {
        const pDesc = getDescendantMessages(p.id, allMsgs);
        if (pDesc.length === 0) continue;
        const checkedCount = pDesc.filter((d) => nextMap.get(d.id)).length;
        nextMap.set(p.id, checkedCount > 0);
      }

      const updates: [string, boolean][] = [];
      for (const m of allMsgs) {
        const nextVal = nextMap.get(m.id) ?? m.selected;
        if (nextVal !== m.selected) {
          updates.push([m.id, nextVal]);
        }
      }
      if (updates.length > 0) {
        const outcome = await invokeCmd<ImportOutcome>("set_messages_selected_bulk", {
          batchId: activeBatch.id,
          updates,
        });
        await syncOutcome(outcome, cascadeToast);
      }
      return;
    }

    const outcome = await invokeCmd<ImportOutcome>("set_message_selected", {
      batchId: activeBatch.id,
      messageId: msgId,
      selected: nextSelected,
    });
    await syncOutcome(outcome);
  };

  const handleBulkToggleVisible = async () => {
    if (!activeBatch || visibleMessages.length === 0) return;
    const allSelected = visibleMessages.every((m) => m.selected);
    const updates: [string, boolean][] = visibleMessages.map((m) => [m.id, !allSelected]);
    const outcome = await invokeCmd<ImportOutcome>("set_messages_selected_bulk", {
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

  const handleInvertVisibleMessages = async () => {
    if (!activeBatch || visibleMessages.length === 0) return;
    const updates: [string, boolean][] = visibleMessages.map((m) => [m.id, !m.selected]);
    const outcome = await invokeCmd<ImportOutcome>("set_messages_selected_bulk", {
      batchId: activeBatch.id,
      updates,
    });
    await syncOutcome(outcome, `已反选当前视图 ${updates.length} 条消息`);
  };

  const handleToggleAttachment = async (attachmentId: string, selected: boolean) => {
    if (!activeBatch) return;
    try {
      const outcome = await invokeCmd<ImportOutcome>("set_attachment_selected", {
        batchId: activeBatch.id,
        attachmentId,
        selected,
      });
      await syncOutcome(
        outcome,
        selected ? "已将附件纳入 AI 上下文" : "已排除该附件（不会发给 AI）"
      );
      if (lightboxAtt?.id === attachmentId) {
        const updated = outcome.batch.attachments.find((a) => a.id === attachmentId) ?? null;
        setLightboxAtt(updated);
      }
      await refreshList(outcome.batch.id);
    } catch (e) {
      pushToast(`更新附件状态失败：${String(e)}`, "err");
    }
  };

  const handleToggleAllAttachments = async () => {
    if (!activeBatch || activeBatch.attachments.length === 0) return;
    const anySelected = activeBatch.attachments.some((a) => a.selected);
    const nextSelected = !anySelected;
    try {
      const outcome = await invokeCmd<ImportOutcome>("set_attachments_selected_bulk", {
        batchId: activeBatch.id,
        selected: nextSelected,
      });
      await syncOutcome(
        outcome,
        nextSelected ? "已纳入全部附件" : "已排除全部附件（不发给 AI）"
      );
      await refreshList(outcome.batch.id);
    } catch (e) {
      pushToast(`批量更新附件失败：${String(e)}`, "err");
    }
  };

  const handleRevealAttachment = async (path: string) => {
    try {
      await invokeCmd("reveal_in_finder", { path });
    } catch (e) {
      pushToast(`定位附件失败：${String(e)}`, "err");
    }
  };

  // Selection quick-redact for BOTH Left & Right panes (#4)
  const handleTextSelectionMouseUp = () => {
    const sel = window.getSelection();
    const text = sel?.toString().trim() ?? "";
    if (
      !text ||
      text.length > 40 ||
      text.includes("\n") ||
      /^\[.+\]$/.test(text) ||
      !sel ||
      sel.rangeCount === 0
    ) {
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
      x: Math.min(Math.max(rect.left + rect.width / 2, 90), window.innerWidth - 90),
      y: Math.max(rect.top - 8, 48),
    });
  };

  const handleQuickAddTermValue = async (rawTerm: string) => {
    const term = rawTerm.trim();
    if (!term) return;
    try {
      const outcome = await invokeCmd<ImportOutcome | null>("add_custom_redact_term", {
        batchId: activeBatch?.id ?? null,
        term,
      });
      setQuickTermInput("");
      setSelectionPopover(null);
      window.getSelection()?.removeAllRanges();
      const updatedSettings = await invokeCmd<AppSettings>("get_settings");
      setSettings(updatedSettings);
      if (outcome) {
        await syncOutcome(outcome, `已将「${term}」加入脱敏（原占位符编号已锁定）`);
        await refreshList(outcome.batch.id);
      }
    } catch (e) {
      pushToast(`添加敏感词失败：${String(e)}`, "err");
    }
  };

  const handleToggleRedactionEntry = async (
    placeholder: string,
    excluded: boolean,
    withUndoToast = false
  ) => {
    if (!activeBatch) return;
    const targetBatchId = activeBatch.id;
    const entry = activeBatch.redaction_map.find((e) => e.placeholder === placeholder);
    try {
      const outcome = await invokeCmd<ImportOutcome>("toggle_redaction_entry", {
        batchId: targetBatchId,
        placeholder,
        excluded,
      });
      await syncOutcome(outcome);
      if (withUndoToast) {
        pushToast(
          excluded
            ? `已排除「${entry?.original ?? placeholder}」脱敏，剪贴板已同步`
            : `已恢复「${entry?.original ?? placeholder}」脱敏`,
          "ok",
          {
            label: "撤销",
            onClick: () => {
              void handleToggleRedactionEntry(placeholder, !excluded, false);
            },
          }
        );
      }
    } catch (e) {
      pushToast(`更新脱敏条目失败：${String(e)}`, "err");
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
    pushToast("正在后台运行系统离线 OCR（可随时取消）…");
    try {
      const outcome = await invokeCmd<ImportOutcome>("run_ocr", {
        batchId: activeBatch.id,
        force: false,
      });
      await syncOutcome(outcome, `离线 OCR 完成 · ${outcome.summary_line}`);
    } catch (e) {
      pushToast(`OCR 提示：${String(e)}`, "warn");
      await loadBatch(activeBatch.id, formatRef.current);
    } finally {
      setOcrRunning(false);
      setOcrProgress(null);
    }
  };

  const handleCancelOcr = async () => {
    try {
      await invokeCmd("cancel_ocr");
      pushToast("正在取消离线 OCR（已识别图片结果将保留）…", "warn");
    } catch {
      // ignore
    }
  };

  const handleImportClipboard = async () => {
    try {
      const outcome = await invokeCmd<ImportOutcome>("import_from_clipboard");
      await syncOutcome(outcome, `剪贴板导入成功 · ${outcome.summary_line}`);
      await refreshList(outcome.batch.id);
    } catch (e) {
      pushToast(`剪贴板导入失败：${String(e)}`, "err");
    }
  };

  const handlePickImportFiles = async () => {
    try {
      const paths = await invokeCmd<string[]>("pick_import_files");
      if (!paths || paths.length === 0) return;
      const outcome = await invokeCmd<ImportOutcome>("import_paths", { paths });
      await syncOutcome(outcome, `已导入 ${paths.length} 个文件 · ${outcome.summary_line}`);
      await refreshList(outcome.batch.id);
    } catch (e) {
      pushToast(`导入文件失败：${String(e)}`, "err");
    }
  };

  const focusCliSettingsCard = useCallback(() => {
    setSettingsOpen(true);
    setCliCardHighlighted(true);
    window.setTimeout(() => {
      cliCardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 60);
    window.setTimeout(() => {
      setCliCardHighlighted(false);
    }, 1800);
  }, []);

  const copyCliSnippet = useCallback(
    async (text: string, key: string, toastMessage: string) => {
      try {
        await invokeCmd("copy_text", { text });
      } catch {
        navigator.clipboard?.writeText(text).catch(() => {});
      }
      setCopiedCliKey(key);
      if (copiedCliTimerRef.current !== null) {
        window.clearTimeout(copiedCliTimerRef.current);
      }
      copiedCliTimerRef.current = window.setTimeout(() => {
        setCopiedCliKey((cur) => (cur === key ? null : cur));
      }, 1800);
      pushToast(toastMessage);
    },
    [pushToast]
  );

  const handleCopyCliCommand = async () => {
    if (cliStatus && !cliStatus.in_path) {
      void refreshCliAndSkillStatus();
      focusCliSettingsCard();
      pushToast("CLI 尚未加入 PATH，已在设置中为你定位配置入口", "warn");
      return;
    }
    await copyCliSnippet(
      "wechat-relay latest",
      "latest",
      "已复制 CLI 命令：wechat-relay latest"
    );
  };

  const handleInstallSkill = async (force = false) => {
    try {
      const report = await invokeCmd<SkillInstallReport>("install_skill", { force });
      await refreshCliAndSkillStatus();
      if (report.skipped_user_modified.length > 0 && report.installed_paths.length === 0) {
        pushToast("检测到你手动修改过 Skill 文件，已保留原内容未覆盖", "warn");
      } else {
        pushToast(
          `Agent Skill v${report.version} 已同步${
            report.skipped_user_modified.length > 0
              ? `（已保护 ${report.skipped_user_modified.length} 个手改文件）`
              : ""
          }`
        );
      }
    } catch (e) {
      pushToast(`同步 Skill 失败：${String(e)}`, "err");
    }
  };

  const handleUninstallSkill = async () => {
    try {
      const report = await invokeCmd<SkillUninstallReport>("uninstall_skill", {
        force: false,
      });
      await refreshCliAndSkillStatus();
      pushToast(
        report.removed_paths.length > 0
          ? `已移除 ${report.removed_paths.length} 个官方 Skill 文件${
              report.preserved_user_modified.length > 0
                ? `（已保留 ${report.preserved_user_modified.length} 个手改文件）`
                : ""
            }`
          : "未找到可移除的官方 Skill 文件（手改文件已受保护）",
        report.removed_paths.length > 0 ? "ok" : "warn"
      );
    } catch (e) {
      pushToast(`移除 Skill 失败：${String(e)}`, "err");
    }
  };

  const handleEnableShareExtension = async () => {
    if (enablingShareExt) return;
    setEnablingShareExt(true);
    try {
      const status = await invokeCmd<ShareExtensionStatus>("enable_share_extension");
      setShareExtStatus(status);
      if (status.enabled) {
        setShareExtBannerDismissed(true);
        pushToast("macOS 共享扩展已启用，现在可在微信「其他应用 → 选择电脑中的应用」选择 WeChatRelay", "ok");
      } else {
        pushToast(
          status.detail ?? "未能自动启用共享扩展，请在系统设置「登录项与扩展 → 共享」中手动勾选 WeChatRelay",
          "warn"
        );
      }
    } catch (e) {
      pushToast(`启用共享扩展失败：${String(e)}`, "err");
    } finally {
      setEnablingShareExt(false);
    }
  };

  const handleOpenShareExtensionSettings = async () => {
    try {
      await invokeCmd("open_share_extension_settings");
    } catch (e) {
      pushToast(`打开系统设置失败：${String(e)}`, "err");
    }
  };

  const handleInstallCli = async () => {
    if (installingCli) return;
    setInstallingCli(true);
    setCliError(null);
    try {
      const status = await invokeCmd<CliInstallStatus>("install_cli_to_path");
      setCliStatus(status);
      if (status.state === "configured_pending_shell") {
        const rcHint = status.rc_file_path
          ? `已写入 ${collapseHomePath(status.rc_file_path)}`
          : "已写入用户 PATH";
        pushToast(`CLI 已就绪，${rcHint}（新开终端生效）`, "ok");
      } else if (status.in_path) {
        pushToast(
          `wechat-relay CLI 已就绪（${collapseHomePath(status.resolved_path)}）`,
          "ok"
        );
      } else if (status.error_message) {
        pushToast("CLI 已安装，自动写入 PATH 受限，请按卡片指引手动配置", "warn");
      } else {
        pushToast(
          `已安装至 ${collapseHomePath(status.installed_path ?? "~/.local/bin/wechat-relay")}，请按指引加入 PATH`,
          "warn"
        );
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setCliError(msg);
      pushToast(`安装 CLI 失败：${msg}`, "err");
    } finally {
      setInstallingCli(false);
    }
  };

  const handleRecheckCli = async () => {
    setCliError(null);
    await refreshCliAndSkillStatus();
    pushToast("已重新检测 CLI PATH 状态");
  };

  const handleCheckUpdate = async () => {
    setUpdateBannerDismissed(false);
    pushToast("正在检查新版本…");
    try {
      const st = await invokeCmd<UpdateStatus>("check_app_update", {
        autoDownload: true,
      });
      setUpdateStatus(st);
      if (st.kind === "ready_to_install") {
        pushToast(`新版本 v${st.version} 已下载并校验就绪，点击「立即重启安装」即可升级`);
      } else if (st.kind === "up_to_date") {
        pushToast(`当前已是最新版本 v${st.version}`);
      } else if (st.kind === "error") {
        pushToast(`检查更新失败：${st.message}`, "err");
      }
    } catch (e) {
      const msg = String(e);
      setUpdateStatus({ kind: "error", message: msg });
      pushToast(`检查更新失败：${msg}`, "err");
    }
  };

  const handleInstallReadyUpdate = async () => {
    if (installingUpdate) return;
    setInstallingUpdate(true);
    pushToast("正在应用内安装新版本并重启 WeChatRelay…");
    try {
      await invokeCmd("install_ready_update");
    } catch (e) {
      setInstallingUpdate(false);
      pushToast(`安装更新失败：${String(e)}`, "err");
    }
  };

  const handleOpenExternal = async (url: string) => {
    await invokeCmd("open_external_url", { url });
  };

  const handleRestoreManual = async () => {
    if (!activeBatch || !restoreInput.trim()) return;
    try {
      const result = await invokeCmd<RestoreResult>("restore_text_detailed", {
        batchId: activeBatch.id,
        text: restoreInput,
        copyToClipboard: true,
      });
      setRestoreOutput(result.restored_text);
      setRestoreRemaining(result.remaining_placeholders);
      setRestoreCopiedFlag(true);
      pushToast(
        result.remaining_placeholders.length > 0
          ? `已还原 ${result.replaced_count} 处并复制到剪贴板（仍有 ${result.remaining_placeholders.length} 个未识别占位符）`
          : `已还原 ${result.replaced_count} 处并复制到剪贴板`,
        result.remaining_placeholders.length > 0 ? "warn" : "ok"
      );
      setTimeout(() => setRestoreCopiedFlag(false), 1500);
    } catch (e) {
      pushToast(`还原失败：${String(e)}`, "err");
    }
  };

  const handleMergePair = async (target: BatchSummary, source: BatchSummary) => {
    try {
      const merged = await invokeCmd<MergeOutcome>("merge_batches_detailed", {
        targetId: target.id,
        sourceId: source.id,
      });
      await invokeCmd("delete_batch", { batchId: source.id });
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
      pushToast(`合并批次失败：${String(e)}`, "err");
    }
  };

  const handleMergeMulti = async () => {
    if (multiSelectedIds.length < 2) return;
    try {
      const merged = await invokeCmd<MergeOutcome>("merge_batches_multi", {
        batchIds: multiSelectedIds,
      });
      const count = multiSelectedIds.length;
      setMultiMode(false);
      setMultiSelectedIds([]);
      const dedupText =
        merged.deduplicated_count > 0
          ? `（自动去重 ${merged.deduplicated_count} 条重叠消息）`
          : "";
      await syncOutcome(
        merged.outcome,
        `已按时间正序合并 ${count} 个批次${dedupText}`
      );
      await refreshList(merged.outcome.batch.id);
    } catch (e) {
      pushToast(`批量合并失败：${String(e)}`, "err");
    }
  };

  const handleRenameSubmit = async () => {
    if (!renameTarget) return;
    const trimmed = renameTarget.title.trim();
    if (!trimmed) return;
    try {
      await invokeCmd("rename_batch", {
        batchId: renameTarget.id,
        newTitle: trimmed,
      });
      setRenameTarget(null);
      await refreshList(renameTarget.id);
      pushToast(`已重命名为「${trimmed}」`);
    } catch (e) {
      pushToast(`重命名失败：${String(e)}`, "err");
    }
  };

  const commitInlineRename = async () => {
    if (!activeBatch) {
      setInlineRenaming(false);
      return;
    }
    const trimmed = inlineRenameValue.trim();
    setInlineRenaming(false);
    if (!trimmed || trimmed === activeBatch.title) return;
    try {
      await invokeCmd("rename_batch", {
        batchId: activeBatch.id,
        newTitle: trimmed,
      });
      await refreshList(activeBatch.id);
      pushToast(`已重命名为「${trimmed}」`);
    } catch (e) {
      pushToast(`重命名失败：${String(e)}`, "err");
    }
  };

  const handleConfirmAction = async () => {
    if (!confirmDialog) return;
    try {
      if (confirmDialog.kind === "delete-batch") {
        await invokeCmd("delete_batch", { batchId: confirmDialog.batch.id });
        pushToast(`已删除批次「${confirmDialog.batch.title}」`, "warn");
        setConfirmDialog(null);
        await refreshList();
      } else if (confirmDialog.kind === "delete-multi") {
        for (const id of confirmDialog.ids) {
          await invokeCmd("delete_batch", { batchId: id });
        }
        pushToast(`已批量删除 ${confirmDialog.ids.length} 个批次`, "warn");
        setMultiSelectedIds([]);
        setMultiMode(false);
        setConfirmDialog(null);
        await refreshList();
      } else if (confirmDialog.kind === "clear-all") {
        const count = await invokeCmd<number>("clear_all_batches");
        pushToast(`已清空全部历史记录（共 ${count} 个批次）`, "warn");
        setConfirmDialog(null);
        await refreshList();
      }
    } catch (e) {
      pushToast(`操作失败：${String(e)}`, "err");
      setConfirmDialog(null);
    }
  };

  const updateSettings = async (patch: Partial<AppSettings>, message?: string) => {
    if (!settings) return;
    const next: AppSettings = { ...settings, ...patch };
    await invokeCmd("save_settings", { settings: next });
    setSettings(next);
    if (message) pushToast(message);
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
    await invokeCmd("save_settings", { settings: next });
    setSettings(next);
    if (activeBatch) {
      const outcome = await invokeCmd<ImportOutcome>("set_redacted", {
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

  const handleLoadMoreBatches = async () => {
    const nextLimit = batchLimit + 30;
    setBatchLimit(nextLimit);
    await refreshList(undefined, nextLimit);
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

  const visibleSpeakers = speakers.slice(0, 4);
  const overflowSpeakers = speakers.slice(4);
  const overflowActive = overflowSpeakers.includes(speakerFilter);

  const selectedMsgCount = activeBatch?.messages.filter((m) => m.selected).length ?? 0;
  const totalMsgCount = activeBatch?.messages.length ?? 0;
  const showMacOverlayBar = isMacPlatform && isTauriRuntime;

  return (
    <div className="app-shell">
      {showMacOverlayBar && (
        <div className="mac-drag-bar" data-tauri-drag-region>
          <span data-tauri-drag-region>WeChatRelay · 微信 AI 上下文工作台</span>
        </div>
      )}

      <div className="layout">
        {/* Sidebar */}
        <aside
          className={`sidebar ${sidebarCollapsed ? "collapsed" : ""} ${
            isNarrow ? "is-narrow-mode" : ""
          }`}
        >
          <div className="sidebar-header">
            <div className="brand">
              <span className="brand-dot" />
              <span>WeChatRelay</span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              {(updateStatus.kind === "ready_to_install" ||
                updateStatus.kind === "downloading") && (
                <button
                  type="button"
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
                  <ArrowUpCircle size={12} />
                  {updateStatus.kind === "downloading"
                    ? downloadPercent !== null
                      ? `${downloadPercent}%`
                      : "下载中"
                    : installingUpdate
                      ? "安装中…"
                      : "更新"}
                </button>
              )}
              {batches.length > 0 && (
                <button
                  type="button"
                  className={`btn btn-sm ${multiMode ? "btn-active" : ""}`}
                  onClick={() => {
                    setMultiMode((v) => !v);
                    setMultiSelectedIds([]);
                  }}
                  title="批量选择多个批次进行合并或删除"
                >
                  {multiMode ? "完成" : "多选"}
                </button>
              )}
            </div>
          </div>

          <div className="sidebar-tools">
            <div className="search-box">
              <span className="search-box-icon">
                <Search size={12} />
              </span>
              <input
                type="text"
                className="search-input"
                placeholder="搜索历史批次…"
                value={batchSearch}
                onChange={(e) => setBatchSearch(e.target.value)}
              />
              {batchSearch && (
                <button
                  type="button"
                  className="search-clear-btn"
                  aria-label="清空搜索"
                  onClick={() => setBatchSearch("")}
                >
                  <X size={12} />
                </button>
              )}
            </div>
            <div className="sidebar-actions">
              <button
                type="button"
                className="btn btn-sm"
                style={{ flex: 1 }}
                onClick={() => void handleImportClipboard()}
              >
                <Clipboard size={12} />
                剪贴板导入
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handlePickImportFiles()}
                title="选择本地 .zip / .txt / .md / 图片文件导入"
              >
                <Upload size={12} />
                文件
              </button>
              <button
                type="button"
                className="btn btn-icon btn-sm"
                onClick={() => void refreshList()}
                title="刷新批次列表"
                aria-label="刷新批次列表"
              >
                <RefreshCw size={12} />
              </button>
            </div>
          </div>

          {multiMode && (
            <div className="multi-bar">
              <span className="nums">已选 {multiSelectedIds.length} 批</span>
              <div style={{ display: "flex", gap: 4 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={multiSelectedIds.length < 2}
                  onClick={() => void handleMergeMulti()}
                >
                  <Layers size={11} />
                  正序合并
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={multiSelectedIds.length < 1}
                  onClick={() =>
                    setConfirmDialog({ kind: "delete-multi", ids: [...multiSelectedIds] })
                  }
                >
                  删除
                </button>
              </div>
            </div>
          )}

          <div className="batch-list">
            {filteredBatches.map((item, idx) => {
              const checked = multiSelectedIds.includes(item.id);
              return (
                <div
                  key={item.id}
                  className={`batch-item ${activeBatch?.id === item.id ? "active" : ""}`}
                  onClick={() => {
                    if (multiMode) {
                      setMultiSelectedIds((prev) =>
                        prev.includes(item.id)
                          ? prev.filter((id) => id !== item.id)
                          : [...prev, item.id]
                      );
                    } else {
                      void loadBatch(item.id, format);
                    }
                  }}
                  onDoubleClick={() => {
                    if (!multiMode) {
                      setRenameTarget({ id: item.id, title: item.title });
                    }
                  }}
                  onContextMenu={(e) => openBatchMenu(e, item, idx)}
                >
                  {multiMode && (
                    <input
                      type="checkbox"
                      className="wr-chk"
                      checked={checked}
                      onChange={() => {}}
                      aria-label={`选择批次 ${item.title}`}
                    />
                  )}
                  <div className="batch-body">
                    <div className="batch-title">
                      <span className="batch-title-text" title={item.title}>
                        {item.title}
                      </span>
                      <div className="batch-title-right">
                        <span className="batch-time nums">
                          {formatBatchTime(item.created_at)}
                        </span>
                        {!multiMode && (
                          <button
                            type="button"
                            className="batch-more-btn"
                            title="更多操作"
                            aria-label="更多操作"
                            onClick={(e) => openBatchMenu(e, item, idx)}
                          >
                            <MoreHorizontal size={13} />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="batch-meta">
                      <span className="batch-meta-text">
                        {item.selected_count}/{item.message_count} 条 ·{" "}
                        {item.selected_attachment_count ?? item.attachment_count} 附件 · ~
                        {item.estimated_tokens} tok
                      </span>
                      {item.redacted && <span className="badge badge-amber">脱敏</span>}
                    </div>
                  </div>
                </div>
              );
            })}

            {filteredBatches.length === 0 && batches.length > 0 && (
              <div
                style={{
                  textAlign: "center",
                  padding: "24px 10px",
                  color: "var(--muted)",
                  fontSize: 12,
                }}
              >
                没有匹配「{batchSearch}」的历史批次
              </div>
            )}

            {!batchSearch && totalBatchCount > batches.length && (
              <button
                type="button"
                className="load-more-btn nums"
                onClick={() => void handleLoadMoreBatches()}
              >
                加载更多历史批次（已显示 {batches.length} / {totalBatchCount}）
              </button>
            )}
          </div>
        </aside>

        {/* Main Panel */}
        <main className="main">
          {/* Compact Single-row Topbar */}
          <div className="topbar">
            <div className="topbar-left">
              <button
                type="button"
                className="btn btn-icon btn-sm"
                onClick={() => setSidebarCollapsed((v) => !v)}
                title={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
                aria-label={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
              >
                {sidebarCollapsed ? (
                  <PanelLeftOpen size={14} />
                ) : (
                  <PanelLeftClose size={14} />
                )}
              </button>

              {activeBatch ? (
                inlineRenaming ? (
                  <input
                    ref={inlineRenameRef}
                    type="text"
                    className="inline-rename-input"
                    value={inlineRenameValue}
                    onChange={(e) => setInlineRenameValue(e.target.value)}
                    onBlur={() => void commitInlineRename()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitInlineRename();
                      } else if (e.key === "Escape") {
                        setInlineRenaming(false);
                      }
                    }}
                  />
                ) : (
                  <>
                    <span
                      className="active-batch-title"
                      title="双击行内重命名"
                      onDoubleClick={() => {
                        setInlineRenameValue(activeBatch.title);
                        setInlineRenaming(true);
                      }}
                    >
                      {activeBatch.title}
                    </span>
                    <span className="active-batch-time nums">
                      {formatBatchTime(activeBatch.created_at)}
                    </span>
                  </>
                )
              ) : (
                <span className="active-batch-title" style={{ color: "var(--muted)" }}>
                  工作台就绪
                </span>
              )}
            </div>

            <div className="toolbar-group">
              <button
                type="button"
                className={`btn btn-sm ${activeBatch?.redacted ? "btn-active" : ""}`}
                onClick={() => void handleToggleRedact()}
                disabled={!activeBatch}
                title={`快捷键 ${SHORTCUTS.redact}（点击切换脱敏/原文）`}
              >
                <Shield size={13} />
                {activeBatch?.redacted
                  ? `已脱敏 · ${activeRedactionCount}项`
                  : "一键脱敏"}
              </button>

              {(selectedImageCount > 0 || ocrRunning) && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleRunOcr()}
                    disabled={!activeBatch || selectedImageCount === 0 || ocrRunning}
                  >
                    <Eye size={13} />
                    {ocrButtonLabel}
                  </button>
                  {ocrRunning && (
                    <button
                      type="button"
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

              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void handleCopy()}
                disabled={!activeBatch}
                title={`快捷键 ${SHORTCUTS.copy}`}
              >
                {copiedFlag ? (
                  <Check size={13} style={{ color: "var(--ok)" }} />
                ) : (
                  <Copy size={13} />
                )}
                {copiedFlag ? "已复制" : "复制给 AI"}
              </button>

              <button
                type="button"
                className="btn btn-icon btn-sm"
                onClick={handleToggleLightDark}
                title={resolvedTheme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
                aria-label="切换浅色或深色主题"
              >
                {resolvedTheme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
              </button>
              <button
                type="button"
                className="btn btn-icon btn-sm"
                onClick={() => {
                  void refreshCliAndSkillStatus();
                  setSettingsOpen(true);
                }}
                title={`设置 (${SHORTCUTS.settings})`}
                aria-label="设置"
              >
                <Settings size={14} />
              </button>
              <button
                type="button"
                className="btn btn-icon btn-sm"
                onClick={() => setFeedbackOpen(true)}
                title="问题反馈"
                aria-label="问题反馈"
              >
                <HelpCircle size={14} />
              </button>
            </div>
          </div>

          {/* macOS Share Extension Disabled Warning Banner */}
          {isMacPlatform &&
            shareExtStatus &&
            shareExtStatus.supported &&
            shareExtStatus.appex_bundled &&
            !shareExtStatus.enabled &&
            !shareExtBannerDismissed && (
              <div className="update-banner is-error">
                <div className="update-banner-row">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <AlertTriangle size={15} />
                    <strong>微信转发共享扩展未启用</strong>
                    <span style={{ color: "var(--text-secondary)" }}>
                      启用后即可在微信「合并转发 → 其他应用 → 选择电脑中的应用」看到 WeChatRelay
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={enablingShareExt}
                      onClick={() => void handleEnableShareExtension()}
                    >
                      {enablingShareExt ? "启用中…" : "一键启用"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleOpenShareExtensionSettings()}
                    >
                      系统设置
                    </button>
                    <button
                      type="button"
                      className="btn btn-icon btn-sm"
                      onClick={() => setShareExtBannerDismissed(true)}
                      title="稍后提醒"
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>
              </div>
            )}

          {/* Update Banner */}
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
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={installingUpdate}
                        onClick={() => void handleInstallReadyUpdate()}
                      >
                        {installingUpdate ? "正在重启安装…" : "立即重启安装"}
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
                        更新日志 ↗
                      </button>
                    </>
                  )}
                  {updateStatus.kind === "error" && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => void handleCheckUpdate()}
                      >
                        重试自动更新
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleOpenExternal(RELEASES_PAGE_URL)}
                      >
                        官网手动下载 ↗
                      </button>
                    </>
                  )}
                  {updateStatus.kind !== "installing" && (
                    <button
                      type="button"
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

          {/* Inbox Errors */}
          {inboxErrors.map((err, idx) => (
            <div key={`${err.file_name}-${idx}`} className="error-banner">
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  导入失败（已隔离到 inbox/failed）：<strong>{err.file_name}</strong> — {err.error}
                </span>
              </div>
              <button
                type="button"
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

          {/* Continuous Forward Merge Suggestion */}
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
              {/* Narrow Window Tab Switcher */}
              {isNarrow && (
                <div className="narrow-tab-bar">
                  <div className="segmented" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={narrowPane === "left"}
                      className={`seg-btn ${narrowPane === "left" ? "active" : ""}`}
                      onClick={() => setNarrowPane("left")}
                    >
                      ① 消息筛选与附件 ({selectedMsgCount}/{totalMsgCount})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={narrowPane === "right"}
                      className={`seg-btn ${narrowPane === "right" ? "active" : ""}`}
                      onClick={() => setNarrowPane("right")}
                    >
                      ② AI 预览与还原
                    </button>
                  </div>
                </div>
              )}

              <div
                ref={workspaceRef}
                className={`workspace ${isNarrow ? "is-narrow" : ""}`}
              >
                {/* Left Pane: Messages + Filters + Attachments */}
                <section
                  className={`pane ${isNarrow && narrowPane !== "left" ? "narrow-hidden" : ""}`}
                  style={isNarrow ? undefined : { width: `${leftPanePct}%` }}
                >
                  <div className="pane-header">
                    <span className="pane-header-title">
                      <FileText size={12} />
                      <span>消息筛选（划选可脱敏 · Shift 连选）</span>
                    </span>
                    <span className="nums">
                      {selectedMsgCount}/{totalMsgCount} 条
                    </span>
                  </div>

                  {/* Filters: Speakers (>4 overflow dropdown) + Keyword Search + Bulk & Noise */}
                  <div className="filter-strip">
                    {speakers.length > 1 && (
                      <div className="filter-row">
                        <div className="filter-chip-row">
                          <button
                            type="button"
                            className={`filter-chip ${speakerFilter === "all" ? "active" : ""}`}
                            onClick={() => setSpeakerFilter("all")}
                          >
                            全部
                          </button>
                          {visibleSpeakers.map((sp) => (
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
                          {overflowSpeakers.length > 0 && (
                            <div className="dropdown-anchor">
                              <button
                                type="button"
                                className={`filter-chip ${overflowActive ? "active" : ""}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setMoreSpeakersOpen((v) => !v);
                                }}
                              >
                                {overflowActive
                                  ? speakerFilter
                                  : `+${overflowSpeakers.length} 更多`}
                                <ChevronDown size={11} />
                              </button>
                              {moreSpeakersOpen && (
                                <div className="dropdown-menu">
                                  {overflowSpeakers.map((sp) => (
                                    <button
                                      key={sp}
                                      type="button"
                                      className={`dropdown-item ${speakerFilter === sp ? "active" : ""}`}
                                      onClick={() => {
                                        setSpeakerFilter((cur) => (cur === sp ? "all" : sp));
                                        setMoreSpeakersOpen(false);
                                      }}
                                    >
                                      <span>{sp}</span>
                                      {speakerFilter === sp && <Check size={12} />}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="filter-row">
                      <div className="search-box" style={{ flex: 1, minWidth: 120 }}>
                        <span className="search-box-icon">
                          <Search size={12} />
                        </span>
                        <input
                          type="text"
                          className="search-input"
                          style={{ height: 25, fontSize: 11.5 }}
                          placeholder="筛选本批消息关键词…"
                          value={msgSearch}
                          onChange={(e) => setMsgSearch(e.target.value)}
                        />
                        {msgSearch && (
                          <button
                            type="button"
                            className="search-clear-btn"
                            aria-label="清空消息搜索"
                            onClick={() => setMsgSearch("")}
                          >
                            <X size={11} />
                          </button>
                        )}
                      </div>
                      <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                        {visibleMessages.length > 1 && (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => void handleBulkToggleVisible()}
                            >
                              {visibleMessages.every((m) => m.selected) ? "取消全选" : "全选"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => void handleInvertVisibleMessages()}
                            >
                              反选
                            </button>
                          </>
                        )}
                        {noiseCount > 0 && (
                          <button
                            type="button"
                            className={`btn btn-sm ${showNoise ? "btn-active" : ""}`}
                            onClick={() => setShowNoise((v) => !v)}
                          >
                            {showNoise
                              ? `隐藏噪音 (${noiseCount})`
                              : `显示噪音 (${noiseCount})`}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Message Cards */}
                  <div
                    className="pane-body"
                    onMouseUp={handleTextSelectionMouseUp}
                    onScroll={() => setSelectionPopover(null)}
                  >
                    {visibleMessages.length === 0 ? (
                      <div
                        style={{
                          textAlign: "center",
                          padding: "32px 12px",
                          color: "var(--muted)",
                          fontSize: 12,
                        }}
                      >
                        没有匹配当前筛选条件的消息
                      </div>
                    ) : (
                      visibleMessages.map((msg, idx) => {
                        const depth = msg.depth ?? 0;
                        const isRecord = isChatRecordPlaceholder(msg.content);
                        const descendants = isRecord
                          ? getDescendantMessages(msg.id, activeBatch.messages)
                          : [];
                        const descSelected = descendants.filter((d) => d.selected).length;
                        const isPartialParent =
                          descendants.length > 0 &&
                          descSelected > 0 &&
                          descSelected < descendants.length;
                        const fileRef = extractFileRefName(msg.content);
                        const isMissingFile = fileRef ? missingAttachmentSet.has(fileRef) : false;
                        const nestedCls =
                          depth >= 2
                            ? "nested-depth-2"
                            : depth === 1
                              ? "nested-depth-1"
                              : "";
                        return (
                          <div
                            key={msg.id}
                            className={`msg-card ${msg.selected ? "" : "unchecked"} ${
                              msg.is_noise ? "noise-card" : ""
                            } ${descendants.length > 0 ? "is-record-parent" : ""} ${nestedCls}`}
                          >
                            <div
                              className="msg-check-zone"
                              title={
                                descendants.length > 0
                                  ? "点击联动勾选/取消此嵌套记录及全部子消息"
                                  : "点击勾选 · 按住 Shift 可连续范围多选"
                              }
                              onClick={(e) => {
                                e.preventDefault();
                                void handleMessageClickToggle(
                                  idx,
                                  msg.id,
                                  !msg.selected,
                                  e.shiftKey
                                );
                              }}
                            >
                              <input
                                type="checkbox"
                                className="wr-chk"
                                checked={msg.selected}
                                ref={(el) => {
                                  if (el) el.indeterminate = isPartialParent;
                                }}
                                onChange={() => {}}
                                aria-label="选择此消息"
                              />
                            </div>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              {(msg.speaker || msg.timestamp) && (
                                <div
                                  className="msg-head"
                                  onClick={(e) =>
                                    void handleMessageClickToggle(
                                      idx,
                                      msg.id,
                                      !msg.selected,
                                      e.shiftKey
                                    )
                                  }
                                >
                                  <span>{msg.speaker ?? "消息"}</span>
                                  {msg.timestamp && (
                                    <span className="msg-time">{msg.timestamp}</span>
                                  )}
                                  {descendants.length > 0 && (
                                    <span
                                      className={`badge ${isPartialParent ? "badge-amber" : "badge-blue"}`}
                                    >
                                      嵌套记录 · {descSelected}/{descendants.length} 条
                                    </span>
                                  )}
                                  {depth === 1 && descendants.length === 0 && (
                                    <span className="badge">L1 嵌套</span>
                                  )}
                                  {depth >= 2 && descendants.length === 0 && (
                                    <span className="badge badge-blue">L{depth} 嵌套</span>
                                  )}
                                  {isMissingFile && (
                                    <span
                                      className="badge badge-amber"
                                      title="微信导出压缩包中不含此文件，需先在微信内下载后重转"
                                    >
                                      未随微信导出
                                    </span>
                                  )}
                                  {msg.is_noise && (
                                    <span className="badge badge-amber">已识别噪音</span>
                                  )}
                                </div>
                              )}
                              <div className="msg-content">{msg.content}</div>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>

                  {/* Controllable Attachments Tray with Missing Reconciliation & Thumbnails */}
                  {(activeBatch.attachments.length > 0 ||
                    (activeBatch.missing_attachments?.length ?? 0) > 0) && (
                    <div className="attach-tray">
                      {(activeBatch.missing_attachments?.length ?? 0) > 0 && (
                        <div className="missing-att-banner">
                          <div className="missing-att-head">
                            <span>
                              ⚠ 微信未导出 {activeBatch.missing_attachments!.length} 个文件（仅保留正文占位，未打包进压缩包）
                            </span>
                          </div>
                          <div className="missing-chips">
                            {activeBatch.missing_attachments!.map((name) => (
                              <span key={name} className="missing-chip">
                                {name}
                              </span>
                            ))}
                          </div>
                          <div className="missing-tip">
                            微信桌面端仅打包本地已下载的附件。请先在微信聊天窗口点击下载上述文件后再重新转发。
                          </div>
                        </div>
                      )}
                      {activeBatch.attachments.length > 0 && (
                        <>
                          <div className="attach-head">
                            <span>附件控制（点击预览 · 取消勾选排除）</span>
                            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              <button
                                type="button"
                                className="btn btn-sm"
                                style={{ padding: "2px 6px", fontSize: 10.5 }}
                                onClick={() => void handleToggleAllAttachments()}
                              >
                                {activeBatch.attachments.some((a) => a.selected)
                                  ? "全部排除"
                                  : "全部纳入"}
                              </button>
                              <span className="nums">
                                {activeBatch.attachments.filter((a) => a.selected).length}/
                                {activeBatch.attachments.length} 已选
                              </span>
                            </div>
                          </div>
                          <div className="attach-list">
                        {activeBatch.attachments.map((att) => {
                          const thumb = thumbCache[att.path];
                          return (
                            <div
                              key={att.id}
                              className={`attach-row ${att.selected ? "" : "excluded"}`}
                            >
                              <div className="attach-left">
                                <input
                                  type="checkbox"
                                  className="wr-chk wr-chk-sm"
                                  checked={att.selected}
                                  onChange={(e) =>
                                    void handleToggleAttachment(att.id, e.target.checked)
                                  }
                                />
                                {att.kind === "image" ? (
                                  <button
                                    type="button"
                                    className="attach-thumb"
                                    title="点击预览大图与 OCR 文本"
                                    onClick={() => setLightboxAtt(att)}
                                  >
                                    {thumb ? (
                                      <img src={thumb} alt={att.file_name} />
                                    ) : (
                                      <ImageIcon size={13} />
                                    )}
                                  </button>
                                ) : (
                                  <span className="attach-kind-pill">
                                    {att.kind === "video"
                                      ? "视频"
                                      : att.kind === "audio"
                                        ? "语音"
                                        : "文件"}
                                  </span>
                                )}
                                <span className="attach-name" title={att.file_name}>
                                  {att.file_name}
                                </span>
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                                {att.kind === "image" && att.selected && (
                                  <button
                                    type="button"
                                    className={`badge badge-btn ${att.ocr_text ? "badge-green" : ""}`}
                                    onClick={() => setLightboxAtt(att)}
                                    title="点击查看图片与 OCR 文本"
                                  >
                                    {att.ocr_text ? "OCR 已识别" : "待 OCR"}
                                  </button>
                                )}
                                {att.kind === "image" && (
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    style={{ padding: "2px 6px", fontSize: 11 }}
                                    onClick={() => setLightboxAtt(att)}
                                  >
                                    预览
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  style={{ padding: "2px 6px", fontSize: 11 }}
                                  onClick={() => void handleRevealAttachment(att.path)}
                                  title="在访达/资源管理器中定位"
                                >
                                  <FolderOpen size={11} />
                                  定位
                                </button>
                              </div>
                            </div>
                          );
                        })}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </section>

                {/* Draggable Split Resizer */}
                {!isNarrow && (
                  <div
                    className={`pane-resizer ${isDraggingSplit ? "dragging" : ""}`}
                    title="拖拽调整左右栏宽度"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setIsDraggingSplit(true);
                    }}
                  />
                )}

                {/* Right Pane: Preview (default) / Source + White-box Redaction + Restore */}
                <section
                  className={`pane pane-right ${
                    isNarrow && narrowPane !== "right" ? "narrow-hidden" : ""
                  }`}
                >
                  <div className="pane-header">
                    <span className="pane-header-title">
                      AI 上下文（点高亮词可单独排除 · 划词可脱敏）
                    </span>
                    <div className="segmented" role="group" aria-label="预览视图切换">
                      <button
                        type="button"
                        className={`seg-btn ${previewMode === "preview" ? "active" : ""}`}
                        onClick={() => setPreviewMode("preview")}
                      >
                        预览
                      </button>
                      <button
                        type="button"
                        className={`seg-btn ${previewMode === "source" ? "active" : ""}`}
                        onClick={() => setPreviewMode("source")}
                      >
                        源码
                      </button>
                    </div>
                  </div>

                  {/* White-box Redaction Bar */}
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
                                    className="wr-chk wr-chk-sm"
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
                                    <span className="redaction-hits">×{entry.hit_count}</span>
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

                  {/* Preview / Source Body (also supports selection quick-redact & placeholder click!) */}
                  <div
                    className="pane-body"
                    onMouseUp={handleTextSelectionMouseUp}
                    onScroll={() => {
                      setSelectionPopover(null);
                      setPlaceholderPopover(null);
                    }}
                  >
                    <PreviewPane
                      batch={activeBatch}
                      format={format}
                      rendered={rendered}
                      mode={previewMode}
                      onPlaceholderClick={(entry, rect) => {
                        setSelectionPopover(null);
                        setPlaceholderPopover({
                          entry,
                          x: Math.min(window.innerWidth - 240, Math.max(12, rect.left)),
                          y: Math.min(window.innerHeight - 120, rect.bottom + 6),
                        });
                      }}
                    />
                  </div>

                  {/* Restore Dock */}
                  {(activeBatch.redacted || activeBatch.redaction_map.length > 0) && (
                    <div className="restore-panel">
                      <div className="restore-header">
                        <span>AI 回复本机还原（不向模型回吐明文）</span>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            onClick={() => void handleRestoreClipboard()}
                            title={`读取剪贴板中的 AI 回复，本机还原后直接写回剪贴板 (${SHORTCUTS.restore})`}
                          >
                            {restoreCopiedFlag ? (
                              <Check size={12} style={{ color: "var(--ok)" }} />
                            ) : (
                              <RotateCcw size={12} />
                            )}
                            {restoreCopiedFlag
                              ? "剪贴板已还原"
                              : `一键还原剪贴板 (${SHORTCUTS.restore})`}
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
                              placeholder="粘贴 AI 生成的含 [人物A] / [金额1] 回复…"
                              value={restoreInput}
                              onChange={(e) => setRestoreInput(e.target.value)}
                            />
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={!restoreInput.trim()}
                              onClick={() => void handleRestoreManual()}
                            >
                              <RotateCcw size={12} />
                              还原并复制
                            </button>
                            <div className="restore-output-box">
                              {restoreOutput ? (
                                renderRestoredHighlights(
                                  restoreOutput,
                                  activeBatch.redaction_map
                                )
                              ) : (
                                <span style={{ color: "var(--muted)" }}>
                                  还原结果将高亮显示于此并自动写入剪贴板
                                </span>
                              )}
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </section>
              </div>
            </>
          ) : (
            /* Guided 3-step Empty State (#12) */
            <div className="empty-state">
              <div className="empty-state-title">
                将微信聊天整理为结构化 AI 上下文
              </div>
              <div className="empty-steps">
                <div className="empty-step-card">
                  <div className="empty-step-num">1</div>
                  <div className="empty-step-title">微信多选消息</div>
                  <div className="empty-step-desc">
                    在微信聊天中长按或右键「多选」，勾选需要整理的对话或截图。
                  </div>
                </div>
                <div className="empty-step-card">
                  <div className="empty-step-num">2</div>
                  <div className="empty-step-title">转发到 WeChatRelay</div>
                  <div className="empty-step-desc">
                    点左下角「转发 → 转发到其他应用」，选择 WeChatRelay 本地安全解析。
                  </div>
                </div>
                <div className="empty-step-card">
                  <div className="empty-step-num">3</div>
                  <div className="empty-step-title">脱敏并粘贴给 AI</div>
                  <div className="empty-step-desc">
                    自动写入剪贴板并同步 <code>wechat-relay latest</code>，AI 回复后一键本机还原。
                  </div>
                </div>
              </div>
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap", justifyContent: "center" }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleImportClipboard()}
                >
                  <Clipboard size={14} />
                  从剪贴板导入聊天
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handlePickImportFiles()}
                >
                  <Upload size={14} />
                  选择 .zip / .txt / .md 文件
                </button>
              </div>
              {isMacPlatform && (
                <div className="empty-tip">
                  {shareExtStatus?.enabled ? (
                    <>
                      <strong>macOS 共享扩展已启用：</strong>在微信多选消息后点击「合并转发 →
                      其他应用 → 选择电脑中的应用」，直接选择 <code>WeChatRelay</code>；也随时可以将导出文件拖入此窗口。
                    </>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "center" }}>
                      <div>
                        <strong>微信里找不到 WeChatRelay？</strong> macOS 新装应用默认不勾选共享扩展，点击下方一键启用，或在「系统设置 → 通用 → 登录项与扩展 → 共享」中勾选 <code>WeChatRelay</code>。
                      </div>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={enablingShareExt}
                          onClick={() => void handleEnableShareExtension()}
                        >
                          {enablingShareExt ? "启用中…" : "一键启用共享扩展"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void handleOpenShareExtensionSettings()}
                        >
                          打开系统设置
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      {/* Compact 26px Status Bar (#3, #6) */}
      <footer className="statusbar">
        <div className="statusbar-left">
          <span>约 {tokens} tokens</span>
          <button
            type="button"
            className="cli-pill"
            onClick={() => void handleCopyCliCommand()}
            title={
              cliStatus === null
                ? "正在检测 CLI PATH 状态…"
                : cliStatus.in_path
                  ? cliStatus.state === "configured_pending_shell"
                    ? "CLI 已配置（新开终端生效），点击复制 wechat-relay latest 命令"
                    : "点击复制 wechat-relay latest 命令"
                  : "CLI 尚未加入 PATH，点击打开设置一键配置"
            }
          >
            <span
              className={`cli-dot ${
                cliStatus === null
                  ? "is-loading"
                  : cliStatus.in_path
                    ? ""
                    : "is-warn"
              }`}
            />
            <code>wechat-relay latest</code>
          </button>
          {ocrRunning && ocrProgress && (
            <span style={{ color: "var(--amber-text)" }}>
              后台 OCR ({ocrProgress.done}/{ocrProgress.total})…
            </span>
          )}
        </div>
        <div className="statusbar-right">
          <span>
            {SHORTCUTS.copy} 复制 · {SHORTCUTS.redact} 脱敏 · {SHORTCUTS.restore} 还原 ·{" "}
            {SHORTCUTS.settings} 设置
          </span>
        </div>
      </footer>

      {/* Floating Toast Stack (#3) */}
      {toasts.length > 0 && (
        <div
          className={`toast-stack ${settingsOpen ? "with-drawer" : ""}`}
          role="status"
          aria-live="polite"
        >
          {toasts.map((t) => (
            <div key={t.id} className={`toast-item ${t.kind}`}>
              <span style={{ flex: 1 }}>{t.message}</span>
              {t.actionLabel && t.onAction && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    t.onAction?.();
                    dismissToast(t.id);
                  }}
                >
                  {t.actionLabel}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Interactive Placeholder White-box Popover (#10) */}
      {placeholderPopover && (
        <div
          className="placeholder-popover"
          style={{ left: placeholderPopover.x, top: placeholderPopover.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span className="redaction-placeholder">
              {placeholderPopover.entry.placeholder}
            </span>
            <span className="badge nums">命中 ×{placeholderPopover.entry.hit_count}</span>
          </div>
          <div style={{ color: "var(--text-secondary)", lineHeight: 1.45 }}>
            原词：<strong style={{ color: "var(--text)" }}>{placeholderPopover.entry.original}</strong>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              const ph = placeholderPopover.entry.placeholder;
              setPlaceholderPopover(null);
              void handleToggleRedactionEntry(ph, true, true);
            }}
          >
            排除此脱敏（恢复原文）
          </button>
        </div>
      )}

      {/* Floating selection quick-redact button (#4) */}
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
          <div>释放以导入 .zip / .txt / .md / 图片聊天记录</div>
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
              if (peer) void handleMergePair(batch, peer);
            }}
          >
            <Layers size={13} />
            {contextMenu.index === 0
              ? "合并下一批（按时间正序）"
              : "合并到上一批（按时间正序）"}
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

      {/* Attachment Image & OCR Lightbox (#9) */}
      {lightboxAtt && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setLightboxAtt(null);
          }}
        >
          <div className="lightbox-card" role="dialog" aria-modal="true">
            <div className="modal-header">
              <div className="modal-title" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                附件预览 · {lightboxAtt.file_name}
              </div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setLightboxAtt(null)}
                aria-label="关闭预览"
              >
                ×
              </button>
            </div>
            <div className="modal-body">
              <div className="lightbox-img-box">
                {thumbCache[lightboxAtt.path] ? (
                  <img src={thumbCache[lightboxAtt.path]} alt={lightboxAtt.file_name} />
                ) : (
                  <div style={{ padding: 36, color: "var(--muted)", fontSize: 12 }}>
                    暂无法直接渲染原图，请点击下方「在访达/资源管理器中定位」查看
                  </div>
                )}
              </div>

              <div className="lightbox-ocr-box">
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    marginBottom: 6,
                  }}
                >
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                    离线 OCR 识别文本
                  </span>
                  {lightboxAtt.ocr_text && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        void invokeCmd("copy_text", { text: lightboxAtt.ocr_text ?? "" })
                          .then(() => pushToast("已复制该图片的 OCR 识别文本"))
                          .catch(() => {});
                      }}
                    >
                      <Copy size={11} />
                      复制 OCR
                    </button>
                  )}
                </div>
                <div
                  style={{
                    fontSize: 12,
                    lineHeight: 1.55,
                    whiteSpace: "pre-wrap",
                    color: lightboxAtt.ocr_text ? "var(--text)" : "var(--muted)",
                  }}
                >
                  {lightboxAtt.ocr_text?.trim() || "尚未识别文字（可在顶部点击「离线 OCR」识别）"}
                </div>
              </div>
            </div>
            <div className="modal-footer" style={{ justifyContent: "space-between" }}>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    void handleToggleAttachment(lightboxAtt.id, !lightboxAtt.selected)
                  }
                >
                  {lightboxAtt.selected ? "排除此图片（不发给 AI）" : "重新纳入此图片"}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleRevealAttachment(lightboxAtt.path)}
                >
                  <FolderOpen size={12} />
                  定位原文件
                </button>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setLightboxAtt(null)}
              >
                完成
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Grouped Settings Drawer with Toggle Switches (#13, #14) */}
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
              {/* Group 1: General & Appearance */}
              <div className="settings-group">
                <div className="settings-group-title">常规与外观</div>

                <div className="settings-item">
                  <div className="settings-row">
                    <div>
                      <div className="settings-label">外观主题</div>
                      <div className="settings-desc">支持浅色、深色或跟随系统</div>
                    </div>
                    <div className="segmented" role="group" aria-label="外观主题">
                      {(
                        [
                          ["system", "系统"],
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
                </div>

                <label className="settings-row">
                  <div>
                    <div className="settings-label">转发后自动复制 Markdown</div>
                    <div className="settings-desc">
                      微信转发或调整筛选后，自动将最新上下文写入剪贴板。
                    </div>
                  </div>
                  <span className="wr-switch">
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
                    <span className="wr-switch-track" />
                  </span>
                </label>

                <label className="settings-row">
                  <div>
                    <div className="settings-label">关闭窗口时隐藏到菜单栏常驻</div>
                    <div className="settings-desc">
                      保留轻量后台监听微信转发，开启自动脱敏也能秒级静默复制。
                    </div>
                  </div>
                  <span className="wr-switch">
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
                    <span className="wr-switch-track" />
                  </span>
                </label>

                <label className="settings-row">
                  <div>
                    <div className="settings-label">导入时自动弹出工作台</div>
                    <div className="settings-desc">
                      微信转发新批次后自动唤起主窗口，便于核对脱敏结果。
                    </div>
                  </div>
                  <span className="wr-switch">
                    <input
                      type="checkbox"
                      checked={settings.popup_on_import}
                      onChange={(e) =>
                        void updateSettings({ popup_on_import: e.target.checked })
                      }
                    />
                    <span className="wr-switch-track" />
                  </span>
                </label>
              </div>

              {/* Group 1.5: Relay Feedback Effect */}
              <div className="settings-group">
                <div className="fx-picker-header">
                  <div className="settings-group-title" style={{ marginBottom: 0 }}>
                    转发反馈特效
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={(settings.relay_feedback_effect ?? "quantum_portal") === "none"}
                    onClick={() => {
                      const effect = settings.relay_feedback_effect ?? "quantum_portal";
                      if (effect === "none") return;
                      void invokeCmd("preview_relay_effect", {
                        effect,
                        sound: settings.relay_feedback_sound ?? true,
                      }).catch((e) => pushToast(`试播失败：${String(e)}`, "err"));
                    }}
                  >
                    试播当前特效
                  </button>
                </div>

                <div className="settings-item" style={{ paddingTop: 4 }}>
                  <div className="fx-picker-grid" role="radiogroup" aria-label="转发反馈特效">
                    {RELAY_EFFECT_OPTIONS.map((opt) => {
                      const currentEffect = settings.relay_feedback_effect ?? "quantum_portal";
                      const active = currentEffect === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          data-effect={opt.id}
                          className={`fx-option-card ${active ? "active" : ""}`}
                          onClick={() => {
                            void updateSettings(
                              { relay_feedback_effect: opt.id },
                              `转发反馈特效已切换为：${opt.label}`
                            );
                            if (opt.id !== "none") {
                              void invokeCmd("preview_relay_effect", {
                                effect: opt.id,
                                sound: settings.relay_feedback_sound ?? true,
                              }).catch(() => {});
                            }
                          }}
                        >
                          <div className="fx-option-top">
                            <span className="fx-option-title">
                              <span aria-hidden="true">{opt.icon}</span>
                              {opt.label}
                            </span>
                            {opt.badge && <span className="fx-option-badge">{opt.badge}</span>}
                          </div>
                          <div className="fx-option-desc">{opt.desc}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <label className="settings-row">
                  <div>
                    <div className="settings-label">轻音效反馈</div>
                    <div className="settings-desc">
                      播放转发特效时伴随清脆合成音效（可随时静音）。
                    </div>
                  </div>
                  <span className="wr-switch">
                    <input
                      type="checkbox"
                      checked={settings.relay_feedback_sound ?? true}
                      onChange={(e) =>
                        void updateSettings({ relay_feedback_sound: e.target.checked })
                      }
                    />
                    <span className="wr-switch-track" />
                  </span>
                </label>
              </div>

              {/* Group 2: Privacy & Redaction */}
              <div className="settings-group">
                <div className="settings-group-title">隐私与脱敏</div>

                <label className="settings-row">
                  <div>
                    <div className="settings-label">导入时默认自动脱敏</div>
                    <div className="settings-desc">
                      自动替换人名、手机号、邮箱、金额与机构，编号锁定不漂移。
                    </div>
                  </div>
                  <span className="wr-switch">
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
                    <span className="wr-switch-track" />
                  </span>
                </label>

                <label className="settings-row">
                  <div>
                    <div className="settings-label">导入时后台自动离线 OCR</div>
                    <div className="settings-desc">
                      百毫秒内先完成文字复制，再于后台异步离线识别图片并增量更新。
                    </div>
                  </div>
                  <span className="wr-switch">
                    <input
                      type="checkbox"
                      checked={settings.auto_ocr_images}
                      onChange={(e) =>
                        void updateSettings({ auto_ocr_images: e.target.checked })
                      }
                    />
                    <span className="wr-switch-track" />
                  </span>
                </label>

                <div className="settings-item">
                  <div className="settings-label">自定义敏感词</div>
                  <div className="settings-desc">
                    优先脱敏以下词条（也可在左栏/右栏划词一键添加）。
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
              </div>

              {/* Group 3: AI Integration (CLI & Skill) */}
              <div className="settings-group">
                <div className="settings-group-title">AI 集成（CLI &amp; Skill）</div>

                {isMacPlatform && shareExtStatus?.supported && (
                  <div className="cli-status-box">
                    <div className="settings-row">
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <Upload size={13} />
                        <span>微信转发共享扩展（macOS）</span>
                      </span>
                      <span
                        className={`badge ${
                          shareExtStatus.enabled ? "badge-green" : "badge-amber"
                        }`}
                      >
                        {shareExtStatus.enabled
                          ? "已启用"
                          : shareExtStatus.state === "not_registered"
                            ? "未注册"
                            : shareExtStatus.state === "not_bundled"
                              ? "开发模式"
                              : "未启用"}
                      </span>
                    </div>
                    {shareExtStatus.detail && (
                      <div className="settings-desc">{shareExtStatus.detail}</div>
                    )}
                    {shareExtStatus.plugin_path && (
                      <div className="settings-desc">
                        扩展路径：<code>{shareExtStatus.plugin_path}</code>
                      </div>
                    )}
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={enablingShareExt}
                        onClick={() => void handleEnableShareExtension()}
                      >
                        {enablingShareExt
                          ? "启用中…"
                          : shareExtStatus.enabled
                            ? "重新启用检测"
                            : "一键启用共享扩展"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleOpenShareExtensionSettings()}
                      >
                        打开系统设置
                      </button>
                    </div>
                  </div>
                )}

                <label className="settings-row">
                  <div>
                    <div className="settings-label">启动时自动同步 Agent Skill</div>
                    <div className="settings-desc">
                      仅更新官方引导模板；检测到手动修改过将自动跳过保护。
                    </div>
                  </div>
                  <span className="wr-switch">
                    <input
                      type="checkbox"
                      checked={settings.auto_install_skill}
                      onChange={(e) =>
                        void updateSettings({ auto_install_skill: e.target.checked })
                      }
                    />
                    <span className="wr-switch-track" />
                  </span>
                </label>

                <div className="cli-status-box">
                  {skillStatus &&
                    skillStatus.files.map((f) => (
                      <div key={f.path} className="skill-file-row">
                        <span className="skill-file-path notranslate" translate="no" title={f.path}>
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

                <div
                  ref={cliCardRef}
                  className={`cli-status-box ${cliCardHighlighted ? "is-highlighted" : ""}`}
                >
                  <div className="settings-row">
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Terminal size={13} />
                      <span>CLI PATH 状态</span>
                    </span>
                    <span className="cli-badge-group">
                      {cliError ? (
                        <span className="badge badge-danger">安装失败</span>
                      ) : installingCli ? (
                        <span className="badge">配置中…</span>
                      ) : cliStatus === null ? (
                        <span className="badge">检测中…</span>
                      ) : cliStatus.state === "configured_pending_shell" ? (
                        <>
                          <span className="badge badge-green">已就绪</span>
                          <span className="badge badge-subtle">新开终端生效</span>
                        </>
                      ) : cliStatus.state === "ready" || cliStatus.in_path ? (
                        <span className="badge badge-green">已就绪</span>
                      ) : cliStatus.state === "bundled_missing" ? (
                        <span className="badge badge-amber">缺少 CLI</span>
                      ) : cliStatus.state === "installed_not_in_path" ? (
                        <span className="badge badge-amber">未在 PATH</span>
                      ) : (
                        <span className="badge badge-amber">未安装</span>
                      )}
                    </span>
                  </div>

                  {/* Hard error state */}
                  {cliError && (
                    <div className="cli-inline-notice is-error" role="alert">
                      <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
                      <span>{cliError}</span>
                    </div>
                  )}

                  {/* Bundled missing */}
                  {!cliError && cliStatus?.state === "bundled_missing" && (
                    <div className="cli-inline-notice is-error">
                      <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
                      <span>
                        未找到内置 <code>wechat-relay</code> 可执行文件，请先将 WeChatRelay.app
                        拖入「应用程序」目录后重试。
                      </span>
                    </div>
                  )}

                  {/* Not installed */}
                  {!cliError && cliStatus?.state === "not_installed" && (
                    <div className="settings-desc">
                      安装后，终端与 AI Agent 可直接调用 <code>wechat-relay</code>{" "}
                      读取最新聊天上下文。
                    </div>
                  )}

                  {/* Ready */}
                  {!cliError &&
                    cliStatus &&
                    cliStatus.state === "ready" && (
                      <>
                        {cliStatus.resolved_path && (
                          <div className="settings-desc cli-path-line">
                            <span>当前路径：</span>
                            <code
                              className="cli-path-code notranslate"
                              translate="no"
                              title={cliStatus.resolved_path}
                            >
                              {collapseHomePath(cliStatus.resolved_path)}
                            </code>
                          </div>
                        )}
                        <div className="settings-desc">
                          终端与 AI Agent 已可直接调用 <code>wechat-relay</code>。
                        </div>
                      </>
                    )}

                  {/* Configured pending new shell */}
                  {!cliError &&
                    cliStatus &&
                    cliStatus.state === "configured_pending_shell" && (
                      <>
                        {cliStatus.resolved_path && (
                          <div className="settings-desc cli-path-line">
                            <span>当前路径：</span>
                            <code
                              className="cli-path-code notranslate"
                              translate="no"
                              title={cliStatus.resolved_path}
                            >
                              {collapseHomePath(cliStatus.resolved_path)}
                            </code>
                          </div>
                        )}
                        <div className="cli-inline-notice is-ok">
                          <div className="cli-inline-notice-body">
                            <div>
                              {cliStatus.rc_file_path ? (
                                <>
                                  已自动写入{" "}
                                  <code title={cliStatus.rc_file_path}>
                                    {collapseHomePath(cliStatus.rc_file_path)}
                                  </code>
                                  ，新打开的终端可直接运行 <code>wechat-relay</code>。
                                  {cliStatus.reload_command
                                    ? "若要在当前已打开的终端立即生效，可执行："
                                    : ""}
                                </>
                              ) : (
                                <>
                                  已自动写入用户级 PATH，重新打开终端即可直接运行{" "}
                                  <code>wechat-relay</code>。
                                </>
                              )}
                            </div>
                            {cliStatus.reload_command && (
                              <div className="cli-cmd-row">
                                <code className="cli-hint-code notranslate" translate="no">
                                  {cliStatus.reload_command}
                                </code>
                                <button
                                  type="button"
                                  className={`btn btn-sm cli-copy-btn ${
                                    copiedCliKey === "reload" ? "is-copied" : ""
                                  }`}
                                  onClick={() =>
                                    void copyCliSnippet(
                                      cliStatus.reload_command!,
                                      "reload",
                                      `已复制：${cliStatus.reload_command}`
                                    )
                                  }
                                >
                                  {copiedCliKey === "reload" ? (
                                    <>
                                      <Check size={12} />
                                      已复制
                                    </>
                                  ) : (
                                    <>
                                      <Copy size={12} />
                                      复制
                                    </>
                                  )}
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      </>
                    )}

                  {/* Installed but not in PATH (including readonly rc degradation) */}
                  {!cliError &&
                    cliStatus &&
                    cliStatus.state === "installed_not_in_path" && (
                      <>
                        {cliStatus.installed_path && (
                          <div className="settings-desc cli-path-line">
                            <span>已安装至：</span>
                            <code
                              className="cli-path-code notranslate"
                              translate="no"
                              title={cliStatus.installed_path}
                            >
                              {collapseHomePath(cliStatus.installed_path)}
                            </code>
                          </div>
                        )}
                        {cliStatus.error_message && (
                          <div className="cli-inline-notice is-error" role="alert">
                            <AlertTriangle
                              size={13}
                              style={{ flexShrink: 0, marginTop: 1 }}
                            />
                            <span>{cliStatus.error_message}</span>
                          </div>
                        )}
                        {(cliStatus.manual_command || cliStatus.path_hint) && (
                          <div>
                            <div className="settings-desc" style={{ marginBottom: 4 }}>
                              {cliStatus.error_message
                                ? `手动配置命令${cliStatus.shell_name ? `（${cliStatus.shell_name}）` : ""}：`
                                : `也可手动在终端执行${cliStatus.shell_name ? `（${cliStatus.shell_name}）` : ""}：`}
                            </div>
                            <div className="cli-cmd-row">
                              <code className="cli-hint-code notranslate" translate="no">
                                {cliStatus.manual_command ?? cliStatus.path_hint}
                              </code>
                              <button
                                type="button"
                                className={`btn btn-sm cli-copy-btn ${
                                  copiedCliKey === "manual" ? "is-copied" : ""
                                }`}
                                onClick={() => {
                                  const cmd =
                                    cliStatus.manual_command ?? cliStatus.path_hint ?? "";
                                  if (cmd) {
                                    void copyCliSnippet(
                                      cmd,
                                      "manual",
                                      "已复制 PATH 配置命令"
                                    );
                                  }
                                }}
                              >
                                {copiedCliKey === "manual" ? (
                                  <>
                                    <Check size={12} />
                                    已复制
                                  </>
                                ) : (
                                  <>
                                    <Copy size={12} />
                                    复制
                                  </>
                                )}
                              </button>
                            </div>
                          </div>
                        )}
                      </>
                    )}

                  {/* Action Buttons */}
                  <div className="cli-actions-row">
                    {cliError || cliStatus?.state === "bundled_missing" ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={installingCli}
                          onClick={() => void handleInstallCli()}
                        >
                          <Terminal size={12} />
                          {installingCli ? "重试中…" : "重试"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={installingCli}
                          onClick={() => void handleRecheckCli()}
                        >
                          <RefreshCw size={12} />
                          重新检测
                        </button>
                      </>
                    ) : cliStatus?.state === "installed_not_in_path" ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={installingCli}
                          onClick={() => void handleInstallCli()}
                        >
                          <Terminal size={12} />
                          {installingCli
                            ? "配置 PATH 中…"
                            : cliStatus.error_message
                              ? "重试自动配置"
                              : "一键加入 PATH"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={installingCli}
                          onClick={() => void handleInstallCli()}
                        >
                          <RefreshCw size={12} />
                          重新安装
                        </button>
                      </>
                    ) : cliStatus?.state === "configured_pending_shell" ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={installingCli}
                          onClick={() => void handleRecheckCli()}
                        >
                          <RefreshCw size={12} />
                          重新检测
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={installingCli}
                          onClick={() => void handleInstallCli()}
                        >
                          <Terminal size={12} />
                          {installingCli ? "安装中…" : "重新安装"}
                        </button>
                      </>
                    ) : cliStatus?.state === "ready" || cliStatus?.in_path ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            void copyCliSnippet(
                              "wechat-relay latest",
                              "latest",
                              "已复制 CLI 命令：wechat-relay latest"
                            )
                          }
                        >
                          {copiedCliKey === "latest" ? (
                            <>
                              <Check size={12} />
                              已复制
                            </>
                          ) : (
                            <>
                              <Copy size={12} />
                              复制常用命令
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={installingCli}
                          onClick={() => void handleInstallCli()}
                        >
                          <Terminal size={12} />
                          {installingCli ? "安装中…" : "重新安装"}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={installingCli || cliStatus === null}
                        onClick={() => void handleInstallCli()}
                      >
                        <Terminal size={12} />
                        {installingCli ? "安装并配置中…" : "一键安装 CLI"}
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Group 4: Storage & Updates */}
              <div className="settings-group">
                <div className="settings-group-title">存储与更新</div>

                <div className="settings-item">
                  <div className="settings-row">
                    <div>
                      <div className="settings-label">历史自动清理</div>
                      <div className="settings-desc">按天数自动清理过期本地聊天批次。</div>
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
                      `当前版本 v${pkgJson.version} · 启动时会自动检查并在应用内静默下载`}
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

      {/* Confirmation modal */}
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
                {confirmDialog.kind === "clear-all"
                  ? "清空全部历史"
                  : confirmDialog.kind === "delete-multi"
                    ? "批量删除批次"
                    : "删除批次"}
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
                  : confirmDialog.kind === "delete-multi"
                    ? `确定要删除已选中的 ${confirmDialog.ids.length} 个批次吗？此操作不可撤销。`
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
          previewMode,
          batchesCount: batches.length,
          hasActiveBatch: Boolean(activeBatch),
        }}
        onClose={() => setFeedbackOpen(false)}
        onSubmitted={(id, savedContact) =>
          pushToast(
            `${id ? `感谢反馈！已收到（编号 #${id}）` : "感谢反馈，我们已收到！"}${
              savedContact ? "，联系方式已记住" : ""
            }`
          )
        }
      />

      {!isTauriRuntime && (
        <RelayEffectOverlay
          mode="embedded"
          onOpenWorkbench={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}
