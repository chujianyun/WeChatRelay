(() => {
  const modes = ["system", "light", "dark"];
  const toggleBtn = document.getElementById("theme-toggle");

  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      const current = window.getThemeMode ? window.getThemeMode() : "system";
      const next = modes[(modes.indexOf(current) + 1) % modes.length];
      if (window.setThemeMode) window.setThemeMode(next);
    });
  }

  // Smart platform detection for hero primary download button
  const primaryBtn = document.getElementById("hero-primary-download");
  const primaryNote = document.getElementById("hero-platform-note");
  const ua = navigator.userAgent || "";
  const isWin = /Windows/i.test(ua);
  const isMac = /Macintosh|Mac OS X/i.test(ua);

  if (primaryBtn && primaryNote) {
    if (isWin) {
      primaryBtn.textContent = "下载 Windows 64 位版本";
      primaryBtn.setAttribute("href", "#downloads");
      primaryNote.textContent = "已识别 Windows 平台 · 推荐 x64 主力版（同步提供 ARM64 与 macOS 版）";
    } else if (isMac) {
      primaryBtn.textContent = "下载 macOS 版（M 芯片 / Intel）";
      primaryBtn.setAttribute("href", "#downloads");
      primaryNote.textContent = "支持 macOS 12+（区分 Apple Silicon 与 Intel）及 Windows 10/11 · 完全本地离线";
    }
  }

  // Copy CLI command helper
  document.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const text = btn.getAttribute("data-copy");
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = "已复制";
        setTimeout(() => {
          btn.textContent = orig;
        }, 1200);
      } catch {}
    });
  });
})();
