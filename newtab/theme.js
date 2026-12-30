import { toOriginMatchPattern, hasHostPermission, requestHostPermissions } from "./permissions.js";
import { THEME_KEY } from "./state.js";
import { loadConfig, saveConfig } from "./config.js";
import { getStorageValue } from "./storage-cache.js";
import { t } from "./i18n.js";
import { isAllowedThemeUrl, isSafeDataImageUrl, sanitizeSvgDataUrl, blobToDataUrl } from "./color-utils.js";
import {
  VALID_WIDGET_SPACES,
  normalizeWidgetOrder,
  resolveGroupedWidgetMapValue
} from "./widgets/shared.js";

const widgetModuleCache = new Map();

async function getWidgetModuleIfActive(type, customWidgets) {
  const hasActive = customWidgets.some(w => w?.type === type && !w?.disabled && w?.space !== "disabled");
  if (!hasActive && !widgetModuleCache.has(type)) {
    return null;
  }
  if (!widgetModuleCache.has(type)) {
    let loadedMod = null;
    if (type === "custom-search") {
      loadedMod = await import("./widgets/search-widget.js");
    } else if (type === "timezone") {
      loadedMod = await import("./widgets/timezone-widget.js");
    } else if (type === "rest-status") {
      loadedMod = await import("./widgets/rest-status-widget.js");
    } else if (type === "notes") {
      loadedMod = await import("./widgets/notes-widget.js");
    } else if (type === "rss-feed") {
      loadedMod = await import("./widgets/rss-widget.js");
    } else if (type === "weather") {
      loadedMod = await import("./widgets/weather-widget.js");
    } else {
      return null;
    }
    widgetModuleCache.set(type, loadedMod);
  }
  return widgetModuleCache.get(type);
}

export { isAllowedThemeUrl };

export const BACKGROUND_IMAGE_CACHE_KEY = "myspeeddial-background-image-cache";
export const MAX_BACKGROUND_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_BACKGROUND_IMAGE_FETCH_BYTES = 25 * 1024 * 1024; // 25 MB raw fetch safety cap before downscale
const MAX_BACKGROUND_WIDTH = 1920;
const MAX_BACKGROUND_HEIGHT = 1080;
export const CUSTOM_THEME_CSS_CACHE_KEY = "myspeeddial-custom-theme-css-cache";
export const CUSTOM_THEME_URL_CACHE_KEY = "myspeeddial-custom-theme-url-cache";
const THEME_OVERRIDE_LINK_ID = "theme-override-stylesheet";
const THEME_CUSTOM_STYLE_ID = "theme-custom-style";

export const BUILTIN_THEME_FILES = {
  spring: "themes/spring.css",
  summer: "themes/summer.css",
  autumn: "themes/autumn.css",
  winter: "themes/winter.css"
};

export async function getBackgroundImageFromCache() {
  const cached = await getStorageValue(BACKGROUND_IMAGE_CACHE_KEY);
  return typeof cached === "string" && cached.trim() ? cached : null;
}

export async function saveBackgroundImageToCache(bgImage) {
  if (!bgImage) {
    await chrome.storage.local.remove(BACKGROUND_IMAGE_CACHE_KEY);
    return;
  }

  await chrome.storage.local.set({ [BACKGROUND_IMAGE_CACHE_KEY]: bgImage });
}

export async function getCustomThemeCssFromCache() {
  const cached = await getStorageValue(CUSTOM_THEME_CSS_CACHE_KEY);
  return typeof cached === "string" && cached.trim() ? cached : "";
}

export async function saveCustomThemeCssToCache(cssText) {
  if (!cssText || typeof cssText !== "string" || !cssText.trim()) {
    await chrome.storage.local.remove(CUSTOM_THEME_CSS_CACHE_KEY);
    return;
  }

  await chrome.storage.local.set({ [CUSTOM_THEME_CSS_CACHE_KEY]: cssText });
}

export async function getCustomThemeUrlCache() {
  const cached = await getStorageValue(CUSTOM_THEME_URL_CACHE_KEY);
  if (cached && typeof cached.url === "string" && typeof cached.css === "string") {
    return cached;
  }
  return null;
}

export async function saveCustomThemeUrlCache(url, cssText) {
  if (!url || typeof cssText !== "string" || !cssText.trim()) {
    await chrome.storage.local.remove(CUSTOM_THEME_URL_CACHE_KEY);
    return;
  }

  await chrome.storage.local.set({
    [CUSTOM_THEME_URL_CACHE_KEY]: { url: String(url).trim(), css: cssText }
  });
}

let lastBgValidation = { raw: null, allowed: false };

function isAllowedBackgroundImage(bgImage) {
  if (!bgImage || typeof bgImage !== "string") return false;
  if (bgImage === lastBgValidation.raw) return lastBgValidation.allowed;

  const trimmed = bgImage.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) {
    lastBgValidation = { raw: bgImage, allowed: false };
    return false;
  }

  let allowed = false;
  try {
    const baseHref = typeof window !== "undefined" && window.location?.href ? window.location.href : "https://localhost/";
    const parsed = new URL(trimmed, baseHref);
    allowed = parsed.protocol === "data:" && isSafeDataImageUrl(trimmed);
  } catch {
    allowed = false;
  }
  lastBgValidation = { raw: bgImage, allowed };
  return allowed;
}

function decodeCssEscapesSegment(segment) {
  return segment.replace(/\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|([^\r\n\f0-9a-fA-F]))/g, (m, hex, ch) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
      if (code === 0x22 || code === 0x27) return `\\${hex} `;
      try {
        return String.fromCodePoint(code);
      } catch {
        return "";
      }
    }
    return (ch === '"' || ch === "'" || ch === "\\") ? m : ch;
  });
}

function normalizeCssEscapesAndComments(cssText) {
  // Preserve quoted string literals so content: "\22" or "a /* b */ c" is not corrupted,
  // while still stripping comments and decoding escapes outside strings.
  let out = "";
  let i = 0;
  let plainStart = 0;
  const len = cssText.length;
  while (i < len) {
    const ch = cssText[i];
    if (ch === "\\" && i + 1 < len) {
      // Advance past escaped character so \" or \' outside strings is never treated as a string opener
      i += (cssText[i + 1] === "\r" && cssText[i + 2] === "\n") ? 3 : 2;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      if (i > plainStart) {
        out += decodeCssEscapesSegment(cssText.slice(plainStart, i));
      }
      const end = scanCssStringEnd(cssText, i);
      out += cssText.slice(i, end);
      i = end;
      plainStart = end;
      continue;
    }
    if (ch === "/" && cssText[i + 1] === "*") {
      if (i > plainStart) {
        out += decodeCssEscapesSegment(cssText.slice(plainStart, i));
      }
      const end = cssText.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
      plainStart = i;
      continue;
    }
    i += 1;
  }
  if (len > plainStart) {
    out += decodeCssEscapesSegment(cssText.slice(plainStart));
  }
  return out;
}

function scanCssStringEnd(cssText, startIdx) {
  const quote = cssText[startIdx];
  let i = startIdx + 1;
  while (i < cssText.length) {
    const ch = cssText[i];
    if (ch === "\\" && i + 1 < cssText.length) {
      i += (cssText[i + 1] === "\r" && cssText[i + 2] === "\n") ? 3 : 2;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === "\f") {
      break;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return i;
}

function stripCssImageSet(cssText) {
  const fnRe = /(?:-webkit-)?image-set\s*\(/iy;
  let out = "";
  let i = 0;
  const len = cssText.length;
  while (i < len) {
    const ch = cssText[i];
    if (ch === "\\" && i + 1 < len) {
      const step = (cssText[i + 1] === "\r" && cssText[i + 2] === "\n") ? 3 : 2;
      out += cssText.slice(i, i + step);
      i += step;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      const end = scanCssStringEnd(cssText, i);
      out += cssText.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "i" || ch === "I" || ch === "-") {
      fnRe.lastIndex = i;
      const m = fnRe.exec(cssText);
      if (m && (i === 0 || !/[a-z0-9_-]/i.test(cssText[i - 1]))) {
        let depth = 1;
        let j = i + m[0].length;
        while (j < len && depth > 0) {
          const inner = cssText[j];
          if (inner === "\\" && j + 1 < len) {
            j += (cssText[j + 1] === "\r" && cssText[j + 2] === "\n") ? 3 : 2;
            continue;
          }
          if (inner === "\"" || inner === "'") {
            j = scanCssStringEnd(cssText, j);
            continue;
          }
          if (inner === "(") depth += 1;
          else if (inner === ")") depth -= 1;
          j += 1;
        }
        out += "none";
        i = j;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function sanitizeCssUrlFunctionTarget(target) {
  const trimmed = String(target || "").trim();
  if (!trimmed) return "none";
  if (trimmed.startsWith("#")) {
    return `url("${trimmed.replace(/["\\\r\n]/g, "")}")`;
  }
  if (!isSafeDataImageUrl(trimmed)) {
    return "none";
  }
  if (/^data:image\/svg\+xml/i.test(trimmed)) {
    const safeSvg = sanitizeSvgDataUrl(trimmed);
    return safeSvg ? `url("${safeSvg}")` : "none";
  }
  return `url("${trimmed.replace(/["\\\r\n]/g, "")}")`;
}

export function sanitizeCustomCss(cssText) {
  if (!cssText || typeof cssText !== "string") return "";
  let out = cssText;
  for (let pass = 0; pass < 4; pass++) {
    const next = normalizeCssEscapesAndComments(out)
      // Strip @import rules so external stylesheets cannot be loaded
      .replace(/@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*'|[^;\r\n]+)\s*(?:;|$)/gim, "")
      // Strip external or scriptable url(...) / src(...) references; allow safe inline data:image/* (with sanitized SVG) and #fragment
      .replace(/(?:url|src)\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']*))\s*\)/gi, (_, dq, sq, uq) => {
        return sanitizeCssUrlFunctionTarget(dq ?? sq ?? uq ?? "");
      })
      // Strip image-set(...) / -webkit-image-set(...) bare string URLs (balanced parens)
      // Strip legacy script-execution CSS constructs
      .replace(/expression\s*\(/gi, "/* blocked */(")
      .replace(/-moz-binding\s*:/gi, "/* blocked */:")
      .replace(/<\/style/gi, "<\\/style");
    const stripped = stripCssImageSet(next);
    if (stripped === out) break;
    out = stripped;
  }
  return out;
}


function getOriginPattern(rawUrl) {
  return toOriginMatchPattern(rawUrl);
}

export async function fetchAndCacheThemeUrl(rawUrl, { saveCache = true, allowRequest = true } = {}) {
  const trimmed = String(rawUrl || "").trim();
  if (!isAllowedThemeUrl(trimmed)) {
    throw new Error("INVALID_THEME_URL");
  }

  const baseHref = typeof window !== "undefined" && window.location?.href ? window.location.href : undefined;
  const parsed = new URL(trimmed, baseHref);

  const originPattern = getOriginPattern(parsed.href);
  if (allowRequest && originPattern) {
    await requestHostPermissions(originPattern);
  }

  const MAX_THEME_CSS_BYTES = 512 * 1024;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timerId = controller ? setTimeout(() => controller.abort(), 10000) : null;
  let cssText = "";
  try {
    const response = await fetch(parsed.href, {
      cache: "no-store",
      credentials: "omit",
      ...(controller ? { signal: controller.signal } : {})
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }

    const contentType = response.headers?.get?.("content-type")?.toLowerCase() || "";
    if (contentType.includes("text/html")) {
      void response.body?.cancel?.().catch(() => {});
      throw new Error("URL returned HTML instead of CSS");
    }
    const contentLength = Number(response.headers?.get?.("content-length") || 0);
    if (contentLength > MAX_THEME_CSS_BYTES) {
      void response.body?.cancel?.().catch(() => {});
      throw new Error("Theme CSS file is too large (max 512KB)");
    }

    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_THEME_CSS_BYTES) {
          void reader.cancel().catch(() => {});
          throw new Error("Theme CSS file is too large (max 512KB)");
        }
        chunks.push(value);
      }
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      cssText = new TextDecoder("utf-8").decode(combined);
    } else if (typeof response.arrayBuffer === "function") {
      const buf = await response.arrayBuffer();
      if (buf.byteLength > MAX_THEME_CSS_BYTES) {
        throw new Error("Theme CSS file is too large (max 512KB)");
      }
      cssText = new TextDecoder("utf-8").decode(buf);
    } else {
      cssText = await response.text();
      if (new TextEncoder().encode(cssText).byteLength > MAX_THEME_CSS_BYTES) {
        throw new Error("Theme CSS file is too large (max 512KB)");
      }
    }
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
  if (!cssText || !cssText.trim()) {
    throw new Error("Theme CSS file is empty");
  }
  if (/^\s*(<!doctype\s+html|<html[\s>])/i.test(cssText)) {
    throw new Error("URL returned HTML instead of CSS");
  }

  if (saveCache) {
    await saveCustomThemeUrlCache(parsed.href, cssText);
  }
  return { url: parsed.href, css: cssText };
}

function estimateDataUrlBytes(dataUrl) {
  if (typeof dataUrl !== "string") return 0;
  const commaIdx = dataUrl.indexOf(",");
  const b64Len = commaIdx >= 0 ? dataUrl.length - commaIdx - 1 : dataUrl.length;
  return Math.floor((b64Len * 3) / 4);
}

/**
 * Downscales and re-encodes a background image Blob if it exceeds dimensions
 * (1920x1080) or `maxBytes` (`MAX_BACKGROUND_IMAGE_BYTES`).
 */
export async function downscaleBackgroundImage(blob, maxBytes = MAX_BACKGROUND_IMAGE_BYTES) {
  if (!blob || blob.size === 0) {
    throw new Error("Image file is empty");
  }

  const maxMbLabel = Math.max(1, Math.round(maxBytes / (1024 * 1024)));

  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
    if (blob.size > maxBytes) {
      throw new Error(`Image file is too large (max ${maxMbLabel}MB)`);
    }
    return blobToDataUrl(blob);
  }

  let srcBitmap = null;
  try {
    srcBitmap = await createImageBitmap(blob);
  } catch {
    // Fallback for formats createImageBitmap may reject (e.g. SVG)
    if (blob.size > maxBytes) {
      throw new Error(`Image file is too large (max ${maxMbLabel}MB)`);
    }
    const rawDataUrl = await blobToDataUrl(blob);
    return sanitizeSvgDataUrl(rawDataUrl);
  }

  try {
    const { width, height } = srcBitmap;
    const scale = Math.min(1, MAX_BACKGROUND_WIDTH / width, MAX_BACKGROUND_HEIGHT / height);

    if (scale >= 1 && blob.size <= maxBytes) {
      return blobToDataUrl(blob);
    }

    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      if (blob.size > maxBytes) {
        throw new Error(`Image file is too large (max ${maxMbLabel}MB)`);
      }
      return blobToDataUrl(blob);
    }

    let resizedBitmap = null;
    try {
      resizedBitmap = scale < 1
        ? await createImageBitmap(blob, { resizeWidth: targetW, resizeHeight: targetH, resizeQuality: "high" })
        : srcBitmap;
      ctx.drawImage(resizedBitmap, 0, 0, targetW, targetH);
    } catch {
      ctx.drawImage(srcBitmap, 0, 0, targetW, targetH);
    } finally {
      if (resizedBitmap && resizedBitmap !== srcBitmap) {
        resizedBitmap.close?.();
      }
    }

    const qualities = [0.85, 0.72, 0.58];
    for (const mime of ["image/webp", "image/jpeg"]) {
      for (const q of qualities) {
        const candidate = canvas.toDataURL(mime, q);
        if (candidate.startsWith(`data:${mime}`) && estimateDataUrlBytes(candidate) <= maxBytes) {
          return candidate;
        }
      }
    }

    throw new Error(`Image file is too large (max ${maxMbLabel}MB)`);
  } finally {
    srcBitmap?.close?.();
  }
}

export async function fetchBackgroundImageFromUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!isAllowedThemeUrl(trimmed)) {
    throw new Error("INVALID_BG_URL");
  }

  const baseHref = typeof window !== "undefined" && window.location?.href ? window.location.href : undefined;
  const parsed = new URL(trimmed, baseHref);

  const originPattern = getOriginPattern(parsed.href);
  if (originPattern) {
    await requestHostPermissions(originPattern);
  }

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), 15000) : null;
  let blob = null;
  try {
    const response = await fetch(parsed.href, {
      cache: "no-store",
      credentials: "omit",
      ...(controller ? { signal: controller.signal } : {})
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }

    const contentType = response.headers?.get?.("content-type")?.toLowerCase() || "";
    if (contentType && !contentType.startsWith("image/")) {
      void response.body?.cancel?.().catch(() => {});
      throw new Error("URL did not return an image");
    }

    const contentLength = Number(response.headers?.get?.("content-length") || 0);
    if (contentLength > MAX_BACKGROUND_IMAGE_FETCH_BYTES) {
      void response.body?.cancel?.().catch(() => {});
      throw new Error("Image file is too large to process");
    }

    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_BACKGROUND_IMAGE_FETCH_BYTES) {
          void reader.cancel().catch(() => {});
          throw new Error("Image file is too large to process");
        }
        chunks.push(value);
      }
      blob = new Blob(chunks, { type: contentType || "application/octet-stream" });
    } else {
      blob = await response.blob();
    }
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }

  if (!blob || blob.size === 0) {
    throw new Error("Image file is empty");
  }
  if (blob.size > MAX_BACKGROUND_IMAGE_FETCH_BYTES) {
    throw new Error("Image file is too large to process");
  }

  const dataUrl = await downscaleBackgroundImage(blob, MAX_BACKGROUND_IMAGE_BYTES);
  return { url: parsed.href, dataUrl };
}

function removeElementIfPresent(id) {
  const el = document.getElementById(id);
  if (el) {
    if (typeof el.remove === "function") {
      el.remove();
    } else if (el.parentNode) {
      el.parentNode.removeChild(el);
    }
  }
}

function ensureHeadLinkElement(href) {
  if (!document.head) return;
  let link = document.getElementById(THEME_OVERRIDE_LINK_ID);
  if (!link) {
    link = document.createElement("link");
    link.id = THEME_OVERRIDE_LINK_ID;
    link.rel = "stylesheet";
    document.head.appendChild(link);
  }
  if (link.getAttribute?.("href") !== href) {
    link.href = href;
  }
}

function setHeadCustomStyle(cssText) {
  const sanitized = sanitizeCustomCss(cssText);
  if (!sanitized || !sanitized.trim()) {
    removeElementIfPresent(THEME_CUSTOM_STYLE_ID);
    return;
  }
  if (!document.head) return;
  let styleEl = document.getElementById(THEME_CUSTOM_STYLE_ID);
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = THEME_CUSTOM_STYLE_ID;
    document.head.appendChild(styleEl);
  }
  styleEl.textContent = sanitized;
}

// ---------- Apply override theme stylesheet ----------
export async function applyThemeStyle(config = null, options = {}) {
  if (!config) {
    config = await loadConfig();
  }

  const { persistCache = true, previewUrlCss = "" } = options || {};
  const appearance = config.appearance || {};
  const theme = typeof appearance.theme === "string" && appearance.theme ? appearance.theme : "default";

  if (Object.prototype.hasOwnProperty.call(BUILTIN_THEME_FILES, theme)) {
    setHeadCustomStyle("");
    ensureHeadLinkElement(BUILTIN_THEME_FILES[theme]);
    return;
  }

  if (theme === "custom-file") {
    removeElementIfPresent(THEME_OVERRIDE_LINK_ID);
    let cssText = typeof appearance.customThemeCss === "string" ? appearance.customThemeCss : "";
    if (cssText.trim()) {
      if (persistCache) {
        await saveCustomThemeCssToCache(cssText);
      }
    } else {
      cssText = await getCustomThemeCssFromCache();
    }
    setHeadCustomStyle(cssText);
    return;
  }

  if (theme === "custom-url") {
    const customUrl = typeof appearance.customThemeUrl === "string" ? appearance.customThemeUrl.trim() : "";
    if (!isAllowedThemeUrl(customUrl)) {
      removeElementIfPresent(THEME_OVERRIDE_LINK_ID);
      setHeadCustomStyle("");
      return;
    }

    if (typeof previewUrlCss === "string" && previewUrlCss.trim()) {
      if (persistCache) {
        await saveCustomThemeUrlCache(customUrl, previewUrlCss);
      }
      removeElementIfPresent(THEME_OVERRIDE_LINK_ID);
      setHeadCustomStyle(previewUrlCss);
      return;
    }

    const cachedEntry = await getCustomThemeUrlCache();
    const inlineCss = cachedEntry && cachedEntry.url === customUrl ? cachedEntry.css : "";
    if (inlineCss) {
      removeElementIfPresent(THEME_OVERRIDE_LINK_ID);
      setHeadCustomStyle(inlineCss);
      return;
    }

    // Attempt background fetch only when host permission is already granted or non-http(s) URL
    const originPattern = getOriginPattern(customUrl);
    let canFetchSilently = !originPattern;
    if (originPattern) {
      canFetchSilently = await hasHostPermission(originPattern);
    }

    if (canFetchSilently && typeof fetch === "function") {
      try {
        const fetched = await fetchAndCacheThemeUrl(customUrl, { saveCache: persistCache, allowRequest: false });
        removeElementIfPresent(THEME_OVERRIDE_LINK_ID);
        setHeadCustomStyle(fetched.css);
        return;
      } catch (err) {
        console.warn("Failed to load theme stylesheet from URL:", customUrl, err);
      }
    }

    removeElementIfPresent(THEME_OVERRIDE_LINK_ID);
    setHeadCustomStyle("");
    return;
  }

  // "default" or unrecognized value: revert to base style.css theme variables
  removeElementIfPresent(THEME_OVERRIDE_LINK_ID);
  setHeadCustomStyle("");
}

const THEME_MODE_CACHE_KEY = "speeddial-theme-mode";

export function applyCachedThemeMode() {
  if (typeof document === "undefined" || !document.body || typeof localStorage === "undefined") return;
  try {
    const cached = localStorage.getItem(THEME_MODE_CACHE_KEY);
    if (cached === "theme-light" || cached === "theme-dark") {
      document.body.classList.remove("theme-light", "theme-dark");
      document.body.classList.add(cached);
    }
  } catch {
    // Ignore localStorage access errors
  }
}

// ---------- Load theme ----------
export async function loadTheme(preloadedConfig = null) {
  const hasInlineBg = Boolean(preloadedConfig?.appearance?.backgroundImage);
  const [saved, config, cachedBackground] = await Promise.all([
    getStorageValue(THEME_KEY),
    preloadedConfig ? Promise.resolve(preloadedConfig) : loadConfig(),
    hasInlineBg ? Promise.resolve("") : getBackgroundImageFromCache()
  ]);

  const modeClass = saved === "theme-light" ? "theme-light" : "theme-dark";
  document.body.classList.remove("theme-light", "theme-dark");
  document.body.classList.add(modeClass);
  try {
    localStorage.setItem(THEME_MODE_CACHE_KEY, modeClass);
  } catch {
    // Ignore localStorage access errors
  }

  if (cachedBackground && !config.appearance?.backgroundImage) {
    config.appearance = { ...(config.appearance || {}), backgroundImage: cachedBackground };
  }

  // Apply selected theme override CSS (default, summer, autumn, winter, custom file/URL)
  await applyThemeStyle(config);

  // Load background image, dim overlay, opacities, sizes, and side spaces concurrently
  await Promise.all([
    applyBackground(config, hasInlineBg ? { skipCacheSync: true } : { cachedBackground }),
    applyBgDim(config),
    applyTileOpacity(config),
    applyBarOpacity(config),
    applyTileSize(config),
    applyGroupTileSize(config),
    applySideSpaces(config)
  ]);
}

// ---------- Apply background ----------
export { isAllowedBackgroundImage };

export function escapeCssUrl(rawUrl) {
  return String(rawUrl || "")
    .trim()
    .replace(/[\r\n]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\)/g, "\\)");
}

export async function applyBackground(config = null, options = {}) {
  if (!config) {
    config = await loadConfig();
  }

  const body = document.body;
  const skipCacheSync = Boolean(options?.skipCacheSync);
  const hasKnownCache = Object.prototype.hasOwnProperty.call(options || {}, "cachedBackground");
  const hasExplicitBackgroundField = Boolean(
    config?.appearance && Object.prototype.hasOwnProperty.call(config.appearance, "backgroundImage")
  );
  const cachedBackground = hasKnownCache
    ? options.cachedBackground
    : (hasExplicitBackgroundField ? null : await getBackgroundImageFromCache());
  const bgImage = config.appearance?.backgroundImage ?? cachedBackground;
  const bgSize = config.appearance?.backgroundSize || "stretched";

  if (config.appearance && bgImage && config.appearance.backgroundImage !== bgImage) {
    config.appearance.backgroundImage = bgImage;
  }

  if (!bgImage) {
    if (!hasKnownCache || cachedBackground) {
      await saveBackgroundImageToCache(null);
    }
    // Remove background
    body.style.backgroundImage = "";
    body.style.backgroundSize = "";
    body.style.backgroundPosition = "";
    body.style.backgroundRepeat = "";
    body.style.backgroundAttachment = "";
    body.style.backgroundColor = "";
    return;
  }

  if (!isAllowedBackgroundImage(bgImage)) {
    console.warn("Blocked remote background image URL for startup performance", bgImage);
    await saveBackgroundImageToCache(null);
    body.style.backgroundImage = "";
    body.style.backgroundSize = "";
    body.style.backgroundPosition = "";
    body.style.backgroundRepeat = "";
    body.style.backgroundAttachment = "";
    body.style.backgroundColor = "";
    return;
  }

  if (!skipCacheSync && (!hasKnownCache || bgImage !== cachedBackground)) {
    await saveBackgroundImageToCache(bgImage);
  }
  // Set base background image (escape CSS url(...) delimiters)
  const safeBgUrl = escapeCssUrl(bgImage);
  body.style.backgroundImage = `url('${safeBgUrl}')`;
  body.style.backgroundAttachment = "fixed";

  body.style.backgroundColor = "";

  // Apply size option
  switch (bgSize) {
    case "stretched":
      body.style.backgroundSize = "100% 100%";
      body.style.backgroundPosition = "center";
      body.style.backgroundRepeat = "no-repeat";
      break;
    case "fill":
      body.style.backgroundSize = "cover";
      body.style.backgroundPosition = "center";
      body.style.backgroundRepeat = "no-repeat";
      break;
    case "fit":
      body.style.backgroundSize = "contain";
      body.style.backgroundPosition = "center";
      body.style.backgroundRepeat = "no-repeat";
      body.style.backgroundColor = "#000";
      break;
    case "tile":
      body.style.backgroundSize = "auto";
      body.style.backgroundPosition = "0 0";
      body.style.backgroundRepeat = "repeat";
      break;
    case "center":
      body.style.backgroundSize = "auto";
      body.style.backgroundPosition = "center";
      body.style.backgroundRepeat = "no-repeat";
      break;
    case "span":
      body.style.backgroundSize = "100% 100%";
      body.style.backgroundPosition = "0 0";
      body.style.backgroundRepeat = "no-repeat";
      break;
    default:
      body.style.backgroundSize = "100% 100%";
      body.style.backgroundPosition = "center";
      body.style.backgroundRepeat = "no-repeat";
  }
}

// ---------- Apply tile opacity ----------
export async function applyTileOpacity(config = null) {
  if (!config) {
    config = await loadConfig();
  }

  const opacity = config.appearance?.tileOpacity ?? 1;
  // Set on body element where the CSS variable is defined with theme classes
  document.body.style.setProperty('--tile-opacity', opacity);
}

// ---------- Apply header & footer opacity ----------
export async function applyBarOpacity(config = null) {
  if (!config) {
    config = await loadConfig();
  }

  const opacity = config.appearance?.barOpacity ?? 1;
  document.body.style.setProperty('--bar-opacity', opacity);
}

// ---------- Apply background dim overlay ----------
export async function applyBgDim(config = null) {
  if (!config) {
    config = await loadConfig();
  }

  const raw = Number(config.appearance?.bgDim ?? 0);
  const dim = Number.isFinite(raw) ? Math.min(0.9, Math.max(0, raw)) : 0;
  document.body.style.setProperty('--bg-dim', dim);
}

function clampTileScale(rawSize) {
  const parsed = Number(rawSize);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(1.5, Math.max(0.5, parsed)) : 1;
}

// ---------- Apply tile size ----------
export async function applyTileSize(config = null) {
  if (!config) {
    config = await loadConfig();
  }

  document.body.style.setProperty('--tile-scale', clampTileScale(config.appearance?.tileSize));
  document.body.style.setProperty('--tile-width-scale', clampTileScale(config.appearance?.tileWidthScale));
  document.body.style.setProperty('--tile-height-scale', clampTileScale(config.appearance?.tileHeightScale));
  document.body.classList.toggle("tall-bookmark-tiles", !!config.appearance?.tallBookmarkTiles);
  document.body.classList.toggle("clickable-bookmark-tags", config.appearance?.clickableTags !== false);
}

// ---------- Apply group tile size ----------
export async function applyGroupTileSize(config = null) {
  if (!config) {
    config = await loadConfig();
  }

  document.body.style.setProperty('--group-tile-scale', clampTileScale(config.appearance?.groupTileSize));
}

// ---------- Lock/Unlock tile movements ----------
export async function applyTilesLock(config = null, { syncWidgetDrag = true } = {}) {
  if (typeof document === "undefined") return;
  if (!config) {
    config = await loadConfig();
  }

  const isLocked = !!config.appearance?.lockTiles;
  document.body.classList.toggle("tiles-locked", isLocked);

  const lockBtn = document.getElementById("lock-tiles-btn");
  if (lockBtn) {
    lockBtn.textContent = isLocked ? "🔒" : "🔓";
    lockBtn.classList.toggle("locked", isLocked);
    const titleKey = isLocked ? "unlockTiles" : "lockTiles";
    const fallback = isLocked ? "Unlock tile/widget movement" : "Lock tile/widget movement";
    const translated = t(titleKey);
    const titleText = translated && translated !== titleKey ? translated : fallback;
    lockBtn.title = titleText;
    lockBtn.setAttribute("aria-label", titleText);
    lockBtn.setAttribute("data-i18n-title-key", titleKey);
    lockBtn.setAttribute("data-i18n-aria-key", titleKey);
  }
  if (syncWidgetDrag) {
    void import("./widget-drag.js").then(m => m.syncWidgetDragState()).catch(() => {});
  }
}


function normalizeWidgetSpace(rawSpace, fallback = "header") {
  return VALID_WIDGET_SPACES.has(rawSpace) ? rawSpace : fallback;
}

function syncSideSpaceContainer(spaceEl, showEmptySideSpaces, highlightSideSpaces) {
  if (!spaceEl) return;
  spaceEl.querySelectorAll(".side-space-placeholder").forEach(el => el.remove());

  const visibleWidgets = Array.from(spaceEl.children).filter(el => el.style.display !== "none");
  if (visibleWidgets.length === 0 && showEmptySideSpaces && highlightSideSpaces) {
    const placeholder = document.createElement("div");
    placeholder.className = "side-space-placeholder";
    placeholder.setAttribute("data-i18n", "widgetSpacePlaceholder");
    const label = t("widgetSpacePlaceholder");
    placeholder.textContent = label && label !== "widgetSpacePlaceholder" ? label : "Widget Space";
    spaceEl.appendChild(placeholder);
  }

  spaceEl.classList.toggle("collapsed", !showEmptySideSpaces && visibleWidgets.length === 0);
}

let sideSpaceDrawersBound = false;

export function closeSideSpaceDrawers() {
  if (typeof document === "undefined") return;
  const leftSpace = document.getElementById("left-space");
  const rightSpace = document.getElementById("right-space");
  const leftBtn = document.getElementById("left-space-drawer-btn");
  const rightBtn = document.getElementById("right-space-drawer-btn");
  const backdrop = document.getElementById("side-space-drawer-backdrop");
  leftSpace?.classList.remove("drawer-open");
  rightSpace?.classList.remove("drawer-open");
  if (leftBtn) {
    leftBtn.setAttribute("aria-expanded", "false");
    leftBtn.textContent = "▶";
  }
  if (rightBtn) {
    rightBtn.setAttribute("aria-expanded", "false");
    rightBtn.textContent = "◀";
  }
  backdrop?.classList.add("hidden");
}

function syncSideSpaceDrawerButtonsVisibility() {
  if (typeof document === "undefined") return;
  const isCompact = document.body?.classList?.contains("compact-side-spaces");
  const leftSpace = document.getElementById("left-space");
  const rightSpace = document.getElementById("right-space");
  const leftBtn = document.getElementById("left-space-drawer-btn");
  const rightBtn = document.getElementById("right-space-drawer-btn");
  const hasLeft = !!leftSpace && !leftSpace.classList.contains("collapsed");
  const hasRight = !!rightSpace && !rightSpace.classList.contains("collapsed");

  if (!isCompact || (!hasLeft && !hasRight)) {
    closeSideSpaceDrawers();
    leftBtn?.classList.add("hidden");
    rightBtn?.classList.add("hidden");
    return;
  }

  leftBtn?.classList.toggle("hidden", !hasLeft);
  rightBtn?.classList.toggle("hidden", !hasRight);
  if (!hasLeft && leftSpace?.classList.contains("drawer-open")) {
    leftSpace.classList.remove("drawer-open");
    if (leftBtn) {
      leftBtn.setAttribute("aria-expanded", "false");
      leftBtn.textContent = "▶";
    }
  }
  if (!hasRight && rightSpace?.classList.contains("drawer-open")) {
    rightSpace.classList.remove("drawer-open");
    if (rightBtn) {
      rightBtn.setAttribute("aria-expanded", "false");
      rightBtn.textContent = "◀";
    }
  }
  const anyOpen = !!leftSpace?.classList.contains("drawer-open") || !!rightSpace?.classList.contains("drawer-open");
  document.getElementById("side-space-drawer-backdrop")?.classList.toggle("hidden", !anyOpen);
}

function ensureSideSpaceDrawersBound() {
  if (sideSpaceDrawersBound || typeof document === "undefined") return;
  const leftBtn = document.getElementById("left-space-drawer-btn");
  const rightBtn = document.getElementById("right-space-drawer-btn");
  const backdrop = document.getElementById("side-space-drawer-backdrop");
  if (!leftBtn && !rightBtn) return;
  sideSpaceDrawersBound = true;

  const toggleSideDrawer = (side) => {
    const leftSpace = document.getElementById("left-space");
    const rightSpace = document.getElementById("right-space");
    const targetSpace = side === "left" ? leftSpace : rightSpace;
    const otherSpace = side === "left" ? rightSpace : leftSpace;
    if (!targetSpace || targetSpace.classList.contains("collapsed")) return;
    const willOpen = !targetSpace.classList.contains("drawer-open");
    otherSpace?.classList.remove("drawer-open");
    targetSpace.classList.toggle("drawer-open", willOpen);
    if (leftBtn) {
      const leftOpen = !!leftSpace?.classList.contains("drawer-open");
      leftBtn.setAttribute("aria-expanded", String(leftOpen));
      leftBtn.textContent = leftOpen ? "◀" : "▶";
    }
    if (rightBtn) {
      const rightOpen = !!rightSpace?.classList.contains("drawer-open");
      rightBtn.setAttribute("aria-expanded", String(rightOpen));
      rightBtn.textContent = rightOpen ? "▶" : "◀";
    }
    backdrop?.classList.toggle("hidden", !willOpen);
  };

  leftBtn?.addEventListener("click", () => toggleSideDrawer("left"));
  rightBtn?.addEventListener("click", () => toggleSideDrawer("right"));
  leftBtn?.addEventListener("dragenter", () => {
    if (!document.getElementById("left-space")?.classList.contains("drawer-open")) {
      toggleSideDrawer("left");
    }
  });
  rightBtn?.addEventListener("dragenter", () => {
    if (!document.getElementById("right-space")?.classList.contains("drawer-open")) {
      toggleSideDrawer("right");
    }
  });
  backdrop?.addEventListener("click", closeSideSpaceDrawers);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (document.querySelector(".modal:not(.hidden)")) return;
      closeSideSpaceDrawers();
    }
  });
}

export function shouldCollapseSideSpacesToDrawers({
  mainWidth = 0,
  columnWidth = 360,
  columnGap = 16,
  hasLeft = false,
  hasRight = false
} = {}) {
  if (!hasLeft && !hasRight) return false;
  if (mainWidth <= 780) return true;
  const sideBasis = Math.min(260, Math.max(190, Math.round(mainWidth * 0.16))) + 24;
  const totalSideWidth = (hasLeft ? sideBasis : 0) + (hasRight ? sideBasis : 0);
  const remainingCenterWidth = mainWidth - totalSideWidth;
  const minComfortableCenter = Math.max(380, columnWidth + columnGap + 48);
  return remainingCenterWidth < minComfortableCenter;
}

export function syncCompactSideSpaceDrawers(isCompact) {
  if (typeof document === "undefined") return;
  ensureSideSpaceDrawersBound();
  document.body?.classList?.toggle("compact-side-spaces", !!isCompact);
  syncSideSpaceDrawerButtonsVisibility();
}

// ---------- Apply mandatory widget spaces, search field style & display flags ----------
export async function applySideSpaces(config = null) {
  if (typeof document === "undefined") return;
  if (!config) {
    config = await loadConfig();
  }

  const appearance = config.appearance || {};
  const showSideSpaces = !!appearance.showSideSpaces;
  const highlightSideSpaces = !!appearance.highlightSideSpaces;
  const groupsSpace = normalizeWidgetSpace(appearance.groupsSpace, "header");
  const searchSpace = normalizeWidgetSpace(appearance.searchSpace, "center");
  const manageSpace = appearance.manageSpace === "disabled"
    ? "disabled"
    : normalizeWidgetSpace(appearance.manageSpace, "header");
  const syncStatusSpace = appearance.syncStatusSpace === "disabled"
    ? "disabled"
    : normalizeWidgetSpace(appearance.syncStatusSpace, "footer");
  const dateTimeSpace = (appearance.dateTimeSpace === "disabled" || appearance.showDateTime === false)
    ? "disabled"
    : normalizeWidgetSpace(appearance.dateTimeSpace, "footer");
  const bookmarksCountSpace = appearance.bookmarksCountSpace === "disabled"
    ? "disabled"
    : normalizeWidgetSpace(appearance.bookmarksCountSpace, "footer");
  const shortcutPaletteSpace = appearance.shortcutPaletteSpace === "disabled"
    ? "disabled"
    : normalizeWidgetSpace(appearance.shortcutPaletteSpace, "footer");
  const storageUsageSpace = (!appearance.storageUsageSpace || appearance.storageUsageSpace === "disabled")
    ? "disabled"
    : normalizeWidgetSpace(appearance.storageUsageSpace, "disabled");
  const hasTabCollectionsFlag = config?.advanced !== undefined
    ? !!config.advanced?.experimentalTabCollections
    : !!(await loadConfig())?.advanced?.experimentalTabCollections;
  const tabCollectionsSpace = (!hasTabCollectionsFlag || !appearance.tabCollectionsSpace || appearance.tabCollectionsSpace === "disabled")
    ? "disabled"
    : normalizeWidgetSpace(appearance.tabCollectionsSpace, "disabled");
  const customWidgets = Array.isArray(appearance.customWidgets) ? appearance.customWidgets : [];
  const autoRouteDefaults = (appearance.customSearchAutoRouteDefaults && typeof appearance.customSearchAutoRouteDefaults === "object")
    ? appearance.customSearchAutoRouteDefaults
    : {};
  const autoRouteIcons = (appearance.customSearchAutoRouteIcons && typeof appearance.customSearchAutoRouteIcons === "object")
    ? appearance.customSearchAutoRouteIcons
    : {};
  const [searchMod, tzMod, restMod, notesMod, rssMod, weatherMod] = await Promise.all([
    getWidgetModuleIfActive("custom-search", customWidgets),
    getWidgetModuleIfActive("timezone", customWidgets),
    getWidgetModuleIfActive("rest-status", customWidgets),
    getWidgetModuleIfActive("notes", customWidgets),
    getWidgetModuleIfActive("rss-feed", customWidgets),
    getWidgetModuleIfActive("weather", customWidgets)
  ]);
  const customElements = {
    ...(searchMod ? searchMod.syncCustomSearchWidgetElements(customWidgets, autoRouteDefaults, autoRouteIcons) : {}),
    ...(tzMod ? tzMod.syncCustomTimeZoneWidgetElements(customWidgets) : {}),
    ...(restMod ? restMod.syncCustomRestStatusWidgetElements(customWidgets) : {}),
    ...(notesMod ? notesMod.syncCustomNotesWidgetElements(customWidgets) : {}),
    ...(rssMod ? rssMod.syncCustomRssWidgetElements(customWidgets) : {}),
    ...(weatherMod ? weatherMod.syncCustomWeatherWidgetElements(customWidgets) : {})
  };
  const widgetOrder = normalizeWidgetOrder(appearance.widgetOrder, customWidgets);
  const rawSearchStyle = appearance.searchStyle;
  const searchStyle = (rawSearchStyle === "icon" || rawSearchStyle === "hover") ? rawSearchStyle : "full";

  document.body.classList.toggle("tall-bookmark-tiles", !!appearance.tallBookmarkTiles);
  document.body.classList.toggle("clickable-bookmark-tags", appearance.clickableTags !== false);
  document.body.classList.toggle("highlight-side-spaces", highlightSideSpaces);
  await applyTilesLock(config, { syncWidgetDrag: false });

  const topBar = document.getElementById("top-bar");
  if (topBar) {
    topBar.classList.toggle("header-single-row", appearance.headerSingleRow !== false);
  }
  const leftSpace = document.getElementById("left-space");
  const rightSpace = document.getElementById("right-space");
  const centerWidgets = document.getElementById("center-space-widgets");
  const centerBottomWidgets = document.getElementById("center-space-bottom-widgets");
  const pageFooter = document.getElementById("page-footer");
  const footerWidgets = document.getElementById("footer-widgets");

  const groupsHeader = document.getElementById("groups-header");
  const searchWidget = document.getElementById("search-widget");
  const searchBox = document.getElementById("search-box");
  const dateTimeDisplay = document.getElementById("date-time-display");
  const manageActions = document.getElementById("manage-actions");
  const footerSyncStatus = document.getElementById("footer-sync-status");
  const footerShortcutPalette = document.getElementById("footer-shortcut-palette");
  const footerBookmarksTotal = document.getElementById("footer-bookmarks-total");
  const footerStorageUsage = document.getElementById("footer-storage-usage");
  const footerTabCollections = document.getElementById("footer-tab-collections");

  const widgetElements = {
    groups: groupsHeader,
    search: searchWidget,
    manage: manageActions,
    syncStatus: footerSyncStatus,
    dateTime: dateTimeDisplay,
    shortcutPalette: footerShortcutPalette,
    bookmarksCount: footerBookmarksTotal,
    storageUsage: footerStorageUsage,
    tabCollections: footerTabCollections,
    ...customElements
  };
  const widgetSpaces = {
    groups: groupsSpace,
    search: searchSpace,
    manage: manageSpace,
    syncStatus: syncStatusSpace,
    dateTime: dateTimeSpace,
    shortcutPalette: shortcutPaletteSpace,
    bookmarksCount: bookmarksCountSpace,
    storageUsage: storageUsageSpace,
    tabCollections: tabCollectionsSpace
  };
  const customAlignMap = {};
  const customNewRowMap = {};
  const customGroupKeyById = {};
  const groupSpaceByKey = new Map();
  for (const cw of customWidgets) {
    if (!cw?.id) continue;
    const gName = typeof cw.groupName === "string" ? cw.groupName.trim() : "";
    if (!gName) continue;
    const gKey = `${cw.type || "custom-search"}:${gName.toLowerCase()}`;
    customGroupKeyById[cw.id] = gKey;
    if (!groupSpaceByKey.has(gKey) || cw.isDefault) {
      groupSpaceByKey.set(gKey, cw.space === "disabled" ? "disabled" : normalizeWidgetSpace(cw.space, "right"));
    }
  }
  for (const cw of customWidgets) {
    if (!cw?.id) continue;
    const gName = typeof cw.groupName === "string" ? cw.groupName.trim() : "";
    const gKey = gName ? `${cw.type || "custom-search"}:${gName.toLowerCase()}` : "";
    widgetSpaces[cw.id] = gKey && groupSpaceByKey.has(gKey)
      ? groupSpaceByKey.get(gKey)
      : (cw.space === "disabled" ? "disabled" : normalizeWidgetSpace(cw.space, "right"));
    if (cw.align) customAlignMap[cw.id] = cw.align;
    if (cw.newRow) customNewRowMap[cw.id] = true;
  }
  const bookmarksIndex = widgetOrder.indexOf("bookmarks");

  const spaceContainers = {
    left: leftSpace,
    right: rightSpace,
    footer: footerWidgets
  };

  [topBar, centerWidgets, centerBottomWidgets, footerWidgets].forEach(container => {
    container?.querySelectorAll(".widget-row-break").forEach(el => el.remove());
  });

  const widgetAlign = { ...customAlignMap, ...(appearance.widgetAlign || {}) };
  const widgetNewRow = { ...customNewRowMap, ...(appearance.widgetNewRow || {}) };
  const VALID_ALIGNS = new Set(["top", "bottom", "left", "right", "center"]);

  let hasVisibleHeaderWidget = false;

  for (let idx = 0; idx < widgetOrder.length; idx++) {
    const key = widgetOrder[idx];
    if (key === "bookmarks") continue;
    const el = widgetElements[key];
    if (!el) continue;

    const space = widgetSpaces[key];
    if (space === "disabled") {
      el.style.display = "none";
      el.dataset.space = "disabled";
      el.dataset.widgetKey = key;
      el.draggable = false;
      delete el.dataset.widgetAlign;
      continue;
    }
    if (key === "dateTime") {
      el.style.display = "block";
    } else if (key === "manage" || key === "groups" || key === "syncStatus" || customElements[key]) {
      el.style.display = "flex";
    } else if (key === "bookmarksCount" || key === "shortcutPalette" || key === "storageUsage" || key === "tabCollections") {
      el.style.display = "inline-flex";
    }

    const align = resolveGroupedWidgetMapValue(widgetAlign, key, customWidgets);
    const isNewRow = !!resolveGroupedWidgetMapValue(widgetNewRow, key, customWidgets);
    if (VALID_ALIGNS.has(align)) {
      el.dataset.widgetAlign = align;
    } else {
      delete el.dataset.widgetAlign;
    }

    if (space === "header") {
      if (topBar) {
        if (isNewRow && hasVisibleHeaderWidget) {
          const br = document.createElement("div");
          br.className = "widget-row-break";
          topBar.appendChild(br);
        }
        topBar.appendChild(el);
        hasVisibleHeaderWidget = true;
      }
    } else if (space === "center") {
      const targetCenter = idx > bookmarksIndex && centerBottomWidgets ? centerBottomWidgets : centerWidgets;
      if (targetCenter) {
        if (isNewRow && targetCenter.children.length > 0) {
          const br = document.createElement("div");
          br.className = "widget-row-break";
          targetCenter.appendChild(br);
        }
        targetCenter.appendChild(el);
      }
    } else if (spaceContainers[space]) {
      const targetContainer = spaceContainers[space];
      if (space === "footer" && isNewRow && targetContainer.children.length > 0) {
        const br = document.createElement("div");
        br.className = "widget-row-break";
        targetContainer.appendChild(br);
      }
      targetContainer.appendChild(el);
    }
    el.dataset.space = space;
    el.dataset.widgetKey = key;
    el.dataset.widgetGroupKey = customGroupKeyById[key] || key;
  }

  if (searchWidget) {
    searchWidget.classList.toggle("search-mode-icon", searchStyle === "icon" || searchStyle === "hover");
    searchWidget.classList.toggle("search-mode-hover", searchStyle === "hover");
    searchWidget.classList.toggle("search-mode-full", searchStyle === "full");

    if (searchStyle === "full") {
      searchWidget.classList.remove("expanded");
    } else if (searchBox && searchBox.value.trim() !== "") {
      searchWidget.classList.add("expanded");
    }
  }

  syncSideSpaceContainer(leftSpace, showSideSpaces, highlightSideSpaces);
  syncSideSpaceContainer(rightSpace, showSideSpaces, highlightSideSpaces);
  ensureSideSpaceDrawersBound();
  syncSideSpaceDrawerButtonsVisibility();

  if (footerTabCollections && tabCollectionsSpace !== "disabled") {
    void import("./widgets/collections-widget.js")
      .then(m => m.syncSystemTabCollectionsWidget(footerTabCollections))
      .catch(() => {});
  }

  if (footerStorageUsage && storageUsageSpace !== "disabled") {
    if (!footerStorageUsage.dataset.bound) {
      footerStorageUsage.dataset.bound = "true";
      footerStorageUsage.addEventListener("click", () => {
        if (typeof window !== "undefined" && typeof window.openInfoSettings === "function") {
          void window.openInfoSettings();
        } else {
          document.getElementById("settings-btn")?.click();
        }
      });
    }
    void import("./storage-stats.js").then(m => m.updateStorageUsageWidget(footerStorageUsage));
  }

  if (pageFooter) {
    const hasFooterWidget = footerWidgets && Array.from(footerWidgets.children).some(
      child => !child.classList.contains("widget-row-break") && child.style.display !== "none"
    );
    pageFooter.style.display = hasFooterWidget ? "" : "none";
  }

  if (!config.appearance?.lockTiles) {
    void import("./widget-drag.js").then(m => m.initWidgetDrag(applySideSpaces)).catch(() => {});
  }
}

// ---------- Toggle theme & tile lock ----------
const themeToggle = typeof document !== "undefined" ? document.getElementById("theme-toggle") : null;
const lockTilesBtn = typeof document !== "undefined" ? document.getElementById("lock-tiles-btn") : null;

if (themeToggle) {
  themeToggle.addEventListener("click", async () => {
    const isDark = document.body.classList.contains("theme-dark");
    const next = isDark ? "theme-light" : "theme-dark";

    document.body.classList.remove("theme-light", "theme-dark");
    document.body.classList.add(next);
    await chrome.storage.local.set({ [THEME_KEY]: next });
  });
}

if (lockTilesBtn) {
  lockTilesBtn.addEventListener("click", async () => {
    const config = await loadConfig();
    if (!config.appearance) config.appearance = {};
    config.appearance.lockTiles = !config.appearance.lockTiles;
    await saveConfig(config);
    await applyTilesLock(config);
    if (!config.appearance.lockTiles) {
      void import("./dragdrop.js").then(m => m.setupBookmarkDrag()).catch(() => {});
      void import("./widget-drag.js").then(m => m.initWidgetDrag(applySideSpaces)).catch(() => {});
    }
  });
}
