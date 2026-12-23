import { t } from "../i18n.js";
import { createCustomWidgetIconElement } from "./shared.js";
import { openModal, closeModal as hideModalAndReset, isTopmostOpenModal } from "../modal-drag.js";
import { loadConfig, saveConfig } from "../config.js";
import { normalizeWidgetOrder } from "./shared.js";

export const COLLECTIONS_STORAGE_KEY = "myspeeddial-collections";
export const MAX_COLLECTIONS = 50;
export const MAX_TABS_PER_COLLECTION = 100;
export const MAX_COLLECTION_NAME_LENGTH = 100;
export const MAX_TAB_URL_LENGTH = 2048;
export const MAX_TAB_TITLE_LENGTH = 200;
export const RESTORE_CONFIRM_THRESHOLD = 15;

const collectionsWidgetElementCache = new Map();
let cachedCollectionsStore = { collections: [], deletedIds: {} };
let collectionsStoreLoaded = false;
let collectionsStoreLoadPromise = null;
let collectionsStorageListenerBound = false;
let collectionsWriteQueue = Promise.resolve();
let activeCollectionsWidgets = [];
let activeCollectionsModalWidgetId = null;

function makeId(prefix = "col") {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export function isAllowedCollectionUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_TAB_URL_LENGTH) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return true;
}

export function sanitizeCollectionTab(rawTab) {
  if (!rawTab || typeof rawTab !== "object") return null;
  const rawUrl = typeof rawTab.url === "string" ? rawTab.url.trim() : "";
  if (!isAllowedCollectionUrl(rawUrl)) return null;
  const parsed = new URL(rawUrl);
  const rawTitle = typeof rawTab.title === "string" ? rawTab.title.trim() : "";
  const title = (rawTitle || parsed.hostname || parsed.href).slice(0, MAX_TAB_TITLE_LENGTH);
  return {
    url: parsed.href,
    title,
    pinned: !!rawTab.pinned
  };
}

export function normalizeCollectionEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : makeId("col");
  const name = (typeof raw.name === "string" ? raw.name.trim() : "").slice(0, MAX_COLLECTION_NAME_LENGTH)
    || (t("collectionsDefaultName") || "Collection");
  const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0
    ? Number(raw.createdAt)
    : Date.now();
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0
    ? Number(raw.updatedAt)
    : createdAt;
  const seenUrls = new Set();
  const tabs = [];
  for (const rawTab of Array.isArray(raw.tabs) ? raw.tabs : []) {
    if (tabs.length >= MAX_TABS_PER_COLLECTION) break;
    const clean = sanitizeCollectionTab(rawTab);
    if (!clean || seenUrls.has(clean.url)) continue;
    seenUrls.add(clean.url);
    tabs.push(clean);
  }
  return { id, name, createdAt, updatedAt, tabs };
}

export function normalizeCollectionsStore(raw) {
  const rawCollections = Array.isArray(raw?.collections) ? raw.collections : [];
  const rawDeleted = raw?.deletedIds && typeof raw.deletedIds === "object" && !Array.isArray(raw.deletedIds)
    ? raw.deletedIds
    : {};
  const deletedIds = {};
  for (const [id, ts] of Object.entries(rawDeleted)) {
    const cleanId = typeof id === "string" ? id.trim() : "";
    const numTs = Number(ts);
    if (cleanId && Number.isFinite(numTs) && numTs > 0) {
      deletedIds[cleanId] = numTs;
    }
  }
  const seenIds = new Set();
  const collections = [];
  for (const item of rawCollections) {
    if (collections.length >= MAX_COLLECTIONS) break;
    const norm = normalizeCollectionEntry(item);
    if (!norm || seenIds.has(norm.id)) continue;
    if (deletedIds[norm.id] && deletedIds[norm.id] >= norm.updatedAt) continue;
    seenIds.add(norm.id);
    collections.push(norm);
  }
  return { collections, deletedIds };
}

export function captureTabsToCollectionData(tabs = [], { existingTabs = [], deduplicate = true } = {}) {
  const existingUrlSet = new Set(
    deduplicate
      ? (Array.isArray(existingTabs) ? existingTabs.map(tItem => tItem?.url).filter(Boolean) : [])
      : []
  );
  const captured = [];
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    if (existingTabs.length + captured.length >= MAX_TABS_PER_COLLECTION) break;
    const clean = sanitizeCollectionTab(tab);
    if (!clean) continue;
    if (deduplicate && existingUrlSet.has(clean.url)) continue;
    if (deduplicate) existingUrlSet.add(clean.url);
    captured.push(clean);
  }
  return captured;
}

export function mergeCollectionsStores(localRaw, remoteRaw) {
  const local = normalizeCollectionsStore(localRaw);
  const remote = normalizeCollectionsStore(remoteRaw);
  const deletedIds = { ...local.deletedIds };
  for (const [id, ts] of Object.entries(remote.deletedIds)) {
    deletedIds[id] = Math.max(deletedIds[id] || 0, ts);
  }

  const byId = new Map();
  for (const col of [...local.collections, ...remote.collections]) {
    const delTs = deletedIds[col.id] || 0;
    if (delTs >= col.updatedAt) continue;
    const prev = byId.get(col.id);
    if (!prev || col.updatedAt > prev.updatedAt) {
      byId.set(col.id, col);
    }
  }

  const collections = [...byId.values()]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, MAX_COLLECTIONS);
  return { collections, deletedIds };
}

export async function loadCollectionsStore() {
  const storageApi = typeof browser !== "undefined" ? browser?.storage : chrome?.storage;
  if (!collectionsStorageListenerBound && storageApi?.onChanged?.addListener) {
    collectionsStorageListenerBound = true;
    storageApi.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes?.[COLLECTIONS_STORAGE_KEY]) return;
      cachedCollectionsStore = normalizeCollectionsStore(changes[COLLECTIONS_STORAGE_KEY].newValue);
      collectionsStoreLoaded = true;
      refreshAllCollectionWidgetsUI();
    });
  }
  if (collectionsStoreLoaded) return cachedCollectionsStore;
  if (collectionsStoreLoadPromise) return collectionsStoreLoadPromise;
  collectionsStoreLoadPromise = (async () => {
    if (!storageApi?.local?.get) {
      collectionsStoreLoaded = true;
      return cachedCollectionsStore;
    }
    try {
      const res = await storageApi.local.get(COLLECTIONS_STORAGE_KEY);
      cachedCollectionsStore = normalizeCollectionsStore(res?.[COLLECTIONS_STORAGE_KEY]);
    } catch {
      cachedCollectionsStore = { collections: [], deletedIds: {} };
    }
    collectionsStoreLoaded = true;
    return cachedCollectionsStore;
  })();
  try {
    return await collectionsStoreLoadPromise;
  } finally {
    collectionsStoreLoadPromise = null;
  }
}

export async function saveCollectionsStore(nextStore) {
  const snapshot = normalizeCollectionsStore(nextStore);
  cachedCollectionsStore = snapshot;
  collectionsStoreLoaded = true;
  const storageApi = typeof browser !== "undefined" ? browser?.storage : chrome?.storage;
  if (!storageApi?.local?.set) return snapshot;
  collectionsWriteQueue = collectionsWriteQueue.then(async () => {
    try {
      await storageApi.local.set({ [COLLECTIONS_STORAGE_KEY]: snapshot });
    } catch (err) {
      console.warn("Failed to save collections store:", err);
    }
  });
  await collectionsWriteQueue;
  refreshAllCollectionWidgetsUI();
  return snapshot;
}

export async function hasTabsPermission() {
  const extApi = typeof browser !== "undefined" ? browser : chrome;
  try {
    if (!extApi?.permissions?.contains) return false;
    return !!(await extApi.permissions.contains({ permissions: ["tabs"] }));
  } catch {
    return false;
  }
}

export async function requestTabsPermission() {
  const extApi = typeof browser !== "undefined" ? browser : chrome;
  try {
    if (await hasTabsPermission()) return true;
    if (!extApi?.permissions?.request) return false;
    return !!(await extApi.permissions.request({ permissions: ["tabs"] }));
  } catch {
    return false;
  }
}

export function ensureTabCollectionsActivatedInConfig(config) {
  if (!config || typeof config !== "object") return false;
  let changed = false;
  if (!config.advanced || typeof config.advanced !== "object") config.advanced = {};
  if (!config.advanced.experimentalTabCollections) {
    config.advanced.experimentalTabCollections = true;
    changed = true;
  }
  if (!config.appearance || typeof config.appearance !== "object") config.appearance = {};
  if (!config.appearance.tabCollectionsSpace || config.appearance.tabCollectionsSpace === "disabled") {
    config.appearance.tabCollectionsSpace = "center";
    changed = true;
  }
  const order = Array.isArray(config.appearance.widgetOrder) ? [...config.appearance.widgetOrder] : [];
  if (!order.includes("tabCollections")) {
    const searchIdx = order.indexOf("search");
    if (searchIdx !== -1) {
      order.splice(searchIdx + 1, 0, "tabCollections");
    } else {
      order.unshift("tabCollections");
    }
    config.appearance.widgetOrder = normalizeWidgetOrder(order, config.appearance.customWidgets || []);
    changed = true;
  }
  return changed;
}

export function syncSystemTabCollectionsWidget(btnEl) {
  if (!btnEl) return;
  if (!activeCollectionsWidgets.some(w => w === btnEl)) {
    activeCollectionsWidgets = [btnEl];
  }
  btnEl.onclick = () => void openCollectionsModal();
  const renderBtn = () => {
    const count = Array.isArray(cachedCollectionsStore?.collections) ? cachedCollectionsStore.collections.length : 0;
    btnEl.innerHTML = "";
    const iconSpan = document.createElement("span");
    iconSpan.className = "custom-collections-icon";
    iconSpan.textContent = "📚";
    const nameSpan = document.createElement("span");
    nameSpan.className = "custom-collections-name";
    nameSpan.textContent = t("collectionsDefaultName") || "Tab Collections";
    btnEl.append(iconSpan, nameSpan);
    if (count > 0) {
      const badgeSpan = document.createElement("span");
      badgeSpan.className = "custom-collections-badge";
      badgeSpan.textContent = String(count);
      btnEl.appendChild(badgeSpan);
      btnEl.title = `${t("collectionsDefaultName") || "Tab Collections"} (${count})`;
    } else {
      btnEl.title = t("collectionsDefaultName") || "Tab Collections";
    }
  };
  renderBtn();
  void loadCollectionsStore().then(() => renderBtn());
}

export async function ensureTabCollectionsActivated(config = null) {
  const cfg = config || await loadConfig();
  if (ensureTabCollectionsActivatedInConfig(cfg)) {
    await saveConfig(cfg);
    return true;
  }
  return false;
}

export async function closeCapturedTabIds(tabIds = []) {
  const extApi = typeof browser !== "undefined" ? browser : chrome;
  if (!extApi?.tabs?.remove || !Array.isArray(tabIds) || tabIds.length === 0) return 0;
  try {
    await extApi.tabs.remove(tabIds);
    return tabIds.length;
  } catch {
    return 0;
  }
}

export async function captureOpenTabs({ allWindows = false, existingTabs = [], closeCaptured = false } = {}) {
  const extApi = typeof browser !== "undefined" ? browser : chrome;
  const granted = await requestTabsPermission();
  if (!granted) return { ok: false, reason: "permissionDenied", tabs: [], tabIdsToClose: [], closedCount: 0 };

  const queryObj = allWindows ? {} : { currentWindow: true };
  let rawTabs = [];
  try {
    rawTabs = (await extApi?.tabs?.query?.(queryObj)) || [];
  } catch {
    return { ok: false, reason: "queryFailed", tabs: [], tabIdsToClose: [], closedCount: 0 };
  }

  const newtabPrefix = extApi?.runtime?.getURL ? extApi.runtime.getURL("newtab.html") : "";
  const eligibleRawTabs = rawTabs.filter(tab => {
    if (!tab?.url || !isAllowedCollectionUrl(tab.url)) return false;
    if (newtabPrefix && tab.url.startsWith(newtabPrefix)) return false;
    return true;
  });

  const captured = captureTabsToCollectionData(eligibleRawTabs, { existingTabs, deduplicate: true });

  let tabIdsToClose = [];
  if (closeCaptured && captured.length > 0) {
    let activeWinId = null;
    if (allWindows && extApi?.tabs?.query) {
      try {
        const activeTabs = await extApi.tabs.query({ active: true, lastFocusedWindow: true });
        activeWinId = activeTabs?.[0]?.windowId ?? null;
      } catch {
        activeWinId = null;
      }
    }
    const capturedUrls = new Set(captured.map(c => c.url));
    const currentWinTabs = allWindows && activeWinId !== null
      ? rawTabs.filter(tb => tb.windowId === activeWinId)
      : rawTabs;
    const candidateIds = currentWinTabs
      .filter(tb => typeof tb?.id === "number" && capturedUrls.has(tb.url) && !tb.pinned)
      .map(tb => tb.id);
    // Keep at least one tab open so closing captured tabs doesn't close the entire window
    if (candidateIds.length >= currentWinTabs.length && candidateIds.length > 0) {
      candidateIds.pop();
    }
    tabIdsToClose = candidateIds;
  }

  return { ok: true, tabs: captured, tabIdsToClose, closedCount: 0 };
}

export async function restoreCollectionTabs(collection, { newWindow = false, confirmFn = null } = {}) {
  const extApi = typeof browser !== "undefined" ? browser : chrome;
  const validTabs = (Array.isArray(collection?.tabs) ? collection.tabs : [])
    .map(sanitizeCollectionTab)
    .filter(Boolean);
  if (validTabs.length === 0) return { ok: false, openedCount: 0 };

  if (validTabs.length > RESTORE_CONFIRM_THRESHOLD) {
    const ask = typeof confirmFn === "function" ? confirmFn : (typeof confirm === "function" ? confirm : null);
    if (ask) {
      const msg = (t("collectionsConfirmBulkRestore") || "Open {count} tabs at once?").replace("{count}", String(validTabs.length));
      if (!ask(msg)) return { ok: false, cancelled: true, openedCount: 0 };
    }
  }

  let openedCount = 0;
  if (newWindow && extApi?.windows?.create) {
    try {
      const win = await extApi.windows.create({ url: validTabs[0].url, focused: true });
      openedCount = 1;
      if (validTabs[0].pinned && win?.tabs?.[0]?.id && extApi.tabs?.update) {
        try {
          await extApi.tabs.update(win.tabs[0].id, { pinned: true });
        } catch {
          // Ignore pinned failure
        }
      }
      for (let i = 1; i < validTabs.length; i++) {
        const tb = validTabs[i];
        await extApi.tabs?.create?.({
          windowId: win?.id,
          url: tb.url,
          active: false,
          pinned: !!tb.pinned
        });
        openedCount++;
      }
      return { ok: true, openedCount };
    } catch {
      if (openedCount > 0) return { ok: true, openedCount };
    }
  }

  if (extApi?.tabs?.create) {
    for (const tb of validTabs) {
      try {
        await extApi.tabs.create({ url: tb.url, active: false, pinned: !!tb.pinned });
        openedCount++;
      } catch {
        // Ignore individual tab open failures
      }
    }
  } else if (typeof window !== "undefined") {
    for (const tb of validTabs) {
      window.open(tb.url, "_blank", "noopener");
      openedCount++;
    }
  }

  return { ok: openedCount > 0, openedCount };
}

function updateCollectionPillContent(el, widget, store) {
  const count = Array.isArray(store?.collections) ? store.collections.length : 0;
  el.innerHTML = "";
  const iconEl = createCustomWidgetIconElement(widget, "custom-collections-icon", "custom-collections-icon", "📚");
  iconEl.className = "custom-collections-icon";
  const nameEl = document.createElement("span");
  nameEl.className = "custom-collections-name";
  nameEl.textContent = widget.name || t("collectionsDefaultName") || "Collections";
  el.append(iconEl, nameEl);
  if (count > 0) {
    const countBadge = document.createElement("span");
    countBadge.className = "custom-collections-badge";
    countBadge.textContent = String(count);
    el.appendChild(countBadge);
    el.title = `${widget.name || "Collections"} (${count})`;
  } else {
    el.title = widget.name || t("collectionsDefaultName") || "Collections";
  }
}

function refreshAllCollectionWidgetsUI() {
  for (const w of activeCollectionsWidgets) {
    if (w instanceof HTMLElement) {
      const count = Array.isArray(cachedCollectionsStore?.collections) ? cachedCollectionsStore.collections.length : 0;
      let badge = w.querySelector(".custom-collections-badge");
      if (count > 0) {
        if (!badge) {
          badge = document.createElement("span");
          badge.className = "custom-collections-badge";
          w.appendChild(badge);
        }
        badge.textContent = String(count);
        w.title = `${t("collectionsDefaultName") || "Tab Collections"} (${count})`;
      } else {
        badge?.remove();
        w.title = t("collectionsDefaultName") || "Tab Collections";
      }
      continue;
    }
    const el = collectionsWidgetElementCache.get(w.id);
    if (el) updateCollectionPillContent(el, w, cachedCollectionsStore);
  }
}

export function syncCustomCollectionsWidgetElements(widgets = []) {
  const enabled = (Array.isArray(widgets) ? widgets : []).filter(w => w && w.id && !w.disabled && w.type === "collections");
  activeCollectionsWidgets = enabled;
  const activeIds = new Set(enabled.map(w => w.id));
  for (const cachedId of collectionsWidgetElementCache.keys()) {
    if (!activeIds.has(cachedId)) {
      collectionsWidgetElementCache.delete(cachedId);
    }
  }

  void loadCollectionsStore().then(() => refreshAllCollectionWidgetsUI());

  const out = {};
  for (const widget of enabled) {
    let el = collectionsWidgetElementCache.get(widget.id);
    if (!el) {
      el = document.createElement("button");
      el.type = "button";
      el.className = "custom-collections-widget";
      el.dataset.widgetId = widget.id;
      collectionsWidgetElementCache.set(widget.id, el);
    }
    el.onclick = () => void openCollectionsModal(widget);
    updateCollectionPillContent(el, widget, cachedCollectionsStore);
    out[widget.id] = el;
  }
  return out;
}

function ensureCollectionsModalDom() {
  if (typeof document === "undefined") return null;
  let modal = document.getElementById("collections-widget-modal");
  if (modal) return modal;

  modal = document.createElement("div");
  modal.id = "collections-widget-modal";
  modal.className = "modal hidden";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.innerHTML = `
    <div class="modal-content collections-modal-content">
      <div class="collections-modal-header">
        <h2 id="collections-modal-title" class="collections-modal-title">📚 Collections</h2>
        <button type="button" id="collections-modal-close-btn" class="icon-btn" aria-label="Close">✕</button>
      </div>
      <div class="collections-capture-bar">
        <input type="text" id="collections-new-name-input" class="sync-compact-input" maxlength="100" placeholder="New collection name...">
        <label class="checkbox-row collections-capture-opt">
          <input type="checkbox" id="collections-all-windows-cb">
          <span id="collections-all-windows-lbl">All windows</span>
        </label>
        <label class="checkbox-row collections-capture-opt">
          <input type="checkbox" id="collections-close-tabs-cb">
          <span id="collections-close-tabs-lbl">Close tabs</span>
        </label>
        <button type="button" id="collections-save-new-btn" class="icon-btn primary">+ Save Open Tabs</button>
      </div>
      <div id="collections-modal-status" class="collections-modal-status hidden"></div>
      <div id="collections-modal-list" class="collections-modal-list"></div>
    </div>
  `;
  document.body.appendChild(modal);

  modal.querySelector("#collections-modal-close-btn")?.addEventListener("click", () => {
    hideModalAndReset(modal);
    activeCollectionsModalWidgetId = null;
  });
  modal.addEventListener("click", (e) => {
    if (e.target === modal) {
      hideModalAndReset(modal);
      activeCollectionsModalWidgetId = null;
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isTopmostOpenModal(modal)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      hideModalAndReset(modal);
      activeCollectionsModalWidgetId = null;
    }
  });
  return modal;
}

export async function openCollectionsModal(widget) {
  if (typeof document === "undefined") return;
  const cfg = await loadConfig();
  if (!cfg?.advanced?.experimentalTabCollections) return;

  activeCollectionsModalWidgetId = widget?.id || null;
  const modal = ensureCollectionsModalDom();
  if (!modal) return;

  const titleEl = modal.querySelector("#collections-modal-title");
  if (titleEl) {
    titleEl.textContent = `${widget?.icon || "📚"} ${widget?.name || (t("collectionsDefaultName") || "Tab Collections")}`;
  }
  const nameInput = modal.querySelector("#collections-new-name-input");
  const allWindowsCb = modal.querySelector("#collections-all-windows-cb");
  const closeTabsCb = modal.querySelector("#collections-close-tabs-cb");
  const saveNewBtn = modal.querySelector("#collections-save-new-btn");
  const statusEl = modal.querySelector("#collections-modal-status");
  const listEl = modal.querySelector("#collections-modal-list");

  if (nameInput) nameInput.placeholder = t("collectionsNewNamePlaceholder") || "New collection name...";
  const allWinLbl = modal.querySelector("#collections-all-windows-lbl");
  if (allWinLbl) allWinLbl.textContent = t("collectionsAllWindows") || "All windows";
  const closeLbl = modal.querySelector("#collections-close-tabs-lbl");
  if (closeLbl) closeLbl.textContent = t("collectionsCloseTabs") || "Close saved tabs";
  if (saveNewBtn) saveNewBtn.textContent = t("collectionsSaveOpenTabsBtn") || "+ Save Open Tabs";

  const showStatus = (msg, isError = false) => {
    if (!statusEl) return;
    if (!msg) {
      statusEl.className = "collections-modal-status hidden";
      statusEl.textContent = "";
      return;
    }
    statusEl.textContent = msg;
    statusEl.className = `collections-modal-status${isError ? " is-error" : " is-success"}`;
  };

  const renderCollectionsList = async () => {
    const store = await loadCollectionsStore();
    if (!listEl) return;
    listEl.innerHTML = "";
    if (!store.collections.length) {
      const empty = document.createElement("div");
      empty.className = "collections-empty-hint";
      empty.textContent = t("collectionsEmptyHint") || "No saved collections yet. Click '+ Save Open Tabs' to capture your current tabs.";
      listEl.appendChild(empty);
      return;
    }

    for (const col of store.collections) {
      const card = document.createElement("div");
      card.className = "collection-card";

      const cardHead = document.createElement("div");
      cardHead.className = "collection-card-header";

      const info = document.createElement("div");
      info.className = "collection-card-info";
      const nameSpan = document.createElement("strong");
      nameSpan.textContent = col.name;
      const metaSpan = document.createElement("span");
      metaSpan.className = "collection-card-meta";
      metaSpan.textContent = `${col.tabs.length} ${t("collectionsTabsLabel") || "tabs"}`;
      info.append(nameSpan, metaSpan);

      const actions = document.createElement("div");
      actions.className = "collection-card-actions";

      const openHereBtn = document.createElement("button");
      openHereBtn.type = "button";
      openHereBtn.className = "icon-btn";
      openHereBtn.textContent = t("collectionsRestoreBtn") || "Open";
      openHereBtn.title = t("collectionsRestoreHereTitle") || "Open all tabs in current window";
      openHereBtn.addEventListener("click", async () => {
        await restoreCollectionTabs(col, { newWindow: false });
      });

      const openWinBtn = document.createElement("button");
      openWinBtn.type = "button";
      openWinBtn.className = "icon-btn";
      openWinBtn.textContent = "🗖";
      openWinBtn.title = t("collectionsRestoreNewWindowTitle") || "Open in new window";
      openWinBtn.addEventListener("click", async () => {
        await restoreCollectionTabs(col, { newWindow: true });
      });

      const appendBtn = document.createElement("button");
      appendBtn.type = "button";
      appendBtn.className = "icon-btn";
      appendBtn.textContent = "+";
      appendBtn.title = t("collectionsAppendTabsTitle") || "Append open tabs to this collection";
      appendBtn.addEventListener("click", async () => {
        const res = await captureOpenTabs({
          allWindows: !!allWindowsCb?.checked,
          existingTabs: col.tabs,
          closeCaptured: !!closeTabsCb?.checked
        });
        if (!res.ok) {
          showStatus(t("collectionsTabsPermissionMissing") || "Tabs permission is required to capture open tabs.", true);
          return;
        }
        if (res.tabs.length === 0) {
          showStatus(t("collectionsNoNewTabs") || "No new http/https tabs to add.", false);
          return;
        }
        const freshStore = await loadCollectionsStore();
        const nextCols = freshStore.collections.map(c =>
          c.id === col.id ? { ...c, tabs: [...c.tabs, ...res.tabs].slice(0, MAX_TABS_PER_COLLECTION), updatedAt: Date.now() } : c
        );
        await saveCollectionsStore({ ...freshStore, collections: nextCols });
        await closeCapturedTabIds(res.tabIdsToClose);
        showStatus(`✅ +${res.tabs.length}`, false);
        await renderCollectionsList();
      });

      const renameBtn = document.createElement("button");
      renameBtn.type = "button";
      renameBtn.className = "icon-btn";
      renameBtn.textContent = "✏️";
      renameBtn.title = t("rename") || "Rename";
      renameBtn.addEventListener("click", async () => {
        const nextName = prompt(t("collectionsRenamePrompt") || "Collection name:", col.name);
        if (nextName === null) return;
        const clean = nextName.trim().slice(0, MAX_COLLECTION_NAME_LENGTH);
        if (!clean) return;
        const freshStore = await loadCollectionsStore();
        const nextCols = freshStore.collections.map(c =>
          c.id === col.id ? { ...c, name: clean, updatedAt: Date.now() } : c
        );
        await saveCollectionsStore({ ...freshStore, collections: nextCols });
        await renderCollectionsList();
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "icon-btn danger";
      delBtn.textContent = "🗑";
      delBtn.title = t("delete") || "Delete";
      delBtn.addEventListener("click", async () => {
        const freshStore = await loadCollectionsStore();
        const nextCols = freshStore.collections.filter(c => c.id !== col.id);
        const nextDeleted = { ...(freshStore.deletedIds || {}), [col.id]: Date.now() };
        await saveCollectionsStore({ collections: nextCols, deletedIds: nextDeleted });
        await renderCollectionsList();
      });

      actions.append(openHereBtn, openWinBtn, appendBtn, renameBtn, delBtn);
      cardHead.append(info, actions);
      card.appendChild(cardHead);

      const tabList = document.createElement("div");
      tabList.className = "collection-tabs-list";
      for (const tab of col.tabs) {
        const row = document.createElement("div");
        row.className = "collection-tab-row";
        const link = document.createElement("a");
        link.className = "collection-tab-link";
        link.href = tab.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = `${tab.pinned ? "📌 " : ""}${tab.title || tab.url}`;
        link.title = tab.url;

        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "collection-tab-remove-btn";
        rmBtn.textContent = "✕";
        rmBtn.addEventListener("click", async () => {
          const freshStore = await loadCollectionsStore();
          const nextCols = freshStore.collections.map(c =>
            c.id === col.id
              ? { ...c, tabs: c.tabs.filter(tb => tb.url !== tab.url), updatedAt: Date.now() }
              : c
          );
          await saveCollectionsStore({ ...freshStore, collections: nextCols });
          await renderCollectionsList();
        });
        row.append(link, rmBtn);
        tabList.appendChild(row);
      }
      card.appendChild(tabList);
      listEl.appendChild(card);
    }
  };

  if (saveNewBtn) {
    saveNewBtn.onclick = async () => {
      const store = await loadCollectionsStore();
      if (store.collections.length >= MAX_COLLECTIONS) {
        showStatus(t("collectionsMaxReached") || "Maximum number of collections reached (50).", true);
        return;
      }
      const res = await captureOpenTabs({
        allWindows: !!allWindowsCb?.checked,
        existingTabs: [],
        closeCaptured: !!closeTabsCb?.checked
      });
      if (!res.ok) {
        showStatus(t("collectionsTabsPermissionMissing") || "Tabs permission is required to capture open tabs.", true);
        return;
      }
      if (res.tabs.length === 0) {
        showStatus(t("collectionsNoEligibleTabs") || "No eligible http/https tabs found to save.", true);
        return;
      }
      const now = Date.now();
      const rawName = (nameInput?.value || "").trim();
      const colName = (rawName || new Date(now).toLocaleString()).slice(0, MAX_COLLECTION_NAME_LENGTH);
      const newCol = {
        id: makeId("col"),
        name: colName,
        createdAt: now,
        updatedAt: now,
        tabs: res.tabs
      };
      if (nameInput) nameInput.value = "";
      await saveCollectionsStore({
        ...store,
        collections: [newCol, ...store.collections].slice(0, MAX_COLLECTIONS)
      });
      await closeCapturedTabIds(res.tabIdsToClose);
      await ensureTabCollectionsActivated(cfg);
      showStatus(`✅ ${colName} (${res.tabs.length})`, false);
      await renderCollectionsList();
    };
  }

  showStatus("");
  await renderCollectionsList();
  openModal(modal);
}
