import React, { useEffect, useRef } from "react";
import type { RelayEffectPayload, RelayFeedbackEffect } from "../types";
import { invokeCmd, listenEvent } from "../tauriBridge";
import { isMacPlatform, isTauriRuntime } from "../utils/platform";
import "../styles/relay-effect.css";

interface RelayEffectOverlayProps {
  mode: "standalone" | "embedded";
  onOpenWorkbench?: () => void;
}

interface Particle {
  kind: "dot" | "star";
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  g: number;
  drag: number;
  rot: number;
  vr: number;
  color: string;
  life: number;
  maxLife: number;
}

function drawStar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  spikes: number,
  outerR: number,
  innerR: number
) {
  let rot = (Math.PI / 2) * 3;
  const step = Math.PI / spikes;
  ctx.beginPath();
  ctx.moveTo(x, y - outerR);
  for (let i = 0; i < spikes; i++) {
    ctx.lineTo(x + Math.cos(rot) * outerR, y + Math.sin(rot) * outerR);
    rot += step;
    ctx.lineTo(x + Math.cos(rot) * innerR, y + Math.sin(rot) * innerR);
    rot += step;
  }
  ctx.closePath();
}

function createAudioPlayer() {
  let audioCtx: AudioContext | null = null;

  const ensureCtx = () => {
    try {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === "suspended") {
        void audioCtx.resume().catch(() => {});
      }
      return audioCtx;
    } catch {
      return null;
    }
  };

  const playTone = (
    freq: number,
    endFreq: number,
    duration: number,
    type: OscillatorType = "sine",
    gain = 0.06,
    delay = 0
  ) => {
    const ac = ensureCtx();
    if (!ac) return;
    const t0 = ac.currentTime + delay;
    const osc = ac.createOscillator();
    const g = ac.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (endFreq !== freq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), t0 + duration);
    }
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(gain, t0 + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(g);
    g.connect(ac.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.03);
  };

  const playNoise = (duration = 0.28, freq = 900, gain = 0.045) => {
    const ac = ensureCtx();
    if (!ac) return;
    const t0 = ac.currentTime;
    const bufSize = Math.max(1, Math.floor(ac.sampleRate * duration));
    const buf = ac.createBuffer(1, bufSize, ac.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < bufSize; i++) data[i] = Math.random() * 2 - 1;
    const src = ac.createBufferSource();
    src.buffer = buf;
    const filter = ac.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(freq, t0);
    filter.frequency.exponentialRampToValueAtTime(freq * 2.2, t0 + duration);
    filter.Q.value = 1.6;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(gain, t0 + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    src.connect(filter);
    filter.connect(g);
    g.connect(ac.destination);
    src.start(t0);
  };

  return (effect: RelayFeedbackEffect, enabled: boolean) => {
    if (!enabled) return;
    if (effect === "dynamic_island") {
      playTone(520, 780, 0.14, "sine", 0.055);
      playTone(780, 1040, 0.16, "triangle", 0.04, 0.09);
    } else if (effect === "paper_plane") {
      playNoise(0.36, 720, 0.05);
      playTone(340, 960, 0.34, "sine", 0.04);
      playTone(1046, 1318, 0.16, "triangle", 0.06, 0.54);
    } else if (effect === "quantum_portal") {
      playTone(180, 620, 0.55, "sine", 0.048);
      playTone(360, 1240, 0.55, "triangle", 0.028, 0.05);
      playTone(880, 1760, 0.2, "sine", 0.052, 0.78);
    }
  };
}

function formatEffectCopy(payload: RelayEffectPayload) {
  const shortcut = isMacPlatform ? "⌘V" : "Ctrl+V";
  const count = Math.max(1, payload.message_count);
  const tokens =
    payload.estimated_tokens >= 1000
      ? `${(payload.estimated_tokens / 1000).toFixed(1)}k`
      : `${payload.estimated_tokens}`;

  if (payload.redacted && payload.redacted_count > 0) {
    return {
      title: `已为 ${payload.redacted_count} 处隐私脱敏 · 可直接 ${shortcut}`,
      sub: `${count} 条消息 · 约 ${tokens} tokens · 已写入剪贴板`,
      badge: `已脱敏 ${payload.redacted_count} 处 · ${shortcut}`,
    };
  }
  return {
    title: `已整理 ${count} 条消息 · 可直接 ${shortcut}`,
    sub: `${payload.title} · 约 ${tokens} tokens`,
    badge: `已装弹 ${count} 条 · ${shortcut}`,
  };
}

export const RelayEffectOverlay: React.FC<RelayEffectOverlayProps> = ({
  mode,
  onOpenWorkbench,
}) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const particlesRef = useRef<Particle[]>([]);
  const particleRafRef = useRef<number | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const lastIdRef = useRef<number>(-1);
  const playSoundRef = useRef(createAudioPlayer());
  const onOpenWorkbenchRef = useRef(onOpenWorkbench);

  useEffect(() => {
    onOpenWorkbenchRef.current = onOpenWorkbench;
  }, [onOpenWorkbench]);

  useEffect(() => {
    const syncCanvas = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = window.innerWidth || 1;
      const h = window.innerHeight || 1;
      canvas.width = Math.max(1, Math.floor(w * dpr));
      canvas.height = Math.max(1, Math.floor(h * dpr));
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    syncCanvas();
    window.addEventListener("resize", syncCanvas);

    const startParticleLoop = () => {
      if (particleRafRef.current != null) return;
      const tick = () => {
        const canvas = canvasRef.current;
        if (!canvas) {
          particleRafRef.current = null;
          return;
        }
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          particleRafRef.current = null;
          return;
        }
        const w = window.innerWidth || 1;
        const h = window.innerHeight || 1;
        ctx.clearRect(0, 0, w, h);

        const next: Particle[] = [];
        for (const p of particlesRef.current) {
          p.life += 16.6;
          if (p.life >= p.maxLife) continue;
          const progress = p.life / p.maxLife;
          p.vy += p.g;
          p.vx *= p.drag;
          p.vy *= p.drag;
          p.x += p.vx;
          p.y += p.vy;
          p.rot += p.vr;
          const alpha = Math.max(0, 1 - Math.pow(progress, 1.55));
          ctx.save();
          ctx.globalAlpha = alpha;
          ctx.translate(p.x, p.y);
          ctx.rotate(p.rot);
          ctx.fillStyle = p.color;
          if (p.kind === "star") {
            drawStar(ctx, 0, 0, 4, p.r, p.r * 0.36);
            ctx.fill();
          } else {
            ctx.beginPath();
            ctx.arc(0, 0, p.r * (1 - progress * 0.45), 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
          next.push(p);
        }
        particlesRef.current = next;
        if (next.length > 0) {
          particleRafRef.current = requestAnimationFrame(tick);
        } else {
          particleRafRef.current = null;
          ctx.clearRect(0, 0, w, h);
        }
      };
      particleRafRef.current = requestAnimationFrame(tick);
    };

    const spawnSparkles = (
      x: number,
      y: number,
      count = 16,
      colors = ["#22c55e", "#22d3ee", "#facc15", "#ffffff"]
    ) => {
      for (let i = 0; i < count; i++) {
        const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
        const spd = 1.6 + Math.random() * 4.2;
        particlesRef.current.push({
          kind: i % 3 === 0 ? "star" : "dot",
          x,
          y,
          vx: Math.cos(angle) * spd,
          vy: Math.sin(angle) * spd - 0.4,
          r: i % 3 === 0 ? 5.6 : 2.6 + Math.random() * 2.4,
          g: 0.08,
          drag: 0.96,
          rot: Math.random() * Math.PI,
          vr: 0.08 * (Math.random() - 0.5),
          color: colors[i % colors.length],
          life: 0,
          maxLife: 480 + Math.random() * 340,
        });
      }
      startParticleLoop();
    };

    const finishPlayback = () => {
      if (mode === "standalone" && isTauriRuntime) {
        void invokeCmd("hide_relay_effect_overlay").catch(() => {});
      }
    };

    const showArrival = (
      stage: HTMLDivElement,
      targetX: number,
      targetY: number,
      label: string,
      timers: number[]
    ) => {
      const beacon = document.createElement("div");
      beacon.className = "wr-arrival-beacon";
      beacon.style.left = `${targetX}px`;
      beacon.style.top = `${targetY}px`;
      stage.appendChild(beacon);

      const toast = document.createElement("div");
      toast.className = `wr-arrival-toast ${isMacPlatform ? "top-right" : "bottom-right"}`;
      toast.innerHTML = `<span class="wr-arrival-dot"></span><span>${label}</span>`;
      stage.appendChild(toast);

      spawnSparkles(targetX, targetY, 16);
      requestAnimationFrame(() => toast.classList.add("show"));

      timers.push(
        window.setTimeout(() => {
          toast.classList.remove("show");
          beacon.remove();
          timers.push(
            window.setTimeout(() => {
              toast.remove();
              finishPlayback();
            }, 300)
          );
        }, 1650)
      );
    };

    const clearCurrent = () => {
      if (cleanupRef.current) {
        try {
          cleanupRef.current();
        } catch {
          // ignore
        }
        cleanupRef.current = null;
      }
      if (stageRef.current) {
        stageRef.current.innerHTML = "";
      }
      particlesRef.current = [];
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext("2d");
        ctx?.clearRect(0, 0, window.innerWidth || 1, window.innerHeight || 1);
      }
    };

    const playEffect = (payload: RelayEffectPayload) => {
      if (!payload || payload.effect === "none") return;
      if (payload.id === lastIdRef.current) return;
      lastIdRef.current = payload.id;

      clearCurrent();
      syncCanvas();
      const stage = stageRef.current;
      if (!stage) return;

      const copy = formatEffectCopy(payload);
      playSoundRef.current(payload.effect, payload.sound);

      if (payload.effect === "dynamic_island") {
        const timers: number[] = [];
        const wrap = document.createElement("div");
        wrap.className = "wr-island-wrap";
        const capsule = document.createElement("div");
        capsule.className = "wr-island-capsule";
        capsule.setAttribute("role", "status");
        capsule.innerHTML = `
          <div class="wr-island-row">
            <div class="wr-island-icon">
              ${
                payload.redacted && payload.redacted_count > 0
                  ? `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>`
                  : `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`
              }
            </div>
            <div class="wr-island-text">
              <div class="wr-island-title"><span class="wr-island-title-main"></span><span class="wr-island-paused-tag" hidden>· 已暂停</span></div>
              <div class="wr-island-sub"></div>
            </div>
            <button class="wr-island-btn" type="button">打开工作台</button>
          </div>
          <div class="wr-island-progress"><i></i></div>
        `;
        const titleMain = capsule.querySelector(".wr-island-title-main");
        const subEl = capsule.querySelector(".wr-island-sub");
        const pausedTag = capsule.querySelector(".wr-island-paused-tag") as HTMLElement | null;
        const barEl = capsule.querySelector(".wr-island-progress > i") as HTMLElement | null;
        const openBtn = capsule.querySelector(".wr-island-btn") as HTMLButtonElement | null;

        if (titleMain) titleMain.textContent = copy.title;
        if (subEl) subEl.textContent = copy.sub;

        wrap.appendChild(capsule);
        stage.appendChild(wrap);

        const totalMs = 2900;
        let remaining = totalMs;
        let paused = false;
        let lastTick = performance.now();
        let raf = 0;
        let closed = false;

        const closeIsland = (notifyHide = true) => {
          if (closed) return;
          closed = true;
          cancelAnimationFrame(raf);
          capsule.classList.remove("open");
          timers.push(
            window.setTimeout(() => {
              wrap.remove();
              if (notifyHide) finishPlayback();
            }, 380)
          );
        };

        const tickBar = (now: number) => {
          if (closed) return;
          const dt = now - lastTick;
          lastTick = now;
          if (!paused) {
            remaining -= dt;
            if (barEl) {
              barEl.style.transform = `scaleX(${Math.max(0, remaining / totalMs)})`;
            }
            if (remaining <= 0) {
              closeIsland(true);
              return;
            }
          }
          raf = requestAnimationFrame(tickBar);
        };

        capsule.addEventListener("mouseenter", () => {
          paused = true;
          capsule.classList.add("paused");
          if (pausedTag) pausedTag.hidden = false;
        });
        capsule.addEventListener("mouseleave", () => {
          paused = false;
          capsule.classList.remove("paused");
          if (pausedTag) pausedTag.hidden = true;
          lastTick = performance.now();
        });
        openBtn?.addEventListener("click", () => {
          closeIsland(false);
          if (mode === "standalone" && isTauriRuntime) {
            void invokeCmd("open_workbench_from_overlay").catch(() => {});
          } else {
            onOpenWorkbenchRef.current?.();
          }
        });

        requestAnimationFrame(() => {
          capsule.classList.add("open");
          lastTick = performance.now();
          raf = requestAnimationFrame(tickBar);
        });

        cleanupRef.current = () => {
          closed = true;
          cancelAnimationFrame(raf);
          timers.forEach((t) => clearTimeout(t));
        };
        return;
      }

      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      const targetX = vw - 56;
      const targetY = isMacPlatform ? 18 : vh - 24;

      if (payload.effect === "quantum_portal") {
        const timers: number[] = [];
        const wrap = document.createElement("div");
        wrap.className = "wr-portal-wrap";
        wrap.innerHTML = `
          <div class="wr-shockwave"></div>
          <div class="wr-portal-ring"></div>
          <div class="wr-portal-core"></div>
          <div class="wr-ai-crystal"></div>
        `;
        const cards: HTMLDivElement[] = [];
        for (let i = 0; i < 4; i++) {
          const c = document.createElement("div");
          c.className = "wr-mini-card";
          c.innerHTML = `<strong>消息 ${i + 1}</strong><i class="g"></i><i></i>`;
          wrap.appendChild(c);
          cards.push(c);
        }
        stage.appendChild(wrap);

        const ring = wrap.querySelector(".wr-portal-ring");
        const core = wrap.querySelector(".wr-portal-core");
        const crystal = wrap.querySelector(".wr-ai-crystal") as HTMLElement | null;
        const shock = wrap.querySelector(".wr-shockwave");

        requestAnimationFrame(() => {
          ring?.classList.add("open");
          core?.classList.add("open");
        });

        const cx = vw * 0.5;
        const cy = vh * 0.46;
        const dx = targetX - cx;
        const dy = targetY - cy;
        const start = performance.now();
        const suckDur = 860;
        let raf = 0;

        const suckFrame = (now: number) => {
          const t = Math.min(1, (now - start) / suckDur);
          const ease = t * t * (3 - 2 * t);
          cards.forEach((c, i) => {
            const baseAngle = (i * Math.PI) / 2;
            const radius = (1 - ease) * 148;
            const angle = baseAngle + ease * 5.2;
            const x = Math.cos(angle) * radius;
            const y = Math.sin(angle) * radius * 0.84;
            const scale = 1 - ease * 0.86;
            c.style.transform = `translate(${x}px, ${y}px) rotate(${(angle * 180) / Math.PI}deg) scale(${scale})`;
            c.style.opacity = String(1 - ease * 0.92);
          });

          if (t < 1) {
            raf = requestAnimationFrame(suckFrame);
          } else {
            cards.forEach((c) => c.remove());
            shock?.classList.add("boom");
            spawnSparkles(cx, cy, 18, ["#22d3ee", "#818cf8", "#4ade80", "#ffffff"]);
            crystal?.animate(
              [
                { transform: "rotate(45deg) scale(0)", opacity: 0 },
                { transform: "rotate(45deg) scale(1.32)", opacity: 1, offset: 0.42 },
                { transform: "rotate(45deg) scale(1.0)", opacity: 1, offset: 0.65 },
                {
                  transform: `translate(${dx}px, ${dy}px) rotate(225deg) scale(0.32)`,
                  opacity: 0,
                },
              ],
              { duration: 680, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
            );
            timers.push(
              window.setTimeout(() => {
                ring?.classList.remove("open");
                core?.classList.remove("open");
              }, 340)
            );
            timers.push(
              window.setTimeout(() => {
                wrap.remove();
                showArrival(stage, targetX, targetY, copy.badge, timers);
              }, 680)
            );
          }
        };

        raf = requestAnimationFrame(suckFrame);
        cleanupRef.current = () => {
          cancelAnimationFrame(raf);
          timers.forEach((t) => clearTimeout(t));
        };
        return;
      }

      if (payload.effect === "paper_plane") {
        const timers: number[] = [];
        const p0 = { x: vw * 0.36, y: vh * 0.64 };
        const p2 = { x: targetX, y: targetY };
        const p1 = { x: vw * 0.56, y: isMacPlatform ? Math.min(vh * 0.14, 140) : vh * 0.28 };

        const plane = document.createElement("div");
        plane.className = "wr-fx-plane";
        plane.innerHTML = `
          <svg viewBox="0 0 48 48" width="48" height="48" fill="none">
            <path d="M44 6L4 21L19 27L44 6Z" fill="#22c55e"/>
            <path d="M44 6L19 27L24 42L44 6Z" fill="#16a34a"/>
            <path d="M19 27L24 42L29 31L19 27Z" fill="#0891b2"/>
            <path d="M44 6L19 27" stroke="#dcfce7" stroke-width="1.6"/>
          </svg>
        `;
        stage.appendChild(plane);

        const quad = (t: number, a: number, b: number, c: number) => {
          const u = 1 - t;
          return u * u * a + 2 * u * t * b + t * t * c;
        };
        const quadDeriv = (t: number, a: number, b: number, c: number) =>
          2 * (1 - t) * (b - a) + 2 * t * (c - b);

        const start = performance.now();
        const dur = 720;
        let raf = 0;

        const planeFrame = (now: number) => {
          const rawT = Math.min(1, (now - start) / dur);
          const t = rawT < 0.5 ? 2 * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 2) / 2;
          const x = quad(t, p0.x, p1.x, p2.x);
          const y = quad(t, p0.y, p1.y, p2.y);
          const dx = quadDeriv(t, p0.x, p1.x, p2.x);
          const dy = quadDeriv(t, p0.y, p1.y, p2.y);
          const angle = (Math.atan2(dy, dx) * 180) / Math.PI + 38;
          const scale = 1.12 - rawT * 0.58;
          plane.style.transform = `translate(${x}px, ${y}px) rotate(${angle}deg) scale(${scale})`;
          plane.style.opacity = rawT > 0.9 ? String((1 - rawT) * 10) : "1";

          for (let i = 0; i < 2; i++) {
            particlesRef.current.push({
              kind: i === 0 ? "dot" : "star",
              x: x + (Math.random() - 0.5) * 6,
              y: y + (Math.random() - 0.5) * 6,
              vx: (Math.random() - 0.5) * 0.9,
              vy: (Math.random() - 0.5) * 0.9,
              r: i === 0 ? 4 : 4.4,
              g: 0.01,
              drag: 0.94,
              rot: Math.random() * Math.PI,
              vr: 0.08,
              color: i === 0 ? "#22d3ee" : "#4ade80",
              life: 0,
              maxLife: 420 + Math.random() * 180,
            });
          }
          startParticleLoop();

          if (rawT < 1) {
            raf = requestAnimationFrame(planeFrame);
          } else {
            plane.remove();
            showArrival(stage, targetX, targetY, copy.badge, timers);
          }
        };

        raf = requestAnimationFrame(planeFrame);
        cleanupRef.current = () => {
          cancelAnimationFrame(raf);
          timers.forEach((t) => clearTimeout(t));
        };
      }
    };

    let unlisten: (() => void) | null = null;
    const onPreviewEvent = (e: Event) => {
      const detail = (e as CustomEvent<RelayEffectPayload>).detail;
      if (detail) playEffect(detail);
    };

    if (mode === "standalone" && isTauriRuntime) {
      void listenEvent<RelayEffectPayload>("relay-effect-play", (event) => {
        playEffect(event.payload);
      }).then((fn) => {
        unlisten = fn;
      });
      void invokeCmd<RelayEffectPayload | null>("take_pending_relay_effect")
        .then((pending) => {
          if (pending) playEffect(pending);
        })
        .catch(() => {});
    } else {
      window.addEventListener("wr-preview-relay-effect", onPreviewEvent);
    }

    return () => {
      window.removeEventListener("resize", syncCanvas);
      window.removeEventListener("wr-preview-relay-effect", onPreviewEvent);
      unlisten?.();
      clearCurrent();
      if (particleRafRef.current != null) {
        cancelAnimationFrame(particleRafRef.current);
        particleRafRef.current = null;
      }
    };
  }, [mode]);

  return (
    <div ref={rootRef} className={`wr-fx-root ${mode}`} aria-live="polite">
      <canvas ref={canvasRef} className="wr-fx-canvas" />
      <div ref={stageRef} className="wr-fx-stage" />
    </div>
  );
};
