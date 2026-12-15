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
  const [capturing, setCapturing] = useState(false);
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
      setCapturing(false);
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

  const handleCaptureWindow = async () => {
    if (capturing || screenshots.length >= MAX_SCREENSHOTS) return;
    setCapturing(true);
    try {
      const shot = await captureCurrentScreen();
      if (shot) {
        setScreenshots((prev) => [...prev, shot].slice(0, MAX_SCREENSHOTS));
      } else {
        setError("截取当前窗口失败，可手动粘贴或拖入截图");
      }
    } finally {
      setCapturing(false);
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
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="wuming-feedback-title"
        className="modal-card"
      >
        <div className="modal-header">
          <div id="wuming-feedback-title" className="modal-title">
            问题反馈
          </div>
          <button
            type="button"
            aria-label="关闭"
            disabled={submitting}
            onClick={onClose}
            className="icon-btn"
          >
            ×
          </button>
        </div>

        <div className="modal-body">
          <p className="modal-desc">
            如果您在使用过程中遇到任何问题，请随时反馈给我们。默认不会自动截取屏幕内容。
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
            className="field-textarea"
          />

          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <input
              type="text"
              value={contact}
              onChange={(e) => setContact(e.target.value)}
              placeholder="联系方式（选填，微信或邮箱，填一次后续自动记住）"
              maxLength={120}
              className="field-input"
            />
            <div className="field-hint-row">
              <span>
                {hasSavedContact && contact.trim()
                  ? "已自动填入上次保存的联系方式，可直接修改或清空"
                  : "选填：填写一次后本机将自动记住，下次反馈无需重复填写"}
              </span>
              {contact.trim() && (
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    setContact("");
                    setHasSavedContact(false);
                    saveContact("");
                  }}
                >
                  清空
                </button>
              )}
            </div>
          </div>

          <div>
            <div className="feedback-shot-header">
              <span className="feedback-shot-title">
                屏幕截图（选填，最多 {MAX_SCREENSHOTS} 张）
              </span>
              {screenshots.length < MAX_SCREENSHOTS && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={capturing}
                  onClick={() => void handleCaptureWindow()}
                >
                  {capturing ? "截图中…" : "添加当前窗口截图"}
                </button>
              )}
            </div>

            <div className="feedback-privacy-tip">
              请勿上传包含未脱敏聊天记录的截图，建议先开启脱敏或仅截取故障区域。
            </div>

            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 8 }}>
              {screenshots.map((src, idx) => (
                <div key={idx} className="shot-thumb">
                  <img
                    src={src}
                    alt={`截图 ${idx + 1}`}
                    onClick={() => setZoomSrc(src)}
                  />
                  <button
                    type="button"
                    aria-label="移除截图"
                    className="shot-remove"
                    onClick={() => setScreenshots((prev) => prev.filter((_, i) => i !== idx))}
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
                  className={`shot-dropzone ${dragOver ? "drag-over" : ""}`}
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

          {error && <div className="feedback-error">{error}</div>}
        </div>

        <div className="modal-footer">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="btn"
          >
            取消
          </button>
          <button
            type="button"
            disabled={submitting || !content.trim()}
            onClick={() => void handleSubmit()}
            className="btn btn-primary"
          >
            {submitting ? "提交中..." : "提交"}
          </button>
        </div>
      </div>

      {zoomSrc && (
        <div className="shot-zoom-backdrop" onClick={() => setZoomSrc(null)}>
          <img src={zoomSrc} alt="截图大图预览" />
        </div>
      )}
    </div>
  );
};
