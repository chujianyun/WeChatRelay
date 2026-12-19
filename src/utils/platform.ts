export const isMacPlatform: boolean =
  typeof navigator !== "undefined" &&
  /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || "");

export const isTauriRuntime: boolean =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const MOD_KEY = isMacPlatform ? "⌘" : "Ctrl+";
export const SHIFT_MOD_KEY = isMacPlatform ? "⌘⇧" : "Ctrl+Shift+";

export const SHORTCUTS = {
  copy: `${MOD_KEY}C`,
  paste: `${MOD_KEY}V`,
  redact: `${SHIFT_MOD_KEY}R`,
  restore: `${SHIFT_MOD_KEY}V`,
  settings: `${MOD_KEY},`,
};

export function formatBatchTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfDate) / (24 * 3600 * 1000));

  if (diffDays === 0) return hhmm;
  if (diffDays === 1) return `昨天 ${hhmm}`;
  if (date.getFullYear() === now.getFullYear()) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hhmm}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
