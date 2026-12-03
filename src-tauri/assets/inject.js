(() => {
  "use strict";

  // Critical guard: never run inside third-party or verification iframes
  if (window !== window.top) return;

  // Idempotency guard: prevent duplicate initialization on SPA transitions
  if (window.__FRESHRBX_INITIALIZED__) return;
  window.__FRESHRBX_INITIALIZED__ = true;

  const STYLE_THEME_ID = "freshrbx-theme-style";
  const STYLE_CUSTOM_ID = "freshrbx-custom-style";
  const WALLPAPER_ID = "freshrbx-wallpaper-layer";
  const DIMMER_ID = "freshrbx-dimmer-layer";
  const UI_HOST_ID = "freshrbx-ui-host";

  const VALID_PRESETS = ["pitch-black", "obsidian-glass", "default"];

  const DEFAULT_CONFIG = Object.freeze({
    preset: "pitch-black",
    backgroundDataUrl: null,
    backgroundPath: null,
    blurPx: 12,
    overlayOpacity: 0.72,
    cardOpacity: 0.78,
    accentColor: "#e4e4e7",
    startFullscreen: true,
    closeToTray: true,
    autoHideOnPlay: true,
  });

  const ACCENT_SWATCHES = Object.freeze([
    { hex: "#e4e4e7", label: "Zinc" },
    { hex: "#38bdf8", label: "Steel Sky" },
    { hex: "#10b981", label: "Emerald" },
    { hex: "#a78bfa", label: "Muted Violet" },
    { hex: "#f43f5e", label: "Crimson Rose" },
  ]);

  const THEME_CSS_TEXT =
    typeof window.__FRESHRBX_THEME_CSS__ === "string"
      ? window.__FRESHRBX_THEME_CSS__
      : "";

  const state = {
    config: { ...DEFAULT_CONFIG },
    customCss: "",
    savedCustomCss: "",
    overlayOpen: false,
    cssEditorExpanded: false,
    pickingBackground: false,
    cssSaveStatus: "saved", // "saved" | "unsaved" | "saving" | "error"
    configSaveTimer: null,
    configSaveInFlight: false,
    configSaveQueued: false,
    ensureScheduled: false,
    applyingDocumentTheme: false,
    chatOffset: false,
    bgImageSource: null,
    bgImageValue: "none",
    appliedVars: null,
    preblurredKey: null,
    preblurredDataUrl: null,
    pendingBlurKey: null,
    preblurTimer: null,
    lastNavPath: null,
    lastNavLinkCount: -1,
    lastNavHadMatch: false,
    navSettleTimer: null,
  };

  const dom = {
    themeStyle: null,
    customStyle: null,
    wallpaperLayer: null,
    dimmerLayer: null,
    uiHost: null,
    shadowRoot: null,
    ui: null,
    observedHead: null,
    observedBody: null,
    observedRoot: null,
    appliedRoot: null,
    chatOffsetScheduled: false,
    chatDockEl: null,
    chatResizeObserver: null,
    chatProbeTimer: null,
    chatProbeAttempts: 0,
  };

  // =========================================================================
  // Tauri v2 IPC Bridge (Zero network / zero external requests)
  // =========================================================================

  function getInvoke() {
    if (
      window.__TAURI__ &&
      window.__TAURI__.core &&
      typeof window.__TAURI__.core.invoke === "function"
    ) {
      return window.__TAURI__.core.invoke;
    }
    if (
      window.__TAURI_INTERNALS__ &&
      typeof window.__TAURI_INTERNALS__.invoke === "function"
    ) {
      return window.__TAURI_INTERNALS__.invoke;
    }
    return null;
  }

  function waitForInvoke(timeoutMs = 4000) {
    const immediate = getInvoke();
    if (immediate) return Promise.resolve(immediate);

    return new Promise((resolve) => {
      const started = Date.now();
      const timer = window.setInterval(() => {
        const fn = getInvoke();
        if (fn) {
          window.clearInterval(timer);
          resolve(fn);
          return;
        }
        if (Date.now() - started >= timeoutMs) {
          window.clearInterval(timer);
          resolve(null);
        }
      }, 40);
    });
  }

  async function invokeCommand(command, payload) {
    const invoke = await waitForInvoke();
    if (!invoke) return { ok: false, error: new Error("IPC bridge unavailable") };
    try {
      const data =
        payload === undefined
          ? await invoke(command)
          : await invoke(command, payload);
      return { ok: true, data };
    } catch (error) {
      return { ok: false, error };
    }
  }

  // =========================================================================
  // Config Normalization & Color Utilities
  // =========================================================================

  function clampNumber(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
  }

  function normalizeHex(input, fallback = DEFAULT_CONFIG.accentColor) {
    if (typeof input !== "string") return fallback;
    const raw = input.trim();
    const match6 = /^#?([0-9a-fA-F]{6})$/.exec(raw);
    if (match6) return "#" + match6[1].toLowerCase();
    const match3 = /^#?([0-9a-fA-F]{3})$/.exec(raw);
    if (match3) {
      const [r, g, b] = match3[1].toLowerCase().split("");
      return "#" + r + r + g + g + b + b;
    }
    return fallback;
  }

  function hexToRgb(hex) {
    const clean = normalizeHex(hex).slice(1);
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16),
    };
  }

  function getRelativeLuminance(rgb) {
    const toLinear = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return (
      0.2126 * toLinear(rgb.r) +
      0.7152 * toLinear(rgb.g) +
      0.0722 * toLinear(rgb.b)
    );
  }

  function isSafeImageDataUrl(value) {
    if (typeof value !== "string" || value.length < 24) return false;
    const commaIdx = value.indexOf(",");
    if (commaIdx <= 10 || commaIdx > 80) return false;
    const header = value.slice(0, commaIdx);
    return /^data:image\/(png|jpeg|webp|gif|avif);base64$/i.test(header) && value.length > commaIdx + 1;
  }

  function sanitizeCssUrl(dataUrl) {
    return dataUrl.replace(/["'\\\r\n()]/g, "");
  }

  function getBlurCacheKey(dataUrl, blurPx) {
    if (!dataUrl || blurPx <= 0) return null;
    return `${dataUrl.length}:${dataUrl.slice(0, 64)}:${dataUrl.slice(-32)}:${blurPx}`;
  }

  function schedulePreblurWallpaper(dataUrl, blurPx, blurKey) {
    if (!blurKey || state.preblurredKey === blurKey || state.pendingBlurKey === blurKey) {
      return;
    }
    if (state.preblurTimer !== null) {
      window.clearTimeout(state.preblurTimer);
      state.preblurTimer = null;
    }
    state.preblurTimer = window.setTimeout(() => {
      state.preblurTimer = null;
      const cfg = state.config;
      if (getBlurCacheKey(cfg.backgroundDataUrl, cfg.blurPx) !== blurKey) return;
      state.pendingBlurKey = blurKey;

      const img = new Image();
      img.onload = () => {
        if (getBlurCacheKey(state.config.backgroundDataUrl, state.config.blurPx) !== blurKey) {
          if (state.pendingBlurKey === blurKey) state.pendingBlurKey = null;
          return;
        }
        try {
          const srcW = Math.max(1, img.naturalWidth || 1280);
          const srcH = Math.max(1, img.naturalHeight || 720);
          const maxDim = 1280;
          const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
          const targetW = Math.max(64, Math.round(srcW * scale));
          const targetH = Math.max(64, Math.round(srcH * scale));
          const scaledBlur = Math.max(0.5, blurPx * Math.max(0.45, scale));
          const pad = Math.ceil(scaledBlur * 2);

          const canvas = document.createElement("canvas");
          canvas.width = targetW;
          canvas.height = targetH;
          const ctx = canvas.getContext("2d", { alpha: false });
          if (!ctx) {
            state.pendingBlurKey = null;
            return;
          }
          ctx.filter = `blur(${scaledBlur.toFixed(1)}px)`;
          ctx.drawImage(img, -pad, -pad, targetW + pad * 2, targetH + pad * 2);

          const outUrl = canvas.toDataURL("image/jpeg", 0.86);
          if (state.pendingBlurKey === blurKey) {
            state.pendingBlurKey = null;
          }
          if (outUrl && outUrl.startsWith("data:image/")) {
            state.preblurredKey = blurKey;
            state.preblurredDataUrl = outUrl;
            applyThemeToDocument();
          }
        } catch (_) {
          if (state.pendingBlurKey === blurKey) state.pendingBlurKey = null;
        }
      };
      img.onerror = () => {
        if (state.pendingBlurKey === blurKey) state.pendingBlurKey = null;
      };
      img.src = dataUrl;
    }, 120);
  }

  // Memoized because the wallpaper can be a ~33 MB base64 string; re-running the regex
  // on every slider event was the single most expensive path in the overlay.
  function bgImageCss(hasBg, dataUrl) {
    if (!hasBg || !dataUrl) {
      state.bgImageSource = null;
      state.bgImageValue = "none";
      return "none";
    }
    if (state.bgImageSource !== dataUrl) {
      state.bgImageSource = dataUrl;
      state.bgImageValue = `url("${sanitizeCssUrl(dataUrl)}")`;
    }
    return state.bgImageValue;
  }

  function extractFileName(filePath) {
    if (typeof filePath !== "string" || !filePath.trim()) return "";
    const normalized = filePath.replace(/\\/g, "/");
    const parts = normalized.split("/");
    return parts[parts.length - 1] || filePath;
  }

  function normalizeConfig(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const preset = VALID_PRESETS.includes(src.preset)
      ? src.preset
      : DEFAULT_CONFIG.preset;
    const backgroundDataUrl = isSafeImageDataUrl(src.backgroundDataUrl)
      ? src.backgroundDataUrl
      : null;
    const backgroundPath =
      typeof src.backgroundPath === "string" && src.backgroundPath.trim()
        ? src.backgroundPath
        : null;

    return {
      preset,
      backgroundDataUrl,
      backgroundPath,
      blurPx: Math.round(clampNumber(src.blurPx, 0, 40, DEFAULT_CONFIG.blurPx)),
      overlayOpacity: Number(
        clampNumber(
          src.overlayOpacity,
          0,
          0.95,
          DEFAULT_CONFIG.overlayOpacity
        ).toFixed(2)
      ),
      cardOpacity: Number(
        clampNumber(
          src.cardOpacity,
          0.1,
          1.0,
          DEFAULT_CONFIG.cardOpacity
        ).toFixed(2)
      ),
      accentColor: normalizeHex(src.accentColor, DEFAULT_CONFIG.accentColor),
      startFullscreen:
        typeof src.startFullscreen === "boolean"
          ? src.startFullscreen
          : DEFAULT_CONFIG.startFullscreen,
      closeToTray:
        typeof src.closeToTray === "boolean"
          ? src.closeToTray
          : DEFAULT_CONFIG.closeToTray,
      autoHideOnPlay:
        typeof src.autoHideOnPlay === "boolean"
          ? src.autoHideOnPlay
          : DEFAULT_CONFIG.autoHideOnPlay,
    };
  }

  // =========================================================================
  // Style & Theme Application (Runs immediately to prevent white flicker)
  // =========================================================================

  function ensureStyles(forceMoveToEnd = false) {
    const targetParent = document.head || document.documentElement;
    if (!targetParent) return;

    let themeStyle =
      dom.themeStyle || document.getElementById(STYLE_THEME_ID);
    if (!themeStyle) {
      themeStyle = document.createElement("style");
      themeStyle.id = STYLE_THEME_ID;
      themeStyle.setAttribute("data-freshrbx", "theme");
      themeStyle.textContent = THEME_CSS_TEXT;
    } else if (themeStyle.textContent !== THEME_CSS_TEXT) {
      themeStyle.textContent = THEME_CSS_TEXT;
    }
    dom.themeStyle = themeStyle;

    let customStyle =
      dom.customStyle || document.getElementById(STYLE_CUSTOM_ID);
    if (!customStyle) {
      customStyle = document.createElement("style");
      customStyle.id = STYLE_CUSTOM_ID;
      customStyle.setAttribute("data-freshrbx", "custom");
      customStyle.textContent = state.customCss;
    } else if (customStyle.textContent !== state.customCss) {
      customStyle.textContent = state.customCss;
    }
    dom.customStyle = customStyle;

    // Never fight continuous Emotion <style> insertions during scroll (which forces
    // full-document style recalculation). Only ensure our tags exist in sequence,
    // plus one settled move-to-end after page load or SPA route transition.
    if (
      themeStyle.parentNode !== targetParent ||
      customStyle.parentNode !== targetParent ||
      themeStyle.nextElementSibling !== customStyle ||
      (forceMoveToEnd && targetParent.lastElementChild !== customStyle)
    ) {
      targetParent.appendChild(themeStyle);
      targetParent.appendChild(customStyle);
    }
  }

  function applyCustomCssText(css) {
    state.customCss = typeof css === "string" ? css : "";
    ensureStyles();
    if (dom.customStyle && dom.customStyle.textContent !== state.customCss) {
      dom.customStyle.textContent = state.customCss;
    }
  }

  function applyThemeToDocument() {
    const root = document.documentElement;
    if (!root) return;

    const cfg = state.config;
    const hasBg = Boolean(cfg.backgroundDataUrl);
    const accentHex = normalizeHex(cfg.accentColor);
    const rgb = hexToRgb(accentHex);
    const luminance = getRelativeLuminance(rgb);
    const isLightAccent = luminance >= 0.42;
    const modalOpacity = Math.min(0.96, cfg.cardOpacity + 0.14).toFixed(2);
    const blurKey = hasBg ? getBlurCacheKey(cfg.backgroundDataUrl, cfg.blurPx) : null;
    const preblurReady =
      !hasBg ||
      cfg.blurPx <= 0 ||
      (blurKey !== null &&
        state.preblurredKey === blurKey &&
        Boolean(state.preblurredDataUrl));
    const effectiveBgDataUrl =
      hasBg &&
      cfg.blurPx > 0 &&
      blurKey !== null &&
      state.preblurredKey === blurKey &&
      state.preblurredDataUrl
        ? state.preblurredDataUrl
        : cfg.backgroundDataUrl;

    state.applyingDocumentTheme = true;
    try {
      if (root.getAttribute("data-freshrbx-preset") !== cfg.preset) {
        root.setAttribute("data-freshrbx-preset", cfg.preset);
      }
      const hasBgAttr = hasBg ? "true" : "false";
      if (root.getAttribute("data-freshrbx-has-bg") !== hasBgAttr) {
        root.setAttribute("data-freshrbx-has-bg", hasBgAttr);
      }
      const preblurAttr = preblurReady ? "true" : "false";
      if (root.getAttribute("data-freshrbx-preblurred") !== preblurAttr) {
        root.setAttribute("data-freshrbx-preblurred", preblurAttr);
      }
      const toneAttr = isLightAccent ? "light" : "dark";
      if (root.getAttribute("data-freshrbx-accent-tone") !== toneAttr) {
        root.setAttribute("data-freshrbx-accent-tone", toneAttr);
      }

      const style = root.style;
      const vars = {
        "--frbx-bg-image": bgImageCss(hasBg, effectiveBgDataUrl),
        "--frbx-bg-blur": `${cfg.blurPx}px`,
        "--frbx-overlay-opacity": String(cfg.overlayOpacity),
        "--frbx-card-opacity": String(cfg.cardOpacity),
        "--frbx-modal-opacity": modalOpacity,
        "--frbx-accent": accentHex,
        "--frbx-accent-rgb": `${rgb.r}, ${rgb.g}, ${rgb.b}`,
        "--frbx-accent-soft": `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.14)`,
        "--frbx-accent-border": `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.34)`,
        "--frbx-accent-contrast": isLightAccent ? "#09090b" : "#fafafa",
      };

      // A fresh <html> element (SPA swap or navigation) has none of our inline vars, so the
      // cache must be dropped or the new root would silently stay unstyled.
      const cached = dom.appliedRoot === root ? state.appliedVars : null;
      dom.appliedRoot = root;
      for (const [name, value] of Object.entries(vars)) {
        if (cached === null || cached[name] !== value) {
          style.setProperty(name, value);
        }
      }
      state.appliedVars = vars;
    } finally {
      state.applyingDocumentTheme = false;
    }

    if (dom.shadowRoot) {
      const hostStyle = dom.shadowRoot.host.style;
      hostStyle.setProperty("--ui-accent", accentHex);
      hostStyle.setProperty(
        "--ui-accent-soft",
        `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.16)`
      );
      hostStyle.setProperty(
        "--ui-accent-contrast",
        isLightAccent ? "#09090b" : "#fafafa"
      );
    }

    if (blurKey && !preblurReady) {
      schedulePreblurWallpaper(cfg.backgroundDataUrl, cfg.blurPx, blurKey);
    }
  }

  function ensureBackgroundLayers() {
    const parent = document.body;
    if (!parent) return;

    let wallpaper =
      dom.wallpaperLayer || document.getElementById(WALLPAPER_ID);
    if (!wallpaper) {
      wallpaper = document.createElement("div");
      wallpaper.id = WALLPAPER_ID;
      wallpaper.setAttribute("aria-hidden", "true");
    }
    dom.wallpaperLayer = wallpaper;

    let dimmer = dom.dimmerLayer || document.getElementById(DIMMER_ID);
    if (!dimmer) {
      dimmer = document.createElement("div");
      dimmer.id = DIMMER_ID;
      dimmer.setAttribute("aria-hidden", "true");
    }
    dom.dimmerLayer = dimmer;

    if (wallpaper.parentNode !== parent) {
      parent.insertBefore(wallpaper, parent.firstChild);
    }
    if (dimmer.parentNode !== parent || wallpaper.nextSibling !== dimmer) {
      if (wallpaper.nextSibling) {
        parent.insertBefore(dimmer, wallpaper.nextSibling);
      } else {
        parent.appendChild(dimmer);
      }
    }
  }

  // =========================================================================
  // Persistence Helpers (Debounced & Queued)
  // =========================================================================

  async function saveConfigNow() {
    if (state.configSaveTimer !== null) {
      window.clearTimeout(state.configSaveTimer);
      state.configSaveTimer = null;
    }

    if (state.configSaveInFlight) {
      state.configSaveQueued = true;
      return;
    }

    state.configSaveInFlight = true;
    try {
      const payload = {
        preset: state.config.preset,
        backgroundDataUrl: state.config.backgroundDataUrl,
        backgroundPath: state.config.backgroundPath,
        blurPx: state.config.blurPx,
        overlayOpacity: state.config.overlayOpacity,
        cardOpacity: state.config.cardOpacity,
        accentColor: state.config.accentColor,
        startFullscreen: state.config.startFullscreen,
        closeToTray: state.config.closeToTray,
        autoHideOnPlay: state.config.autoHideOnPlay,
      };
      await invokeCommand("save_config", { config: payload });
    } finally {
      state.configSaveInFlight = false;
      if (state.configSaveQueued) {
        state.configSaveQueued = false;
        void saveConfigNow();
      }
    }
  }

  function scheduleConfigSave(delayMs = 260) {
    if (state.configSaveTimer !== null) {
      window.clearTimeout(state.configSaveTimer);
    }
    state.configSaveTimer = window.setTimeout(() => {
      state.configSaveTimer = null;
      void saveConfigNow();
    }, delayMs);
  }

  async function saveCustomCssNow() {
    state.cssSaveStatus = "saving";
    updateCssStatusUi();
    const res = await invokeCommand("save_custom_css", {
      css: state.customCss,
    });
    if (res.ok) {
      state.savedCustomCss = state.customCss;
      state.cssSaveStatus = "saved";
    } else {
      state.cssSaveStatus = "error";
    }
    updateCssStatusUi();
  }

  // =========================================================================
  // Inline SVG Icons (Crisp 14px-16px Stroke Icons Only)
  // =========================================================================

  const ICONS = Object.freeze({
    sliders: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="2" y1="14" x2="6" y2="14"/><line x1="10" y1="8" x2="14" y2="8"/><line x1="18" y1="16" x2="22" y2="16"/></svg>`,
    brand: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M9 15V9h6"/><path d="M9 12h4.5"/></svg>`,
    close: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
    image: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>`,
    trash: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>`,
    code: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`,
    chevron: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`,
    reset: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`,
    check: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`,
  });

  // =========================================================================
  // Shadow DOM UI Stylesheet (Linear / Raycast Pitch-Black Monochrome)
  // =========================================================================

  const SHADOW_CSS = `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      color: #fafafa;
      --ui-bg: rgba(9, 9, 11, 0.94);
      --ui-surface: #111114;
      --ui-surface-hover: #18181c;
      --ui-surface-active: #202026;
      --ui-border: rgba(255, 255, 255, 0.08);
      --ui-border-strong: rgba(255, 255, 255, 0.16);
      --ui-text: #fafafa;
      --ui-text-secondary: #a1a1aa;
      --ui-text-muted: #71717a;
      --ui-accent: #e4e4e7;
      --ui-accent-soft: rgba(228, 228, 231, 0.16);
      --ui-accent-contrast: #09090b;
      --ui-mono: "JetBrains Mono", "Cascadia Code", "Fira Code", Consolas, ui-monospace, monospace;
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    button, input, textarea {
      font-family: inherit;
    }

    .frbx-root {
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 1;
    }

    /* Floating Trigger Button */
    #freshrbx-trigger {
      position: fixed;
      right: 18px;
      bottom: 18px;
      pointer-events: auto;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      height: 32px;
      padding: 0 11px;
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.1);
      background: rgba(9, 9, 11, 0.88);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      color: #e4e4e7;
      font-size: 12px;
      font-weight: 500;
      letter-spacing: -0.01em;
      cursor: pointer;
      opacity: 0.72;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.05);
      transition: opacity 140ms ease, background-color 140ms ease, border-color 140ms ease, transform 160ms ease;
      user-select: none;
    }

    .frbx-root.chat-offset #freshrbx-trigger {
      transform: translateY(-40px);
    }

    #freshrbx-trigger:hover,
    #freshrbx-trigger:focus-visible,
    #freshrbx-trigger[aria-expanded="true"] {
      opacity: 1;
      background: #111114;
      border-color: rgba(255, 255, 255, 0.18);
      color: #fafafa;
      outline: none;
    }

    #freshrbx-trigger:active {
      transform: scale(0.98);
    }

    .frbx-root.chat-offset #freshrbx-trigger:active {
      transform: translateY(-40px) scale(0.98);
    }

    .frbx-trigger-dot {
      width: 6px;
      height: 6px;
      border-radius: 9999px;
      background: var(--ui-accent);
      opacity: 0.9;
      transition: opacity 140ms ease, background-color 140ms ease;
    }

    .frbx-trigger-dot.is-default {
      background: #52525b;
      opacity: 0.7;
    }

    /* Overlay Backdrop */
    #freshrbx-overlay {
      position: fixed;
      inset: 0;
      pointer-events: none;
      opacity: 0;
      visibility: hidden;
      background: rgba(0, 0, 0, 0.22);
      transition: opacity 150ms cubic-bezier(0.16, 1, 0.3, 1), visibility 150ms ease;
      display: flex;
      align-items: flex-end;
      justify-content: flex-end;
      padding: 18px 18px 60px 18px;
    }

    .frbx-root.chat-offset #freshrbx-overlay {
      padding-bottom: 100px;
    }

    #freshrbx-overlay.is-open {
      pointer-events: auto;
      opacity: 1;
      visibility: visible;
    }

    /* Settings Panel */
    .frbx-panel {
      width: min(388px, calc(100vw - 36px));
      max-height: min(680px, calc(100vh - 96px));
      display: flex;
      flex-direction: column;
      background: var(--ui-bg);
      backdrop-filter: blur(18px) saturate(135%);
      -webkit-backdrop-filter: blur(18px) saturate(135%);
      border: 1px solid var(--ui-border);
      border-radius: 12px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.78), inset 0 1px 0 rgba(255, 255, 255, 0.05);
      overflow: hidden;
      transform: translateY(10px) scale(0.985);
      transition: transform 170ms cubic-bezier(0.16, 1, 0.3, 1);
    }

    #freshrbx-overlay.is-open .frbx-panel {
      transform: translateY(0) scale(1);
    }

    /* Panel Header */
    .frbx-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 13px 15px;
      border-bottom: 1px solid var(--ui-border);
      flex-shrink: 0;
    }

    .frbx-brand {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .frbx-brand-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      border-radius: 6px;
      background: var(--ui-surface);
      border: 1px solid var(--ui-border);
      color: var(--ui-text);
      flex-shrink: 0;
    }

    .frbx-title-group {
      display: flex;
      align-items: baseline;
      gap: 8px;
      min-width: 0;
    }

    .frbx-title {
      font-size: 13px;
      font-weight: 600;
      letter-spacing: -0.015em;
      color: var(--ui-text);
      margin: 0;
    }

    .frbx-kbd {
      font-family: var(--ui-mono);
      font-size: 10px;
      line-height: 1;
      color: var(--ui-text-muted);
      background: var(--ui-surface);
      border: 1px solid var(--ui-border);
      border-radius: 4px;
      padding: 3px 5px;
      letter-spacing: 0.01em;
    }

    .frbx-icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--ui-text-secondary);
      cursor: pointer;
      transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
    }

    .frbx-icon-btn:hover,
    .frbx-icon-btn:focus-visible {
      background: var(--ui-surface-hover);
      border-color: var(--ui-border);
      color: var(--ui-text);
      outline: none;
    }

    /* Scrollable Body */
    .frbx-body {
      overflow-y: auto;
      padding: 14px 15px;
      display: flex;
      flex-direction: column;
      gap: 16px;
      scrollbar-width: thin;
      scrollbar-color: rgba(255, 255, 255, 0.16) transparent;
    }

    .frbx-body::-webkit-scrollbar {
      width: 6px;
    }

    .frbx-body::-webkit-scrollbar-track {
      background: transparent;
    }

    .frbx-body::-webkit-scrollbar-thumb {
      background: rgba(255, 255, 255, 0.16);
      border-radius: 9999px;
    }

    .frbx-section {
      display: flex;
      flex-direction: column;
      gap: 9px;
    }

    .frbx-divider {
      height: 1px;
      background: var(--ui-border);
      margin: 0;
      border: 0;
      flex-shrink: 0;
    }

    .frbx-row-between {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      min-width: 0;
    }

    .frbx-label {
      font-size: 12px;
      font-weight: 500;
      color: var(--ui-text-secondary);
      letter-spacing: -0.005em;
    }

    .frbx-meta {
      font-family: var(--ui-mono);
      font-size: 11px;
      color: var(--ui-text-muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 210px;
    }

    /* Behaviour Switches */
    .frbx-toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      min-width: 0;
    }

    .frbx-toggle-text {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }

    .frbx-toggle-text strong {
      font-size: 12.5px;
      font-weight: 500;
      color: var(--ui-text);
      letter-spacing: -0.005em;
    }

    .frbx-toggle-text small {
      font-size: 11px;
      color: var(--ui-text-muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .frbx-toggle {
      position: relative;
      flex-shrink: 0;
      width: 38px;
      height: 22px;
      padding: 0;
      border: 1px solid var(--ui-border);
      border-radius: 999px;
      background: var(--ui-surface-active);
      cursor: pointer;
      transition: background-color 140ms ease, border-color 140ms ease;
    }

    .frbx-toggle:focus-visible {
      outline: 2px solid var(--ui-accent);
      outline-offset: 2px;
    }

    .frbx-toggle.is-on {
      background: var(--ui-accent);
      border-color: var(--ui-accent);
    }

    .frbx-toggle-knob {
      position: absolute;
      top: 2px;
      left: 2px;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: var(--ui-text-secondary);
      transition: transform 140ms ease, background-color 140ms ease;
    }

    .frbx-toggle.is-on .frbx-toggle-knob {
      transform: translateX(16px);
      background: var(--ui-accent-contrast, #09090b);
    }

    /* Segmented Preset Control */
    .frbx-segmented {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 3px;
      padding: 3px;
      background: var(--ui-surface);
      border: 1px solid var(--ui-border);
      border-radius: 8px;
    }

    .frbx-seg-btn {
      appearance: none;
      border: 1px solid transparent;
      background: transparent;
      color: var(--ui-text-secondary);
      font-size: 11.5px;
      font-weight: 500;
      padding: 6px 6px;
      border-radius: 6px;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease, box-shadow 120ms ease;
    }

    .frbx-seg-btn:hover {
      color: var(--ui-text);
    }

    .frbx-seg-btn.is-active {
      background: var(--ui-surface-active);
      border-color: rgba(255, 255, 255, 0.12);
      color: var(--ui-text);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.45);
    }

    .frbx-seg-btn:focus-visible {
      outline: 1px solid rgba(255, 255, 255, 0.28);
      outline-offset: -1px;
    }

    /* Wallpaper Preview & Actions */
    .frbx-wp-preview {
      position: relative;
      height: 54px;
      border-radius: 8px;
      border: 1px solid var(--ui-border);
      background-color: #050507;
      background-size: cover;
      background-position: center;
      overflow: hidden;
      display: none;
    }

    .frbx-wp-preview.has-bg {
      display: block;
    }

    .frbx-wp-preview::after {
      content: "";
      position: absolute;
      inset: 0;
      background: linear-gradient(180deg, rgba(0, 0, 0, 0.1) 0%, rgba(0, 0, 0, 0.65) 100%);
    }

    .frbx-wp-preview-name {
      position: absolute;
      left: 9px;
      right: 9px;
      bottom: 6px;
      z-index: 1;
      font-family: var(--ui-mono);
      font-size: 10.5px;
      color: #e4e4e7;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .frbx-btn-row {
      display: flex;
      align-items: center;
      gap: 7px;
    }

    .frbx-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: 31px;
      padding: 0 11px;
      border-radius: 7px;
      border: 1px solid var(--ui-border);
      background: var(--ui-surface);
      color: var(--ui-text);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
      user-select: none;
    }

    .frbx-btn:hover:not(:disabled) {
      background: var(--ui-surface-hover);
      border-color: var(--ui-border-strong);
    }

    .frbx-btn:focus-visible {
      outline: 1px solid rgba(255, 255, 255, 0.28);
      outline-offset: 1px;
    }

    .frbx-btn:disabled {
      opacity: 0.42;
      cursor: not-allowed;
    }

    .frbx-btn-grow {
      flex: 1;
    }

    .frbx-btn-primary {
      background: #1c1c22;
      border-color: rgba(255, 255, 255, 0.14);
      color: #fafafa;
    }

    .frbx-btn-primary:hover:not(:disabled) {
      background: #24242b;
      border-color: rgba(255, 255, 255, 0.22);
    }

    .frbx-btn-ghost {
      background: transparent;
      border-color: transparent;
      color: var(--ui-text-secondary);
      height: 26px;
      padding: 0 8px;
      font-size: 11px;
    }

    .frbx-btn-ghost:hover:not(:disabled) {
      background: var(--ui-surface-hover);
      border-color: var(--ui-border);
      color: var(--ui-text);
    }

    /* Sliders */
    .frbx-sliders {
      display: flex;
      flex-direction: column;
      gap: 11px;
    }

    .frbx-slider-group {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .frbx-slider-value {
      font-family: var(--ui-mono);
      font-size: 11px;
      color: var(--ui-text);
      font-variant-numeric: tabular-nums;
    }

    .frbx-range {
      -webkit-appearance: none;
      appearance: none;
      width: 100%;
      height: 4px;
      border-radius: 9999px;
      background: linear-gradient(
        90deg,
        rgba(255, 255, 255, 0.55) 0%,
        rgba(255, 255, 255, 0.55) var(--val-pct, 50%),
        #1e1e24 var(--val-pct, 50%),
        #1e1e24 100%
      );
      outline: none;
      cursor: pointer;
    }

    .frbx-range::-webkit-slider-thumb {
      -webkit-appearance: none;
      appearance: none;
      width: 13px;
      height: 13px;
      border-radius: 9999px;
      background: #fafafa;
      border: 2px solid #09090b;
      box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.22), 0 2px 6px rgba(0, 0, 0, 0.6);
      transition: transform 110ms ease;
    }

    .frbx-range:hover::-webkit-slider-thumb,
    .frbx-range:focus-visible::-webkit-slider-thumb {
      transform: scale(1.12);
    }

    /* Accent Picker */
    .frbx-accent-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .frbx-swatches {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }

    .frbx-swatch {
      position: relative;
      width: 22px;
      height: 22px;
      padding: 0;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: transform 110ms ease, border-color 110ms ease, box-shadow 110ms ease;
    }

    .frbx-swatch:hover {
      transform: scale(1.07);
      border-color: rgba(255, 255, 255, 0.35);
    }

    .frbx-swatch.is-active {
      border-color: #ffffff;
      box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.22);
    }

    .frbx-swatch-check {
      display: none;
      line-height: 0;
    }

    .frbx-swatch.is-active .frbx-swatch-check {
      display: inline-flex;
    }

    .frbx-color-control {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 28px;
      padding: 0 7px 0 5px;
      background: var(--ui-surface);
      border: 1px solid var(--ui-border);
      border-radius: 7px;
    }

    .frbx-color-control:focus-within {
      border-color: var(--ui-border-strong);
    }

    .frbx-color-chip {
      position: relative;
      width: 18px;
      height: 18px;
      border-radius: 4px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      overflow: hidden;
      flex-shrink: 0;
      cursor: pointer;
    }

    .frbx-color-input {
      position: absolute;
      inset: -6px;
      width: 30px;
      height: 30px;
      opacity: 0;
      cursor: pointer;
      border: 0;
      padding: 0;
    }

    .frbx-hex-input {
      width: 66px;
      border: 0;
      background: transparent;
      color: var(--ui-text);
      font-family: var(--ui-mono);
      font-size: 11px;
      text-transform: uppercase;
      outline: none;
      padding: 0;
    }

    /* Custom CSS Disclosure & Editor */
    .frbx-disclosure-btn {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      padding: 8px 10px;
      background: var(--ui-surface);
      border: 1px solid var(--ui-border);
      border-radius: 8px;
      color: var(--ui-text);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: background-color 120ms ease, border-color 120ms ease;
    }

    .frbx-disclosure-btn:hover {
      background: var(--ui-surface-hover);
      border-color: var(--ui-border-strong);
    }

    .frbx-disclosure-left {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      color: var(--ui-text-secondary);
    }

    .frbx-disclosure-left strong {
      font-weight: 500;
      color: var(--ui-text);
    }

    .frbx-disclosure-right {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }

    .frbx-status-pill {
      font-family: var(--ui-mono);
      font-size: 10px;
      padding: 2px 6px;
      border-radius: 9999px;
      border: 1px solid var(--ui-border);
      background: #09090b;
      color: var(--ui-text-muted);
    }

    .frbx-status-pill[data-status="unsaved"] {
      color: #e4e4e7;
      border-color: rgba(255, 255, 255, 0.22);
    }

    .frbx-status-pill[data-status="error"] {
      color: #f87171;
      border-color: rgba(248, 113, 113, 0.32);
    }

    .frbx-chevron {
      display: inline-flex;
      color: var(--ui-text-muted);
      transition: transform 150ms ease;
    }

    .frbx-disclosure-btn[aria-expanded="true"] .frbx-chevron {
      transform: rotate(180deg);
    }

    .frbx-css-drawer {
      display: none;
      flex-direction: column;
      gap: 8px;
      margin-top: 2px;
    }

    .frbx-css-drawer.is-open {
      display: flex;
    }

    .frbx-css-textarea {
      width: 100%;
      min-height: 132px;
      max-height: 240px;
      resize: vertical;
      padding: 10px 11px;
      border-radius: 8px;
      border: 1px solid var(--ui-border);
      background: #070709;
      color: #e4e4e7;
      font-family: var(--ui-mono);
      font-size: 11.5px;
      line-height: 1.5;
      tab-size: 2;
      outline: none;
      transition: border-color 120ms ease;
    }

    .frbx-css-textarea::placeholder {
      color: #52525b;
    }

    .frbx-css-textarea:focus {
      border-color: var(--ui-border-strong);
    }

    .frbx-css-actions {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .frbx-css-hint {
      font-family: var(--ui-mono);
      font-size: 10px;
      color: var(--ui-text-muted);
    }

    /* Panel Footer */
    .frbx-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 9px 15px;
      border-top: 1px solid var(--ui-border);
      background: rgba(6, 6, 8, 0.72);
      flex-shrink: 0;
    }

    .frbx-footer-note {
      font-size: 10.5px;
      color: var(--ui-text-muted);
    }
  `;

  // =========================================================================
  // Shadow DOM Construction & Event Wiring
  // =========================================================================

  function setRangeFill(inputEl) {
    const min = Number(inputEl.min);
    const max = Number(inputEl.max);
    const val = Number(inputEl.value);
    const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    inputEl.style.setProperty("--val-pct", `${pct.toFixed(1)}%`);
  }

  function updateCssStatusUi() {
    if (!dom.ui) return;
    const pill = dom.ui.cssStatusPill;
    const status = state.cssSaveStatus;
    pill.setAttribute("data-status", status);

    if (status === "saving") {
      pill.textContent = "Saving...";
    } else if (status === "unsaved") {
      pill.textContent = "Unsaved";
    } else if (status === "error") {
      pill.textContent = "Save failed";
    } else if (state.customCss.trim().length > 0) {
      pill.textContent = "Saved";
    } else {
      pill.textContent = "Empty";
    }

    dom.ui.cssResetBtn.disabled =
      state.customCss.length === 0 && state.savedCustomCss.length === 0;
  }

  function syncUiFromState() {
    if (!dom.ui) return;
    const cfg = state.config;
    const ui = dom.ui;

    // Trigger dot indicator
    ui.triggerDot.classList.toggle("is-default", cfg.preset === "default");

    // Preset segmented buttons
    for (const btn of ui.presetButtons) {
      const active = btn.getAttribute("data-preset") === cfg.preset;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }

    // Wallpaper section
    const hasBg = Boolean(cfg.backgroundDataUrl);
    const fileName = cfg.backgroundPath
      ? extractFileName(cfg.backgroundPath)
      : hasBg
        ? "Custom image"
        : "None";

    ui.wpMeta.textContent = fileName;
    ui.wpMeta.title = cfg.backgroundPath || fileName;
    ui.wpClearBtn.disabled = !hasBg || state.pickingBackground;
    ui.wpPickBtn.disabled = state.pickingBackground;
    ui.wpPickLabel.textContent = state.pickingBackground
      ? "Selecting..."
      : hasBg
        ? "Change Background"
        : "Select Background";

    ui.wpPreview.classList.toggle("has-bg", hasBg);
    ui.wpPreview.style.backgroundImage = hasBg
      ? `url("${sanitizeCssUrl(cfg.backgroundDataUrl)}")`
      : "none";
    ui.wpPreviewName.textContent = fileName;

    // Sliders
    ui.blurSlider.value = String(cfg.blurPx);
    ui.blurValue.textContent = `${cfg.blurPx}px`;
    setRangeFill(ui.blurSlider);

    const dimmerPct = Math.round(cfg.overlayOpacity * 100);
    ui.dimmerSlider.value = String(dimmerPct);
    ui.dimmerValue.textContent = `${dimmerPct}%`;
    setRangeFill(ui.dimmerSlider);

    const cardPct = Math.round(cfg.cardOpacity * 100);
    ui.cardSlider.value = String(cardPct);
    ui.cardValue.textContent = `${cardPct}%`;
    setRangeFill(ui.cardSlider);

    // Accent controls
    const accentHex = normalizeHex(cfg.accentColor);
    ui.accentReadout.textContent = accentHex.toUpperCase();
    ui.colorInput.value = accentHex;
    ui.colorChip.style.backgroundColor = accentHex;
    if (dom.shadowRoot.activeElement !== ui.hexInput) {
      ui.hexInput.value = accentHex.toUpperCase();
    }

    for (const swatch of ui.swatchButtons) {
      const swatchHex = swatch.getAttribute("data-hex");
      const active = swatchHex === accentHex;
      swatch.classList.toggle("is-active", active);
      swatch.setAttribute("aria-pressed", active ? "true" : "false");
    }

    // Custom CSS editor
    if (dom.shadowRoot.activeElement !== ui.cssTextarea) {
      ui.cssTextarea.value = state.customCss;
    }
    ui.cssDisclosureBtn.setAttribute(
      "aria-expanded",
      state.cssEditorExpanded ? "true" : "false"
    );
    ui.cssDrawer.classList.toggle("is-open", state.cssEditorExpanded);

    // Behaviour switches
    for (const { key, btn } of ui.toggleButtons) {
      const on = Boolean(cfg[key]);
      btn.setAttribute("aria-checked", on ? "true" : "false");
      btn.classList.toggle("is-on", on);
    }
    updateCssStatusUi();
  }

  function setOverlayOpen(nextOpen) {
    const open = Boolean(nextOpen);
    if (state.overlayOpen === open) return;
    state.overlayOpen = open;

    if (dom.ui) {
      dom.ui.overlay.classList.toggle("is-open", open);
      dom.ui.overlay.setAttribute("aria-hidden", open ? "false" : "true");
      dom.ui.trigger.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) {
        syncUiFromState();
      }
    }
  }

  function toggleOverlay() {
    ensureUiHost();
    setOverlayOpen(!state.overlayOpen);
  }

  function updateAccent(hexValue, saveImmediate) {
    const normalized = normalizeHex(hexValue, state.config.accentColor);
    state.config.accentColor = normalized;
    applyThemeToDocument();
    syncUiFromState();
    if (saveImmediate) {
      void saveConfigNow();
    } else {
      scheduleConfigSave(220);
    }
  }

  function buildShadowUi(shadowRoot) {
    const styleEl = document.createElement("style");
    styleEl.textContent = SHADOW_CSS;
    shadowRoot.appendChild(styleEl);

    const swatchMarkup = ACCENT_SWATCHES.map((s) => {
      const isLight = getRelativeLuminance(hexToRgb(s.hex)) >= 0.42;
      const checkColor = isLight ? "#09090b" : "#fafafa";
      return `
        <button
          type="button"
          class="frbx-swatch"
          data-hex="${s.hex}"
          title="${s.label} (${s.hex.toUpperCase()})"
          aria-label="${s.label} accent color"
          aria-pressed="false"
          style="background-color: ${s.hex}; color: ${checkColor};"
        >
          <span class="frbx-swatch-check">${ICONS.check}</span>
        </button>
      `;
    }).join("");

    const rootWrap = document.createElement("div");
    rootWrap.className = "frbx-root";
    rootWrap.innerHTML = `
      <button
        id="freshrbx-trigger"
        type="button"
        title="FreshRbx Theme (Ctrl+Shift+T)"
        aria-label="FreshRbx Theme (Ctrl+Shift+T)"
        aria-expanded="false"
      >
        ${ICONS.sliders}
        <span>Theme</span>
        <span class="frbx-trigger-dot" data-ref="triggerDot"></span>
      </button>

      <div id="freshrbx-overlay" role="dialog" aria-modal="true" aria-label="FreshRbx Theme Settings" aria-hidden="true">
        <div class="frbx-panel" data-ref="panel">
          <div class="frbx-header">
            <div class="frbx-brand">
              <span class="frbx-brand-icon">${ICONS.brand}</span>
              <div class="frbx-title-group">
                <h2 class="frbx-title">FreshRbx</h2>
                <span class="frbx-kbd">Ctrl+Shift+T</span>
              </div>
            </div>
            <button type="button" class="frbx-icon-btn" data-ref="closeBtn" title="Close (Escape)" aria-label="Close">
              ${ICONS.close}
            </button>
          </div>

          <div class="frbx-body">
            <div class="frbx-section">
              <div class="frbx-row-between">
                <span class="frbx-label">Preset</span>
              </div>
              <div class="frbx-segmented" role="group" aria-label="Theme preset">
                <button type="button" class="frbx-seg-btn" data-preset="pitch-black" aria-pressed="false">Pitch Black</button>
                <button type="button" class="frbx-seg-btn" data-preset="obsidian-glass" aria-pressed="false">Obsidian Glass</button>
                <button type="button" class="frbx-seg-btn" data-preset="default" aria-pressed="false">Default</button>
              </div>
            </div>

            <hr class="frbx-divider" />

            <div class="frbx-section">
              <div class="frbx-row-between">
                <span class="frbx-label">Background Wallpaper</span>
                <span class="frbx-meta" data-ref="wpMeta">None</span>
              </div>
              <div class="frbx-wp-preview" data-ref="wpPreview">
                <span class="frbx-wp-preview-name" data-ref="wpPreviewName"></span>
              </div>
              <div class="frbx-btn-row">
                <button type="button" class="frbx-btn frbx-btn-primary frbx-btn-grow" data-ref="wpPickBtn">
                  ${ICONS.image}
                  <span data-ref="wpPickLabel">Select Background</span>
                </button>
                <button type="button" class="frbx-btn" data-ref="wpClearBtn" title="Clear background image" aria-label="Clear background image">
                  ${ICONS.trash}
                  <span>Clear</span>
                </button>
              </div>
            </div>

            <hr class="frbx-divider" />

            <div class="frbx-section">
              <div class="frbx-sliders">
                <div class="frbx-slider-group">
                  <div class="frbx-row-between">
                    <label class="frbx-label" for="frbx-blur-slider">Background Blur</label>
                    <span class="frbx-slider-value" data-ref="blurValue">12px</span>
                  </div>
                  <input id="frbx-blur-slider" class="frbx-range" type="range" min="0" max="40" step="1" value="12" data-ref="blurSlider" />
                </div>

                <div class="frbx-slider-group">
                  <div class="frbx-row-between">
                    <label class="frbx-label" for="frbx-dimmer-slider">Overlay Dimmer</label>
                    <span class="frbx-slider-value" data-ref="dimmerValue">72%</span>
                  </div>
                  <input id="frbx-dimmer-slider" class="frbx-range" type="range" min="0" max="95" step="1" value="72" data-ref="dimmerSlider" />
                </div>

                <div class="frbx-slider-group">
                  <div class="frbx-row-between">
                    <label class="frbx-label" for="frbx-card-slider">Card Opacity</label>
                    <span class="frbx-slider-value" data-ref="cardValue">78%</span>
                  </div>
                  <input id="frbx-card-slider" class="frbx-range" type="range" min="10" max="100" step="1" value="78" data-ref="cardSlider" />
                </div>
              </div>
            </div>

            <hr class="frbx-divider" />

            <div class="frbx-section">
              <div class="frbx-row-between">
                <span class="frbx-label">Accent Color</span>
                <span class="frbx-meta" data-ref="accentReadout">#E4E4E7</span>
              </div>
              <div class="frbx-accent-row">
                <div class="frbx-swatches" role="group" aria-label="Accent color presets">
                  ${swatchMarkup}
                </div>
                <div class="frbx-color-control">
                  <label class="frbx-color-chip" data-ref="colorChip" title="Pick custom accent color">
                    <input type="color" class="frbx-color-input" data-ref="colorInput" value="#e4e4e7" aria-label="Custom accent color picker" />
                  </label>
                  <input type="text" class="frbx-hex-input" data-ref="hexInput" value="#E4E4E7" maxlength="7" spellcheck="false" autocomplete="off" aria-label="Accent hex color" />
                </div>
              </div>
            </div>

            <hr class="frbx-divider" />

            <div class="frbx-section">
              <span class="frbx-label">Launcher Behaviour</span>
              <div class="frbx-toggle-row">
                <span class="frbx-toggle-text">
                  <strong>Start fullscreen</strong>
                  <small>Opens panel edge-to-edge · F11 toggles</small>
                </span>
                <button type="button" class="frbx-toggle" data-ref="startFullscreenBtn" role="switch" aria-checked="false" aria-label="Start fullscreen">
                  <span class="frbx-toggle-knob"></span>
                </button>
              </div>
              <div class="frbx-toggle-row">
                <span class="frbx-toggle-text">
                  <strong>Run in background</strong>
                  <small>Close button hides to tray instead of quitting</small>
                </span>
                <button type="button" class="frbx-toggle" data-ref="closeToTrayBtn" role="switch" aria-checked="false" aria-label="Run in background">
                  <span class="frbx-toggle-knob"></span>
                </button>
              </div>
              <div class="frbx-toggle-row">
                <span class="frbx-toggle-text">
                  <strong>Hide while playing</strong>
                  <small>Panel returns automatically when you leave a game</small>
                </span>
                <button type="button" class="frbx-toggle" data-ref="autoHideOnPlayBtn" role="switch" aria-checked="false" aria-label="Hide while playing">
                  <span class="frbx-toggle-knob"></span>
                </button>
              </div>
            </div>

            <hr class="frbx-divider" />

            <div class="frbx-section">
              <button type="button" class="frbx-disclosure-btn" data-ref="cssDisclosureBtn" aria-expanded="false">
                <span class="frbx-disclosure-left">
                  ${ICONS.code}
                  <strong>Custom CSS</strong>
                </span>
                <span class="frbx-disclosure-right">
                  <span class="frbx-status-pill" data-ref="cssStatusPill" data-status="saved">Empty</span>
                  <span class="frbx-chevron">${ICONS.chevron}</span>
                </span>
              </button>

              <div class="frbx-css-drawer" data-ref="cssDrawer">
                <textarea
                  class="frbx-css-textarea"
                  data-ref="cssTextarea"
                  spellcheck="false"
                  autocomplete="off"
                  autocapitalize="off"
                  placeholder="/* Live custom.css overrides */&#10;/* Example: .rbx-header { border-bottom-color: var(--frbx-accent) !important; } */"
                  aria-label="Custom CSS editor"
                ></textarea>
                <div class="frbx-css-actions">
                  <span class="frbx-css-hint">Live preview - Ctrl+S to save</span>
                  <div class="frbx-btn-row">
                    <button type="button" class="frbx-btn" data-ref="cssResetBtn" title="Clear custom CSS">
                      ${ICONS.reset}
                      <span>Reset</span>
                    </button>
                    <button type="button" class="frbx-btn frbx-btn-primary" data-ref="cssSaveBtn">
                      <span>Save CSS</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="frbx-footer">
            <span class="frbx-footer-note">Local config only</span>
            <button type="button" class="frbx-btn frbx-btn-ghost" data-ref="resetDefaultsBtn">
              ${ICONS.reset}
              <span>Reset Defaults</span>
            </button>
          </div>
        </div>
      </div>
    `;

    shadowRoot.appendChild(rootWrap);

    const q = (ref) => rootWrap.querySelector(`[data-ref="${ref}"]`);
    const ui = {
      rootWrap,
      trigger: rootWrap.querySelector("#freshrbx-trigger"),
      triggerDot: q("triggerDot"),
      overlay: rootWrap.querySelector("#freshrbx-overlay"),
      panel: q("panel"),
      closeBtn: q("closeBtn"),
      presetButtons: Array.from(rootWrap.querySelectorAll("[data-preset]")),
      wpMeta: q("wpMeta"),
      wpPreview: q("wpPreview"),
      wpPreviewName: q("wpPreviewName"),
      wpPickBtn: q("wpPickBtn"),
      wpPickLabel: q("wpPickLabel"),
      wpClearBtn: q("wpClearBtn"),
      blurSlider: q("blurSlider"),
      blurValue: q("blurValue"),
      dimmerSlider: q("dimmerSlider"),
      dimmerValue: q("dimmerValue"),
      cardSlider: q("cardSlider"),
      cardValue: q("cardValue"),
      accentReadout: q("accentReadout"),
      swatchButtons: Array.from(rootWrap.querySelectorAll(".frbx-swatch")),
      colorChip: q("colorChip"),
      colorInput: q("colorInput"),
      hexInput: q("hexInput"),
      cssDisclosureBtn: q("cssDisclosureBtn"),
      cssStatusPill: q("cssStatusPill"),
      cssDrawer: q("cssDrawer"),
      cssTextarea: q("cssTextarea"),
      cssResetBtn: q("cssResetBtn"),
      cssSaveBtn: q("cssSaveBtn"),
      startFullscreenBtn: q("startFullscreenBtn"),
      closeToTrayBtn: q("closeToTrayBtn"),
      autoHideOnPlayBtn: q("autoHideOnPlayBtn"),
      resetDefaultsBtn: q("resetDefaultsBtn"),
    };

    ui.toggleButtons = [
      { key: "startFullscreen", btn: ui.startFullscreenBtn },
      { key: "closeToTray", btn: ui.closeToTrayBtn },
      { key: "autoHideOnPlay", btn: ui.autoHideOnPlayBtn },
    ];

    // Prevent Roblox page shortcuts (such as "/" search focus) from firing while typing in FreshRbx inputs
    const isolateInputKeys = (el) => {
      el.addEventListener("keydown", (event) => {
        const isToggle =
          event.ctrlKey &&
          event.shiftKey &&
          !event.altKey &&
          !event.metaKey &&
          event.key.toLowerCase() === "t";
        if (event.key === "Escape" || event.key === "F11" || isToggle) return;
        event.stopPropagation();
      });
      el.addEventListener("keypress", (event) => event.stopPropagation());
      el.addEventListener("keyup", (event) => event.stopPropagation());
    };
    isolateInputKeys(ui.hexInput);
    isolateInputKeys(ui.cssTextarea);

    // Trigger & Backdrop Events
    ui.trigger.addEventListener("click", () => {
      setOverlayOpen(!state.overlayOpen);
    });

    ui.closeBtn.addEventListener("click", () => {
      setOverlayOpen(false);
    });

    ui.overlay.addEventListener("mousedown", (event) => {
      if (event.target === ui.overlay) {
        setOverlayOpen(false);
      }
    });

    // Preset Switcher
    for (const btn of ui.presetButtons) {
      btn.addEventListener("click", () => {
        const preset = btn.getAttribute("data-preset");
        if (!VALID_PRESETS.includes(preset)) return;
        if (state.config.preset === preset) return;
        state.config.preset = preset;
        applyThemeToDocument();
        syncUiFromState();
        void saveConfigNow();
      });
    }

    // Launcher Behaviour Switches (persisted; Rust mirrors the runtime flags on save)
    for (const { key, btn } of ui.toggleButtons) {
      btn.addEventListener("click", () => {
        state.config[key] = !state.config[key];
        syncUiFromState();
        void saveConfigNow();
      });
    }

    // Background Wallpaper Picker
    ui.wpPickBtn.addEventListener("click", async () => {
      if (state.pickingBackground) return;
      state.pickingBackground = true;
      syncUiFromState();

      try {
        const res = await invokeCommand("pick_background_image");
        if (res.ok && res.data && typeof res.data === "object") {
          const pickedPath =
            typeof res.data.path === "string" ? res.data.path : null;
          const pickedDataUrl = isSafeImageDataUrl(res.data.dataUrl)
            ? res.data.dataUrl
            : null;
          if (pickedDataUrl) {
            state.config.backgroundPath = pickedPath;
            state.config.backgroundDataUrl = pickedDataUrl;
            // Auto-switch from default so user immediately sees their selected wallpaper
            if (state.config.preset === "default") {
              state.config.preset = "obsidian-glass";
            }
            applyThemeToDocument();
            void saveConfigNow();
          }
        }
      } finally {
        state.pickingBackground = false;
        syncUiFromState();
      }
    });

    ui.wpClearBtn.addEventListener("click", () => {
      if (!state.config.backgroundDataUrl && !state.config.backgroundPath) return;
      state.config.backgroundDataUrl = null;
      state.config.backgroundPath = null;
      applyThemeToDocument();
      syncUiFromState();
      void saveConfigNow();
    });

    // Sliders: live 60fps CSS update + debounced save on input, immediate flush on change
    ui.blurSlider.addEventListener("input", () => {
      state.config.blurPx = Math.round(
        clampNumber(ui.blurSlider.value, 0, 40, DEFAULT_CONFIG.blurPx)
      );
      ui.blurValue.textContent = `${state.config.blurPx}px`;
      setRangeFill(ui.blurSlider);
      applyThemeToDocument();
      scheduleConfigSave(260);
    });
    ui.blurSlider.addEventListener("change", () => {
      void saveConfigNow();
    });

    ui.dimmerSlider.addEventListener("input", () => {
      const pct = Math.round(clampNumber(ui.dimmerSlider.value, 0, 95, 72));
      state.config.overlayOpacity = Number((pct / 100).toFixed(2));
      ui.dimmerValue.textContent = `${pct}%`;
      setRangeFill(ui.dimmerSlider);
      applyThemeToDocument();
      scheduleConfigSave(260);
    });
    ui.dimmerSlider.addEventListener("change", () => {
      void saveConfigNow();
    });

    ui.cardSlider.addEventListener("input", () => {
      const pct = Math.round(clampNumber(ui.cardSlider.value, 10, 100, 78));
      state.config.cardOpacity = Number((pct / 100).toFixed(2));
      ui.cardValue.textContent = `${pct}%`;
      setRangeFill(ui.cardSlider);
      applyThemeToDocument();
      scheduleConfigSave(260);
    });
    ui.cardSlider.addEventListener("change", () => {
      void saveConfigNow();
    });

    // Accent Swatches
    for (const swatch of ui.swatchButtons) {
      swatch.addEventListener("click", () => {
        const hex = swatch.getAttribute("data-hex");
        if (hex) updateAccent(hex, true);
      });
    }

    // Native Color Input
    ui.colorInput.addEventListener("input", () => {
      updateAccent(ui.colorInput.value, false);
    });
    ui.colorInput.addEventListener("change", () => {
      updateAccent(ui.colorInput.value, true);
    });

    // Hex Text Input
    ui.hexInput.addEventListener("input", () => {
      const val = ui.hexInput.value.trim();
      if (/^#?[0-9a-fA-F]{6}$/.test(val)) {
        updateAccent(val, false);
      }
    });
    ui.hexInput.addEventListener("blur", () => {
      const normalized = normalizeHex(
        ui.hexInput.value,
        state.config.accentColor
      );
      ui.hexInput.value = normalized.toUpperCase();
      if (normalized !== state.config.accentColor) {
        updateAccent(normalized, true);
      }
    });
    ui.hexInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        const normalized = normalizeHex(
          ui.hexInput.value,
          state.config.accentColor
        );
        ui.hexInput.value = normalized.toUpperCase();
        updateAccent(normalized, true);
        ui.hexInput.blur();
      }
    });

    // Custom CSS Disclosure
    ui.cssDisclosureBtn.addEventListener("click", () => {
      state.cssEditorExpanded = !state.cssEditorExpanded;
      syncUiFromState();
      if (state.cssEditorExpanded) {
        ui.cssTextarea.focus();
      }
    });

    // Custom CSS Editor: live instant preview, Tab indentation, Ctrl+S save
    ui.cssTextarea.addEventListener("input", () => {
      applyCustomCssText(ui.cssTextarea.value);
      state.cssSaveStatus =
        state.customCss === state.savedCustomCss ? "saved" : "unsaved";
      updateCssStatusUi();
    });

    ui.cssTextarea.addEventListener("keydown", (event) => {
      if (event.key === "Tab") {
        event.preventDefault();
        const start = ui.cssTextarea.selectionStart;
        const end = ui.cssTextarea.selectionEnd;
        const val = ui.cssTextarea.value;
        ui.cssTextarea.value = val.slice(0, start) + "  " + val.slice(end);
        ui.cssTextarea.selectionStart = ui.cssTextarea.selectionEnd = start + 2;
        applyCustomCssText(ui.cssTextarea.value);
        state.cssSaveStatus =
          state.customCss === state.savedCustomCss ? "saved" : "unsaved";
        updateCssStatusUi();
        return;
      }

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveCustomCssNow();
      }
    });

    ui.cssSaveBtn.addEventListener("click", () => {
      void saveCustomCssNow();
    });

    ui.cssResetBtn.addEventListener("click", () => {
      applyCustomCssText("");
      ui.cssTextarea.value = "";
      void saveCustomCssNow();
    });

    // Reset Theme Defaults
    ui.resetDefaultsBtn.addEventListener("click", () => {
      state.config = { ...DEFAULT_CONFIG };
      applyThemeToDocument();
      syncUiFromState();
      void saveConfigNow();
    });

    return ui;
  }

  function ensureUiHost() {
    const parent = document.body;
    if (!parent) return;

    let host = dom.uiHost || document.getElementById(UI_HOST_ID);
    if (!host) {
      host = document.createElement("div");
      host.id = UI_HOST_ID;
      dom.shadowRoot = host.attachShadow({ mode: "open" });
      dom.ui = buildShadowUi(dom.shadowRoot);
    } else if (!dom.shadowRoot) {
      dom.shadowRoot = host.shadowRoot || host.attachShadow({ mode: "open" });
      if (!dom.ui) {
        dom.shadowRoot.textContent = "";
        dom.ui = buildShadowUi(dom.shadowRoot);
      }
    }
    dom.uiHost = host;

    if (host.parentNode !== parent) {
      parent.appendChild(host);
    }

    applyThemeToDocument();
    syncUiFromState();
    updateChatDockOffset();
  }

  function updateChatDockOffset() {
    if (!dom.ui) return;

    // Reuse the cached visible dock node so pages without a chat dock never pay for a layout read.
    let chatEl = dom.chatDockEl;
    if (!chatEl || !chatEl.isConnected) {
      chatEl = null;
      const candidates = document.querySelectorAll(
        "#chat-container, .react-chat-root, .chat-main, .chat-windows-header"
      );
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        if (r.height > 0 && r.width > 0) {
          chatEl = el;
          break;
        }
      }
      dom.chatDockEl = chatEl;
      if (chatEl && typeof ResizeObserver === "function") {
        if (!dom.chatResizeObserver) {
          dom.chatResizeObserver = new ResizeObserver(() => {
            scheduleChatOffsetCheck();
          });
        } else {
          dom.chatResizeObserver.disconnect();
        }
        dom.chatResizeObserver.observe(chatEl);
      }
    }

    if (chatEl) {
      if (dom.chatProbeTimer !== null) {
        window.clearTimeout(dom.chatProbeTimer);
        dom.chatProbeTimer = null;
      }
    } else if (dom.chatProbeAttempts < 10 && dom.chatProbeTimer === null) {
      dom.chatProbeAttempts += 1;
      dom.chatProbeTimer = window.setTimeout(() => {
        dom.chatProbeTimer = null;
        updateChatDockOffset();
      }, 750);
    }

    let hasDockedChat = false;
    if (chatEl) {
      const rect = chatEl.getBoundingClientRect();
      hasDockedChat = rect.height > 0 && rect.width > 0;
    }
    if (state.chatOffset !== hasDockedChat) {
      state.chatOffset = hasDockedChat;
      dom.ui.rootWrap.classList.toggle("chat-offset", hasDockedChat);
    }
  }

  // =========================================================================
  // Keyboard Shortcuts (Ctrl+Shift+T toggle, F11 fullscreen, Escape close)
  // =========================================================================

  window.addEventListener(
    "keydown",
    (event) => {
      if (
        event.key === "F11" &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        !event.metaKey
      ) {
        event.preventDefault();
        event.stopPropagation();
        void invokeCommand("toggle_fullscreen");
        return;
      }

      // Diagnostic + fallback binding: proves the IPC path independently of whether
      // WebView2 reserves F11 for itself.
      if (
        event.ctrlKey &&
        event.shiftKey &&
        !event.altKey &&
        !event.metaKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault();
        event.stopPropagation();
        void invokeCommand("toggle_fullscreen");
        return;
      }

      if (
        event.ctrlKey &&
        event.shiftKey &&
        !event.altKey &&
        !event.metaKey &&
        event.key.toLowerCase() === "t"
      ) {
        event.preventDefault();
        event.stopPropagation();
        toggleOverlay();
        return;
      }

      if (event.key === "Escape" && state.overlayOpen) {
        event.preventDefault();
        event.stopPropagation();
        setOverlayOpen(false);
      }
    },
    { capture: true }
  );

  // =========================================================================
  // SPA Resilience (Coalesced rAF Ensure + MutationObservers + History Hooks)
  // =========================================================================

  function syncActiveNavLinks(force = false) {
    const links = document.querySelectorAll(
      "#navigation a[href], .rbx-left-col a[href], nav a[href]"
    );
    if (!links.length) return;

    const currentPath = (window.location.pathname || "/").replace(/\/+$/, "") || "/";
    if (
      !force &&
      state.lastNavPath === currentPath &&
      state.lastNavLinkCount === links.length &&
      (!state.lastNavHadMatch ||
        document.querySelector("[data-freshrbx-nav-active='true']") !== null)
    ) {
      return;
    }

    let hadMatch = false;
    for (const link of links) {
      let match = false;
      try {
        const url = new URL(link.getAttribute("href"), window.location.origin);
        const linkPath = (url.pathname || "/").replace(/\/+$/, "") || "/";
        match = url.origin === window.location.origin && linkPath === currentPath;
      } catch (_) {
        match = false;
      }
      if (match) hadMatch = true;
      const nextAttr = match ? "true" : null;
      const prevAttr = link.getAttribute("data-freshrbx-nav-active");
      if (prevAttr !== nextAttr) {
        if (nextAttr) {
          link.setAttribute("data-freshrbx-nav-active", nextAttr);
        } else {
          link.removeAttribute("data-freshrbx-nav-active");
        }
      }
    }
    state.lastNavPath = currentPath;
    state.lastNavLinkCount = links.length;
    state.lastNavHadMatch = hadMatch;
  }

  function scheduleSettledStyleMove() {
    if (state.navSettleTimer !== null) {
      window.clearTimeout(state.navSettleTimer);
      state.navSettleTimer = null;
    }
    state.navSettleTimer = window.setTimeout(() => {
      state.navSettleTimer = null;
      ensureStyles(true);
      syncActiveNavLinks(true);
    }, 650);
  }

  function ensureAll() {
    state.ensureScheduled = false;
    ensureStyles();
    applyThemeToDocument();
    if (document.body) {
      ensureBackgroundLayers();
      ensureUiHost();
      syncActiveNavLinks();
      updateChatDockOffset();
    }
    attachSubtreeObservers();
  }

  function scheduleEnsure() {
    if (state.ensureScheduled) return;
    state.ensureScheduled = true;
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(ensureAll);
    } else {
      window.setTimeout(ensureAll, 16);
    }
  }

  function needsStyleRepair() {
    const targetParent = document.head || document.documentElement;
    if (!targetParent) return false;
    if (!dom.themeStyle || dom.themeStyle.parentNode !== targetParent) {
      return true;
    }
    if (
      !dom.customStyle ||
      dom.customStyle.parentNode !== targetParent ||
      dom.themeStyle.nextElementSibling !== dom.customStyle
    ) {
      return true;
    }
    return false;
  }

  function needsBodyRepair() {
    if (!document.body) return false;
    if (!dom.wallpaperLayer || dom.wallpaperLayer.parentNode !== document.body) {
      return true;
    }
    if (!dom.dimmerLayer || dom.dimmerLayer.parentNode !== document.body) {
      return true;
    }
    if (!dom.uiHost || dom.uiHost.parentNode !== document.body) {
      return true;
    }
    return false;
  }

  function scheduleChatOffsetCheck() {
    if (dom.chatOffsetScheduled) return;
    dom.chatOffsetScheduled = true;
    const run = () => {
      dom.chatOffsetScheduled = false;
      updateChatDockOffset();
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(run);
    } else {
      window.setTimeout(run, 16);
    }
  }

  const headObserver = new MutationObserver(() => {
    if (needsStyleRepair()) {
      scheduleEnsure();
    }
  });

  const bodyObserver = new MutationObserver(() => {
    if (needsBodyRepair()) {
      scheduleEnsure();
      return;
    }
    scheduleChatOffsetCheck();
  });

  const rootObserver = new MutationObserver((mutations) => {
    if (state.applyingDocumentTheme) return;

    // Handle very-early WebView2 init where documentElement appears after script start
    if (document.documentElement && dom.observedRoot !== document.documentElement) {
      ensureStyles();
      applyThemeToDocument();
      attachSubtreeObservers();
    }

    let shouldRepair = false;
    for (const m of mutations) {
      if (m.type === "attributes") {
        shouldRepair = true;
        break;
      }
      if (m.type === "childList") {
        if (
          (document.head && dom.observedHead !== document.head) ||
          (document.body && dom.observedBody !== document.body) ||
          needsStyleRepair() ||
          needsBodyRepair()
        ) {
          shouldRepair = true;
          break;
        }
      }
    }

    if (shouldRepair) {
      scheduleEnsure();
    }
  });

  function attachSubtreeObservers() {
    try {
      const rootTarget = document.documentElement || document;
      if (rootTarget && dom.observedRoot !== rootTarget) {
        rootObserver.disconnect();
        const observeOptions =
          rootTarget === document.documentElement
            ? {
                childList: true,
                attributes: true,
                attributeFilter: [
                  "data-freshrbx-preset",
                  "data-freshrbx-has-bg",
                  "data-freshrbx-preblurred",
                  "data-freshrbx-accent-tone",
                ],
              }
            : { childList: true };
        rootObserver.observe(rootTarget, observeOptions);
        dom.observedRoot = rootTarget;
      }

      if (document.head && dom.observedHead !== document.head) {
        headObserver.disconnect();
        headObserver.observe(document.head, { childList: true });
        dom.observedHead = document.head;
      }

      if (document.body && dom.observedBody !== document.body) {
        bodyObserver.disconnect();
        bodyObserver.observe(document.body, { childList: true });
        dom.observedBody = document.body;
      }
    } catch (_) {
      // Keep bootstrap resilient if DOM nodes transition mid-observation
    }
  }

  function hookHistoryNavigation() {
    try {
      const wrapMethod = (methodName) => {
        const original = window.history[methodName];
        if (typeof original !== "function") return;
        window.history[methodName] = function freshRbxHistoryWrapper() {
          const result = original.apply(this, arguments);
          scheduleEnsure();
          scheduleSettledStyleMove();
          return result;
        };
      };
      wrapMethod("pushState");
      wrapMethod("replaceState");
    } catch (_) {
      // Ignore if history methods are non-writable
    }

    const onRouteChange = () => {
      scheduleEnsure();
      scheduleSettledStyleMove();
    };
    window.addEventListener("popstate", onRouteChange, { passive: true });
    window.addEventListener("hashchange", onRouteChange, { passive: true });
  }

  // =========================================================================
  // Backend Hydration & Immediate Bootstrap
  // =========================================================================

  async function hydrateFromBackend() {
    const [configRes, cssRes] = await Promise.all([
      invokeCommand("load_config"),
      invokeCommand("load_custom_css"),
    ]);

    if (configRes.ok && configRes.data) {
      state.config = normalizeConfig(configRes.data);
      applyThemeToDocument();
    }

    if (cssRes.ok && typeof cssRes.data === "string") {
      state.savedCustomCss = cssRes.data;
      state.cssSaveStatus = "saved";
      applyCustomCssText(cssRes.data);
    }

    syncUiFromState();
  }

  // Register lifecycle listeners first so mount never depends on early DOM timing
  window.addEventListener(
    "load",
    () => {
      ensureStyles(true);
      ensureAll();
      syncActiveNavLinks(true);
      scheduleSettledStyleMove();
      window.setTimeout(updateChatDockOffset, 1200);
    },
    { once: true }
  );
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", ensureAll, { once: true });
    // Immediate synchronous bootstrap to prevent white flash before DOMContentLoaded
    ensureStyles();
    applyThemeToDocument();
    if (document.body) {
      ensureBackgroundLayers();
      ensureUiHost();
    }
    attachSubtreeObservers();
  } else {
    ensureAll();
  }
  hookHistoryNavigation();

  // Hydrate persisted settings and custom CSS from Rust backend
  void hydrateFromBackend();
})();
