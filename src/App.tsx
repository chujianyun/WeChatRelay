import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowUpCircle,
  Check,
  Clipboard,
  Copy,
  Eye,
  FileText,
  HelpCircle,
  RefreshCw,
  RotateCcw,
  Shield,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  AppSettings,
  BatchSummary,
  ChatBatch,
  ImportOutcome,
  OutputFormat,
  SkillInstallReport,
  UpdateCheckResult,
} from "./types";
import { FeedbackModal, captureCurrentScreen } from "./FeedbackModal";
import pkgJson from "../package.json";

const PROMPT_PRESETS = [
  { label: "无前缀", value: "" },
  {
    label: "整理跟进纪要",
    value: "请基于以下微信聊天记录整理结构化跟进纪要（含核心结论、待办事项与负责人）：",
  },
  {
    label: "起草高情商回复",
    value: "请结合以下微信上下文，为我起草 2 版得体、简洁的回复建议：",
  },
  {
    label: "提取关键信息",
    value: "请从以下聊天记录中提取关键事实、时间节点与风险点：",
  },
];

export default function App() {
  const [batches, setBatches] = useState<BatchSummary[]>([]);
  const [activeBatch, setActiveBatch] = useState<ChatBatch | null>(null);
  const [format, setFormat] = useState<OutputFormat>("markdown");
  const [rendered, setRendered] = useState("");
  const [tokens, setTokens] = useState(0);
  const [statusMsg, setStatusMsg] = useState(
    "就绪：在微信中多选转发到 WeChatRelay，默认自动复制标准 Markdown 到剪贴板"
  );
  const [restoreInput, setRestoreInput] = useState("");
  const [restoreOutput, setRestoreOutput] = useState("");
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [copiedFlag, setCopiedFlag] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackShots, setFeedbackShots] = useState<string[]>([]);
  const [capturingFeedback, setCapturingFeedback] = useState(false);

  const handleOpenFeedback = async () => {
    if (capturingFeedback) return;
    setCapturingFeedback(true);
    try {
      const shot = await captureCurrentScreen();
      setFeedbackShots(shot ? [shot] : []);
    } finally {
      setCapturingFeedback(false);
      setFeedbackOpen(true);
    }
  };

  const refreshList = async (selectId?: string) => {
    const list = await invoke<BatchSummary[]>("list_batches", { limit: 30 });
    setBatches(list);
    const targetId = selectId ?? activeBatch?.id ?? list[0]?.id;
    if (targetId) {
      await loadBatch(targetId, format);
    } else {
      setActiveBatch(null);
      setRendered("");
      setTokens(0);
    }
  };

  const loadBatch = async (batchId: string, fmt: OutputFormat) => {
    const batch = await invoke<ChatBatch>("get_batch", { batchId });
    const [out, est] = await invoke<[string, number]>("render_output", {
      batchId,
      format: fmt,
    });
    setActiveBatch(batch);
    setRendered(out);
    setTokens(est);
  };

  useEffect(() => {
    void invoke<AppSettings>("get_settings").then((s) => {
      setSettings(s);
      setFormat(s.default_format);
    });
    void refreshList();

    const unlistenPromise = listen<ImportOutcome>("inbox-imported", (event) => {
      const outcome = event.payload;
      setActiveBatch(outcome.batch);
      setRendered(outcome.rendered_output);
      setTokens(outcome.estimated_tokens);
      setStatusMsg(outcome.summary_line);
      void refreshList(outcome.batch.id);
    });

    const unlistenUpdatePromise = listen<UpdateCheckResult>(
      "update-available",
      (event) => {
        if (event.payload.has_update) {
          setUpdateInfo(event.payload);
        }
      }
    );

    return () => {
      void unlistenPromise.then((fn) => fn());
      void unlistenUpdatePromise.then((fn) => fn());
    };
  }, []);

  const handleToggleRedact = async () => {
    if (!activeBatch) return;
    const outcome = await invoke<ImportOutcome>("set_redacted", {
      batchId: activeBatch.id,
      redacted: !activeBatch.redacted,
    });
    setActiveBatch(outcome.batch);
    setRendered(outcome.rendered_output);
    setTokens(outcome.estimated_tokens);
    setStatusMsg(outcome.summary_line);
    void refreshList(outcome.batch.id);
  };

  const handleToggleMessage = async (msgId: string, selected: boolean) => {
    if (!activeBatch) return;
    const outcome = await invoke<ImportOutcome>("set_message_selected", {
      batchId: activeBatch.id,
      messageId: msgId,
      selected,
    });
    setActiveBatch(outcome.batch);
    setRendered(outcome.rendered_output);
    setTokens(outcome.estimated_tokens);
    setStatusMsg(outcome.summary_line);
  };

  const handleRunOcr = async () => {
    if (!activeBatch) return;
    setStatusMsg("正在使用系统离线 OCR 识别图片文字…");
    try {
      const outcome = await invoke<ImportOutcome>("run_ocr", {
        batchId: activeBatch.id,
      });
      setActiveBatch(outcome.batch);
      setRendered(outcome.rendered_output);
      setTokens(outcome.estimated_tokens);
      setStatusMsg(`OCR 完成 · ${outcome.summary_line}`);
    } catch (e) {
      setStatusMsg(`OCR 失败: ${String(e)}`);
    }
  };

  const handleCopy = async () => {
    if (!activeBatch) return;
    const text = await invoke<string>("copy_rendered", {
      batchId: activeBatch.id,
      format,
    });
    setRendered(text);
    setCopiedFlag(true);
    setStatusMsg(`已复制 ${format.toUpperCase()} 到剪贴板`);
    setTimeout(() => setCopiedFlag(false), 1200);
  };

  const handleFormatChange = async (next: OutputFormat) => {
    setFormat(next);
    if (activeBatch) {
      await loadBatch(activeBatch.id, next);
    }
  };

  const handlePromptPreset = async (value: string) => {
    if (!activeBatch) return;
    const outcome = await invoke<ImportOutcome>("set_prompt_prefix", {
      batchId: activeBatch.id,
      promptPrefix: value || null,
    });
    setActiveBatch(outcome.batch);
    setRendered(outcome.rendered_output);
    setTokens(outcome.estimated_tokens);
    setStatusMsg(outcome.summary_line);
  };

  const handleImportClipboard = async () => {
    try {
      const outcome = await invoke<ImportOutcome>("import_from_clipboard");
      setActiveBatch(outcome.batch);
      setRendered(outcome.rendered_output);
      setTokens(outcome.estimated_tokens);
      setStatusMsg(outcome.summary_line);
      void refreshList(outcome.batch.id);
    } catch (e) {
      setStatusMsg(`剪贴板导入失败: ${String(e)}`);
    }
  };

  const handleInstallSkill = async () => {
    const report = await invoke<SkillInstallReport>("install_skill");
    setStatusMsg(
      `Agent Skill v${report.version} 已安装到 ${report.installed_paths.join(", ")}`
    );
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    setStatusMsg("正在检查新版本…");
    try {
      const res = await invoke<UpdateCheckResult>("check_update");
      if (res.has_update) {
        setUpdateInfo(res);
        setStatusMsg(`发现新版本 v${res.latest_version}（当前 v${res.current_version}）`);
      } else {
        setUpdateInfo(null);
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

  const handleRestore = async () => {
    if (!activeBatch || !restoreInput.trim()) return;
    const restored = await invoke<string>("restore_text", {
      batchId: activeBatch.id,
      text: restoreInput,
    });
    setRestoreOutput(restored);
  };

  const handleDelete = async (batchId: string) => {
    await invoke("delete_batch", { batchId });
    await refreshList();
  };

  const toggleAutoCopy = async () => {
    if (!settings) return;
    const next = { ...settings, auto_copy_markdown: !settings.auto_copy_markdown };
    await invoke("save_settings", { settings: next });
    setSettings(next);
    setStatusMsg(
      next.auto_copy_markdown
        ? "已开启：转发后默认自动复制 Markdown 到剪贴板"
        : "已关闭：转发后不自动覆盖剪贴板"
    );
  };

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="sidebar-header">
          <div className="brand">
            <span className="brand-dot" />
            WeChatRelay
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              className="btn"
              onClick={() => void handleCheckUpdate()}
              disabled={checkingUpdate}
              title="检查软件更新"
            >
              <ArrowUpCircle size={13} />
              {checkingUpdate ? "检查中" : "更新"}
            </button>
            <button className="btn" onClick={handleInstallSkill} title="安装/更新 Agent Skill">
              <Sparkles size={13} />
              Skill
            </button>
          </div>
        </div>

        <div className="sidebar-actions">
          <button className="btn" style={{ flex: 1 }} onClick={handleImportClipboard}>
            <Clipboard size={13} />
            从剪贴板导入
          </button>
          <button
            className="btn"
            onClick={() => void refreshList()}
            title="刷新批次列表"
          >
            <RefreshCw size={13} />
          </button>
        </div>

        <div className="batch-list">
          {batches.map((item) => (
            <div
              key={item.id}
              className={`batch-item ${activeBatch?.id === item.id ? "active" : ""}`}
              onClick={() => void loadBatch(item.id, format)}
            >
              <div className="batch-title">
                <span>{item.title}</span>
                {item.redacted && <span className="badge badge-amber">已脱敏</span>}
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
              onClick={handleToggleRedact}
              disabled={!activeBatch}
            >
              <Shield size={14} />
              {activeBatch?.redacted ? "已脱敏（点此切回原文）" : "一键脱敏"}
            </button>

            <button
              className="btn"
              onClick={handleRunOcr}
              disabled={!activeBatch || activeBatch.attachments.length === 0}
            >
              <Eye size={14} />
              离线图片 OCR
            </button>

            <select
              className="btn"
              value={format}
              onChange={(e) => void handleFormatChange(e.target.value as OutputFormat)}
            >
              <option value="markdown">Markdown</option>
              <option value="xml">XML Context</option>
              <option value="plain">纯文本</option>
            </select>

            <select
              className="btn"
              value={activeBatch?.prompt_prefix ?? ""}
              onChange={(e) => void handlePromptPreset(e.target.value)}
              disabled={!activeBatch}
            >
              {PROMPT_PRESETS.map((p) => (
                <option key={p.label} value={p.value}>
                  提示词：{p.label}
                </option>
              ))}
            </select>
          </div>

          <div className="toolbar-group">
            {settings && (
              <button className="btn" onClick={toggleAutoCopy}>
                {settings.auto_copy_markdown ? "✓ 自动复制 MD" : "自动复制已关"}
              </button>
            )}
            <button
              className="btn btn-primary"
              onClick={handleCopy}
              disabled={!activeBatch}
            >
              {copiedFlag ? <Check size={14} /> : <Copy size={14} />}
              {copiedFlag ? "已复制" : "复制给 AI"}
            </button>
            {activeBatch && (
              <button
                className="btn"
                onClick={() => void handleDelete(activeBatch.id)}
                title="删除当前批次"
              >
                <Trash2 size={14} />
              </button>
            )}
            <button
              className="btn"
              onClick={() => void handleOpenFeedback()}
              disabled={capturingFeedback}
              title="问题反馈（自动截取当前界面）"
              aria-label="问题反馈"
            >
              <HelpCircle size={14} />
            </button>
          </div>
        </div>

        {updateInfo?.has_update && (
          <div className="update-banner">
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <ArrowUpCircle size={15} />
              <strong>
                发现新版本 v{updateInfo.latest_version}
              </strong>
              <span>
                （当前 v{updateInfo.current_version}）
                {updateInfo.notes ? ` · ${updateInfo.notes}` : ""}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <button
                className="btn btn-primary"
                onClick={() => void handleOpenExternal(updateInfo.download_url)}
              >
                立即下载更新
              </button>
              <button
                className="btn"
                onClick={() => void handleOpenExternal(updateInfo.release_url)}
              >
                更新日志
              </button>
              <button
                className="btn"
                onClick={() => setUpdateInfo(null)}
                title="稍后提醒"
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}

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
                      <div style={{ flex: 1 }}>
                        {(msg.speaker || msg.timestamp) && (
                          <div className="msg-head">
                            <span>{msg.speaker ?? "消息"}</span>
                            {msg.timestamp && (
                              <span className="msg-time">{msg.timestamp}</span>
                            )}
                            {msg.is_noise && (
                              <span className="badge badge-amber">已默认折叠噪音</span>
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
                      ? `已替换 ${activeBatch.redaction_map.length} 处敏感词`
                      : "原文"}
                  </span>
                </div>
                <div className="pane-body">
                  <textarea className="preview-box" readOnly value={rendered} />
                </div>
              </section>
            </div>

            {activeBatch.redaction_map.length > 0 && (
              <div className="restore-panel">
                <div style={{ fontWeight: 600, fontSize: 12 }}>
                  AI 回复一键还原（将 [人物A] / [金额1] 等占位符恢复为真实内容）
                </div>
                <div className="restore-grid">
                  <textarea
                    className="restore-input"
                    placeholder="粘贴 AI 生成的含脱敏占位符的回复…"
                    value={restoreInput}
                    onChange={(e) => setRestoreInput(e.target.value)}
                  />
                  <button className="btn btn-primary" onClick={handleRestore}>
                    <RotateCcw size={13} />
                    一键还原
                  </button>
                  <textarea
                    className="restore-input"
                    readOnly
                    placeholder="还原后的真实内容会显示在这里"
                    value={restoreOutput}
                  />
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="empty-state">
            <div style={{ fontSize: 16, fontWeight: 600, color: "#111827" }}>
              从微信多选转发 → 选择「WeChatRelay」
            </div>
            <div>
              自动解压聊天记录、以标准 Markdown 写入剪贴板，同时通过{" "}
              <code>wechat-relay latest</code> 供你的 AI Agent 直接调用。
            </div>
          </div>
        )}
      </main>

      <FeedbackModal
        open={feedbackOpen}
        siteId="relay"
        appVersion={pkgJson.version}
        initialScreenshots={feedbackShots}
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
