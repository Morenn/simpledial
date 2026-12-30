import { t } from "../i18n.js";
import { isAllowedThemeUrl } from "../color-utils.js";
import { createCustomWidgetIconElement } from "./shared.js";
import { hasHostPermission, requestHostPermissions } from "../permissions.js";
import { openModal, closeModal, isTopmostOpenModal } from "../modal-drag.js";

const RSS_CACHE_KEY = "myspeeddial-rss-cache";
const RSS_READ_KEY = "myspeeddial-rss-read";
const RSS_LOCKED_KEY = "myspeeddial-rss-locked";
const RSS_REQUEST_TIMEOUT_MS = 10000;
const RSS_MAX_STORED_READ_IDS = 120;

let rssCacheLoaded = false;
let rssCacheLoadPromise = null;
let rssCacheByWidget = {};
let rssReadLoaded = false;
let rssReadByWidget = {};
let rssLockedByWidget = {};
let rssPollingIntervalId = null;
let rssVisibilityBound = false;
let lastPrunedRssIdsKey = null;

if (typeof chrome !== "undefined" && chrome.storage?.onChanged?.addListener) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    let updated = false;
    if (Object.prototype.hasOwnProperty.call(changes, RSS_CACHE_KEY)) {
      const val = changes[RSS_CACHE_KEY]?.newValue;
      rssCacheByWidget = val && typeof val === "object" ? val : {};
      rssCacheLoaded = true;
      updated = true;
    }
    if (Object.prototype.hasOwnProperty.call(changes, RSS_READ_KEY)) {
      const val = changes[RSS_READ_KEY]?.newValue;
      rssReadByWidget = val && typeof val === "object" ? val : {};
      rssReadLoaded = true;
      updated = true;
    }
    if (Object.prototype.hasOwnProperty.call(changes, RSS_LOCKED_KEY)) {
      const val = changes[RSS_LOCKED_KEY]?.newValue;
      rssLockedByWidget = val && typeof val === "object" ? val : {};
      updated = true;
    }
    if (updated && typeof document !== "undefined") {
      void import("../config.js").then(async ({ loadConfig }) => {
        const cfg = await loadConfig();
        const widgets = Array.isArray(cfg?.appearance?.customWidgets) ? cfg.appearance.customWidgets : [];
        for (const groupEntry of groupRssFeedWidgets(widgets)) {
          const el = document.querySelector(`.custom-rss-widget[data-widget-id="${CSS.escape(groupEntry.representative.id)}"]`);
          if (el) updateRssBarDom(el, groupEntry);
        }
      }).catch(() => {});
    }
  });
}

export function isValidRssFeedUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  return /^https?:\/\//i.test(trimmed) && isAllowedThemeUrl(trimmed);
}

export function normalizeRssRefreshMinutes(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 30;
  return Math.max(5, Math.min(1440, Math.round(num)));
}

export function normalizeRssMaxItems(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 15;
  return Math.max(1, Math.min(50, Math.round(num)));
}

export function groupRssFeedWidgets(widgets = []) {
  const rssWidgets = (Array.isArray(widgets) ? widgets : []).filter(w => w?.type === "rss-feed" && !w.disabled);
  const groupOrder = [];
  const groupsMap = new Map();

  for (const widget of rssWidgets) {
    const gName = typeof widget.groupName === "string" ? widget.groupName.trim() : "";
    const key = gName ? `g:${gName.toLowerCase()}` : `s:${widget.id}`;
    if (!groupsMap.has(key)) {
      const entry = { key, groupName: gName, members: [] };
      groupsMap.set(key, entry);
      groupOrder.push(entry);
    }
    groupsMap.get(key).members.push(widget);
  }

  return groupOrder.map(entry => ({
    ...entry,
    representative: entry.members[0]
  }));
}

function safeCodePoint(codePoint) {
  return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10FFFF
    ? String.fromCodePoint(codePoint)
    : "";
}

function decodeXmlEntities(str) {
  if (typeof str !== "string" || !str) return "";
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => safeCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function resolveSafeFeedItemUrl(rawHref, baseUrl = "") {
  if (typeof rawHref !== "string" || !rawHref.trim()) return "";
  const cleaned = rawHref.trim();
  try {
    const resolved = baseUrl ? new URL(cleaned, baseUrl).href : new URL(cleaned).href;
    return isValidRssFeedUrl(resolved) ? resolved : "";
  } catch {
    return "";
  }
}

function parseDateMs(rawDate) {
  if (typeof rawDate !== "string" || !rawDate.trim()) return 0;
  const parsed = Date.parse(rawDate.trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseXmlViaDomParser(text, feedUrl) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(text, "application/xml");
  if (!doc || doc.querySelector("parsererror")) {
    return null;
  }

  const rootName = doc.documentElement?.localName?.toLowerCase() || "";
  const items = [];

  if (rootName === "feed") {
    const feedTitle = doc.querySelector("feed > title")?.textContent?.trim() || "";
    const entries = [...doc.querySelectorAll("entry")];
    for (const entry of entries) {
      const title = decodeXmlEntities(entry.querySelector("title")?.textContent || "");
      const links = [...entry.querySelectorAll("link")];
      const preferredLink =
        links.find(l => (l.getAttribute("rel") || "alternate").toLowerCase() === "alternate" && l.getAttribute("href")) ||
        links.find(l => l.getAttribute("href"));
      const link = resolveSafeFeedItemUrl(preferredLink?.getAttribute("href") || "", feedUrl);
      const rawId = entry.querySelector("id")?.textContent?.trim() || link || title;
      const publishedAt = parseDateMs(
        entry.querySelector("published")?.textContent || entry.querySelector("updated")?.textContent || ""
      );
      if (!title || !link) continue;
      items.push({ id: rawId.slice(0, 240), title, link, publishedAt });
    }
    return { feedTitle, items };
  }

  const feedTitle = doc.querySelector("channel > title")?.textContent?.trim() || "";
  const rssItems = [...doc.querySelectorAll("item")];
  for (const itemEl of rssItems) {
    const title = decodeXmlEntities(itemEl.querySelector("title")?.textContent || "");
    const linkText = itemEl.querySelector("link")?.textContent?.trim() || "";
    const guidText = itemEl.querySelector("guid")?.textContent?.trim() || "";
    const link = resolveSafeFeedItemUrl(linkText || guidText, feedUrl);
    const rawId = guidText || link || title;
    const pubText =
      itemEl.querySelector("pubDate")?.textContent ||
      itemEl.getElementsByTagName("dc:date")?.[0]?.textContent ||
      "";
    const publishedAt = parseDateMs(pubText);
    if (!title || !link) continue;
    items.push({ id: rawId.slice(0, 240), title, link, publishedAt });
  }
  return { feedTitle, items };
}

function extractFirstTagText(block, tagNames) {
  for (const tag of tagNames) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
    const m = block.match(re);
    if (m) return decodeXmlEntities(m[1]);
  }
  return "";
}

function extractXmlTagBlocks(text, tagName, maxBlocks = 200) {
  const openRe = new RegExp(`<${tagName}(?=[\\s/>])`, "ig");
  const closeRe = new RegExp(`</${tagName}\\s*>`, "ig");
  const blocks = [];
  let cursor = 0;
  while (cursor < text.length && blocks.length < maxBlocks) {
    openRe.lastIndex = cursor;
    const openMatch = openRe.exec(text);
    if (!openMatch) break;
    const openEnd = text.indexOf(">", openMatch.index + openMatch[0].length);
    if (openEnd === -1) break;
    // Skip self-closing tags (<item /> / <entry/>) so we don't swallow following content.
    if (text[openEnd - 1] === "/") {
      cursor = openEnd + 1;
      continue;
    }
    closeRe.lastIndex = openEnd + 1;
    const closeMatch = closeRe.exec(text);
    if (!closeMatch) break;
    blocks.push(text.slice(openEnd + 1, closeMatch.index));
    cursor = closeMatch.index + closeMatch[0].length;
  }
  return blocks;
}

function parseXmlViaRegex(text, feedUrl) {
  const isAtom = /<feed\b/i.test(text) && /<entry\b/i.test(text);
  const items = [];
  if (isAtom) {
    for (const block of extractXmlTagBlocks(text, "entry")) {
      const title = extractFirstTagText(block, ["title"]);
      const altMatch = block.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i)
        || block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
      const link = resolveSafeFeedItemUrl(altMatch ? decodeXmlEntities(altMatch[1]) : "", feedUrl);
      const rawId = extractFirstTagText(block, ["id"]) || link || title;
      const publishedAt = parseDateMs(extractFirstTagText(block, ["published", "updated"]));
      if (!title || !link) continue;
      items.push({ id: rawId.slice(0, 240), title, link, publishedAt });
    }
    return { feedTitle: extractFirstTagText(text, ["title"]), items };
  }

  for (const block of extractXmlTagBlocks(text, "item")) {
    const title = extractFirstTagText(block, ["title"]);
    const linkText = extractFirstTagText(block, ["link"]);
    const guidText = extractFirstTagText(block, ["guid"]);
    const link = resolveSafeFeedItemUrl(linkText || guidText, feedUrl);
    const rawId = guidText || link || title;
    const publishedAt = parseDateMs(extractFirstTagText(block, ["pubDate", "dc:date"]));
    if (!title || !link) continue;
    items.push({ id: rawId.slice(0, 240), title, link, publishedAt });
  }
  return { feedTitle: extractFirstTagText(text, ["title"]), items };
}

export function parseFeedResponse(rawText, feedUrl = "") {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { feedTitle: "", items: [] };
  }
  const trimmed = rawText.trim().replace(/^\uFEFF/, "");

  // JSON Feed (https://jsonfeed.org/)
  if (trimmed.startsWith("{")) {
    try {
      const json = JSON.parse(trimmed);
      if (json && Array.isArray(json.items)) {
        const items = [];
        for (const entry of json.items) {
          if (!entry || typeof entry !== "object") continue;
          const title = typeof entry.title === "string"
            ? entry.title.trim()
            : (typeof entry.summary === "string" ? entry.summary.trim() : "");
          const link = resolveSafeFeedItemUrl(entry.url || entry.external_url || "", feedUrl);
          const rawId = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : (link || title);
          const publishedAt = parseDateMs(entry.date_published || entry.date_modified || "");
          if (!title || !link) continue;
          items.push({ id: rawId.slice(0, 240), title, link, publishedAt });
        }
        return {
          feedTitle: typeof json.title === "string" ? json.title.trim() : "",
          items
        };
      }
    } catch {
      // Fall through to XML parsing
    }
  }

  if (typeof DOMParser !== "undefined") {
    const domParsed = parseXmlViaDomParser(trimmed, feedUrl);
    if (domParsed) return domParsed;
  }
  return parseXmlViaRegex(trimmed, feedUrl);
}

async function ensureRssCacheLoaded() {
  if (rssCacheLoaded) return rssCacheByWidget;
  if (rssCacheLoadPromise) return rssCacheLoadPromise;
  rssCacheLoadPromise = (async () => {
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      try {
        const res = await chrome.storage.local.get([RSS_CACHE_KEY, RSS_READ_KEY, RSS_LOCKED_KEY]);
        if (res?.[RSS_CACHE_KEY] && typeof res[RSS_CACHE_KEY] === "object") {
          rssCacheByWidget = res[RSS_CACHE_KEY];
        }
        if (res?.[RSS_READ_KEY] && typeof res[RSS_READ_KEY] === "object") {
          rssReadByWidget = res[RSS_READ_KEY];
        }
        if (res?.[RSS_LOCKED_KEY] && typeof res[RSS_LOCKED_KEY] === "object") {
          rssLockedByWidget = res[RSS_LOCKED_KEY];
        }
        rssReadLoaded = true;
        rssCacheLoaded = true;
      } catch {
        // ignore
      }
    } else {
      rssCacheLoaded = true;
    }
    return rssCacheByWidget;
  })().finally(() => {
    rssCacheLoadPromise = null;
  });
  return rssCacheLoadPromise;
}

async function persistRssCache() {
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    try {
      await chrome.storage.local.set({ [RSS_CACHE_KEY]: rssCacheByWidget });
    } catch {
      // ignore
    }
  }
}

async function persistRssReadState() {
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    try {
      await chrome.storage.local.set({ [RSS_READ_KEY]: rssReadByWidget });
    } catch {
      // ignore
    }
  }
}

async function persistRssLockedState() {
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    try {
      await chrome.storage.local.set({ [RSS_LOCKED_KEY]: rssLockedByWidget });
    } catch {
      // ignore
    }
  }
}

function getLockedMapForWidget(widgetId) {
  const list = rssLockedByWidget[widgetId];
  const map = new Map();
  if (Array.isArray(list)) {
    for (const entry of list) {
      if (entry && typeof entry.id === "string" && entry.id) {
        map.set(entry.id, entry);
      }
    }
  }
  return map;
}

let rssLockedQueue = Promise.resolve();

function enqueueRssLockedTask(fn) {
  const task = rssLockedQueue.then(fn, fn);
  rssLockedQueue = task.catch(() => {});
  return task;
}

export function toggleRssItemLocked(widgetId, item) {
  if (!widgetId || !item?.id) return Promise.resolve(false);
  return enqueueRssLockedTask(async () => {
    await ensureRssCacheLoaded();
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      try {
        const res = await chrome.storage.local.get(RSS_LOCKED_KEY);
        if (res?.[RSS_LOCKED_KEY] && typeof res[RSS_LOCKED_KEY] === "object") {
          rssLockedByWidget = res[RSS_LOCKED_KEY];
        }
      } catch {
        // ignore
      }
    }
    const prev = Array.isArray(rssLockedByWidget[widgetId]) ? rssLockedByWidget[widgetId] : [];
    const exists = prev.some(entry => entry?.id === item.id);
    if (exists) {
      rssLockedByWidget[widgetId] = prev.filter(entry => entry?.id !== item.id);
    } else {
      const snapshot = {
        id: item.id,
        title: String(item.title || ""),
        link: String(item.link || ""),
        publishedAt: Number(item.publishedAt) || 0,
        lockedAt: Date.now()
      };
      rssLockedByWidget[widgetId] = [snapshot, ...prev];
    }
    await persistRssLockedState();
    return !exists;
  });
}

function getReadSetForWidget(widgetId) {
  const list = rssReadByWidget[widgetId];
  return new Set(Array.isArray(list) ? list : []);
}

async function refreshRssReadFromStorage({ includeCache = false } = {}) {
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    try {
      const keys = includeCache ? [RSS_READ_KEY, RSS_CACHE_KEY] : [RSS_READ_KEY];
      const res = await chrome.storage.local.get(keys);
      if (res?.[RSS_READ_KEY] && typeof res[RSS_READ_KEY] === "object") {
        rssReadByWidget = res[RSS_READ_KEY];
      }
      if (includeCache && res?.[RSS_CACHE_KEY] && typeof res[RSS_CACHE_KEY] === "object") {
        rssCacheByWidget = res[RSS_CACHE_KEY];
      }
      rssReadLoaded = true;
    } catch {
      // ignore
    }
  }
}

let rssReadQueue = Promise.resolve();
let rssCacheQueue = Promise.resolve();

function enqueueRssReadTask(fn) {
  const task = rssReadQueue.then(fn, fn);
  rssReadQueue = task.catch(() => {});
  return task;
}

function enqueueRssCacheTask(fn) {
  const task = rssCacheQueue.then(fn, fn);
  rssCacheQueue = task.catch(() => {});
  return task;
}

export function markRssItemRead(widgetId, itemId) {
  if (!widgetId || !itemId) return Promise.resolve();
  return enqueueRssReadTask(async () => {
    await ensureRssCacheLoaded();
    await refreshRssReadFromStorage();
    const prev = Array.isArray(rssReadByWidget[widgetId]) ? rssReadByWidget[widgetId] : [];
    if (prev.includes(itemId)) return;
    const next = [itemId, ...prev].slice(0, RSS_MAX_STORED_READ_IDS);
    rssReadByWidget[widgetId] = next;
    await persistRssReadState();
  });
}

export function markRssItemUnread(widgetId, itemId) {
  if (!widgetId || !itemId) return Promise.resolve();
  return enqueueRssReadTask(async () => {
    await ensureRssCacheLoaded();
    await refreshRssReadFromStorage();
    const prev = Array.isArray(rssReadByWidget[widgetId]) ? rssReadByWidget[widgetId] : [];
    if (!prev.includes(itemId)) return;
    rssReadByWidget[widgetId] = prev.filter(id => id !== itemId);
    await persistRssReadState();
  });
}

export function markAllRssItemsRead(widgets = []) {
  return enqueueRssReadTask(async () => {
    await ensureRssCacheLoaded();
    const missingCache = widgets.some(w => w?.id && !rssCacheByWidget[w.id]);
    await refreshRssReadFromStorage({ includeCache: missingCache });
    let changed = false;
    for (const w of widgets) {
      if (!w?.id) continue;
      const cache = rssCacheByWidget[w.id];
      const cachedIds = Array.isArray(cache?.items) ? cache.items.map(i => i?.id).filter(Boolean) : [];
      const lockedIds = Array.from(getLockedMapForWidget(w.id).keys());
      const allIds = [...new Set([...cachedIds, ...lockedIds])];
      if (allIds.length === 0) continue;
      const prev = Array.isArray(rssReadByWidget[w.id]) ? rssReadByWidget[w.id] : [];
      const prevSet = new Set(prev);
      const hasNew = allIds.some(id => !prevSet.has(id));
      if (!hasNew) continue;
      const merged = [...new Set([...allIds, ...prev])].slice(0, Math.max(RSS_MAX_STORED_READ_IDS, allIds.length));
      rssReadByWidget[w.id] = merged;
      changed = true;
    }
    if (changed) {
      await persistRssReadState();
    }
  });
}

export async function pruneRssStorageForWidgets(activeWidgets = []) {
  await ensureRssCacheLoaded();
  const activeIds = new Set(
    (Array.isArray(activeWidgets) ? activeWidgets : [])
      .filter(w => w?.type === "rss-feed" && typeof w.id === "string" && w.id)
      .map(w => w.id)
  );
  let cacheChanged = false;
  let readChanged = false;
  let lockedChanged = false;
  for (const id of Object.keys(rssCacheByWidget)) {
    if (!activeIds.has(id)) {
      delete rssCacheByWidget[id];
      cacheChanged = true;
    }
  }
  for (const id of Object.keys(rssReadByWidget)) {
    if (!activeIds.has(id)) {
      delete rssReadByWidget[id];
      readChanged = true;
    }
  }
  for (const id of Object.keys(rssLockedByWidget)) {
    if (!activeIds.has(id)) {
      delete rssLockedByWidget[id];
      lockedChanged = true;
    }
  }
  if (cacheChanged) await persistRssCache();
  if (readChanged) await persistRssReadState();
  if (lockedChanged) await persistRssLockedState();
  return cacheChanged || readChanged || lockedChanged;
}

export async function requestRssFeedPermission(feedUrl) {
  return requestHostPermissions(feedUrl);
}

export async function fetchRssFeedWidget(widget) {
  if (!widget || !isValidRssFeedUrl(widget.feedUrl)) {
    return { ok: false, error: "Invalid feed URL", items: [] };
  }
  const hasPerm = await hasHostPermission(widget.feedUrl);
  if (!hasPerm) {
    return { ok: false, error: "Permission required", items: [] };
  }

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), RSS_REQUEST_TIMEOUT_MS) : null;

  try {
    const res = await fetch(widget.feedUrl, {
      cache: "no-store",
      ...(controller ? { signal: controller.signal } : {})
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}`, items: [] };
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength > 1024 * 1024) {
      return { ok: false, error: "Feed too large", items: [] };
    }
    const text = new TextDecoder("utf-8").decode(buf);
    const parsed = parseFeedResponse(text, widget.feedUrl);
    const maxItems = normalizeRssMaxItems(widget.maxItems);
    return {
      ok: true,
      error: null,
      feedTitle: parsed.feedTitle,
      items: parsed.items.slice(0, maxItems)
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.name === "AbortError" ? "Timeout" : (err?.message || "Fetch error"),
      items: []
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getWidgetItemsWithReadState(widget) {
  const cache = rssCacheByWidget[widget.id];
  const cachedItems = Array.isArray(cache?.items) ? cache.items : [];
  const readSet = getReadSetForWidget(widget.id);
  const lockedMap = getLockedMapForWidget(widget.id);
  const seenIds = new Set();
  const merged = [];

  for (const item of cachedItems) {
    if (!item?.id || seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    merged.push({
      ...item,
      widgetId: widget.id,
      widgetName: widget.name || cache?.feedTitle || "Feed",
      read: readSet.has(item.id),
      locked: lockedMap.has(item.id)
    });
  }

  for (const lockedItem of lockedMap.values()) {
    if (!lockedItem?.id || seenIds.has(lockedItem.id)) continue;
    seenIds.add(lockedItem.id);
    merged.push({
      ...lockedItem,
      widgetId: widget.id,
      widgetName: widget.name || cache?.feedTitle || "Feed",
      read: readSet.has(lockedItem.id),
      locked: true
    });
  }

  return merged;
}

function updateRssBarDom(barEl, groupEntry) {
  if (!barEl) return;
  const allItems = [];
  let hasError = false;
  let lastError = "";
  let hasLoadedOnce = false;

  for (const w of groupEntry.members) {
    const cache = rssCacheByWidget[w.id];
    if (cache) hasLoadedOnce = true;
    if (cache?.error) {
      hasError = true;
      lastError = cache.error;
    }
    allItems.push(...getWidgetItemsWithReadState(w));
  }

  allItems.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  const unreadItems = allItems.filter(i => !i.read);
  const unreadCount = unreadItems.length;

  const badgeEl = barEl.querySelector(".custom-rss-badge");
  const headlineEl = barEl.querySelector(".custom-rss-headline");
  if (badgeEl) {
    badgeEl.textContent = String(unreadCount);
    badgeEl.classList.toggle("hidden", unreadCount === 0);
  }
  barEl.classList.toggle("has-unread", unreadCount > 0);

  if (headlineEl) {
    if (unreadItems.length > 0) {
      headlineEl.textContent = unreadItems[0].title;
      barEl.title = `${groupEntry.groupName || groupEntry.representative.name || "Feed"} — ${unreadItems[0].title}`;
    } else if (allItems.length > 0) {
      headlineEl.textContent = allItems[0].title;
      barEl.title = `${groupEntry.groupName || groupEntry.representative.name || "Feed"} — ${allItems[0].title}`;
    } else if (hasError) {
      if (lastError === "Permission required") {
        headlineEl.textContent = t("rssPermissionRequiredBar") || "🔒 Permission required — open & refresh";
        barEl.title = t("rssPermissionRequiredBarTitle") || "Open widget and click Refresh (↻) to grant permission";
      } else {
        headlineEl.textContent = lastError;
        barEl.title = lastError;
      }
    } else if (!hasLoadedOnce) {
      headlineEl.textContent = t("rssLoading") || "Loading feed...";
    } else {
      headlineEl.textContent = t("rssEmpty") || "No articles";
    }
  }
}

function formatRelativeFeedTime(ms) {
  if (!ms || ms <= 0) return "";
  const diffMins = Math.floor(Math.max(0, Date.now() - ms) / 60000);
  if (diffMins < 1) return t("rssJustNow") || "just now";
  if (diffMins < 60) return `${diffMins}m`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h`;
  return `${Math.floor(diffHours / 24)}d`;
}

export function sortRssModalItems(items = []) {
  return [...(Array.isArray(items) ? items : [])].sort((a, b) => {
    const lockedDiff = Number(!!b?.locked) - Number(!!a?.locked);
    if (lockedDiff !== 0) return lockedDiff;
    return (b?.publishedAt || 0) - (a?.publishedAt || 0);
  });
}

export function filterRssModalItems(items = [], query = "", { unreadOnly = false } = {}) {
  const q = String(query || "").trim().toLowerCase();
  return (Array.isArray(items) ? items : []).filter(item => {
    if (unreadOnly && item?.read) return false;
    if (!q) return true;
    const title = String(item?.title || "").toLowerCase();
    const widgetName = String(item?.widgetName || "").toLowerCase();
    const link = String(item?.link || "").toLowerCase();
    return title.includes(q) || widgetName.includes(q) || link.includes(q);
  });
}

function ensureRssModalElement() {
  let modal = document.getElementById("rss-feed-modal");
  if (modal) return modal;

  modal = document.createElement("div");
  modal.id = "rss-feed-modal";
  modal.className = "modal hidden";
  modal.innerHTML = `
    <div class="modal-content rss-modal-content">
      <div class="rss-modal-header">
        <div class="rss-modal-title-wrap">
          <span class="rss-modal-icon"></span>
          <h3 class="rss-modal-title"></h3>
          <span class="rss-modal-unread-badge hidden"></span>
        </div>
        <div class="rss-modal-actions">
          <button type="button" class="icon-btn rss-mark-all-btn"></button>
          <button type="button" class="icon-btn rss-refresh-btn" title="Refresh">↻</button>
          <button type="button" class="icon-btn rss-close-btn" aria-label="Close">✕</button>
        </div>
      </div>
      <div class="rss-modal-tabs hidden"></div>
      <div class="rss-modal-search">
        <input type="text" id="rss-modal-search-input" name="rss-modal-search" class="rss-modal-search-input" autocomplete="off" spellcheck="false" />
        <button type="button" class="icon-btn rss-modal-search-clear hidden" aria-label="Clear">✕</button>
        <button type="button" class="icon-btn rss-unread-filter-btn"></button>
      </div>
      <div class="rss-modal-list"></div>
    </div>
  `;

  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal(modal);
  });
  modal.querySelector(".rss-close-btn")?.addEventListener("click", () => {
    closeModal(modal);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isTopmostOpenModal(modal)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      const searchInput = modal.querySelector(".rss-modal-search-input");
      if (searchInput && document.activeElement === searchInput && searchInput.value) {
        searchInput.value = "";
        searchInput.dispatchEvent(new Event("input"));
        return;
      }
      closeModal(modal);
    }
  });

  document.body.appendChild(modal);
  return modal;
}

export async function openRssFeedModal(groupEntry, barEl = null) {
  await ensureRssCacheLoaded();
  const modal = ensureRssModalElement();
  const rep = groupEntry.representative;
  const titleText = groupEntry.groupName || rep.name || "Feed";
  let activeFilterWidgetId = "all";
  let searchQuery = "";
  let unreadOnly = false;

  const iconEl = modal.querySelector(".rss-modal-icon");
  const titleEl = modal.querySelector(".rss-modal-title");
  const unreadBadge = modal.querySelector(".rss-modal-unread-badge");
  const unreadFilterBtn = modal.querySelector(".rss-unread-filter-btn");
  const markAllBtn = modal.querySelector(".rss-mark-all-btn");
  const refreshBtn = modal.querySelector(".rss-refresh-btn");
  const tabsEl = modal.querySelector(".rss-modal-tabs");
  const searchInput = modal.querySelector(".rss-modal-search-input");
  const searchClearBtn = modal.querySelector(".rss-modal-search-clear");
  const listEl = modal.querySelector(".rss-modal-list");

  if (iconEl) {
    iconEl.innerHTML = "";
    iconEl.appendChild(createCustomWidgetIconElement(rep));
  }
  if (titleEl) titleEl.textContent = titleText;
  if (unreadFilterBtn) {
    unreadFilterBtn.textContent = t("rssUnreadOnly") || "Unread only";
    unreadFilterBtn.classList.remove("active");
    unreadFilterBtn.setAttribute("aria-pressed", "false");
  }
  if (markAllBtn) markAllBtn.textContent = t("rssMarkAllRead") || "Mark all read";
  if (searchInput) {
    const placeholder = t("rssSearchPlaceholder") || "Search articles...";
    searchInput.placeholder = placeholder;
    searchInput.setAttribute("aria-label", placeholder);
    searchInput.value = "";
  }
  if (searchClearBtn) {
    searchClearBtn.classList.add("hidden");
    searchClearBtn.title = t("clear") || "Clear";
  }

  const renderModalBody = (focusToggleKey = null) => {
    const prevScrollTop = listEl ? listEl.scrollTop : 0;
    const rawItems = [];
    for (const w of groupEntry.members) {
      if (activeFilterWidgetId !== "all" && w.id !== activeFilterWidgetId) continue;
      rawItems.push(...getWidgetItemsWithReadState(w));
    }
    const items = filterRssModalItems(sortRssModalItems(rawItems), searchQuery, { unreadOnly });

    const totalUnread = groupEntry.members.reduce(
      (sum, w) => sum + getWidgetItemsWithReadState(w).filter(i => !i.read).length,
      0
    );
    if (unreadBadge) {
      unreadBadge.textContent = String(totalUnread);
      unreadBadge.classList.toggle("hidden", totalUnread === 0);
    }
    if (markAllBtn) {
      markAllBtn.disabled = totalUnread === 0;
    }

    if (tabsEl) {
      tabsEl.innerHTML = "";
      if (groupEntry.members.length > 1) {
        tabsEl.classList.remove("hidden");
        const mkTab = (id, label) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "rss-modal-tab" + (activeFilterWidgetId === id ? " active" : "");
          btn.textContent = label;
          btn.addEventListener("click", () => {
            activeFilterWidgetId = id;
            renderModalBody();
          });
          return btn;
        };
        tabsEl.appendChild(mkTab("all", t("all") || "All"));
        for (const w of groupEntry.members) {
          tabsEl.appendChild(mkTab(w.id, w.name || "Feed"));
        }
      } else {
        tabsEl.classList.add("hidden");
      }
    }

    if (!listEl) return;
    listEl.innerHTML = "";
    const visibleMembers = activeFilterWidgetId === "all"
      ? groupEntry.members
      : groupEntry.members.filter(w => w.id === activeFilterWidgetId);
    const needsPermission = visibleMembers.some(w => rssCacheByWidget[w.id]?.error === "Permission required");
    if (needsPermission) {
      const notice = document.createElement("div");
      notice.className = "rss-modal-permission-notice";
      const msg = document.createElement("span");
      msg.textContent = t("rssPermissionRequiredNotice")
        || "Host permission is required to fetch this feed. Click Refresh (↻) or Grant permission & Refresh.";
      const grantBtn = document.createElement("button");
      grantBtn.type = "button";
      grantBtn.className = "icon-btn primary rss-grant-permission-btn";
      grantBtn.textContent = t("rssGrantPermissionAndRefresh") || "Grant permission & Refresh";
      grantBtn.addEventListener("click", () => {
        void handleRefresh(grantBtn);
      });
      notice.append(msg, grantBtn);
      listEl.appendChild(notice);
    }

    if (items.length === 0) {
      if (!needsPermission) {
        const empty = document.createElement("div");
        empty.className = "rss-modal-empty";
        empty.textContent = (searchQuery.trim() || unreadOnly)
          ? (t("rssNoSearchResults") || "No matching articles.")
          : (t("rssEmpty") || "No articles available.");
        listEl.appendChild(empty);
      }
      return;
    }

    for (const item of items) {
      const row = document.createElement("div");
      row.className = "rss-modal-item" + (item.read ? " is-read" : " is-unread") + (item.locked ? " is-locked" : "");

      const mainLink = document.createElement("a");
      mainLink.className = "rss-item-main";
      mainLink.href = isValidRssFeedUrl(item.link) ? item.link : "#";
      mainLink.target = "_blank";
      mainLink.rel = "noopener noreferrer";
      mainLink.title = item.link;

      const dot = document.createElement("span");
      dot.className = "rss-item-dot";

      const titleSpan = document.createElement("span");
      titleSpan.className = "rss-item-title";
      titleSpan.textContent = item.title;

      const meta = document.createElement("span");
      meta.className = "rss-item-meta";
      const timeStr = formatRelativeFeedTime(item.publishedAt);
      meta.textContent = groupEntry.members.length > 1 && activeFilterWidgetId === "all"
        ? (timeStr ? `${item.widgetName} · ${timeStr}` : item.widgetName)
        : timeStr;

      mainLink.append(dot, titleSpan, meta);
      const handleOpenMarkRead = () => {
        void markRssItemRead(item.widgetId, item.id).then(() => {
          updateRssBarDom(barEl, groupEntry);
          renderModalBody();
        });
      };
      mainLink.addEventListener("click", (e) => {
        if (!isValidRssFeedUrl(item.link)) {
          e.preventDefault();
          return;
        }
        handleOpenMarkRead();
      });
      mainLink.addEventListener("auxclick", (e) => {
        if (e.button !== 1) return;
        if (!isValidRssFeedUrl(item.link)) {
          e.preventDefault();
          return;
        }
        handleOpenMarkRead();
      });

      const lockWrap = document.createElement("div");
      lockWrap.className = "rss-item-lock-wrap";
      let closeDialTimer = 0;
      const openDialMenu = () => {
        if (closeDialTimer) {
          clearTimeout(closeDialTimer);
          closeDialTimer = 0;
        }
        for (const other of listEl.querySelectorAll(".rss-item-lock-wrap.is-open")) {
          if (other !== lockWrap) other.classList.remove("is-open");
        }
        lockWrap.classList.add("is-open");
      };
      const scheduleCloseDialMenu = () => {
        if (closeDialTimer) clearTimeout(closeDialTimer);
        closeDialTimer = setTimeout(() => {
          closeDialTimer = 0;
          lockWrap.classList.remove("is-open");
        }, 350);
      };
      lockWrap.addEventListener("pointerenter", openDialMenu);
      lockWrap.addEventListener("focusin", openDialMenu);
      lockWrap.addEventListener("pointerleave", scheduleCloseDialMenu);
      lockWrap.addEventListener("focusout", (e) => {
        if (!lockWrap.contains(e.relatedTarget)) {
          scheduleCloseDialMenu();
        }
      });

      const lockBtn = document.createElement("button");
      lockBtn.type = "button";
      lockBtn.className = `rss-item-lock-btn${item.locked ? " is-locked" : ""}`;
      lockBtn.textContent = item.locked ? "🔒" : "⋯";
      lockBtn.title = item.locked ? (t("rssUnlockArticle") || "Unlock article") : (t("moreActions") || "More actions");
      lockBtn.setAttribute("aria-label", lockBtn.title);

      const lockMenu = document.createElement("div");
      lockMenu.className = "rss-item-lock-menu";

      const saveBookmarkBtn = document.createElement("button");
      saveBookmarkBtn.type = "button";
      saveBookmarkBtn.className = "rss-item-lock-option rss-dial-top";
      const saveIcon = document.createElement("span");
      saveIcon.textContent = "🔖";
      saveBookmarkBtn.appendChild(saveIcon);
      saveBookmarkBtn.title = t("rssSaveToBookmarks") || "Save to bookmarks";
      saveBookmarkBtn.setAttribute("aria-label", saveBookmarkBtn.title);
      saveBookmarkBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        closeModal(modal);
        const bm = await import("../bookmarks.js");
        bm.openBookmarkModal(null, { prefillTitle: item.title, prefillUrl: item.link });
      });

      const toggleLockBtn = document.createElement("button");
      toggleLockBtn.type = "button";
      toggleLockBtn.className = `rss-item-lock-option rss-dial-bl${item.locked ? " is-locked" : ""}`;
      const lockIcon = document.createElement("span");
      lockIcon.textContent = item.locked ? "🔓" : "🔒";
      toggleLockBtn.appendChild(lockIcon);
      toggleLockBtn.title = item.locked
        ? (t("rssUnlockArticle") || "Unlock article")
        : (t("rssLockArticle") || "Lock article");
      toggleLockBtn.setAttribute("aria-label", toggleLockBtn.title);
      toggleLockBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        toggleLockBtn.disabled = true;
        try {
          await toggleRssItemLocked(item.widgetId, item);
          renderModalBody();
        } finally {
          toggleLockBtn.disabled = false;
        }
      });

      const toggleReadBtn = document.createElement("button");
      toggleReadBtn.type = "button";
      toggleReadBtn.className = "rss-item-lock-option rss-dial-br";
      const toggleLabel = item.read
        ? (t("rssMarkUnread") || "Mark as unread")
        : (t("rssMarkRead") || "Mark as read");
      toggleReadBtn.title = toggleLabel;
      toggleReadBtn.setAttribute("aria-label", toggleLabel);
      const readIcon = document.createElement("span");
      readIcon.textContent = item.read ? "●" : "✓";
      toggleReadBtn.appendChild(readIcon);
      const toggleKey = `${item.widgetId}:${item.id}`;
      toggleReadBtn.dataset.rssToggleKey = toggleKey;
      toggleReadBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const hadFocus = document.activeElement === toggleReadBtn;
        toggleReadBtn.disabled = true;
        try {
          if (item.read) {
            await markRssItemUnread(item.widgetId, item.id);
          } else {
            await markRssItemRead(item.widgetId, item.id);
          }
          updateRssBarDom(barEl, groupEntry);
          renderModalBody(hadFocus ? toggleKey : null);
        } finally {
          toggleReadBtn.disabled = false;
        }
      });

      lockMenu.append(saveBookmarkBtn, toggleLockBtn, toggleReadBtn);
      lockWrap.append(lockBtn, lockMenu);

      row.append(mainLink, lockWrap);
      listEl.appendChild(row);
    }

    if (prevScrollTop > 0) {
      listEl.scrollTop = prevScrollTop;
    }
    if (focusToggleKey) {
      let focused = false;
      for (const btn of listEl.querySelectorAll("[data-rss-toggle-key]")) {
        if (btn.dataset.rssToggleKey === focusToggleKey) {
          btn.focus();
          focused = true;
          break;
        }
      }
      if (!focused) {
        const fallbackBtn = listEl.querySelector("[data-rss-toggle-key]") || unreadFilterBtn;
        fallbackBtn?.focus();
      }
    }
  };

  if (unreadFilterBtn) {
    unreadFilterBtn.onclick = () => {
      unreadOnly = !unreadOnly;
      unreadFilterBtn.classList.toggle("active", unreadOnly);
      unreadFilterBtn.setAttribute("aria-pressed", String(unreadOnly));
      if (listEl) listEl.scrollTop = 0;
      renderModalBody();
    };
  }
  if (markAllBtn) {
    markAllBtn.onclick = async () => {
      await markAllRssItemsRead(groupEntry.members);
      updateRssBarDom(barEl, groupEntry);
      renderModalBody();
    };
  }

  const handleRefresh = async (triggerBtn = null) => {
    if (refreshBtn) refreshBtn.disabled = true;
    if (triggerBtn && triggerBtn !== refreshBtn) triggerBtn.disabled = true;
    try {
      // Request all feed origins in one call before any await/queue (Firefox user-gesture rule).
      await requestHostPermissions(groupEntry.members.map(w => w.feedUrl));
      await enqueueRssCacheTask(async () => {
        for (const w of groupEntry.members) {
          const res = await fetchRssFeedWidget(w);
          rssCacheByWidget[w.id] = {
            fetchedAt: Date.now(),
            feedTitle: res.feedTitle || "",
            items: res.ok ? res.items : (rssCacheByWidget[w.id]?.items || []),
            error: res.ok ? null : res.error
          };
        }
        await persistRssCache();
      });
      updateRssBarDom(barEl, groupEntry);
      renderModalBody();
    } finally {
      if (refreshBtn) refreshBtn.disabled = false;
      if (triggerBtn && triggerBtn !== refreshBtn) triggerBtn.disabled = false;
    }
  };

  if (refreshBtn) {
    refreshBtn.onclick = () => handleRefresh(refreshBtn);
  }
  if (searchInput) {
    searchInput.oninput = () => {
      searchQuery = searchInput.value || "";
      if (searchClearBtn) {
        searchClearBtn.classList.toggle("hidden", !searchQuery);
      }
      if (listEl) listEl.scrollTop = 0;
      renderModalBody();
    };
  }
  if (searchClearBtn) {
    searchClearBtn.onclick = () => {
      searchQuery = "";
      if (searchInput) {
        searchInput.value = "";
        searchInput.focus();
      }
      searchClearBtn.classList.add("hidden");
      if (listEl) listEl.scrollTop = 0;
      renderModalBody();
    };
  }

  renderModalBody();
  openModal(modal);
}

export function syncCustomRssWidgetElements(customWidgets = []) {
  const groups = groupRssFeedWidgets(customWidgets);
  const validKeys = new Set(groups.map(g => g.representative.id));

  document.querySelectorAll(".custom-rss-widget").forEach(el => {
    if (!validKeys.has(el.dataset.widgetId)) {
      el.remove();
    }
  });

  const elements = {};
  for (const groupEntry of groups) {
    const rep = groupEntry.representative;
    let el = document.querySelector(`.custom-rss-widget[data-widget-id="${CSS.escape(rep.id)}"]`);
    if (!el) {
      el = document.createElement("button");
      el.type = "button";
      el.className = "custom-rss-widget";
      el.dataset.widgetId = rep.id;

      const iconWrap = document.createElement("span");
      iconWrap.className = "custom-rss-icon";

      const nameEl = document.createElement("span");
      nameEl.className = "custom-rss-name";

      const badgeEl = document.createElement("span");
      badgeEl.className = "custom-rss-badge hidden";

      const headlineEl = document.createElement("span");
      headlineEl.className = "custom-rss-headline";

      el.append(iconWrap, nameEl, badgeEl, headlineEl);
    }

    const iconWrap = el.querySelector(".custom-rss-icon");
    if (iconWrap) {
      iconWrap.innerHTML = "";
      iconWrap.appendChild(createCustomWidgetIconElement(rep));
    }
    const nameEl = el.querySelector(".custom-rss-name");
    if (nameEl) {
      nameEl.textContent = groupEntry.groupName || rep.name || "Feed";
    }
    el.onclick = () => {
      void openRssFeedModal(groupEntry, el);
    };
    updateRssBarDom(el, groupEntry);
    elements[rep.id] = el;
  }

  void ensureRssCacheLoaded().then(async () => {
    const settingsModal = typeof document !== "undefined" ? document.getElementById("settings-modal") : null;
    if (!settingsModal || settingsModal.classList.contains("hidden")) {
      await pruneRssStorageForWidgets(customWidgets);
    }
    for (const groupEntry of groups) {
      const el = elements[groupEntry.representative.id];
      if (el) updateRssBarDom(el, groupEntry);
    }
  });

  return elements;
}

export function pollAllRssFeedWidgets({ force = false, customWidgets = null } = {}) {
  return enqueueRssCacheTask(async () => {
    await ensureRssCacheLoaded();
    let widgets = customWidgets;
    if (!Array.isArray(widgets)) {
      try {
        const { loadConfig } = await import("../config.js");
        widgets = (await loadConfig())?.appearance?.customWidgets || [];
      } catch {
        widgets = [];
      }
    }

    const rssIdsKey = widgets.filter(w => w?.type === "rss-feed" && w.id).map(w => w.id).sort().join(",");
    if (rssIdsKey !== lastPrunedRssIdsKey) {
      await pruneRssStorageForWidgets(widgets);
      lastPrunedRssIdsKey = rssIdsKey;
    }

    const rssWidgets = widgets.filter(w => w?.type === "rss-feed" && !w.disabled && w.space !== "disabled" && isValidRssFeedUrl(w.feedUrl));
    if (rssWidgets.length === 0) return;

    const now = Date.now();
    const staleWidgets = rssWidgets.filter(w => {
      const cache = rssCacheByWidget[w.id];
      const refreshMs = normalizeRssRefreshMinutes(w.refreshMinutes) * 60 * 1000;
      return force || !cache?.fetchedAt || cache?.error === "Permission required" || (now - cache.fetchedAt) >= refreshMs;
    });

    let anyUpdated = false;
    const RSS_FETCH_CONCURRENCY = 4;
    let nextIdx = 0;
    await Promise.all(
      Array.from({ length: Math.min(RSS_FETCH_CONCURRENCY, staleWidgets.length) }, async () => {
        while (nextIdx < staleWidgets.length) {
          const w = staleWidgets[nextIdx++];
          const cache = rssCacheByWidget[w.id];
          const res = await fetchRssFeedWidget(w);
          rssCacheByWidget[w.id] = {
            fetchedAt: Date.now(),
            feedTitle: res.feedTitle || "",
            items: res.ok ? res.items : (cache?.items || []),
            error: res.ok ? null : res.error
          };
          anyUpdated = true;
        }
      })
    );

    if (anyUpdated) {
      await persistRssCache();
      for (const groupEntry of groupRssFeedWidgets(widgets)) {
        const el = document.querySelector(`.custom-rss-widget[data-widget-id="${CSS.escape(groupEntry.representative.id)}"]`);
        if (el) updateRssBarDom(el, groupEntry);
      }
    }
  });
}

export function startRssFeedPolling() {
  if (rssPollingIntervalId) return;
  rssPollingIntervalId = setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    void pollAllRssFeedWidgets();
  }, 60 * 1000);
  if (!rssVisibilityBound && typeof document !== "undefined") {
    rssVisibilityBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        void pollAllRssFeedWidgets();
      }
    });
  }
}
