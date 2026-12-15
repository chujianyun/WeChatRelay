import React, { useEffect, useRef, useState } from "react";
import { domToJpeg } from "modern-screenshot";

const FEEDBACK_ENDPOINT = "https://admin.wumingai.xyz/api/feedback";
const CONTACT_STORAGE_KEY = "wuming_feedback_contact";
const MAX_SCREENSHOTS = 3;

function loadSavedContact(): string {
  try {
    return localStorage.getItem(CONTACT_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function saveContact(value: string) {
  try {
    const trimmed = value.trim();
    if (trimmed) {
      localStorage.setItem(CONTACT_STORAGE_KEY, trimmed);
    } else {
      localStorage.removeItem(CONTACT_STORAGE_KEY);
    }
  } catch {
    // ignore storage failures
  }
}

export interface FeedbackModalProps {
  open: boolean;
  siteId: string;
  appVersion: string;
  initialScreenshots: string[];
  meta?: Record<string, unknown>;
  onClose: () => void;
  onSubmitted?: (feedbackId?: number, savedContact?: boolean) => void;
}

export async function captureCurrentScreen(): Promise<string | null> {
  try {
    const scale = Math.min(window.devicePixelRatio || 1, 1.5);
    const dataUrl = await domToJpeg(document.body, {
      quality: 0.84,
      scale,
      backgroundColor: getComputedStyle(document.body).backgroundColor || "#ffffff",
      filter: (node) => {
        if (node instanceof HTMLElement && node.dataset.feedbackIgnore === "1") {
          return false;
        }
        return true;
      },
    });
    return dataUrl && dataUrl.startsWith("data:image/") ? dataUrl : null;
  } catch {
    return null;
  }
}

function detectPlatformInfo() {
  const ua = navigator.userAgent || "";
  const plat = (navigator.platform || "").toLowerCase();
  let osName = "Unknown";
  if (plat.includes("mac") || ua.includes("Mac OS X")) osName = "macOS";
  else if (plat.includes("win") || ua.includes("Windows")) osName = "Windows";
  else if (plat.includes("linux") || ua.includes("Linux")) osName = "Linux";

  let osVersion = "";
  const macMatch = ua.match(/Mac OS X ([\d_]+)/);
  const winMatch = ua.match(/Windows NT ([\d.]+)/);
  if (macMatch) osVersion = macMatch[1].replace(/_/g, ".");
  else if (winMatch) osVersion = winMatch[1];

  let arch = "";
  if (/arm64|aarch64/i.test(ua)) arch = "arm64";
  else if (/x86_64|win64|x64|wow64/i.test(ua)) arch = "x64";

  return { osName, osVersion, arch };
}

function compressImageFile(file: File | Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onerror = () => resolve(null);
    reader.onload = () => {
      const src = typeof reader.result === "string" ? reader.result : "";
      if (!src) return resolve(null);
      const img = new Image();
      img.onerror = () => resolve(src.startsWith("data:image/") ? src : null);
      img.onload = () => {
        const maxSide = 1600;
        let { width, height } = img;
        if (width > maxSide || height > maxSide) {
          const ratio = Math.min(maxSide / width, maxSide / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) return resolve(src);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        try {
          resolve(canvas.toDataURL("image/jpeg", 0.85));
        } catch {
          resolve(src);
        }
      };
      img.src = src;
    };
    reader.readAsDataURL(file);
  });
}

export const FeedbackModal: React.FC<FeedbackModalProps> = ({
  open,
  siteId,
  appVersion,
  initialScreenshots,
  meta,
  onClose,
  onSubmitted,
}) => {
  const [content, setContent] = useState("");
  const [contact, setContact] = useState("");
  const [hasSavedContact, setHasSavedContact] = useState(false);
  const [screenshots, setScreenshots] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [zoomSrc, setZoomSrc] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (open) {
      const remembered = loadSavedContact();
      setContent("");
      setContact(remembered);
      setHasSavedContact(Boolean(remembered));
      setError("");
      setSubmitting(false);
      setZoomSrc(null);
      setScreenshots(initialScreenshots.slice(0, MAX_SCREENSHOTS));
      setTimeout(() => textareaRef.current?.focus(), 60);
    }
  }, [open, initialScreenshots]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (zoomSrc) setZoomSrc(null);
        else if (!submitting) onClose();
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        void addImageFiles(files);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("paste", onPaste);
    };
  }, [open, zoomSrc, submitting, onClose]);

  const addImageFiles = async (files: FileList | File[]) => {
    const arr = Array.from(files).filter((f) => f.type.startsWith("image/"));
    if (arr.length === 0) return;
    const encoded: string[] = [];
    for (const f of arr) {
      const url = await compressImageFile(f);
      if (url) encoded.push(url);
    }
    if (encoded.length > 0) {
      setScreenshots((prev) => [...prev, ...encoded].slice(0, MAX_SCREENSHOTS));
    }
  };

  const handleSubmit = async () => {
    const trimmed = content.trim();
    if (!trimmed) {
      setError("请填写您遇到的问题或建议");
      textareaRef.current?.focus();
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const env = detectPlatformInfo();
      const trimmedContact = contact.trim();
      const res = await fetch(FEEDBACK_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Site-Id": siteId,
        },
        body: JSON.stringify({
          site: siteId,
          content: trimmed,
          contact: trimmedContact,
          appVersion,
          osName: env.osName,
          osVersion: env.osVersion,
          arch: env.arch,
          meta: {
            window: `${window.innerWidth}x${window.innerHeight}`,
            ...(meta || {}),
          },
          screenshots,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `提交失败（HTTP ${res.status}）`);
      }
      if (trimmedContact) {
        saveContact(trimmedContact);
      }
      onSubmitted?.(data.id, Boolean(trimmedContact));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "网络异常，提交失败，请稍后重试");
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) return null;

  return (
    <div
      data-feedback-ignore="1"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 9999,
        background: "rgba(15, 23, 42, 0.42)",
        backdropFilter: "blur(3px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="wuming-feedback-title"
        style={{
          width: "100%",
          maxWidth: 480,
          background: "#ffffff",
          color: "#1f2329",
          borderRadius: 16,
          boxShadow: "0 20px 60px rgba(0, 0, 0, 0.22)",
          overflow: "hidden",
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "16px 20px 12px",
            borderBottom: "1px solid #f0f1f5",
          }}
        >
          <div
            id="wuming-feedback-title"
            style={{ fontSize: 16, fontWeight: 600, color: "#111827" }}
          >
            问题反馈
          </div>
          <button
            type="button"
            aria-label="关闭"
            disabled={submitting}
            onClick={onClose}
            style={{
              width: 28,
              height: 28,
              border: "none",
              background: "transparent",
              borderRadius: 8,
              color: "#6b7280",
              fontSize: 18,
              lineHeight: 1,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            ×
          </button>
        </div>

        {/* Body */}
        <div style={{ padding: "14px 20px 18px", display: "flex", flexDirection: "column", gap: 14 }}>
          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: "#6b7280" }}>
            如果您在使用过程中遇到任何问题，请随时反馈给我们。您的反馈将帮助我们不断改进和优化产品。
          </p>

          <textarea
            ref={textareaRef}
            value={content}
            onChange={(e) => {
              setContent(e.target.value);
              if (error) setError("");
            }}
            placeholder="请描述您遇到的问题、复现步骤或改进建议..."
            rows={5}
            maxLength={5000}
            style={{
              width: "100%",
              boxSizing: "border-box",
              resize: "vertical",
              minHeight: 108,
              padding: "10px 12px",
              fontSize: 13.5,
              lineHeight: 1.6,
              color: "#111827",
              background: "#ffffff",
              border: "1.5px solid #22c55e",
              borderRadius: 10,
              outline: "none",
              fontFamily: "inherit",
            }}
          />

          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <input
              type="text"
              value={contact}
              onChange={(e) => setContact(e.target.value)}
              placeholder="联系方式（选填，微信或邮箱，填一次后续自动记住）"
              maxLength={120}
              style={{
                width: "100%",
                boxSizing: "border-box",
                height: 36,
                padding: "0 12px",
                fontSize: 13,
                color: "#111827",
                background: "#f9fafb",
                border: "1px solid #e5e7eb",
                borderRadius: 8,
                outline: "none",
                fontFamily: "inherit",
              }}
            />
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                fontSize: 11.5,
                color: "#6b7280",
                paddingLeft: 2,
              }}
            >
              <span>
                {hasSavedContact && contact.trim()
                  ? "已自动填入上次保存的联系方式，可直接修改或清空"
                  : "选填：填写一次后本机将自动记住，下次反馈无需重复填写"}
              </span>
              {contact.trim() && (
                <button
                  type="button"
                  onClick={() => {
                    setContact("");
                    setHasSavedContact(false);
                    saveContact("");
                  }}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "#6b7280",
                    fontSize: 11.5,
                    cursor: "pointer",
                    padding: "0 2px",
                    textDecoration: "underline",
                  }}
                >
                  清空
                </button>
              )}
            </div>
          </div>

          <div>
            <div style={{ fontSize: 13, fontWeight: 500, color: "#374151", marginBottom: 8 }}>
              屏幕截图（最多 {MAX_SCREENSHOTS} 张）：
            </div>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              {screenshots.map((src, idx) => (
                <div
                  key={idx}
                  style={{
                    position: "relative",
                    width: 112,
                    height: 88,
                    borderRadius: 10,
                    border: "1px solid #e5e7eb",
                    overflow: "hidden",
                    background: "#f8fafc",
                    flexShrink: 0,
                  }}
                >
                  <img
                    src={src}
                    alt={`截图 ${idx + 1}`}
                    onClick={() => setZoomSrc(src)}
                    style={{
                      width: "100%",
                      height: "100%",
                      objectFit: "cover",
                      cursor: "zoom-in",
                      display: "block",
                    }}
                  />
                  <button
                    type="button"
                    aria-label="移除截图"
                    onClick={() => setScreenshots((prev) => prev.filter((_, i) => i !== idx))}
                    style={{
                      position: "absolute",
                      top: 4,
                      right: 4,
                      width: 20,
                      height: 20,
                      borderRadius: "50%",
                      border: "none",
                      background: "rgba(17, 24, 39, 0.72)",
                      color: "#ffffff",
                      fontSize: 12,
                      lineHeight: 1,
                      cursor: "pointer",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}

              {screenshots.length < MAX_SCREENSHOTS && (
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => fileInputRef.current?.click()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      fileInputRef.current?.click();
                    }
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    if (e.dataTransfer.files?.length) {
                      void addImageFiles(e.dataTransfer.files);
                    }
                  }}
                  style={{
                    width: 120,
                    height: 88,
                    borderRadius: 10,
                    border: `1.5px dashed ${dragOver ? "#22c55e" : "#d1d5db"}`,
                    background: dragOver ? "#f0fdf4" : "#fafafa",
                    color: "#9ca3af",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                    textAlign: "center",
                    padding: "6px 8px",
                    boxSizing: "border-box",
                    cursor: "pointer",
                    fontSize: 11,
                    lineHeight: 1.35,
                  }}
                >
                  <span style={{ fontSize: 18, lineHeight: 1, marginBottom: 4 }}>+</span>
                  <span>点击添加，或拖拽/粘贴图片</span>
                </div>
              )}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files?.length) {
                  void addImageFiles(e.target.files);
                }
                e.target.value = "";
              }}
            />
          </div>

          {error && (
            <div style={{ fontSize: 12.5, color: "#dc2626", marginTop: -4 }}>{error}</div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 10,
            padding: "12px 20px 16px",
            borderTop: "1px solid #f0f1f5",
          }}
        >
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            style={{
              height: 34,
              padding: "0 18px",
              borderRadius: 8,
              border: "none",
              background: "#f3f4f6",
              color: "#374151",
              fontSize: 13.5,
              fontWeight: 500,
              cursor: submitting ? "default" : "pointer",
            }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={submitting || !content.trim()}
            onClick={() => void handleSubmit()}
            style={{
              height: 34,
              padding: "0 18px",
              borderRadius: 8,
              border: "none",
              background: submitting || !content.trim() ? "#e5e7eb" : "#16a34a",
              color: submitting || !content.trim() ? "#9ca3af" : "#ffffff",
              fontSize: 13.5,
              fontWeight: 500,
              cursor: submitting || !content.trim() ? "not-allowed" : "pointer",
            }}
          >
            {submitting ? "提交中..." : "提交"}
          </button>
        </div>
      </div>

      {zoomSrc && (
        <div
          onClick={() => setZoomSrc(null)}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 10000,
            background: "rgba(0, 0, 0, 0.85)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
            cursor: "zoom-out",
          }}
        >
          <img
            src={zoomSrc}
            alt="截图大图预览"
            style={{
              maxWidth: "94vw",
              maxHeight: "90vh",
              borderRadius: 8,
              boxShadow: "0 12px 40px rgba(0,0,0,0.5)",
            }}
          />
        </div>
      )}
    </div>
  );
};
