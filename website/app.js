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

  function detectMacArchByWebGL() {
    try {
      const canvas = document.createElement("canvas");
      const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
      if (!gl) return null;
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      const renderer = ext
        ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
        : gl.getParameter(gl.RENDERER);
      if (typeof renderer === "string") {
        if (/Apple\s+M\d|Apple\s+GPU/i.test(renderer)) return "arm";
        if (/Intel/i.test(renderer)) return "x86";
      }
    } catch {}
    return null;
  }

  async function detectPlatformKey() {
    const ua = navigator.userAgent || "";
    const isWin = /Windows/i.test(ua);
    const isMac = /Macintosh|Mac OS X/i.test(ua);

    let arch = "";
    try {
      if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
        const info = await navigator.userAgentData.getHighEntropyValues([
          "architecture",
          "platform",
        ]);
        arch = (info.architecture || "").toLowerCase();
      }
    } catch {}

    if (isMac) {
      if (arch.includes("arm")) return "mac-arm64";
      if (arch.includes("x86")) return "mac-intel";
      const glArch = detectMacArchByWebGL();
      if (glArch === "x86") return "mac-intel";
      return "mac-arm64";
    }

    if (isWin) {
      if (arch.includes("arm") || /ARM64|aarch64/i.test(ua)) return "win-arm64";
      return "win-x64";
    }

    return null;
  }

  const labels = {
    "mac-arm64": {
      cta: "下载 macOS Apple 芯片版 (.dmg)",
      note: "已识别当前设备：macOS Apple Silicon（M 系列）· 同步提供 Intel Mac 与 Windows 版",
    },
    "mac-intel": {
      cta: "下载 macOS Intel 芯片版 (.dmg)",
      note: "已识别当前设备：macOS Intel 芯片 · 同步提供 Apple Silicon 与 Windows 版",
    },
    "win-x64": {
      cta: "下载 Windows 64 位主力版 (.exe)",
      note: "已识别当前设备：Windows x64 · 同步提供 Windows ARM64 与 macOS 版",
    },
    "win-arm64": {
      cta: "下载 Windows ARM64 原生版",
      note: "已识别当前设备：Windows ARM64 · 同步提供 Windows x64 与 macOS 版",
    },
  };

  detectPlatformKey().then((platformKey) => {
    const primaryBtn = document.getElementById("hero-primary-download");
    const primaryNote = document.getElementById("hero-platform-note");

    if (platformKey && labels[platformKey]) {
      if (primaryBtn) primaryBtn.textContent = labels[platformKey].cta;
      if (primaryNote) primaryNote.textContent = labels[platformKey].note;
    }

    document.querySelectorAll(".dl-card[data-platform]").forEach((card) => {
      const matched = platformKey && card.getAttribute("data-platform") === platformKey;
      card.classList.toggle("recommended", Boolean(matched));
      const badge = card.querySelector(".dl-rec-badge");
      if (badge) badge.hidden = !matched;
      const btn = card.querySelector(".dl-btn");
      if (btn) btn.classList.toggle("btn-primary", Boolean(matched));
    });
  });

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
