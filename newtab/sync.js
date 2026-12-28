import { state, saveState, isStackItem } from "./state.js";
import { hasHostPermission } from "./permissions.js";
import { loadConfig, saveConfig, shouldSync, updateLastSyncTime, logDebug, DEFAULT_SYNC_INTERVAL, parseJsonSafely } from "./config.js";
import {
  resolveWebdavFolderBaseUrl,
  DANGEROUS_TOMBSTONE_KEYS,
  toPositiveFiniteTimestamp,
  withSyncLock,
  stableSerialize,
  jsonValuesEqual,
  registerSyncLoopResetter,
  getLastSyncErrorReason,
  setLastSyncErrorReason,
  clearLastSyncErrorReason
} from "./sync-state.js";
import {
  getSyncFetchUrl,
  resetLogonCount,
  maybeOpenAuthRedirectTab,
  getAuthRedirectInfo,
  fetchWithTimeout,
  delay,
  extractRemoteMarkerFromHeaders,
  applyRemoteMarkerToConfig,
  resetRemoteMarkerStateIfUrlChanged,
  logRemoteMarkerCapabilityChange,
  getRemoteChangeMarker,
  xhrPutWithBasicAuth,
  CLOUD_STORAGE_KEY,
  saveSyncConfig,
  buildSyncConfigFromConfig,
  loadSyncConfig,
  safeBasicAuthHeader,
  applyWebdavCompatibilityHeaders,
  normalizeWebdavEtagForIfMatch,
  isValidHttpSyncUrl,
  resolveSyncCredentials
} from "./sync-http.js";

export {
  withSyncLock,
  getLastSyncErrorReason,
  clearLastSyncErrorReason,
  resolveWebdavFolderBaseUrl,
  resetLogonCount,
  saveSyncConfig,
  loadSyncConfig
};

const syncDebugLog = (...args) => logDebug("sync", ...args);
const webdavDebugLog = (...args) => logDebug("webdav", ...args);

async function initializeRemote(url, headers = {}) {
  const defaultData = { groups: [] };

  try {
    const res = await fetchWithTimeout(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(defaultData)
    });

    if (!res.ok) {
      console.warn(`initializeRemote failed: ${res.status} ${res.statusText} for ${url}`);
    }
  } catch (e) {
    console.log("initializeRemote failed", e);
  }

  return defaultData;
}

async function initializeRemoteDetailed(url, headers = {}) {
  const defaultData = { groups: [], dbuid: generateDbUid() };

  let remoteEtag = '';
  try {
    const res = await fetchWithTimeout(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(defaultData)
    });

    if (!res.ok) {
      console.warn(`initializeRemote failed: ${res.status} ${res.statusText} for ${url}`);
      if (res.status === 401 || res.status === 403) {
        return { ok: false, reason: 'auth', status: res.status };
      }
      return { ok: false, reason: 'http-error', status: res.status };
    }
    remoteEtag = res.headers?.get?.('etag') || res.headers?.get?.('ETag') || '';
  } catch (e) {
    console.log("initializeRemote failed", e);
    if (e.name === 'AbortError') {
      return { ok: false, reason: 'timeout' };
    }
    return { ok: false, reason: 'network-or-cors' };
  }

  return {
    ok: true,
    reason: 'initialized-remote',
    remoteEtag,
    data: { ...defaultData, tags: [], tombstones: {}, tombstonePrunedBefore: 0 }
  };
}

export async function syncReadDetailed(cfg = null, options = {}) {
  const allowInitialize = options?.allowInitialize !== false;
  const resolvedCfg = cfg || await loadSyncConfig();
  if (!resolvedCfg) {
    return { ok: false, reason: 'not-configured' };
  }

  if (resolvedCfg.type === 'browser') {
    try {
      const result = await chrome.storage.sync.get(CLOUD_STORAGE_KEY);
      const stored = result[CLOUD_STORAGE_KEY];
      return {
        ok: true,
        reason: 'ok',
        data: {
          groups: (stored && stored.groups) ? stored.groups : [],
          tags: Array.isArray(stored?.tags) ? stored.tags : [],
          dbuid: typeof stored?.dbuid === "string" ? stored.dbuid.trim() : "",
          tombstones: sanitizeTombstonesObject(stored?.tombstones),
          tombstonePrunedBefore: toPositiveFiniteTimestamp(stored?.tombstonePrunedBefore)
        }
      };
    } catch (e) {
      console.error('syncRead(browser) failed', e);
      return { ok: false, reason: 'browser-sync-error' };
    }
  }

  const url = resolvedCfg.url;
  const fetchUrl = getSyncFetchUrl(url, resolvedCfg.type, resolvedCfg);

  if (!isValidHttpSyncUrl(fetchUrl)) {
    return { ok: false, reason: 'invalid-url' };
  }

  const credentials = options?.credentials?.ok
    ? options.credentials
    : await resolveSyncCredentials(resolvedCfg, 'syncRead');
  if (!credentials.ok) {
    return credentials;
  }

  try {
    const headers = {};
    applyWebdavCompatibilityHeaders(headers, resolvedCfg);
    const credUser = credentials.username || '';
    const credPass = credentials.password || '';
    if (credPass) {
      headers['Authorization'] = safeBasicAuthHeader(credUser, credPass);
    }

    const res = await fetchWithTimeout(fetchUrl, {
      method: "GET",
      cache: resolvedCfg.type === 'webdav' ? "no-store" : "no-cache",
      headers
    });

    const redirectInfo = getAuthRedirectInfo(fetchUrl, res);
    if (redirectInfo) {
      await maybeOpenAuthRedirectTab(redirectInfo.redirectUrl);
      return { ok: false, ...redirectInfo };
    }

    if (res.status === 404) {
      if (!allowInitialize) {
        return { ok: false, reason: 'http-error', status: 404 };
      }
      console.warn("syncRead: 404 → initializing remote file");
      return await initializeRemoteDetailed(fetchUrl, headers);
    }

    if (!res.ok) {
      console.warn("syncRead: server returned", res.status);
      if (res.status === 401 || res.status === 403) {
        return { ok: false, reason: 'auth', status: res.status };
      }
      return { ok: false, reason: 'http-error', status: res.status };
    }

    const text = await res.text();
    const contentType = (res.headers.get('content-type') || '').toLowerCase();

    if (!text.trim()) {
      if (!allowInitialize) {
        return { ok: false, reason: 'empty-response', status: res.status };
      }
      console.warn("syncRead: empty file → initializing");
      return await initializeRemoteDetailed(fetchUrl, headers);
    }

    if (contentType.includes('text/html') || /^\s*</.test(text)) {
      console.warn("syncRead: received HTML instead of JSON", {
        status: res.status,
        contentType,
        redirected: res.redirected,
        responseUrl: res.url
      });
      return {
        ok: false,
        reason: 'unexpected-html-response',
        status: res.status,
        redirected: !!res.redirected
      };
    }

    let parsed;
    try {
      parsed = parseJsonSafely(text);
    } catch (e) {
      console.warn("syncRead: invalid JSON → aborting without overwriting remote", { status: res.status });
      return { ok: false, reason: 'invalid-json', status: res.status };
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.groups)) {
      console.warn("syncRead: invalid sync payload structure → aborting without overwriting remote", { status: res.status });
      return { ok: false, reason: 'invalid-json', status: res.status };
    }

    const remoteEtag = res.headers?.get?.('etag') || res.headers?.get?.('ETag') || '';
    if (resolvedCfg.type === 'webdav') {
      webdavDebugLog('bookmarks-db GET', {
        url: fetchUrl,
        status: res.status,
        etag: remoteEtag || null
      });
    }

    return {
      ok: true,
      reason: 'ok',
      remoteEtag,
      remoteMarker: extractRemoteMarkerFromHeaders(res.headers, resolvedCfg?.remoteChangeHeaderType || null),
      data: {
        groups: Array.isArray(parsed.groups) ? parsed.groups : [],
        tags: Array.isArray(parsed.tags) ? parsed.tags : [],
        dbuid: typeof parsed.dbuid === "string" ? parsed.dbuid.trim() : "",
        tombstones: sanitizeTombstonesObject(parsed.tombstones),
        tombstonePrunedBefore: toPositiveFiniteTimestamp(parsed.tombstonePrunedBefore)
      }
    };

  } catch (e) {
    console.log("fetch failed (syncRead)", e);
    if (e.message === 'auth-encoding-failed') {
      return { ok: false, reason: 'auth-encoding-failed' };
    }
    if (e.name === 'AbortError') {
      return { ok: false, reason: 'timeout' };
    }
    return { ok: false, reason: 'network-or-cors' };
  }
}

export async function syncWriteDetailed(cfg = null, sourceGroups = null, sourceTags = null, options = {}) {
  const skipBootstrapGuard = !!options?.skipBootstrapGuard;
  const resolvedCfg = cfg || await loadSyncConfig();
  if (!resolvedCfg) {
    return { ok: false, reason: 'not-configured' };
  }

  const tagsToWrite = Array.isArray(sourceTags)
    ? sourceTags
    : (Array.isArray(state.tags) ? state.tags : []);
  const tombstonesToWrite = sanitizeTombstonesObject(options?.tombstones);
  const hasTombstones = Object.keys(tombstonesToWrite).length > 0;
  const prunedBeforeToWrite = toPositiveFiniteTimestamp(options?.tombstonePrunedBefore);
  const dbuidToWrite = typeof options?.dbuid === "string" ? options.dbuid.trim() : "";

  if (resolvedCfg.type === 'browser') {
    try {
      const groupsToWrite = Array.isArray(sourceGroups) ? sourceGroups : state.groups;
      const syncPayload = { groups: groupsToWrite };
      if (tagsToWrite.length > 0) syncPayload.tags = tagsToWrite;
      if (dbuidToWrite) syncPayload.dbuid = dbuidToWrite;
      if (hasTombstones) syncPayload.tombstones = tombstonesToWrite;
      if (prunedBeforeToWrite > 0) syncPayload.tombstonePrunedBefore = prunedBeforeToWrite;
      await chrome.storage.sync.set({ [CLOUD_STORAGE_KEY]: syncPayload });
      const verified = await chrome.storage.sync.get(CLOUD_STORAGE_KEY);
      if (!jsonValuesEqual(verified[CLOUD_STORAGE_KEY]?.groups || [], groupsToWrite)) {
        console.warn('syncWrite(browser): stored data changed during write; keeping local changes for retry');
        return { ok: false, reason: 'browser-sync-conflict' };
      }
      return { ok: true, reason: 'ok' };
    } catch (e) {
      console.error('syncWrite(browser) failed', e);
      return { ok: false, reason: 'browser-sync-error' };
    }
  }

  const fetchUrl = getSyncFetchUrl(resolvedCfg.url, resolvedCfg.type, resolvedCfg);

  if (!isValidHttpSyncUrl(fetchUrl)) {
    return { ok: false, reason: 'invalid-url' };
  }

  const credentials = options?.credentials?.ok
    ? options.credentials
    : await resolveSyncCredentials(resolvedCfg, 'syncWrite');
  if (!credentials.ok) {
    return credentials;
  }

  const credUser = credentials.username || '';
  const credPass = credentials.password || '';
  const groupsToWrite = Array.isArray(sourceGroups) ? sourceGroups : state.groups;
  const writePayload = { groups: groupsToWrite };
  if (tagsToWrite.length > 0) writePayload.tags = tagsToWrite;
  if (dbuidToWrite) writePayload.dbuid = dbuidToWrite;
  if (hasTombstones) writePayload.tombstones = tombstonesToWrite;
  if (prunedBeforeToWrite > 0) writePayload.tombstonePrunedBefore = prunedBeforeToWrite;
  const writeBody = JSON.stringify(writePayload);
  const lockRetryDelays = [400, 900, 1500];

  try {
    if (!skipBootstrapGuard && resolvedCfg.lastSync === 0 && isBootstrapPlaceholderState(groupsToWrite)) {
      const remote = await syncReadDetailed(resolvedCfg);
      if (!remote.ok) {
        return remote;
      }
      if (hasMeaningfulGroups(remote.data.groups)) {
        console.warn("syncWrite: refusing to overwrite remote data with bootstrap local state");
        state.groups = mergeGroups(groupsToWrite, remote.data.groups, { preferCloudOnBootstrap: true });
        await saveState();
        return { ok: true, reason: 'protected-remote-data' };
      }
    }

    const headers = { "Content-Type": "application/json" };
    applyWebdavCompatibilityHeaders(headers, resolvedCfg);
    if (credPass) {
      headers['Authorization'] = safeBasicAuthHeader(credUser, credPass);
    }
    const normalizedIfMatch = (resolvedCfg.type === 'webdav' && !options?.skipIfMatch)
      ? normalizeWebdavEtagForIfMatch(options?.expectedRemoteEtag)
      : '';
    if (normalizedIfMatch) {
      headers['If-Match'] = normalizedIfMatch;
    }

    let res = null;
    for (let attempt = 0; attempt <= lockRetryDelays.length; attempt++) {
      res = await fetchWithTimeout(fetchUrl, {
        method: "PUT",
        headers,
        body: writeBody
      });

      if (resolvedCfg.type === 'webdav') {
        webdavDebugLog('bookmarks-db PUT', {
          url: fetchUrl,
          status: res.status,
          ifMatch: normalizedIfMatch || null,
          etag: res.headers?.get?.('etag') || res.headers?.get?.('ETag') || null
        });
      }

      const redirectInfo = getAuthRedirectInfo(fetchUrl, res);
      if (redirectInfo) {
        await maybeOpenAuthRedirectTab(redirectInfo.redirectUrl);
        return { ok: false, ...redirectInfo };
      }

      if (res.ok) {
        return {
          ok: true,
          reason: 'ok',
          remoteMarker: extractRemoteMarkerFromHeaders(res.headers, resolvedCfg?.remoteChangeHeaderType || null)
        };
      }

      if (res.status === 412) {
        return { ok: false, reason: 'webdav-precondition-failed', status: 412 };
      }

      if (res.status === 423 && attempt < lockRetryDelays.length) {
        console.warn(`syncWrite: remote file locked (423), retrying in ${lockRetryDelays[attempt]}ms`);
        await delay(lockRetryDelays[attempt]);
        continue;
      }

      break;
    }

    if (!res.ok) {
      console.warn(`syncWrite failed: ${res.status} ${res.statusText} for ${fetchUrl}`);

      if (res.status === 423) {
        return { ok: false, reason: 'locked', status: res.status };
      }

      // Some WebDAV servers accept browser-native Basic auth challenge flow
      // but reject manually attached Authorization headers from fetch.
      if (resolvedCfg.type === 'webdav' && res.status === 401 && credUser && credPass) {
        try {
          const xhrRes = await xhrPutWithBasicAuth(
            fetchUrl,
            writeBody,
            credUser,
            credPass
          );

          if (xhrRes.ok) {
            console.warn('syncWrite: fetch auth failed, XHR basic-auth fallback succeeded');
            return { ok: true, reason: 'ok-xhr-fallback' };
          }

          if (xhrRes.status === 423) {
            return { ok: false, reason: 'locked', status: xhrRes.status };
          }

          console.warn(`syncWrite XHR fallback failed: ${xhrRes.status} ${xhrRes.statusText} for ${fetchUrl}`);
        } catch (xhrError) {
          console.warn('syncWrite XHR fallback errored', xhrError);
        }
      }

      if (res.status === 401 || res.status === 403) {
        return { ok: false, reason: 'auth', status: res.status };
      }
      return { ok: false, reason: 'http-error', status: res.status };
    }
  } catch (e) {
    console.log("fetch failed (syncWrite)", e);
    if (e.message === 'auth-encoding-failed') {
      return { ok: false, reason: 'auth-encoding-failed' };
    }
    if (e.name === 'AbortError') {
      return { ok: false, reason: 'timeout' };
    }
    return { ok: false, reason: 'network-or-cors' };
  }

  return { ok: true, reason: 'ok' };
}

// ─────────────────────────────────────────────────────────────
//  READ
// ─────────────────────────────────────────────────────────────

export async function syncRead() {
  const result = await syncReadDetailed();
  return result.ok ? result.data : null;
}

// ─────────────────────────────────────────────────────────────
//  WRITE
// ─────────────────────────────────────────────────────────────


const TOMBSTONE_STORAGE_KEY = "myspeeddial-sync-tombstones";
const MAX_TOMBSTONES_HTTP = 500;
const MAX_TOMBSTONES_BROWSER = 100;
const CLOCK_SKEW_BUFFER_MS = 60 * 60 * 1000;
const FATAL_SYNC_PAUSE_THRESHOLD = 3;
const FATAL_SYNC_REASONS = new Set([
  "auth",
  "credentials-decrypt-failed",
  "host-permission-required",
  "invalid-url",
  "auth-redirect",
  "unexpected-html-response"
]);
const TRANSIENT_BACKOFF_STEPS_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];

function getTombstoneRetentionDays(config) {
  const baseDays = Math.max(1, Number(config?.housekeeper?.retentionDays) || 30);
  return Math.max(1, Math.round(baseDays * 1.5));
}

function getMaxTombstonesForSyncType(syncType) {
  return syncType === "browser" ? MAX_TOMBSTONES_BROWSER : MAX_TOMBSTONES_HTTP;
}

export function sanitizeTombstonesMap(raw) {
  const map = new Map();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
  const entries = raw instanceof Map ? raw.entries() : Object.entries(raw);
  for (const [id, ts] of entries) {
    if (typeof id !== "string" || !id || DANGEROUS_TOMBSTONE_KEYS.has(id)) continue;
    const num = Number(ts);
    if (Number.isFinite(num) && num > 0) {
      map.set(id, num);
    }
  }
  return map;
}

function sanitizeTombstonesObject(raw) {
  return Object.fromEntries(sanitizeTombstonesMap(raw));
}

export function generateDbUid() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `db_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

export async function loadLocalTombstoneState() {
  if (typeof chrome === "undefined" || !chrome?.storage?.local?.get) {
    return { dbuid: "", tombstones: new Map(), tombstonePrunedBefore: 0 };
  }
  try {
    const res = await chrome.storage.local.get(TOMBSTONE_STORAGE_KEY);
    const stored = res?.[TOMBSTONE_STORAGE_KEY];
    return {
      dbuid: typeof stored?.dbuid === "string" ? stored.dbuid.trim() : "",
      tombstones: sanitizeTombstonesMap(stored?.tombstones),
      tombstonePrunedBefore: Number(stored?.tombstonePrunedBefore) > 0 ? Number(stored.tombstonePrunedBefore) : 0
    };
  } catch {
    return { dbuid: "", tombstones: new Map(), tombstonePrunedBefore: 0 };
  }
}

export async function saveLocalTombstoneState({ dbuid = "", tombstones, tombstonePrunedBefore }) {
  if (typeof chrome === "undefined" || !chrome?.storage?.local?.set) return;
  const payload = {
    dbuid: typeof dbuid === "string" ? dbuid.trim() : "",
    tombstones: sanitizeTombstonesObject(tombstones),
    tombstonePrunedBefore: toPositiveFiniteTimestamp(tombstonePrunedBefore)
  };
  await chrome.storage.local.set({ [TOMBSTONE_STORAGE_KEY]: payload });
}

export async function clearLocalTombstoneState({ resetDbUid = false } = {}) {
  const existing = resetDbUid ? null : await loadLocalTombstoneState();
  await saveLocalTombstoneState({
    dbuid: resetDbUid ? generateDbUid() : (existing?.dbuid || ""),
    tombstones: new Map(),
    tombstonePrunedBefore: 0
  });
}

export async function getLocalDbUid() {
  const localState = await loadLocalTombstoneState();
  return localState.dbuid || "";
}

function mergeTombstoneMaps(localMap, remoteMap) {
  const merged = new Map();
  for (const [id, ts] of sanitizeTombstonesMap(localMap)) {
    merged.set(id, ts);
  }
  for (const [id, ts] of sanitizeTombstonesMap(remoteMap)) {
    const prev = merged.get(id) || 0;
    if (ts > prev) merged.set(id, ts);
  }
  return merged;
}

function pruneTombstoneMap(tombstonesMap, currentPrunedBefore, { retentionDays, maxEntries, now = Date.now() }) {
  const maxAllowedTs = now + CLOCK_SKEW_BUFFER_MS;
  const cutoffMs = now - Math.max(1, retentionDays) * 24 * 60 * 60 * 1000;
  let maxPrunedTs = 0;
  const kept = [];

  for (const [id, ts] of sanitizeTombstonesMap(tombstonesMap)) {
    // keep raw ts intact to avoid cross-client clock-skew ping-pong
    if (ts < cutoffMs) {
      if (ts <= maxAllowedTs && ts > maxPrunedTs) maxPrunedTs = ts;
    } else {
      kept.push([id, ts]);
    }
  }

  if (maxEntries > 0 && kept.length > maxEntries) {
    kept.sort((a, b) => a[1] - b[1]);
    const excess = kept.length - maxEntries;
    for (let i = 0; i < excess; i++) {
      if (kept[i][1] <= maxAllowedTs && kept[i][1] > maxPrunedTs) maxPrunedTs = kept[i][1];
    }
    kept.splice(0, excess);
  }

  return {
    tombstones: new Map(kept),
    tombstonePrunedBefore: Math.max(toPositiveFiniteTimestamp(currentPrunedBefore), maxPrunedTs)
  };
}

export function getRecordActivityTimestamp(rec) {
  if (!rec || typeof rec !== "object") return 0;
  return rec.deleted ? ((Number.isFinite(Number(rec.deletedAt)) && Number(rec.deletedAt) > 0 ? Number(rec.deletedAt) : 0) || (Number.isFinite(Number(rec.updatedAt)) && Number(rec.updatedAt) > 0 ? Number(rec.updatedAt) : 0)) : ((Number.isFinite(Number(rec.updatedAt)) && Number(rec.updatedAt) > 0 ? Number(rec.updatedAt) : 0) || (Number.isFinite(Number(rec.createdAt)) && Number(rec.createdAt) > 0 ? Number(rec.createdAt) : 0));
}

function applyTombstonesToData(groups = [], tags = [], tombstonesMap = new Map()) {
  if (!tombstonesMap || tombstonesMap.size === 0) {
    return {
      groups: Array.isArray(groups) ? groups : [],
      tags: Array.isArray(tags) ? tags : [],
      resurrectedIds: new Set()
    };
  }

  const resurrectedIds = new Set();
  const shouldKeepRecord = (rec) => {
    if (!rec?.id) return true;
    const purgedAt = tombstonesMap.get(rec.id);
    if (!purgedAt) return true;
    if (rec.deleted) return false;
    const recTs = getRecordActivityTimestamp(rec);
    if (recTs > purgedAt) {
      resurrectedIds.add(rec.id);
      return true;
    }
    return false;
  };

  const nextGroups = [];
  for (const group of (groups || [])) {
    if (!group || !shouldKeepRecord(group)) continue;
    const nextSections = Array.isArray(group.sections)
      ? group.sections.filter(sec => sec && shouldKeepRecord(sec))
      : undefined;

    const nextItems = [];
    for (const item of (group.items || [])) {
      if (!item || !shouldKeepRecord(item)) continue;
      if (isStackItem(item)) {
        const nextChildren = (item.children || []).filter(child => child && shouldKeepRecord(child));
        if (nextChildren.length === 0 && !item.deleted) continue;
        nextItems.push({ ...item, children: nextChildren });
      } else {
        nextItems.push(item);
      }
    }

    const nextGroup = { ...group, items: nextItems };
    if (nextSections !== undefined) nextGroup.sections = nextSections;
    nextGroups.push(nextGroup);
  }

  const nextTags = (tags || []).filter(tag => tag && shouldKeepRecord(tag));
  return { groups: nextGroups, tags: nextTags, resurrectedIds };
}


async function shouldTriggerStaleDeviceConflict(config, remotePrunedBefore, localGroups, localTags, cloudGroups, cloudTags) {
  if (!(config?.sync?.lastSync > 0) || !(remotePrunedBefore > 0)) {
    return { stale: false, ambiguousItems: [] };
  }
  if (config.sync.lastSync + CLOCK_SKEW_BUFFER_MS >= remotePrunedBefore) {
    return { stale: false, ambiguousItems: [] };
  }
  const { findAmbiguousLocalOnlyRecords } = await import("./sync-admin.js");
  const ambiguousItems = findAmbiguousLocalOnlyRecords(localGroups, localTags, cloudGroups, cloudTags, remotePrunedBefore);
  return { stale: ambiguousItems.length > 0, ambiguousItems };
}

async function migratePendingPurgedIdsToTombstones(config, extraPurgedIds = [], now = Date.now()) {
  const legacyPending = Array.isArray(config?.sync?.pendingPurgedIds) ? config.sync.pendingPurgedIds : [];
  const incoming = Array.isArray(extraPurgedIds) ? extraPurgedIds : [];
  const ids = [...legacyPending, ...incoming].filter(id => typeof id === "string" && id && !DANGEROUS_TOMBSTONE_KEYS.has(id));
  const localState = await loadLocalTombstoneState();
  let changed = false;
  for (const id of ids) {
    if (!localState.tombstones.has(id)) {
      localState.tombstones.set(id, now);
      changed = true;
    }
  }
  if (changed) {
    await saveLocalTombstoneState(localState);
  }
  if (legacyPending.length > 0 && config?.sync) {
    config.sync.pendingPurgedIds = [];
  }
  return localState;
}

export async function clearSyncPauseState(config = null) {
  const cfg = config || await loadConfig();
  if (!cfg?.sync) return cfg;
  const hadPause = !!(cfg.sync.pausedReason || cfg.sync.consecutiveErrors || cfg.sync.nextRetryAt);
  cfg.sync.pausedReason = null;
  cfg.sync.consecutiveErrors = 0;
  cfg.sync.nextRetryAt = 0;
  if (!config && hadPause) {
    await saveConfig(cfg);
  }
  return cfg;
}

async function recordSyncResultForPause(config, result) {
  if (!config?.sync) return;
  if (result?.ok) {
    const hadState = !!(config.sync.pausedReason || config.sync.consecutiveErrors || config.sync.nextRetryAt);
    config.sync.pausedReason = null;
    config.sync.consecutiveErrors = 0;
    config.sync.nextRetryAt = 0;
    if (hadState) {
      await saveConfig(config);
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent("speeddial:sync-status-changed"));
      }
    }
    return;
  }
  const reason = result?.reason || "sync-failed";
  if (reason === "not-configured" || reason === "sync-locked" || reason === "credentials-locked") {
    return;
  }
  config.sync.consecutiveErrors = (Number(config.sync.consecutiveErrors) || 0) + 1;
  if (reason === "stale-device-conflict" || reason === "dbuid-mismatch") {
    config.sync.pausedReason = reason;
    config.sync.nextRetryAt = 0;
  } else if (FATAL_SYNC_REASONS.has(reason)) {
    if (config.sync.consecutiveErrors >= FATAL_SYNC_PAUSE_THRESHOLD) {
      config.sync.pausedReason = reason;
    }
    config.sync.nextRetryAt = 0;
  } else {
    const stepIdx = Math.min(config.sync.consecutiveErrors - 1, TRANSIENT_BACKOFF_STEPS_MS.length - 1);
    config.sync.nextRetryAt = Date.now() + TRANSIENT_BACKOFF_STEPS_MS[stepIdx];
  }
  await saveConfig(config);
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent("speeddial:sync-status-changed"));
  }
}

export async function syncWriteUnlocked(sourceState = state, options = {}) {
  // do no sync if sync is disabled in config
  const config = await loadConfig();
  if (!config.sync.enabled) {
    return true; // sync disabled — nothing to do, not an error
  }

  const extraPurgedIds = Array.isArray(options?.purgedIds) ? options.purgedIds.filter(Boolean) : [];
  await migratePendingPurgedIdsToTombstones(config, extraPurgedIds);

  if ((!shouldSync(config) || config.sync.pausedReason) && !options?.force) {
    return true; // manual or paused mode — tombstones persisted locally, skip network sync until user triggers it
  }

  const groups = Array.isArray(sourceState?.groups) ? sourceState.groups : state.groups;
  const tags = Array.isArray(sourceState?.tags) ? sourceState.tags : (Array.isArray(state.tags) ? state.tags : []);
  const previousGroups = state.groups;
  const previousTags = state.tags;
  const forceSaveLocal = (groups !== previousGroups) || (tags !== previousTags);
  state.groups = groups;
  state.tags = tags;

  const writeSyncCfg = buildSyncConfigFromConfig(config);
  if (config.sync.type !== 'browser') {
    const endpointUrl = getSyncFetchUrl(writeSyncCfg.url, writeSyncCfg.type, writeSyncCfg);
    if (endpointUrl && !(await hasHostPermission(endpointUrl))) {
      console.warn("syncWrite: missing host permission for sync server", endpointUrl);
      state.groups = previousGroups;
      state.tags = previousTags;
      const permErr = { ok: false, reason: 'host-permission-required' };
      setLastSyncErrorReason(permErr.reason);
      await recordSyncResultForPause(config, permErr);
      return false;
    }
  }
  const readResult = await syncReadDetailed(writeSyncCfg);
  if (!readResult.ok) {
    state.groups = previousGroups;
    state.tags = previousTags;
    setLastSyncErrorReason(readResult.reason || 'sync-failed');
    await recordSyncResultForPause(config, readResult);
    return false;
  }

  const result = await mergeAndWriteAtomically(
    config,
    readResult.data.groups,
    2,
    readResult.data.tags,
    extraPurgedIds,
    {
      forceSaveLocal,
      initializedRemote: readResult.reason === "initialized-remote",
      cloudDbuid: readResult.data.dbuid,
      cloudTombstones: readResult.data.tombstones,
      cloudTombstonePrunedBefore: readResult.data.tombstonePrunedBefore
    }
  );
  if (!result.ok) {
    state.groups = previousGroups;
    state.tags = previousTags;
    setLastSyncErrorReason(result.reason || 'sync-failed');
  }
  await recordSyncResultForPause(config, result);
  return result.ok;
}

export const SYNC_WRITE_DEBOUNCE_MS = 10000;
let queuedSyncWriteTimer = null;
let queuedSyncWritePurgedIds = new Set();
let queuedSyncWriteSourceState = null;
let queuedSyncWriteCooldownMs = SYNC_WRITE_DEBOUNCE_MS;

export function clearQueuedSyncWriteState() {
  if (queuedSyncWriteTimer !== null) {
    clearTimeout(queuedSyncWriteTimer);
    queuedSyncWriteTimer = null;
  }
  queuedSyncWritePurgedIds.clear();
  queuedSyncWriteSourceState = null;
}

function drainQueuedSyncWritePurgedIds() {
  if (queuedSyncWriteTimer) {
    clearTimeout(queuedSyncWriteTimer);
    queuedSyncWriteTimer = null;
  }
  const purgedIds = [...queuedSyncWritePurgedIds];
  queuedSyncWritePurgedIds.clear();
  return purgedIds;
}

function scheduleQueuedSyncWriteFlush(delayMs) {
  if (queuedSyncWriteTimer) {
    clearTimeout(queuedSyncWriteTimer);
    queuedSyncWriteTimer = null;
  }
  queuedSyncWriteTimer = setTimeout(() => {
    void flushQueuedSyncWrite({ respectCooldown: queuedSyncWriteCooldownMs > 0 });
  }, Math.max(0, delayMs));
  queuedSyncWriteTimer.unref?.();
}

export async function flushQueuedSyncWrite(options = {}) {
  const respectCooldown = options?.respectCooldown !== false;
  const hadTimer = queuedSyncWriteTimer !== null;
  const hasQueuedPurged = queuedSyncWritePurgedIds.size > 0;
  if (!hadTimer && !hasQueuedPurged) return true;

  if (respectCooldown && queuedSyncWriteCooldownMs > 0) {
    const config = await loadConfig();
    const lastSyncAt = Number(config?.sync?.lastSync) || 0;
    const elapsedMs = lastSyncAt > 0 ? Math.max(0, Date.now() - lastSyncAt) : queuedSyncWriteCooldownMs;
    const remainingMs = queuedSyncWriteCooldownMs - elapsedMs;
    if (remainingMs > 0) {
      scheduleQueuedSyncWriteFlush(remainingMs);
      return true;
    }
  }

  const purgedIds = Array.from(queuedSyncWritePurgedIds);
  const src = queuedSyncWriteSourceState || state;
  // keep queuedSyncWriteSourceState until syncWrite succeeds
  const ok = await syncWrite(src, purgedIds.length > 0 ? { purgedIds } : undefined);
  if (ok) {
    for (const id of purgedIds) {
      queuedSyncWritePurgedIds.delete(id);
    }
    if (queuedSyncWriteSourceState === src) {
      queuedSyncWriteSourceState = null;
    }
  }
  return ok;
}

/**
 * Coalesce rapid consecutive UI edits into a single syncWrite after a short quiet period,
 * preventing back-to-back WebDAV PUT conflicts while accumulating any purgedIds and
 * enforcing at least SYNC_WRITE_DEBOUNCE_MS between syncs.
 */
export async function queueSyncWrite(sourceState = state, options = {}) {
  const extraPurgedIds = Array.isArray(options?.purgedIds) ? options.purgedIds.filter(Boolean) : [];
  for (const id of extraPurgedIds) {
    queuedSyncWritePurgedIds.add(id);
  }
  queuedSyncWriteSourceState = sourceState || state;

  const delayMs = Number.isFinite(Number(options?.debounceMs))
    ? Math.max(0, Number(options.debounceMs))
    : SYNC_WRITE_DEBOUNCE_MS;
  queuedSyncWriteCooldownMs = delayMs;

  if (delayMs === 0) {
    return await flushQueuedSyncWrite({ respectCooldown: false });
  }

  const config = await loadConfig();
  const lastSyncAt = Number(config?.sync?.lastSync) || 0;
  const remainingCooldownMs = lastSyncAt > 0
    ? Math.max(0, (lastSyncAt + delayMs) - Date.now())
    : 0;
  scheduleQueuedSyncWriteFlush(Math.max(delayMs, remainingCooldownMs));
  return true;
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && queuedSyncWriteTimer) {
      void flushQueuedSyncWrite({ respectCooldown: true });
    }
  });
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", () => {
    if (queuedSyncWriteTimer) {
      void flushQueuedSyncWrite({ respectCooldown: false });
    }
  });
}

export async function syncWrite(sourceState = state, options = {}) {
  return await withSyncLock(() => syncWriteUnlocked(sourceState, options));
}

function pickNewerGroupMeta(localGroup, cloudGroup) {
  const localTimestamp = getRecordActivityTimestamp(localGroup);
  const cloudTimestamp = getRecordActivityTimestamp(cloudGroup);
  if (localTimestamp !== cloudTimestamp) {
    return localTimestamp > cloudTimestamp ? localGroup : cloudGroup;
  }
  const { items: _li, sections: _ls, ...localMeta } = localGroup;
  const { items: _ci, sections: _cs, ...cloudMeta } = cloudGroup;
  return stableSerialize(localMeta) > stableSerialize(cloudMeta) ? localGroup : cloudGroup;
}

function pickNewerRecord(localRecord, cloudRecord) {
  const localTimestamp = getRecordActivityTimestamp(localRecord);
  const cloudTimestamp = getRecordActivityTimestamp(cloudRecord);
  if (localTimestamp !== cloudTimestamp) {
    return localTimestamp > cloudTimestamp ? localRecord : cloudRecord;
  }

  const localSnapshot = stableSerialize(localRecord);
  const cloudSnapshot = stableSerialize(cloudRecord);
  return localSnapshot > cloudSnapshot ? localRecord : cloudRecord;
}


function isBootstrapPlaceholderState(groups) {
  if (!Array.isArray(groups) || groups.length !== 1) {
    return false;
  }

  const [group] = groups;
  const hasGroupCustomization = Boolean(group.iconEmoji || group.customIcon || group.tileColor || group.colorFromIcon);
  return !group.deleted
    && !hasGroupCustomization
    && (group.items?.length || 0) === 0
    && (group.sections?.length || 0) === 0;
}

export function hasMeaningfulGroups(groups) {
  if (!Array.isArray(groups) || groups.length === 0) {
    return false;
  }

  if (groups.length > 1) {
    return true;
  }

  return groups.some(group =>
    group.deleted
    || (group.items?.length || 0) > 0
    || (group.sections?.length || 0) > 0
  );
}

function mergeRecordArrays(localRecords = [], cloudRecords = [], { preferCloudOrder = false } = {}) {
  const localMap = new Map((localRecords || []).filter(Boolean).map(r => [r.id, r]));
  const cloudMap = new Map((cloudRecords || []).filter(Boolean).map(r => [r.id, r]));
  const allIds = preferCloudOrder
    ? new Set([...cloudMap.keys(), ...localMap.keys()])
    : new Set([...localMap.keys(), ...cloudMap.keys()]);
  const merged = [];

  for (const id of allIds) {
    const localRec = localMap.get(id);
    const cloudRec = cloudMap.get(id);
    if (localRec && !cloudRec) {
      merged.push(localRec);
    } else if (!localRec && cloudRec) {
      merged.push(cloudRec);
    } else {
      merged.push(pickNewerRecord(localRec, cloudRec));
    }
  }

  return merged;
}

function getRecordsFreshness(records = []) {
  let maxTs = 0;
  for (const rec of (records || [])) {
    if (!rec) continue;
    const ts = rec.deleted ? (rec.deletedAt || 0) : (rec.updatedAt || 0);
    if (ts > maxTs) maxTs = ts;
  }
  return maxTs;
}

function mergeTags(localTags = [], cloudTags = []) {
  const localFreshness = getRecordsFreshness(localTags);
  const cloudFreshness = getRecordsFreshness(cloudTags);
  const preferCloudOrder = cloudFreshness !== localFreshness
    ? cloudFreshness > localFreshness
    : stableSerialize(cloudTags || []) > stableSerialize(localTags || []);
  return mergeRecordArrays(localTags, cloudTags, { preferCloudOrder });
}

function mergeStackItems(localStack, cloudStack) {
  const baseStack = pickNewerRecord(localStack, cloudStack);
  const mergedChildren = mergeRecordArrays(localStack.children || [], cloudStack.children || [], {
    preferCloudOrder: baseStack === cloudStack
  });
  return {
    ...baseStack,
    children: mergedChildren
  };
}

function mergeGroups(localGroups, cloudGroups, options = {}) {
  const { preferCloudOnBootstrap = false } = options;

  if (preferCloudOnBootstrap && isBootstrapPlaceholderState(localGroups) && hasMeaningfulGroups(cloudGroups)) {
    return cloudGroups;
  }

  // ---- Merge group-level metadata (name, sections, deleted, etc.) ----
  const localGroupMap = new Map((localGroups || []).map(group => [group.id, group]));
  const cloudGroupMap = new Map((cloudGroups || []).map(group => [group.id, group]));
  const localGroupFreshness = getGroupsFreshness(localGroups);
  const cloudGroupFreshness = getGroupsFreshness(cloudGroups);
  const preferCloudGroupOrder = cloudGroupFreshness !== localGroupFreshness
    ? cloudGroupFreshness > localGroupFreshness
    : stableSerialize(cloudGroups || []) > stableSerialize(localGroups || []);
  const allGroupIds = preferCloudGroupOrder
    ? new Set([...cloudGroupMap.keys(), ...localGroupMap.keys()])
    : new Set([...localGroupMap.keys(), ...cloudGroupMap.keys()]);

  const mergedGroupMeta = new Map();
  const preferCloudItemOrderByGroupId = new Map();
  for (const id of allGroupIds) {
    const localGroup = localGroupMap.get(id);
    const cloudGroup = cloudGroupMap.get(id);

    if (localGroup && !cloudGroup) {
      mergedGroupMeta.set(id, { ...localGroup, items: [] });
      preferCloudItemOrderByGroupId.set(id, false);
      continue;
    }
    if (!localGroup && cloudGroup) {
      mergedGroupMeta.set(id, { ...cloudGroup, items: [] });
      preferCloudItemOrderByGroupId.set(id, true);
      continue;
    }

    const winningMeta = pickNewerGroupMeta(localGroup, cloudGroup);
    const preferCloud = winningMeta === cloudGroup;
    preferCloudItemOrderByGroupId.set(id, preferCloud);
    const nextGroup = { ...winningMeta, items: [] };
    if (Array.isArray(localGroup.sections) || Array.isArray(cloudGroup.sections)) {
      nextGroup.sections = mergeRecordArrays(localGroup.sections || [], cloudGroup.sections || [], {
        preferCloudOrder: preferCloud
      });
    }
    mergedGroupMeta.set(id, nextGroup);
  }

  // ---- Merge items GLOBALLY by id, tracking stack membership & cross-group moves ----
  const localItemIndex = new Map();
  const cloudItemIndex = new Map();
  const localChildIndex = new Map();
  const cloudChildIndex = new Map();

  for (const group of (localGroups || [])) {
    for (const item of (group.items || [])) {
      localItemIndex.set(item.id, { item, groupId: group.id });
      if (isStackItem(item)) {
        for (const child of (item.children || [])) {
          if (child?.id) {
            localChildIndex.set(child.id, { child, stackId: item.id, groupId: group.id });
          }
        }
      }
    }
  }
  for (const group of (cloudGroups || [])) {
    for (const item of (group.items || [])) {
      cloudItemIndex.set(item.id, { item, groupId: group.id });
      if (isStackItem(item)) {
        for (const child of (item.children || [])) {
          if (child?.id) {
            cloudChildIndex.set(child.id, { child, stackId: item.id, groupId: group.id });
          }
        }
      }
    }
  }

  const allItemIds = new Set([...localItemIndex.keys(), ...cloudItemIndex.keys()]);
  const promotedTopLevelBookmarkIds = new Set();

  for (const itemId of allItemIds) {
    const localEntry = localItemIndex.get(itemId);
    const cloudEntry = cloudItemIndex.get(itemId);

    let winner, winningGroupId;

    if (localEntry && !cloudEntry) {
      winner = localEntry.item;
      winningGroupId = localEntry.groupId;

      if (!isStackItem(winner) && cloudChildIndex.has(itemId)) {
        const stackedVersion = cloudChildIndex.get(itemId).child;
        if (pickNewerRecord(winner, stackedVersion) === stackedVersion) {
          continue; // Stale top-level bookmark was moved into a stack remotely
        }
        promotedTopLevelBookmarkIds.add(itemId);
      }
    } else if (!localEntry && cloudEntry) {
      winner = cloudEntry.item;
      winningGroupId = cloudEntry.groupId;

      if (!isStackItem(winner) && localChildIndex.has(itemId)) {
        const stackedVersion = localChildIndex.get(itemId).child;
        if (pickNewerRecord(stackedVersion, winner) === stackedVersion) {
          continue; // Stale top-level bookmark on remote was moved into a stack locally
        }
        promotedTopLevelBookmarkIds.add(itemId);
      }
    } else {
      const localIsNewer = pickNewerRecord(localEntry.item, cloudEntry.item) === localEntry.item;
      if (isStackItem(localEntry.item) && isStackItem(cloudEntry.item)) {
        winner = mergeStackItems(localEntry.item, cloudEntry.item);
        winningGroupId = localIsNewer ? localEntry.groupId : cloudEntry.groupId;
      } else {
        winner = localIsNewer ? localEntry.item : cloudEntry.item;
        winningGroupId = localIsNewer ? localEntry.groupId : cloudEntry.groupId;
      }
    }

    const targetGroup = mergedGroupMeta.get(winningGroupId);
    if (targetGroup) {
      targetGroup.items.push(winner);
    }
  }

  const supersededStackChildren = new Map();
  for (const [childId, localChildEntry] of localChildIndex.entries()) {
    const cloudChildEntry = cloudChildIndex.get(childId);
    if (!cloudChildEntry || localChildEntry.stackId === cloudChildEntry.stackId) continue;
    const losingStackId = pickNewerRecord(localChildEntry.child, cloudChildEntry.child) === localChildEntry.child
      ? cloudChildEntry.stackId
      : localChildEntry.stackId;
    if (!supersededStackChildren.has(losingStackId)) {
      supersededStackChildren.set(losingStackId, new Set());
    }
    supersededStackChildren.get(losingStackId).add(childId);
  }

  // Strip bookmarks that moved back to top-level or to another stack from any stale stack snapshot,
  // and remove dissolved empty non-deleted stacks.
  if (promotedTopLevelBookmarkIds.size > 0 || supersededStackChildren.size > 0) {
    for (const group of mergedGroupMeta.values()) {
      const nextItems = [];
      for (const item of group.items) {
        if (!isStackItem(item)) {
          nextItems.push(item);
          continue;
        }
        const movedFromThisStack = supersededStackChildren.get(item.id);
        const nextChildren = (item.children || []).filter(
          c => !promotedTopLevelBookmarkIds.has(c.id) && !(movedFromThisStack && movedFromThisStack.has(c.id))
        );
        if (nextChildren.length === 0 && !item.deleted) {
          continue;
        }
        nextItems.push({ ...item, children: nextChildren });
      }
      group.items = nextItems;
    }
  }

  // Re-order each group's items according to the newer group snapshot's item order
  // (appending any newly added or cross-group-moved items in their relative order).
  for (const [groupId, mergedGroup] of mergedGroupMeta.entries()) {
    const primarySource = preferCloudItemOrderByGroupId.get(groupId)
      ? cloudGroupMap.get(groupId)
      : localGroupMap.get(groupId);
    const primaryOrder = (primarySource?.items || []).map(i => i?.id).filter(Boolean);
    if (primaryOrder.length > 0 && mergedGroup.items.length > 1) {
      const rank = new Map(primaryOrder.map((id, idx) => [id, idx]));
      mergedGroup.items.sort((a, b) => {
        const ra = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER;
        const rb = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER;
        return ra - rb;
      });
    }
  }

  return Array.from(mergedGroupMeta.values());
}

function getGroupsFreshness(groups) {
  let maxTs = 0;

  for (const group of (groups || [])) {
    const groupUpdated = group?.updatedAt || 0;
    const groupDeleted = group?.deletedAt || 0;
    if (groupUpdated > maxTs) maxTs = groupUpdated;
    if (groupDeleted > maxTs) maxTs = groupDeleted;

    for (const section of (group?.sections || [])) {
      const secUpdated = section?.updatedAt || 0;
      const secDeleted = section?.deletedAt || 0;
      if (secUpdated > maxTs) maxTs = secUpdated;
      if (secDeleted > maxTs) maxTs = secDeleted;
    }

    for (const item of (group?.items || [])) {
      const itemUpdated = item?.updatedAt || 0;
      const itemDeleted = item?.deletedAt || 0;
      if (itemUpdated > maxTs) maxTs = itemUpdated;
      if (itemDeleted > maxTs) maxTs = itemDeleted;

      if (isStackItem(item)) {
        for (const child of (item.children || [])) {
          const childUpdated = child?.updatedAt || 0;
          const childDeleted = child?.deletedAt || 0;
          if (childUpdated > maxTs) maxTs = childUpdated;
          if (childDeleted > maxTs) maxTs = childDeleted;
        }
      }
    }
  }

  return maxTs;
}

export async function getGroupsHash(groups, tags = [], tombstoneState = null) {
  const hasTombstones = tombstoneState?.tombstones && (
    tombstoneState.tombstones instanceof Map
      ? tombstoneState.tombstones.size > 0
      : Object.keys(tombstoneState.tombstones).length > 0
  );
  const prunedBefore = toPositiveFiniteTimestamp(tombstoneState?.tombstonePrunedBefore);
  const dbuid = typeof tombstoneState?.dbuid === "string" ? tombstoneState.dbuid.trim() : "";
  let payload;
  if (hasTombstones || prunedBefore > 0 || dbuid) {
    payload = { groups: groups || [], tags: Array.isArray(tags) ? tags : [] };
    if (dbuid) payload.dbuid = dbuid;
    if (hasTombstones) payload.tombstones = sanitizeTombstonesObject(tombstoneState.tombstones);
    if (prunedBefore > 0) payload.tombstonePrunedBefore = prunedBefore;
  } else {
    payload = Array.isArray(tags) && tags.length > 0 ? { groups: groups || [], tags } : (groups || []);
  }
  const data = new TextEncoder().encode(stableSerialize(payload));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function collectLocalRecordIds(groups = [], tags = []) {
  const ids = new Set();
  for (const tag of (tags || [])) {
    if (tag?.id) ids.add(tag.id);
  }
  for (const group of (groups || [])) {
    if (!group) continue;
    if (group.id) ids.add(group.id);
    for (const sec of (group.sections || [])) {
      if (sec?.id) ids.add(sec.id);
    }
    for (const item of (group.items || [])) {
      if (!item) continue;
      if (item.id) ids.add(item.id);
      if (Array.isArray(item.children)) {
        for (const child of item.children) {
          if (child?.id) ids.add(child.id);
        }
      }
    }
  }
  return ids;
}

function stripPurgedIdsFromCloudData(cloudGroups = [], cloudTags = [], purgedIdSet = new Set()) {
  if (!purgedIdSet || purgedIdSet.size === 0) {
    return {
      groups: Array.isArray(cloudGroups) ? cloudGroups : [],
      tags: Array.isArray(cloudTags) ? cloudTags : []
    };
  }

  const filteredGroups = [];
  for (const group of (cloudGroups || [])) {
    if (!group || purgedIdSet.has(group.id)) continue;

    const nextSections = Array.isArray(group.sections)
      ? group.sections.filter(sec => sec && !purgedIdSet.has(sec.id))
      : undefined;

    const nextItems = [];
    for (const item of (group.items || [])) {
      if (!item || purgedIdSet.has(item.id)) continue;
      if (isStackItem(item)) {
        const nextChildren = (item.children || []).filter(child => child && !purgedIdSet.has(child.id));
        if (nextChildren.length === 0 && !item.deleted) {
          continue;
        }
        nextItems.push({ ...item, children: nextChildren });
      } else {
        nextItems.push(item);
      }
    }

    const nextGroup = { ...group, items: nextItems };
    if (nextSections !== undefined) {
      nextGroup.sections = nextSections;
    }
    filteredGroups.push(nextGroup);
  }

  const filteredTags = (cloudTags || []).filter(tag => tag && !purgedIdSet.has(tag.id));
  return { groups: filteredGroups, tags: filteredTags };
}


async function mergeAndWriteAtomically(config, cloudGroups, browserConflictRetries = 2, cloudTags = [], extraPurgedIds = [], options = {}) {
  const forceSaveLocal = !!options?.forceSaveLocal;
  const staleResolution = options?.staleResolution || null;
  const staleKeepIdSet = new Set(Array.isArray(options?.keepIds) ? options.keepIds.filter(Boolean) : []);
  const previousGroups = state.groups;
  const previousTags = Array.isArray(state.tags) ? state.tags : [];
  const resolvedCloudTags = Array.isArray(cloudTags) ? cloudTags : [];

  const localTombstoneState = await migratePendingPurgedIdsToTombstones(config, extraPurgedIds);
  const cloudTombstonesMap = sanitizeTombstonesMap(options?.cloudTombstones);
  const cloudPrunedBefore = toPositiveFiniteTimestamp(options?.cloudTombstonePrunedBefore);
  const localDbuid = localTombstoneState.dbuid || "";
  const remoteDbuid = typeof options?.cloudDbuid === "string" ? options.cloudDbuid.trim() : "";
  const isBootstrap = !config.sync?.lastSync && !config.sync?.lastSyncedLocalHash && isBootstrapPlaceholderState(previousGroups);

  let workingLocalGroups = previousGroups;
  let workingLocalTags = previousTags;

  if (!staleResolution) {
    const hasDbuidMismatch = !options?.initializedRemote && (
      (!!localDbuid && !!remoteDbuid && localDbuid !== remoteDbuid)
      || (!localDbuid && !!remoteDbuid && !isBootstrap && hasMeaningfulGroups(previousGroups) && (!config.sync?.lastSync || (cloudPrunedBefore > 0 && config.sync.lastSync < cloudPrunedBefore)))
    );
    if (hasDbuidMismatch) {
      return {
        ok: false,
        reason: "dbuid-mismatch",
        localDbuid,
        remoteDbuid
      };
    }

    const staleCheck = await shouldTriggerStaleDeviceConflict(
      config,
      cloudPrunedBefore,
      workingLocalGroups,
      workingLocalTags,
      cloudGroups || [],
      resolvedCloudTags
    );
    if (staleCheck.stale) {
      return {
        ok: false,
        reason: "stale-device-conflict",
        lastSync: config.sync?.lastSync || 0,
        tombstonePrunedBefore: cloudPrunedBefore,
        ambiguousCount: staleCheck.ambiguousItems.length
      };
    }
  } else if (staleResolution === "smart" || staleResolution === "selective") {
    const { findAmbiguousLocalOnlyRecords, applyStaleResolutionToLocalData } = await import("./sync-admin.js");
    const cutoffForReview = cloudPrunedBefore > 0 ? cloudPrunedBefore : Number.MAX_SAFE_INTEGER;
    const ambiguous = findAmbiguousLocalOnlyRecords(
      workingLocalGroups,
      workingLocalTags,
      cloudGroups || [],
      resolvedCloudTags,
      cutoffForReview
    );
    const ambiguousIds = new Set(ambiguous.map(item => item.id));
    if (staleResolution === "selective" || cloudPrunedBefore > 0) {
      const resolvedLocal = applyStaleResolutionToLocalData(workingLocalGroups, workingLocalTags, ambiguousIds, {
        mode: staleResolution,
        keepIdSet: staleKeepIdSet
      });
      workingLocalGroups = resolvedLocal.groups;
      workingLocalTags = resolvedLocal.tags;
    }
  }

  let nextDbuid = localDbuid;
  if (staleResolution) {
    nextDbuid = remoteDbuid || localDbuid || generateDbUid();
  } else if (remoteDbuid && (!localDbuid || isBootstrap)) {
    nextDbuid = remoteDbuid;
  } else if (!nextDbuid && options?.force) {
    nextDbuid = generateDbUid();
  }

  let mergedTombstonesMap = mergeTombstoneMaps(localTombstoneState.tombstones, cloudTombstonesMap);
  const combinedPrunedBefore = Math.max(localTombstoneState.tombstonePrunedBefore || 0, cloudPrunedBefore);

  // Backward-compatible fallback for explicit purgedIds if not yet in tombstones
  const combinedPurgedIds = new Set([
    ...(Array.isArray(config.sync?.pendingPurgedIds) ? config.sync.pendingPurgedIds : []),
    ...(Array.isArray(extraPurgedIds) ? extraPurgedIds : [])
  ]);
  const localIds = collectLocalRecordIds(workingLocalGroups, workingLocalTags);
  const purgedIdsToStrip = new Set(Array.from(combinedPurgedIds).filter(id => id && !localIds.has(id)));
  const strippedCloudFallback = stripPurgedIdsFromCloudData(cloudGroups || [], resolvedCloudTags, purgedIdsToStrip);

  const localAfterTombstones = applyTombstonesToData(workingLocalGroups, workingLocalTags, mergedTombstonesMap);
  const cloudAfterTombstones = applyTombstonesToData(
    strippedCloudFallback.groups,
    strippedCloudFallback.tags,
    mergedTombstonesMap
  );

  for (const id of [...localAfterTombstones.resurrectedIds, ...cloudAfterTombstones.resurrectedIds]) {
    mergedTombstonesMap.delete(id);
  }

  const prunedState = pruneTombstoneMap(mergedTombstonesMap, combinedPrunedBefore, {
    retentionDays: getTombstoneRetentionDays(config),
    maxEntries: getMaxTombstonesForSyncType(config.sync?.type)
  });
  mergedTombstonesMap = prunedState.tombstones;
  const nextPrunedBefore = prunedState.tombstonePrunedBefore;
  const nextTombstonesObj = sanitizeTombstonesObject(mergedTombstonesMap);

  const effectiveLocalGroups = localAfterTombstones.groups;
  const effectiveLocalTags = localAfterTombstones.tags;
  const effectiveCloudGroups = cloudAfterTombstones.groups;
  const effectiveCloudTags = cloudAfterTombstones.tags;

  const localFreshness = getGroupsFreshness(effectiveLocalGroups);
  const cloudFreshness = getGroupsFreshness(effectiveCloudGroups);
  const localIsMoreRecent = localFreshness > cloudFreshness;

  const isInitialUnseededSync = !config.sync?.lastSync && !config.sync?.lastSyncedLocalHash && purgedIdsToStrip.size === 0 && mergedTombstonesMap.size === 0;
  const mergedGroups = mergeGroups(effectiveLocalGroups, effectiveCloudGroups, { preferCloudOnBootstrap: isInitialUnseededSync });
  const mergedTags = mergeTags(effectiveLocalTags, effectiveCloudTags);

  const groupsChanged = !jsonValuesEqual(previousGroups, mergedGroups);
  const tagsChanged = !jsonValuesEqual(previousTags, mergedTags);
  const changed = groupsChanged || tagsChanged;

  const tombstonesChangedLocally = !jsonValuesEqual(sanitizeTombstonesObject(localTombstoneState.tombstones), nextTombstonesObj)
    || (localTombstoneState.tombstonePrunedBefore || 0) !== nextPrunedBefore
    || (localDbuid || "") !== (nextDbuid || "");

  const remoteGroupsNeedUpdate = !jsonValuesEqual(cloudGroups || [], mergedGroups);
  const remoteTagsNeedUpdate = !jsonValuesEqual(resolvedCloudTags, mergedTags);
  const remoteTombstonesNeedUpdate = !jsonValuesEqual(sanitizeTombstonesObject(cloudTombstonesMap), nextTombstonesObj)
    || cloudPrunedBefore !== nextPrunedBefore
    || (!!nextDbuid && remoteDbuid !== nextDbuid);
  const remoteNeedsUpdate = remoteGroupsNeedUpdate || remoteTagsNeedUpdate || remoteTombstonesNeedUpdate;

  if (changed || remoteNeedsUpdate) {
    logDebug("syncMergeDiff", previousGroups, mergedGroups, previousTags, mergedTags, {
      changed,
      groupsChanged,
      tagsChanged,
      remoteNeedsUpdate,
      remoteTombstonesNeedUpdate
    });
  }

  if (!changed && !remoteNeedsUpdate) {
    if (forceSaveLocal) {
      await saveState();
    }
    if (tombstonesChangedLocally) {
      await saveLocalTombstoneState({ dbuid: nextDbuid, tombstones: mergedTombstonesMap, tombstonePrunedBefore: nextPrunedBefore });
    }
    if (config.sync) config.sync.pendingPurgedIds = [];
    config.sync.lastSyncedLocalHash = (!changed && !tombstonesChangedLocally && options?.precomputedLocalHash)
      ? options.precomputedLocalHash
      : await getGroupsHash(state.groups, state.tags, {
        dbuid: nextDbuid,
        tombstones: mergedTombstonesMap,
        tombstonePrunedBefore: nextPrunedBefore
      });
    await updateLastSyncTime(config);
    return { ok: true, reason: 'no-changes', changed: forceSaveLocal };
  }

  if (groupsChanged) {
    state.groups = mergedGroups;
  }
  if (tagsChanged) {
    state.tags = mergedTags;
  }

  let writeResult = null;
  if (remoteNeedsUpdate) {
    if (!nextDbuid) {
      nextDbuid = generateDbUid();
    }
    const syncCfg = buildSyncConfigFromConfig(config);
    if (config.sync.type !== 'browser') {
      const endpointUrl = getSyncFetchUrl(syncCfg.url, syncCfg.type, syncCfg);
      if (endpointUrl && !(await hasHostPermission(endpointUrl))) {
        console.warn("mergeAndWriteAtomically: missing host permission for sync server", endpointUrl);
        state.groups = previousGroups;
        state.tags = previousTags;
        setLastSyncErrorReason('host-permission-required');
        return { ok: false, reason: 'host-permission-required' };
      }
    }
    writeResult = await syncWriteDetailed(
      { ...syncCfg, lastSync: Date.now() },
      state.groups,
      state.tags,
      {
        dbuid: nextDbuid,
        tombstones: nextTombstonesObj,
        tombstonePrunedBefore: nextPrunedBefore,
        expectedRemoteEtag: options?.remoteEtag || '',
        skipIfMatch: !!options?.force,
        credentials: options?.credentials
      }
    );

    if (!writeResult.ok) {
      // Never keep a merged local state that failed to persist remotely.
      state.groups = previousGroups;
      state.tags = previousTags;

      if ((writeResult.reason === 'browser-sync-conflict' || writeResult.reason === 'webdav-precondition-failed') && browserConflictRetries > 0) {
        if (writeResult.reason === 'webdav-precondition-failed') {
          webdavDebugLog('bookmarks-db 412 precondition failed; re-reading and re-merging', {
            retriesLeft: browserConflictRetries - 1
          });
        }
        const latestRemote = await syncReadDetailed(null, { credentials: options?.credentials });
        if (!latestRemote.ok) {
          return latestRemote;
        }
        applyRemoteMarkerToConfig(config, latestRemote.remoteMarker);
        return await mergeAndWriteAtomically(
          config,
          latestRemote.data.groups,
          browserConflictRetries - 1,
          latestRemote.data.tags,
          extraPurgedIds,
          {
            ...options,
            remoteEtag: latestRemote.remoteEtag || '',
            cloudDbuid: latestRemote.data.dbuid,
            cloudTombstones: latestRemote.data.tombstones,
            cloudTombstonePrunedBefore: latestRemote.data.tombstonePrunedBefore
          }
        );
      }

      if (localIsMoreRecent) {
        console.warn('sync: preserving newer local state because remote write failed');
      }

      return writeResult;
    }

    if (writeResult.remoteMarker) {
      applyRemoteMarkerToConfig(config, writeResult.remoteMarker);
    } else if (config.sync?.type && config.sync.type !== 'browser' && config.sync.remoteChangeHeaderType) {
      const postWriteMarker = await getRemoteChangeMarker(syncCfg, {
        allowFallback: false,
        preferredType: config.sync.remoteChangeHeaderType
      });
      if (!applyRemoteMarkerToConfig(config, postWriteMarker)) {
        config.sync.lastSeenRemoteMarker = '';
      }
    }
  }

  if (changed || forceSaveLocal) {
    await saveState();
  }
  if (tombstonesChangedLocally || remoteNeedsUpdate) {
    await saveLocalTombstoneState({ dbuid: nextDbuid, tombstones: mergedTombstonesMap, tombstonePrunedBefore: nextPrunedBefore });
  }
  if (config.sync) config.sync.pendingPurgedIds = [];
  config.sync.lastSyncedLocalHash = await getGroupsHash(state.groups, state.tags, {
    dbuid: nextDbuid,
    tombstones: mergedTombstonesMap,
    tombstonePrunedBefore: nextPrunedBefore
  });
  await updateLastSyncTime(config);
  return { ok: true, reason: writeResult?.reason || 'no-changes', changed };
}

// ─────────────────────────────────────────────────────────────
//  PERIODIC SYNC

export function startSyncLoop(options = {}) {
  const shouldSkip = (typeof options.shouldSkip === "function") ? options.shouldSkip : null;
  const onResult = (typeof options.onResult === "function") ? options.onResult : null;
  const initialDelayMs = Math.max(0, Number(options.initialDelayMs) || 0);
  let isSyncing = false;

  const runSyncLoop = async () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (shouldSkip && shouldSkip()) return;
    if (isSyncing) return;
    isSyncing = true;

    try {
      const config = await loadConfig();
      if (!config.sync.enabled) return;
      if (!shouldSync(config)) return;
      if (config.sync.pausedReason) return;
      if (config.sync.nextRetryAt && Date.now() < config.sync.nextRetryAt) return;
      if (config.sync.lastSync && (Date.now() - config.sync.lastSync) < DEFAULT_SYNC_INTERVAL) {
        return;
      }

      const result = await syncNow({ ifAvailable: true });
      if (result.ok && result.reason === 'sync-locked') {
        return;
      }
      if (result.ok && result.reason === 'remote-marker-unchanged') {
        console.info('sync loop skipped: remote change marker unchanged');
        return;
      }
      if (!result.ok && result.reason !== 'not-configured') {
        if (result.reason === 'credentials-locked') {
          syncDebugLog('sync loop skipped: credentials-locked');
        } else {
          console.warn('sync loop failed:', result.reason, result.status || '');
        }
      }
      if (result.ok && result.changed) {
        window.dispatchEvent(new CustomEvent('speeddial:data-changed'));
      }
      if (onResult) {
        Promise.resolve(onResult(result)).catch(() => {});
      }
    } finally {
      isSyncing = false;
    }
  };

  // Run periodic sync check every 60 seconds (skipped when any tab synced within the last 60s)
  let syncLoopTimerId = setInterval(runSyncLoop, DEFAULT_SYNC_INTERVAL);
  registerSyncLoopResetter(() => {
    clearInterval(syncLoopTimerId);
    syncLoopTimerId = setInterval(runSyncLoop, DEFAULT_SYNC_INTERVAL);
  });
  if (initialDelayMs > 0) {
    setTimeout(runSyncLoop, initialDelayMs);
  } else {
    runSyncLoop();
  }
}

// ─────────────────────────────────────────────────────────────
//  MANUAL SYNC
// ─────────────────────────────────────────────────────────────

// Shared by syncNow() and the initial startup sync so both paths skip work
// when the backend proves nothing changed, not just the periodic loop.
export async function checkRemoteMarkerUnchanged(config, options = {}) {
  if (!config || config.sync.type === 'browser') return false;

  resetRemoteMarkerStateIfUrlChanged(config);
  const preferredType = config.sync.remoteChangeHeaderType || null;
  const resolvedSyncCfg = options?.syncCfg || buildSyncConfigFromConfig(config);
  const marker = await getRemoteChangeMarker(resolvedSyncCfg, {
    allowFallback: true,
    preferredType,
    credentials: options?.credentials
  });

  if (!marker) {
    logRemoteMarkerCapabilityChange(config, false);
    syncDebugLog('marker check result', { type: null, skipped: false, reason: 'no usable change marker from backend' });
    config.sync.remoteChangeHeaderType = false;
    config.sync.lastSeenRemoteMarker = '';
    config.sync.lastRemoteMarkerCheck = Date.now();
    if (!options?.deferSave) {
      await saveConfig(config);
    }
    return false;
  }

  const unchanged = config.sync.remoteChangeHeaderType === marker.type
    && !!config.sync.lastSeenRemoteMarker
    && config.sync.lastSeenRemoteMarker === marker.value;

  logRemoteMarkerCapabilityChange(config, marker.type);

  if (unchanged) {
    syncDebugLog('marker check result', { type: marker.type, value: marker.value, skipped: true, reason: 'unchanged since last sync' });
    return true;
  }

  syncDebugLog('marker check result', { type: marker.type, value: marker.value, skipped: false, previous: config.sync.lastSeenRemoteMarker });
  applyRemoteMarkerToConfig(config, marker);
  return false;
}


export async function syncNow(options = {}) {
  const lockResult = await withSyncLock(async () => {
    const config = await loadConfig();
    const includeManual = !!options?.includeManualExtras;

    if (!config.sync.enabled || (!config.sync.serverUrl && config.sync.type !== 'browser')) {
      console.warn("Sync not configured or disabled");
      setLastSyncErrorReason(null);
      return { ok: false, reason: 'not-configured' };
    }

    if (config.sync.pausedReason && !options?.force && !options?.staleResolution) {
      setLastSyncErrorReason(config.sync.pausedReason);
      return { ok: false, reason: config.sync.pausedReason, paused: true };
    }

    const syncCfg = buildSyncConfigFromConfig(config);
    if (config.sync.type !== 'browser') {
      const endpointUrl = getSyncFetchUrl(syncCfg.url, syncCfg.type, syncCfg);
      if (endpointUrl && !(await hasHostPermission(endpointUrl))) {
        console.warn("mergeAndWriteAtomically: missing host permission for sync server", endpointUrl);
        const permErr = { ok: false, reason: 'host-permission-required' };
        setLastSyncErrorReason(permErr.reason);
        await recordSyncResultForPause(config, permErr);
        return permErr;
      }
    }
    const queuedPurged = drainQueuedSyncWritePurgedIds();
    queuedSyncWriteSourceState = null;
    const hasPendingPurges = (Array.isArray(config.sync.pendingPurgedIds) && config.sync.pendingPurgedIds.length > 0) || queuedPurged.length > 0;
    const localTombstoneState = await migratePendingPurgedIdsToTombstones(config, queuedPurged);
    const lastSyncedLocalHash = config.sync.lastSyncedLocalHash || "";
    const localHash = (!lastSyncedLocalHash || hasPendingPurges)
      ? ""
      : await getGroupsHash(state.groups, state.tags, localTombstoneState);
    // hasPendingPurges computed above before migration cleared config.sync.pendingPurgedIds
    const hasPendingLocalChanges = !lastSyncedLocalHash
      || lastSyncedLocalHash !== localHash
      || hasPendingPurges;
    const credentials = config.sync.type === 'browser'
      ? { ok: true, username: '', password: '' }
      : await resolveSyncCredentials(syncCfg, 'syncNow');
    if (!credentials.ok) {
      setLastSyncErrorReason(credentials.reason || 'sync-failed');
      await recordSyncResultForPause(config, credentials);
      return credentials;
    }

    const previousRemoteMarker = config.sync.lastSeenRemoteMarker || "";
    const previousMarkerType = config.sync.remoteChangeHeaderType ?? null;
    const remoteMarkerUnchanged = await checkRemoteMarkerUnchanged(config, {
      syncCfg,
      credentials,
      deferSave: true
    });
    const currentRemoteMarker = config.sync.lastSeenRemoteMarker || "";
    const markerIsReliableForSkip = config.sync.remoteChangeHeaderType === 'sha256'
      || (config.sync.remoteChangeHeaderType === 'etag'
        && !currentRemoteMarker.startsWith('W/'));
    const willSkipGet = !hasPendingLocalChanges && remoteMarkerUnchanged && markerIsReliableForSkip && !options?.staleResolution && !(options?.force && !localTombstoneState.dbuid);

    syncDebugLog('syncNow pre-check', {
      localHash,
      lastSyncedLocalHash,
      localHashMatches: !!lastSyncedLocalHash && lastSyncedLocalHash === localHash,
      hasPendingPurges,
      hasPendingLocalChanges,
      previousRemoteMarker,
      currentRemoteMarker,
      remoteChangeHeaderType: config.sync.remoteChangeHeaderType,
      remoteMarkerUnchanged,
      markerIsReliableForSkip,
      willSkipGet
    });

    if (willSkipGet) {
      setLastSyncErrorReason(null);
      if (config.sync.type === 'webdav' && config.sync.webdavMode === 'folder') {
        const { syncWebdavFolderExtrasLocked } = await import("./sync-webdav-folder.js");
        await syncWebdavFolderExtrasLocked(config, { includeManual, credentials });
      }
      await recordSyncResultForPause(config, { ok: true });
      await updateLastSyncTime(config);
      return { ok: true, reason: 'remote-marker-unchanged', changed: false };
    }

    const readResult = await syncReadDetailed(syncCfg, { credentials });
    if (!readResult.ok) {
      console.warn("Failed to read from sync server");
      setLastSyncErrorReason(readResult.reason || 'sync-failed');
      config.sync.lastSeenRemoteMarker = previousRemoteMarker;
      config.sync.remoteChangeHeaderType = previousMarkerType;
      await recordSyncResultForPause(config, readResult);
      return readResult;
    }

    applyRemoteMarkerToConfig(config, readResult.remoteMarker);
    const mergeResult = await mergeAndWriteAtomically(config, readResult.data.groups, 2, readResult.data.tags, [], {
      force: !!options?.force,
      initializedRemote: readResult.reason === "initialized-remote",
      remoteEtag: readResult.remoteEtag || '',
      cloudDbuid: readResult.data.dbuid,
      cloudTombstones: readResult.data.tombstones,
      cloudTombstonePrunedBefore: readResult.data.tombstonePrunedBefore,
      staleResolution: options?.staleResolution || null,
      keepIds: options?.keepIds || [],
      credentials,
      precomputedLocalHash: !hasPendingPurges ? localHash : ""
    });
    if (!mergeResult.ok) {
      config.sync.lastSeenRemoteMarker = previousRemoteMarker;
      config.sync.remoteChangeHeaderType = previousMarkerType;
    }
    setLastSyncErrorReason(mergeResult.ok ? null : (mergeResult.reason || 'sync-failed'));
    await recordSyncResultForPause(config, mergeResult);
    if (mergeResult.ok && config.sync.type === 'webdav' && config.sync.webdavMode === 'folder') {
      const { syncWebdavFolderExtrasLocked } = await import("./sync-webdav-folder.js");
      await syncWebdavFolderExtrasLocked(config, { includeManual, credentials });
    }
    return mergeResult;
  }, { ifAvailable: !!options?.ifAvailable });

  if (lockResult?.skipped) {
    return { ok: true, reason: 'sync-locked', changed: false };
  }
  return lockResult;
}

// Backward-compatible async forwarding wrappers for split modules
export const cleanupDeletedItems = (...args) => import("./housekeeper-links.js").then(m => m.cleanupDeletedItems(...args));
export const checkDeadLinks = (...args) => import("./housekeeper-links.js").then(m => m.checkDeadLinks(...args));
export const validateSingleLink = (...args) => import("./housekeeper-links.js").then(m => m.validateSingleLink(...args));
export const syncWebdavFolderExtras = (...args) => import("./sync-webdav-folder.js").then(m => m.syncWebdavFolderExtras(...args));
export const resolveWebdavExtraConflict = (...args) => import("./sync-webdav-folder.js").then(m => m.resolveWebdavExtraConflict(...args));
export const fetchRemoteWebdavBackupData = (...args) => import("./sync-webdav-folder.js").then(m => m.fetchRemoteWebdavBackupData(...args));
export const deleteRemoteWebdavBackup = (...args) => import("./sync-webdav-folder.js").then(m => m.deleteRemoteWebdavBackup(...args));
export const probeSupportedRemoteMarkers = (...args) => import("./sync-admin.js").then(m => m.probeSupportedRemoteMarkers(...args));
export const testSyncConnection = (...args) => import("./sync-admin.js").then(m => m.testSyncConnection(...args));
export const requestHostPermission = (...args) => import("./sync-admin.js").then(m => m.requestHostPermission(...args));
export const syncReadTest = (...args) => import("./sync-admin.js").then(m => m.syncReadTest(...args));
export const syncWriteTest = (...args) => import("./sync-admin.js").then(m => m.syncWriteTest(...args));
export const syncForceUpload = (...args) => import("./sync-admin.js").then(m => m.syncForceUpload(...args));
export const syncForceDownload = (...args) => import("./sync-admin.js").then(m => m.syncForceDownload(...args));
export const getStaleDeviceConflictDetails = (...args) => import("./sync-admin.js").then(m => m.getStaleDeviceConflictDetails(...args));
export const resolveStaleDeviceConflict = (...args) => import("./sync-admin.js").then(m => m.resolveStaleDeviceConflict(...args));
