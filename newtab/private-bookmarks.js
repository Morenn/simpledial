import { getStorageValue } from "./storage-cache.js";

export const PRIVATE_BOOKMARKS_KEY = "myspeeddial-private-bookmarks";

let privateIdsSet = new Set();
let privateTimestamps = {};
let privateLoaded = false;
let privateLoadPromise = null;
let privateVersion = 0;

function getStorageArea() {
  return globalThis.browser?.storage?.local || globalThis.chrome?.storage?.local || null;
}

function normalizePrivateMap(raw) {
  const next = {};
  if (!raw || typeof raw !== "object") return next;
  // Support either { items: { [id]: ts } } (sync envelope) or plain { [id]: ts|true }
  const source = raw.items && typeof raw.items === "object" && !Array.isArray(raw.items)
    ? raw.items
    : raw;
  for (const [id, val] of Object.entries(source)) {
    if (!id || id === "__proto__" || id === "constructor" || id === "prototype") continue;
    if (!val) continue;
    const ts = typeof val === "number" && Number.isFinite(val) && val > 0 ? val : Date.now();
    next[id] = ts;
  }
  return next;
}

function applyInMemory(map) {
  privateVersion += 1;
  privateTimestamps = map;
  privateIdsSet = new Set(Object.keys(map));
  privateLoaded = true;
}

async function persistPrivateMap() {
  const storage = getStorageArea();
  if (!storage) return;
  await storage.set({ [PRIVATE_BOOKMARKS_KEY]: { ...privateTimestamps } });
}

export async function loadPrivateBookmarks({ force = false } = {}) {
  if (privateLoaded && !force) return privateIdsSet;
  if (privateLoadPromise && !force) return privateLoadPromise;
  const startVersion = privateVersion;
  privateLoadPromise = (async () => {
    try {
      let rawPrivate;
      if (typeof chrome !== "undefined" && chrome?.storage?.local?.get) {
        rawPrivate = await getStorageValue(PRIVATE_BOOKMARKS_KEY);
      } else {
        const storage = getStorageArea();
        const stored = storage ? await storage.get(PRIVATE_BOOKMARKS_KEY) : {};
        rawPrivate = stored?.[PRIVATE_BOOKMARKS_KEY];
      }
      if (privateVersion === startVersion) {
        applyInMemory(normalizePrivateMap(rawPrivate));
      }
    } catch {
      if (privateVersion === startVersion) {
        applyInMemory({});
      }
    } finally {
      privateLoadPromise = null;
    }
    return privateIdsSet;
  })();
  return privateLoadPromise;
}

export function isItemPrivate(id) {
  return Boolean(id) && privateIdsSet.has(id);
}

export function hasAnyPrivateItems() {
  return privateIdsSet.size > 0;
}

export function getPrivateItemsCount() {
  return privateIdsSet.size;
}

export function getPrivateBookmarksPayload() {
  return {
    items: { ...privateTimestamps }
  };
}

export async function applyRemotePrivateBookmarks(remoteData) {
  const normalized = normalizePrivateMap(remoteData);
  applyInMemory(normalized);
  await persistPrivateMap();
  return privateIdsSet;
}

export async function toggleItemPrivate(id) {
  if (!id || id === "__proto__" || id === "constructor" || id === "prototype") return false;
  await loadPrivateBookmarks();
  const next = { ...privateTimestamps };
  let isNowPrivate = false;
  if (Object.prototype.hasOwnProperty.call(next, id)) {
    delete next[id];
  } else {
    next[id] = Date.now();
    isNowPrivate = true;
  }
  applyInMemory(next);
  await persistPrivateMap();
  return isNowPrivate;
}

export async function pruneOrphanedPrivateBookmarks(groups = []) {
  await loadPrivateBookmarks();
  if (privateIdsSet.size === 0) return false;
  if (!Array.isArray(groups) || groups.length === 0) return false;
  const liveIds = new Set();
  const collectItems = (list) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || item.deleted) continue;
      if (item.id) liveIds.add(item.id);
      if (Array.isArray(item.children)) {
        collectItems(item.children);
      }
      if (Array.isArray(item.items)) {
        collectItems(item.items);
      }
    }
  };
  for (const group of groups) {
    if (!group || group.deleted) continue;
    if (group.id) liveIds.add(group.id);
    collectItems(group.items);
    collectItems(group.bookmarks);
    if (Array.isArray(group.sections)) {
      for (const sec of group.sections) {
        if (sec && !sec.deleted) {
          collectItems(sec.items);
          collectItems(sec.bookmarks);
        }
      }
    }
  }
  let changed = false;
  const next = {};
  for (const [id, ts] of Object.entries(privateTimestamps)) {
    if (liveIds.has(id)) {
      next[id] = ts;
    } else {
      changed = true;
    }
  }
  if (!changed) return false;
  applyInMemory(next);
  await persistPrivateMap();
  return true;
}

export function applyPrivateBookmarksFromStorageChange(newValue) {
  applyInMemory(normalizePrivateMap(newValue));
}
