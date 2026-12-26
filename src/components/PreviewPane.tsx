import React from "react";
import type { ChatBatch, OutputFormat, RedactionEntry } from "../types";
import { formatBatchTime } from "../utils/platform";

export type PreviewMode = "preview" | "source";

interface PreviewPaneProps {
  batch: ChatBatch;
  format: OutputFormat;
  rendered: string;
  mode: PreviewMode;
  onPlaceholderClick: (entry: RedactionEntry, rect: DOMRect) => void;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function applyClientRedaction(
  text: string,
  redacted: boolean,
  entries: RedactionEntry[]
): string {
  if (!redacted || !text) return text;
  const active = entries
    .filter((e) => !e.excluded && e.original.length > 0 && e.placeholder.trim().length > 0)
    .sort((a, b) => b.original.length - a.original.length);
  if (active.length === 0) return text;
  let out = text;
  for (const e of active) {
    out = out.split(e.original).join(e.placeholder);
  }
  return out;
}

function renderWithInteractivePlaceholders(
  text: string,
  redacted: boolean,
  entries: RedactionEntry[],
  onPlaceholderClick: (entry: RedactionEntry, rect: DOMRect) => void
): React.ReactNode {
  if (!redacted || !text) return text;
  const active = entries.filter((e) => !e.excluded && e.placeholder.trim().length > 0);
  if (active.length === 0) return text;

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
        title={`点击查看或排除 · 原词：${entry.original}`}
        onClick={(ev) => {
          ev.stopPropagation();
          onPlaceholderClick(entry, ev.currentTarget.getBoundingClientRect());
        }}
      >
        {part}
      </mark>
    );
  });
}

function renderSourceWithSyntaxTint(
  rendered: string,
  format: OutputFormat,
  redacted: boolean,
  entries: RedactionEntry[],
  onPlaceholderClick: (entry: RedactionEntry, rect: DOMRect) => void
) {
  const lines = rendered.split("\n");
  return lines.map((line, i) => {
    const isLast = i === lines.length - 1;
    const content = renderWithInteractivePlaceholders(
      line,
      redacted,
      entries,
      onPlaceholderClick
    );

    let cls = "";
    if (format === "markdown") {
      if (line.startsWith("# ") || line.startsWith("### ")) cls = "md-line-h";
      else if (line.startsWith("> > ")) cls = "md-line-quote-2";
      else if (line.startsWith("> ")) cls = "md-line-quote";
      else if (line.startsWith("**") && line.includes("**")) cls = "md-line-speaker";
      else if (line === "---") cls = "md-line-meta";
    } else if (format === "xml") {
      const trimmed = line.trim();
      if (
        trimmed.startsWith("<wechat_context") ||
        trimmed === "</wechat_context>" ||
        trimmed === "<messages>" ||
        trimmed === "</messages>" ||
        trimmed.startsWith("<missing_attachments") ||
        trimmed === "</missing_attachments>"
      ) {
        cls = "md-line-meta";
      } else if (trimmed.includes('depth="2"')) {
        cls = "md-line-quote-2";
      } else if (trimmed.includes('depth="1"') || trimmed.includes('depth="')) {
        cls = "md-line-quote";
      }
    } else if (format === "plain") {
      if (line.startsWith("    | ")) cls = "md-line-quote-2";
      else if (line.startsWith("  | ")) cls = "md-line-quote";
    }

    return (
      <React.Fragment key={i}>
        {cls ? <span className={cls}>{content}</span> : content}
        {!isLast ? "\n" : null}
      </React.Fragment>
    );
  });
}

export const PreviewPane: React.FC<PreviewPaneProps> = ({
  batch,
  format,
  rendered,
  mode,
  onPlaceholderClick,
}) => {
  if (mode === "source") {
    return (
      <div className="preview-rendered">
        {renderSourceWithSyntaxTint(
          rendered,
          format,
          batch.redacted,
          batch.redaction_map,
          onPlaceholderClick
        )}
      </div>
    );
  }

  const selectedMsgs = batch.messages.filter((m) => m.selected);
  const selectedAtts = batch.attachments.filter((a) => a.selected);
  const ocrAtts = batch.include_ocr
    ? selectedAtts.filter((a) => a.kind === "image" && (a.ocr_text?.trim().length ?? 0) > 0)
    : [];

  const displayTitle = applyClientRedaction(batch.title, batch.redacted, batch.redaction_map);
  const formatLabel = format === "markdown" ? "MD" : format === "xml" ? "XML" : "纯文本";

  return (
    <div className="preview-reader">
      <div className="reader-head">
        <div className="reader-title">
          {renderWithInteractivePlaceholders(
            displayTitle,
            batch.redacted,
            batch.redaction_map,
            onPlaceholderClick
          )}
        </div>
        <div className="reader-sub nums">
          <span>{formatBatchTime(batch.created_at)}</span>
          <span>·</span>
          <span>{selectedMsgs.length} 条消息</span>
          <span>·</span>
          <span>{selectedAtts.length} 个附件</span>
          <span className={`badge ${batch.redacted ? "badge-amber" : ""}`}>
            {batch.redacted ? "已脱敏" : "原文模式"}
          </span>
          <span className="badge">复制格式：{formatLabel}</span>
        </div>
      </div>

      {selectedMsgs.length === 0 ? (
        <div style={{ color: "var(--muted)", fontSize: 12, padding: "18px 4px" }}>
          当前未勾选任何消息，请在左栏勾选需要发送给 AI 的对话。
        </div>
      ) : (
        selectedMsgs.map((msg) => {
          const sp = msg.speaker
            ? applyClientRedaction(msg.speaker, batch.redacted, batch.redaction_map)
            : null;
          const body = applyClientRedaction(msg.content, batch.redacted, batch.redaction_map);
          const depth = msg.depth ?? 0;
          const nestedClass =
            depth >= 2 ? " reader-nested-2" : depth === 1 ? " reader-nested-1" : "";
          return (
            <div key={msg.id} className={`reader-msg${nestedClass}`}>
              {(sp || msg.timestamp) && (
                <div className="reader-msg-head">
                  {sp && (
                    <span className="reader-msg-speaker">
                      {renderWithInteractivePlaceholders(
                        sp,
                        batch.redacted,
                        batch.redaction_map,
                        onPlaceholderClick
                      )}
                    </span>
                  )}
                  {msg.timestamp && <span className="msg-time">{msg.timestamp}</span>}
                  {depth === 1 && <span className="badge">引用 L1</span>}
                  {depth >= 2 && <span className="badge badge-blue">引用 L{depth}</span>}
                </div>
              )}
              <div className="reader-msg-content">
                {renderWithInteractivePlaceholders(
                  body,
                  batch.redacted,
                  batch.redaction_map,
                  onPlaceholderClick
                )}
              </div>
            </div>
          );
        })
      )}

      {ocrAtts.length > 0 && (
        <>
          <div className="reader-section-title">图片文字识别（OCR）</div>
          {ocrAtts.map((att) => {
            const name = applyClientRedaction(
              att.file_name,
              batch.redacted,
              batch.redaction_map
            );
            const text = applyClientRedaction(
              att.ocr_text?.trim() ?? "",
              batch.redacted,
              batch.redaction_map
            );
            return (
              <div key={att.id} className="reader-ocr-card">
                <div className="reader-ocr-head">
                  图片 OCR ·{" "}
                  {renderWithInteractivePlaceholders(
                    name,
                    batch.redacted,
                    batch.redaction_map,
                    onPlaceholderClick
                  )}
                </div>
                <div className="reader-ocr-body">
                  {renderWithInteractivePlaceholders(
                    text,
                    batch.redacted,
                    batch.redaction_map,
                    onPlaceholderClick
                  )}
                </div>
              </div>
            );
          })}
        </>
      )}

      {selectedAtts.length > 0 && (
        <>
          <div className="reader-section-title">附件（本地路径）</div>
          <div className="reader-attach-list">
            {selectedAtts.map((att) => (
              <div key={att.id}>
                [{att.kind === "image" ? "图片" : att.kind === "video" ? "视频" : att.kind === "audio" ? "音频" : "文件"}]{" "}
                <code>{att.file_name}</code>
              </div>
            ))}
          </div>
        </>
      )}

      {(batch.missing_attachments?.length ?? 0) > 0 && (
        <>
          <div className="reader-section-title">
            微信未导出附件提醒（{batch.missing_attachments!.length} 个）
          </div>
          <div className="missing-att-banner" style={{ marginBottom: 0 }}>
            {batch.missing_attachments!.map((name) => {
              const display = applyClientRedaction(name, batch.redacted, batch.redaction_map);
              return (
                <div key={name}>
                  • <code>{display}</code>（微信未随转发打包，请先在微信内下载后重转）
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
};
