export function ensureNoTrailingSlash(url) {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

export function normalizeWebdavUrl(url) {
  if (typeof url !== 'string') {
    return url;
  }

  if (url.startsWith('davs://')) {
    return 'https://' + url.slice(7);
  }

  if (url.startsWith('dav://')) {
    return 'http://' + url.slice(6);
  }

  return url;
}

export function resolveWebdavFolderBaseUrl(serverUrl, folderPath = "") {
  const base = ensureNoTrailingSlash(normalizeWebdavUrl((serverUrl || "").trim()));
  if (!base) return "";
  const cleanPath = String(folderPath || "").trim().replace(/^\/+|\/+$/g, "");
  return cleanPath ? `${base}/${cleanPath}` : base;
}

export const DANGEROUS_TOMBSTONE_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "hasOwnProperty", "valueOf"]);

export function toPositiveFiniteTimestamp(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

export function persistPendingPurgedIdsInConfig(config, purgedIds = []) {
  if (!config?.sync) return false;
  const existing = Array.isArray(config.sync.pendingPurgedIds) ? config.sync.pendingPurgedIds : [];
  const incoming = Array.isArray(purgedIds) ? purgedIds.filter(id => typeof id === "string" && id && !DANGEROUS_TOMBSTONE_KEYS.has(id)) : [];
  if (incoming.length === 0) return false;

  const existingSet = new Set(existing);
  let added = false;
  for (const id of incoming) {
    if (!existingSet.has(id)) {
      existingSet.add(id);
      added = true;
    }
  }
  if (!added) return false;

  config.sync.pendingPurgedIds = Array.from(existingSet);
  return true;
}

const SYNC_LOCK_NAME = "simple-dial-sync";
let inTabSyncQueue = Promise.resolve();
let inTabSyncActive = false;

/**
 * Serializes sync operations within the tab and across extension tabs via Web Locks.
 */
export async function withSyncLock(task, { ifAvailable = false } = {}) {
  if (ifAvailable && inTabSyncActive) {
    return { skipped: true };
  }

  const runInTab = () => {
    const execute = async () => {
      inTabSyncActive = true;
      try {
        return await task();
      } finally {
        inTabSyncActive = false;
      }
    };
    const next = inTabSyncQueue.then(execute, execute);
    inTabSyncQueue = next.catch(() => {});
    return next;
  };

  const locks = typeof navigator !== "undefined" ? navigator.locks : null;
  if (locks && typeof locks.request === "function") {
    return locks.request(
      SYNC_LOCK_NAME,
      ifAvailable ? { mode: "exclusive", ifAvailable: true } : { mode: "exclusive" },
      async lock => {
        if (!lock) {
          return { skipped: true };
        }
        return await runInTab();
      }
    );
  }

  return await runInTab();
}

export function stableSerialize(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableSerialize).join(",")}]`;
  }
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableSerialize(value[key])}`).join(",")}}`;

}

export function jsonValuesEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  const aIsArray = Array.isArray(a);
  if (aIsArray !== Array.isArray(b)) return false;

  if (aIsArray) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonValuesEqual(a[i] === undefined ? null : a[i], b[i] === undefined ? null : b[i])) {
        return false;
      }
    }
    return true;
  }

  let aDefinedCount = 0;
  for (const key of Object.keys(a)) {
    const val = a[key];
    if (val === undefined) continue;
    aDefinedCount++;
    if (!Object.prototype.hasOwnProperty.call(b, key) || b[key] === undefined || !jsonValuesEqual(val, b[key])) {
      return false;
    }
  }

  let bDefinedCount = 0;
  for (const key of Object.keys(b)) {
    if (b[key] !== undefined) bDefinedCount++;
  }
  return aDefinedCount === bDefinedCount;
}

let activeSyncLoopResetter = null;

export function registerSyncLoopResetter(fn) {
  activeSyncLoopResetter = fn;
}

export function resetSyncLoopTimer() {
  if (typeof activeSyncLoopResetter === "function") {
    activeSyncLoopResetter();
  }
}

export function emitSyncStatusChanged() {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent("speeddial:sync-status-changed"));
  }
}

let lastSyncErrorReason = null;

export function getLastSyncErrorReason() {
  return lastSyncErrorReason;
}

export function setLastSyncErrorReason(reason) {
  lastSyncErrorReason = reason;
}

export function clearLastSyncErrorReason() {
  lastSyncErrorReason = null;
}
