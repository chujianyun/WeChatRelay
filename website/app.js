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

  // Sticky navbar hairline border on scroll
  const nav = document.querySelector(".site-nav");
  if (nav) {
    const syncNavBorder = () => {
      nav.classList.toggle("is-scrolled", window.scrollY > 8);
    };
    syncNavBorder();
    window.addEventListener("scroll", syncNavBorder, { passive: true });
  }

  // Lightbox for real demo GIF / screenshots
  const lightbox = document.getElementById("lightbox");
  const lightboxImg = document.getElementById("lightbox-img");
  const lightboxClose = document.getElementById("lightbox-close");

  function closeLightbox() {
    if (!lightbox || lightbox.hidden) return;
    lightbox.hidden = true;
    document.body.style.overflow = "";
  }

  if (lightbox && lightboxImg) {
    document.querySelectorAll(".zoomable-media").forEach((img) => {
      img.addEventListener("click", () => {
        lightboxImg.src = img.currentSrc || img.src;
        lightboxImg.alt = img.alt || "";
        lightbox.hidden = false;
        document.body.style.overflow = "hidden";
        if (lightboxClose) lightboxClose.focus();
      });
    });

    lightbox.addEventListener("click", (e) => {
      if (e.target === lightbox) closeLightbox();
    });

    if (lightboxClose) {
      lightboxClose.addEventListener("click", closeLightbox);
    }

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeLightbox();
    });
  }

  // 隐私尊重：开启 Do Not Track 或 Global Privacy Control 时跳过统计上报
  function isTrackingOptedOut() {
    return (
      navigator.doNotTrack === "1" ||
      window.doNotTrack === "1" ||
      navigator.globalPrivacyControl === true
    );
  }

  // 访问、事件与下载统计：接入统一中台 admin.wumingai.xyz（site_id=relay）
  function trackingInfo() {
    let from = "";
    let ref = "";
    try {
      const page = new URLSearchParams(window.location.search);
      from = (page.get("from") || page.get("utm_source") || "").slice(0, 64);
      if (document.referrer) {
        const u = new URL(document.referrer);
        if (u.host && u.host !== window.location.host) ref = u.host;
      }
    } catch (_) {}
    return { from, ref };
  }

  function trackingParams() {
    if (isTrackingOptedOut()) return "";
    const params = new URLSearchParams();
    const { from, ref } = trackingInfo();
    if (from) params.set("from", from);
    if (ref) params.set("ref", ref);
    const qs = params.toString();
    return qs ? `?${qs}` : "";
  }

  function isLocalPreview() {
    const h = window.location.hostname;
    return h === "127.0.0.1" || h === "localhost" || window.location.protocol === "file:";
  }

  function reportVisit() {
    try {
      if (isTrackingOptedOut()) return;
      if (window.location.protocol !== "http:" && window.location.protocol !== "https:") return;
      if (isLocalPreview()) return;
      const { from, ref } = trackingInfo();
      fetch("/api/visit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          site_id: "relay",
          path: window.location.pathname || "/",
          from,
          ref,
        }),
        keepalive: true,
      }).catch(() => {});
    } catch (_) {}
  }

  function reportEvent(eventType, target, label) {
    try {
      if (isTrackingOptedOut()) return;
      if (window.location.protocol !== "http:" && window.location.protocol !== "https:") return;
      if (isLocalPreview()) return;
      const { from, ref } = trackingInfo();
      fetch("/api/event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          site_id: "relay",
          event_type: eventType,
          target: String(target || "").slice(0, 256),
          label: String(label || "").slice(0, 128),
          path: window.location.pathname || "/",
          from,
          ref,
        }),
        keepalive: true,
      }).catch(() => {});
    } catch (_) {}
  }

  function toTrackedDownloadUrl(version, filename, fallbackUrl) {
    if (!isLocalPreview() && version && filename) {
      return `/d/v${version}/${encodeURIComponent(filename)}` + trackingParams();
    }
    return fallbackUrl;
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
      note: "已识别当前设备：macOS Apple Silicon（M 系列）· 同步提供 Intel Mac 版 · 需微信 4.1+",
    },
    "mac-intel": {
      cta: "下载 macOS Intel 芯片版 (.dmg)",
      note: "已识别当前设备：macOS Intel 芯片 · 同步提供 Apple Silicon 版 · 需微信 4.1+",
    },
    "win-x64": {
      cta: "下载 Windows 64 位版 (.exe)",
      note: "已识别当前设备：Windows 64 位 · 同步提供 Windows ARM64 与 macOS 版",
    },
    "win-arm64": {
      cta: "下载 Windows ARM64 版 (.exe)",
      note: "已识别当前设备：Windows ARM64 · 同步提供 Windows x64 与 macOS 版",
    },
  };

  // 清单里有校验值，说明安装包已真正发布
  function isReleased(art) {
    return Boolean(art && art.url && art.sha256);
  }

  async function hydrateDownloads(platformKey) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 8000) : null;
    try {
      const inSubdir =
        window.location.pathname.includes("/docs") ||
        window.location.pathname.includes("/releases");
      const releasesPath = inSubdir ? "../releases.json" : "./releases.json";
      const fetchOpts = { cache: "no-cache" };
      if (controller) fetchOpts.signal = controller.signal;
      const resp = await fetch(releasesPath, fetchOpts);
      if (!resp.ok) return;
      const manifest = await resp.json();
      const version = manifest.version || "";
      const vLabel = version ? `v${version}` : "";

      const navVer = document.getElementById("nav-version");
      if (navVer && vLabel) navVer.textContent = vLabel;
      const pill = document.getElementById("release-version-pill");
      if (pill && vLabel) pill.textContent = `当前版本 ${vLabel}`;
      const relDate = document.getElementById("release-date");
      if (relDate && manifest.releasedAt) relDate.textContent = manifest.releasedAt;

      const byKey = new Map();
      (manifest.artifacts || []).forEach((art) => {
        if (art.platformKey) byKey.set(art.platformKey, art);
      });

      document
        .querySelectorAll(".dl-row[data-platform], .dl-card[data-platform]")
        .forEach((row) => {
          const key = row.getAttribute("data-platform");
          const art = byKey.get(key);
          const btn = row.querySelector(".dl-btn");
          const meta = row.querySelector(".dl-meta");
          if (!isReleased(art)) return;
          if (btn) {
            btn.href = toTrackedDownloadUrl(version, art.filename, art.url);
            if (btn.classList.contains("is-disabled")) {
              btn.classList.remove("is-disabled");
              btn.removeAttribute("aria-disabled");
              if (btn.dataset.label) btn.textContent = btn.dataset.label;
            }
          }
          if (meta) {
            const sizePart = art.sizeText && art.sizeText !== "--" ? ` · ${art.sizeText}` : "";
            meta.textContent = `${vLabel} · ${art.format || ""}${sizePart}`;
          }
        });

      if (platformKey && isReleased(byKey.get(platformKey))) {
        const art = byKey.get(platformKey);
        const primaryBtn = document.getElementById("hero-primary-download");
        if (platformKey.startsWith("win-")) {
          const primaryNote = document.getElementById("hero-platform-note");
          if (primaryBtn && labels[platformKey]) primaryBtn.textContent = labels[platformKey].cta;
          if (primaryNote && labels[platformKey]) primaryNote.textContent = labels[platformKey].note;
        }
        if (primaryBtn && !isLocalPreview()) {
          primaryBtn.href = toTrackedDownloadUrl(version, art.filename, art.url);
        }
      }
    } catch (_) {
      // 超时或拉取失败时保留静态 HTML 中的 Releases 兜底链接
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  detectPlatformKey().then((platformKey) => {
    const primaryBtn = document.getElementById("hero-primary-download");
    const primaryNote = document.getElementById("hero-platform-note");

    if (platformKey && labels[platformKey]) {
      if (primaryBtn) primaryBtn.textContent = labels[platformKey].cta;
      if (primaryNote) primaryNote.textContent = labels[platformKey].note;
    }

    document
      .querySelectorAll(".dl-row[data-platform], .dl-card[data-platform]")
      .forEach((row) => {
        const matched = platformKey && row.getAttribute("data-platform") === platformKey;
        row.classList.toggle("recommended", Boolean(matched));
        const badge = row.querySelector(".dl-rec-badge");
        if (badge) badge.hidden = !matched;
        const btn = row.querySelector(".dl-btn");
        if (btn) btn.classList.toggle("btn-primary", Boolean(matched));
      });

    hydrateDownloads(platformKey);
  });

  // Track clicks on 悟鸣严选 & outbound links
  document.querySelectorAll(".tool-card").forEach((el) => {
    el.addEventListener("click", () => {
      const title = el.querySelector("h3")?.textContent?.trim() || "";
      reportEvent("click_related", el.getAttribute("href") || "", title);
    });
  });

  document.querySelectorAll('a[href^="https://"]').forEach((el) => {
    if (el.classList.contains("tool-card")) return;
    el.addEventListener("click", () => {
      const label = (el.textContent || el.getAttribute("title") || "").trim();
      reportEvent("click_outbound", el.getAttribute("href") || "", label);
    });
  });

  // Copy helper (prompts & CLI bar)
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

  // White-box interactive redaction/restore demo (pure local, zero network)
  const demoToggle = document.getElementById("demo-redact-toggle");
  const demoOutText = document.getElementById("demo-out-text");
  const demoOutLabel = document.getElementById("demo-out-label");
  const demoOutStatus = document.getElementById("demo-out-status");
  const demoRestoreBtn = document.getElementById("demo-restore-btn");
  const demoRestorePanel = document.getElementById("demo-restore-panel");

  if (demoToggle && demoOutText) {
    const rawText = document.getElementById("demo-raw-text")?.textContent || "";
    const pairs = [
      ["星河数科科技有限公司", "[机构1]"],
      ["mingyuan@xinghe.cn", "[邮箱1]"],
      ["13800138000", "[手机号1]"],
      ["38.5万元", "[金额1]"],
      ["张明远", "[人物A]"],
      ["林总", "[人物B]"],
    ];

    const escapeHtml = (s) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

    const renderDemo = () => {
      const enabled = demoToggle.checked;
      if (demoOutLabel) {
        demoOutLabel.textContent = enabled
          ? "发给 AI 的上下文（已脱敏）"
          : "发给 AI 的上下文（未脱敏原文）";
      }
      if (demoOutStatus) {
        demoOutStatus.textContent = enabled ? "6 处敏感词已替换" : "原文直出";
      }
      if (!enabled) {
        demoOutText.textContent = rawText;
        return;
      }
      let out = escapeHtml(rawText);
      for (const [orig, ph] of pairs) {
        const mark = `<mark class="demo-ph" title="原词：${escapeHtml(orig)}">${ph}</mark>`;
        out = out.split(escapeHtml(orig)).join(mark);
      }
      demoOutText.innerHTML = out;
    };

    demoToggle.addEventListener("change", renderDemo);
    renderDemo();

    if (demoRestoreBtn && demoRestorePanel) {
      demoRestoreBtn.addEventListener("click", () => {
        demoRestorePanel.hidden = false;
        demoRestoreBtn.textContent = "已演示本机一键还原 ✓";
      });
    }
  }

  // Docs sidebar active section highlight on scroll
  const docNavLinks = [...document.querySelectorAll('.docs-sidebar a[href^="#"]')];
  if (docNavLinks.length > 0) {
    const sections = docNavLinks
      .map((a) => document.querySelector(a.getAttribute("href")))
      .filter(Boolean);
    const setActive = (id) => {
      docNavLinks.forEach((a) => {
        a.classList.toggle("active", a.getAttribute("href") === `#${id}`);
      });
    };
    const updateActiveFromScroll = () => {
      if (sections.length === 0) return;
      let activeId = sections[0].id;
      for (const sec of sections) {
        if (sec.getBoundingClientRect().top <= 140) {
          activeId = sec.id;
        } else {
          break;
        }
      }
      setActive(activeId);
    };
    let ticking = false;
    window.addEventListener(
      "scroll",
      () => {
        if (ticking) return;
        ticking = true;
        requestAnimationFrame(() => {
          ticking = false;
          updateActiveFromScroll();
        });
      },
      { passive: true }
    );
    window.addEventListener("hashchange", () => {
      const id = window.location.hash.replace(/^#/, "");
      if (id) setActive(id);
    });
    docNavLinks.forEach((a) => {
      a.addEventListener("click", () => {
        const id = (a.getAttribute("href") || "").replace(/^#/, "");
        if (id) setActive(id);
      });
    });
    updateActiveFromScroll();
  }

  reportVisit();
})();
