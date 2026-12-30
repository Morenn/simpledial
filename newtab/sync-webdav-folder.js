import { loadConfig, saveConfig, defaultConfig, logDebug, parseJsonSafely, stripInactiveThemeFields } from "./config.js";
import { loadPrivateBookmarks, getPrivateBookmarksPayload, applyRemotePrivateBookmarks } from "./private-bookmarks.js";
import { withAutoBackupLock } from "./backup-lock.js";
import { batchStorageGet } from "./storage-cache.js";
import {
  withSyncLock,
  resetSyncLoopTimer,
  resolveWebdavFolderBaseUrl,
  stableSerialize,
  emitSyncStatusChanged
} from "./sync-state.js";
import {
  fetchWithTimeout,
  buildSyncConfigFromConfig,
  resolveSyncCredentials,
  applyWebdavCompatibilityHeaders,
  normalizeWebdavEtagForIfMatch,
  safeBasicAuthHeader
} from "./sync-http.js";

const webdavDebugLog = (...args) => logDebug("webdav", ...args);

const WEBDAV_BACKUP_STORAGE_KEYS = {
  bookmarks: "myspeeddial-backups",
  config: "myspeeddial-backups-config"
};

async function webdavGetJsonFile(fileUrl, headers) {
  try {
    const res = await fetchWithTimeout(fileUrl, {
      method: "GET",
      cache: "no-store",
      headers
    });
    const etag = res.headers?.get?.("etag") || res.headers?.get?.("ETag") || "";
    if (res.status === 404) {
      webdavDebugLog("GET", { url: fileUrl, status: 404, notFound: true });
      return { ok: true, notFound: true, data: null, etag: "" };
    }
    if (!res.ok) {
      webdavDebugLog("GET failed", { url: fileUrl, status: res.status });
      return { ok: false, status: res.status, etag };
    }
    const text = await res.text();
    const data = text.trim() ? parseJsonSafely(text) : null;
    webdavDebugLog("GET", { url: fileUrl, status: res.status, etag: etag || null, updatedAt: data?.updatedAt ?? null });
    return { ok: true, notFound: false, data, etag };
  } catch (err) {
    webdavDebugLog("GET error", { url: fileUrl, error: err?.message || String(err) });
    return { ok: false, error: err };
  }
}


async function webdavPutJsonFile(fileUrl, headers, payload, options = {}) {
  try {
    const putHeaders = { "Content-Type": "application/json", ...headers };
    const normalizedIfMatch = normalizeWebdavEtagForIfMatch(options.ifMatch);
    if (normalizedIfMatch) {
      putHeaders["If-Match"] = normalizedIfMatch;
    } else if (options.ifNoneMatch) {
      putHeaders["If-None-Match"] = options.ifNoneMatch;
    }
    const res = await fetchWithTimeout(fileUrl, {
      method: "PUT",
      headers: putHeaders,
      body: JSON.stringify(payload)
    });
    const etag = res.headers?.get?.("etag") || res.headers?.get?.("ETag") || "";
    webdavDebugLog("PUT", {
      url: fileUrl,
      status: res.status,
      ifMatch: normalizedIfMatch || null,
      ifNoneMatch: options.ifNoneMatch || null,
      etag: etag || null,
      updatedAt: payload?.updatedAt ?? null
    });
    return { ok: res.ok, status: res.status, preconditionFailed: res.status === 412, etag };
  } catch (err) {
    webdavDebugLog("PUT error", { url: fileUrl, error: err?.message || String(err) });
    return { ok: false, error: err };
  }
}

const LINK_CHECK_CONFIG_KEYS = [
  "enableLinkCheck",
  "linkCheckStrictNetwork",
  "linkCheckIgnorePrivateHosts",
  "linkCheckWhitelistDomains"
];

function stripLocalHousekeeperFields(housekeeper = {}, includeLinkCheck = false) {
  const next = { ...(housekeeper || {}) };
  delete next.lastCleanup;
  delete next.lastLinkCheck;
  delete next.syncLinkCheckConfig;
  if (!includeLinkCheck) {
    for (const key of LINK_CHECK_CONFIG_KEYS) {
      delete next[key];
    }
  }
  return next;
}

export function buildConfigExtraPayload(config) {
  const appearance = stripInactiveThemeFields(config.appearance || {});
  delete appearance.backgroundImage;
  delete appearance.backgroundImageUrl;
  delete appearance.backgroundSize;
  delete appearance.bgDim;
  delete appearance.showDeleted;
  delete appearance.lockTiles;
  delete appearance.customWidgets;
  delete appearance.customSearchAutoRouteDefaults;
  delete appearance.customSearchAutoRouteIcons;
  delete appearance.widgetOrder;
  delete appearance.widgetAlign;
  delete appearance.widgetNewRow;
  delete appearance.calendarSources;

  const housekeeper = stripLocalHousekeeperFields(
    config.housekeeper,
    !!config?.housekeeper?.syncLinkCheckConfig
  );

  const backups = { ...(config.backups || {}) };
  delete backups.lastAutoBackup;

  return {
    appearance,
    housekeeper,
    backups
  };
}

function buildWidgetsExtraPayload(config) {
  const a = config.appearance || {};
  return {
    customWidgets: Array.isArray(a.customWidgets)
      ? a.customWidgets.map(w => {
          if (!w || typeof w !== "object") return w;
          if (!("authHeaderValue" in w) && !("apiKey" in w) && !("disabled" in w)) return w;
          const sanitized = { ...w };
          if ("authHeaderValue" in sanitized) sanitized.authHeaderValue = "";
          if ("apiKey" in sanitized) sanitized.apiKey = "";
          if ("disabled" in sanitized) delete sanitized.disabled;
          return sanitized;
        })
      : [],
    customSearchAutoRouteDefaults: a.customSearchAutoRouteDefaults || {},
    customSearchAutoRouteIcons: a.customSearchAutoRouteIcons || {},
    widgetOrder: Array.isArray(a.widgetOrder) ? a.widgetOrder : [],
    widgetAlign: a.widgetAlign || {},
    widgetNewRow: a.widgetNewRow || {}
  };
}

function buildBackgroundExtraPayload(config) {
  const a = config.appearance || {};
  return {
    backgroundImage: a.backgroundImage ?? null,
    backgroundImageUrl: a.backgroundImageUrl || "",
    backgroundSize: a.backgroundSize || "stretched",
    bgDim: a.bgDim ?? 0
  };
}

function isSafeBackupFilename(filename) {
  if (typeof filename !== "string") return false;
  const trimmed = filename.trim();
  if (!trimmed || trimmed.length > 255) return false;
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) return false;
  if (/[\\/\x00-\x1f\x7f%]/.test(trimmed)) return false;
  return true;
}

function mergeBackupArrays(localList = [], remoteList = [], retentionDays = 14, now = Date.now()) {
  const byFilename = new Map();
  for (const entry of [...(Array.isArray(localList) ? localList : []), ...(Array.isArray(remoteList) ? remoteList : [])]) {
    if (!entry || !isSafeBackupFilename(entry.filename)) continue;
    const prev = byFilename.get(entry.filename);
    if (!prev || Number(entry.timestamp || 0) >= Number(prev.timestamp || 0)) {
      byFilename.set(entry.filename, entry);
    }
  }
  const sorted = [...byFilename.values()].sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
  if (sorted.length <= 1) return sorted;

  const retentionMs = Math.max(1, Number(retentionDays) || 14) * 24 * 60 * 60 * 1000;
  const cutoff = now - retentionMs;
  const kept = sorted.filter(entry => Number(entry.timestamp || 0) >= cutoff);
  return kept.length > 0 ? kept : [sorted[0]];
}

async function hashExtraPayload(payload) {
  const bytes = new TextEncoder().encode(stableSerialize(payload));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

const WEBDAV_EXTRA_SECTION_SPECS = {
  config: {
    filename: "config.json",
    syncFlag: "webdavSyncConfig",
    modeField: "webdavConfigMode",
    buildPayload: (cfg) => buildConfigExtraPayload(cfg),
    applyRemote: (cfg, remoteData) => {
      if (remoteData?.appearance) {
        const { showDeleted: _sd, lockTiles: _lt, calendarSources: _cs, ...remoteAppearance } = remoteData.appearance;
        cfg.appearance = { ...cfg.appearance, ...remoteAppearance };
      }
      if (remoteData?.housekeeper) {
        const remoteHk = stripLocalHousekeeperFields(
          remoteData.housekeeper,
          !!cfg?.housekeeper?.syncLinkCheckConfig
        );
        cfg.housekeeper = { ...cfg.housekeeper, ...remoteHk };
      }
      if (remoteData?.backups) {
        const { lastAutoBackup: _lab, ...remoteBackups } = remoteData.backups;
        cfg.backups = { ...cfg.backups, ...remoteBackups };
      }
    }
  },
  widgets: {
    filename: "widgets.json",
    syncFlag: "webdavSyncWidgets",
    modeField: "webdavWidgetsMode",
    buildPayload: (cfg) => buildWidgetsExtraPayload(cfg),
    applyRemote: (cfg, remoteData) => {
      if (remoteData && typeof remoteData === "object") {
        const getWidgetOrigin = (rawUrl) => {
          if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
          try {
            const parsed = new URL(rawUrl.trim());
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
            return parsed.origin && parsed.origin !== "null" ? parsed.origin : "";
          } catch {
            return "";
          }
        };
        const localWidgetById = new Map(
          (cfg.appearance?.customWidgets || [])
            .filter(w => w?.id)
            .map(w => [w.id, w])
        );
        const localDisabledIds = new Set(
          (cfg.appearance?.customWidgets || [])
            .filter(w => w?.id && w?.disabled)
            .map(w => w.id)
        );
        const nextRemote = { ...remoteData };
        if (Array.isArray(nextRemote.customWidgets)) {
          nextRemote.customWidgets = nextRemote.customWidgets.map(w => {
            if (!w || typeof w !== "object") return w;
            const { disabled: _remoteDisabled, ...restWidget } = w;
            const nextWidget = { ...restWidget };
            const localMatch = w.id ? localWidgetById.get(w.id) : null;
            const hasLocalAuth = Boolean(localMatch?.authHeaderValue);
            const hasLocalApiKey = Boolean(localMatch?.apiKey);
            // Only reattach local secrets when the remote widget still targets the same origin/provider.
            const sameType = localMatch ? (localMatch.type || "") === (w.type || "") : false;
            const sameEndpointOrigin = hasLocalAuth
              && sameType
              && getWidgetOrigin(localMatch.endpointUrl) !== ""
              && getWidgetOrigin(localMatch.endpointUrl) === getWidgetOrigin(w.endpointUrl);
            const sameWeatherProvider = hasLocalApiKey
              && sameType
              && (localMatch.provider || "open-meteo") === (w.provider || "open-meteo");
            if ("authHeaderValue" in w || hasLocalAuth) {
              nextWidget.authHeaderValue = sameEndpointOrigin ? localMatch.authHeaderValue : "";
            }
            if ("apiKey" in w || hasLocalApiKey) {
              nextWidget.apiKey = sameWeatherProvider ? localMatch.apiKey : "";
            }
            if (w.id && localDisabledIds.has(w.id)) {
              nextWidget.disabled = true;
            }
            return nextWidget;
          });
        }
        const { showDeleted: _sdW, lockTiles: _ltW, calendarSources: _csW, ...safeRemoteWidgets } = nextRemote;
        cfg.appearance = { ...cfg.appearance, ...safeRemoteWidgets };
      }
    }
  },
  background: {
    filename: "background.json",
    syncFlag: "webdavSyncBackground",
    modeField: "webdavBackgroundMode",
    buildPayload: (cfg) => buildBackgroundExtraPayload(cfg),
    applyRemote: (cfg, remoteData) => {
      if (remoteData && typeof remoteData === "object") {
        const { showDeleted: _sdB, lockTiles: _ltB, calendarSources: _csB, ...safeRemoteBg } = remoteData;
        cfg.appearance = { ...cfg.appearance, ...safeRemoteBg };
      }
    }
  },
  private: {
    filename: "private.json",
    syncFlag: "webdavSyncPrivate",
    modeField: "webdavPrivateMode",
    defaultPayload: { items: {} },
    buildPayload: () => getPrivateBookmarksPayload(),
    applyRemote: async (_cfg, remoteData) => {
      if (remoteData && typeof remoteData === "object") {
        await applyRemotePrivateBookmarks(remoteData);
      }
    }
  }
};

function isDefaultExtraPayload(key, localPayload) {
  const spec = WEBDAV_EXTRA_SECTION_SPECS[key];
  const defaultPayload = spec && Object.prototype.hasOwnProperty.call(spec, "defaultPayload")
    ? spec.defaultPayload
    : spec?.buildPayload(defaultConfig);
  return stableSerialize(localPayload) === stableSerialize(defaultPayload);
}

async function syncExtraJsonSection({ key, fileUrl, headers, buildPayload, lastHashes, lastUpdatedAts = {}, applyRemote, remoteRes: preloadedRemoteRes = null }) {
  const maxAttempts = 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const localPayload = buildPayload();
    const localHash = await hashExtraPayload(localPayload);
    const remoteRes = (attempt === 0 && preloadedRemoteRes) ? preloadedRemoteRes : await webdavGetJsonFile(fileUrl, headers);
    if (!remoteRes.ok) return { changed: false, conflict: false };

    const prevUpdatedAt = Number(lastUpdatedAts[key] || 0) || 0;

    if (remoteRes.notFound) {
      const now = Date.now();
      const putRes = await webdavPutJsonFile(fileUrl, headers, {
        updatedAt: now,
        data: localPayload
      }, { ifNoneMatch: "*" });
      if (putRes.preconditionFailed && attempt + 1 < maxAttempts) {
        webdavDebugLog("412 precondition failed on create; retrying", { key, attempt: attempt + 1 });
        continue;
      }
      if (putRes.ok) {
        lastHashes[key] = localHash;
        lastUpdatedAts[key] = Math.max(prevUpdatedAt, now);
      }
      return { changed: false, conflict: false };
    }

    const r = remoteRes.data;
    const remoteHash = r && r.data !== undefined ? await hashExtraPayload(r.data) : "";
    const remoteUpdatedAt = Number(r?.updatedAt || 0) || 0;

    if (remoteHash === localHash) {
      lastHashes[key] = localHash;
      if (remoteUpdatedAt > prevUpdatedAt) {
        lastUpdatedAts[key] = remoteUpdatedAt;
      }
      return { changed: false, conflict: false };
    }

    if (prevUpdatedAt > 0 && remoteUpdatedAt > 0 && remoteUpdatedAt < prevUpdatedAt) {
      webdavDebugLog("stale/rolled-back remote version detected", {
        key,
        remoteUpdatedAt,
        prevUpdatedAt,
        remoteHash,
        localHash
      });
      return {
        changed: false,
        conflict: true,
        remoteUpdatedAt,
        localHash,
        remoteHash,
        reason: "stale-remote-version"
      };
    }

    const lastHash = lastHashes[key] || "";
    const remoteChanged = !!r && r.data !== undefined && remoteHash !== lastHash;
    const localChanged = localHash !== lastHash;

    webdavDebugLog("extra section check", {
      key,
      attempt: attempt + 1,
      localHash,
      remoteHash,
      lastHash,
      localChanged,
      remoteChanged,
      remoteUpdatedAt,
      prevUpdatedAt,
      etag: remoteRes.etag || null
    });

    if (!lastHash && r && r.data !== undefined && !isDefaultExtraPayload(key, localPayload)) {
      return {
        changed: false,
        conflict: true,
        remoteUpdatedAt: remoteUpdatedAt || null,
        localHash,
        remoteHash
      };
    }

    if (lastHash && remoteChanged && localChanged) {
      return {
        changed: false,
        conflict: true,
        remoteUpdatedAt: remoteUpdatedAt || null,
        localHash,
        remoteHash
      };
    }

    if (remoteChanged && (!localChanged || !lastHash)) {
      await applyRemote(r.data);
      lastHashes[key] = await hashExtraPayload(buildPayload());
      if (remoteUpdatedAt > 0) {
        lastUpdatedAts[key] = Math.max(prevUpdatedAt, remoteUpdatedAt);
      }
      return { changed: true, conflict: false };
    }

    if (localChanged || localHash !== remoteHash) {
      const now = Math.max(Date.now(), prevUpdatedAt + 1);
      const putRes = await webdavPutJsonFile(fileUrl, headers, {
        updatedAt: now,
        data: localPayload
      }, { ifMatch: remoteRes.etag || "" });
      if (putRes.preconditionFailed && attempt + 1 < maxAttempts) {
        webdavDebugLog("412 precondition failed on update; retrying", { key, attempt: attempt + 1 });
        continue;
      }
      if (putRes.ok) {
        lastHashes[key] = localHash;
        lastUpdatedAts[key] = Math.max(prevUpdatedAt, now);
      }
    } else {
      lastHashes[key] = localHash;
    }
    return { changed: false, conflict: false };
  }
  return { changed: false, conflict: false };
}

function shouldSyncExtraPart(enabled, mode, { includeManual = false, manualOnly = false } = {}) {
  if (!enabled) return false;
  const isManual = mode === "manual";
  if (manualOnly) return isManual;
  return isManual ? includeManual : true;
}

const ensuredWebdavDirs = new Set();

async function runWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const workerCount = Math.min(Math.max(1, limit), list.length);
  let nextIndex = 0;
  const results = new Array(list.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < list.length) {
        const idx = nextIndex++;
        results[idx] = await worker(list[idx], idx);
      }
    })
  );
  return results;
}

async function ensureWebdavBackupDirs(backupsRootUrl, backupTypes, headers, { forceCheck = false } = {}) {
  const ensureSingleDir = async (dirUrl) => {
    try {
      const checkRes = await fetchWithTimeout(dirUrl, {
        method: "PROPFIND",
        headers: { Depth: "0", ...headers }
      });
      if (checkRes.status === 404 || checkRes.status === 405 || checkRes.status === 501) {
        const mkRes = await fetchWithTimeout(dirUrl, { method: "MKCOL", headers });
        if (mkRes.ok || mkRes.status === 405) {
          ensuredWebdavDirs.add(dirUrl);
        }
      } else if (checkRes.ok || checkRes.status === 207) {
        ensuredWebdavDirs.add(dirUrl);
      }
    } catch {}
  };

  const parentUrl = `${backupsRootUrl}/`;
  if (forceCheck || !ensuredWebdavDirs.has(parentUrl)) {
    await ensureSingleDir(parentUrl);
  }

  const childUrls = backupTypes.map(t => `${backupsRootUrl}/${t}/`);
  const pendingChildren = forceCheck
    ? childUrls
    : childUrls.filter(dirUrl => !ensuredWebdavDirs.has(dirUrl));
  if (pendingChildren.length === 0) return;

  await runWithConcurrency(pendingChildren, 3, ensureSingleDir);
}

export async function syncWebdavFolderExtrasLocked(config = null, options = {}) {
  const currentConfig = config || await loadConfig();
  if (!currentConfig || currentConfig.sync?.type !== "webdav" || currentConfig.sync?.webdavMode !== "folder") {
    return { ok: true, skipped: true };
  }

  const folderBase = resolveWebdavFolderBaseUrl(currentConfig.sync.serverUrl, currentConfig.sync.webdavFolderPath);
  if (!folderBase) return { ok: false, reason: "invalid-url" };

  const backupsOnly = !!options?.backupsOnly;
  const syncConfigEnabled = backupsOnly ? false : shouldSyncExtraPart(currentConfig.sync.webdavSyncConfig !== false, currentConfig.sync.webdavConfigMode, options);
  const syncWidgetsEnabled = backupsOnly ? false : shouldSyncExtraPart(currentConfig.sync.webdavSyncWidgets !== false, currentConfig.sync.webdavWidgetsMode, options);
  const syncBackgroundEnabled = backupsOnly ? false : shouldSyncExtraPart(!!currentConfig.sync.webdavSyncBackground, currentConfig.sync.webdavBackgroundMode, options);
  const syncPrivateEnabled = backupsOnly ? false : shouldSyncExtraPart(!!currentConfig.sync.webdavSyncPrivate, currentConfig.sync.webdavPrivateMode, options);
  const syncBackupsEnabled = backupsOnly ? true : shouldSyncExtraPart(!!currentConfig.sync.webdavSyncBackups, currentConfig.sync.webdavBackupsMode, options);

  if (!syncConfigEnabled && !syncWidgetsEnabled && !syncBackgroundEnabled && !syncPrivateEnabled && !syncBackupsEnabled) {
    return { ok: true, skipped: true, configChanged: false };
  }
  if (syncPrivateEnabled) {
    await loadPrivateBookmarks();
  }

  const resolvedCfg = buildSyncConfigFromConfig(currentConfig);
  const credentials = options?.credentials?.ok
    ? options.credentials
    : await resolveSyncCredentials(resolvedCfg, "syncWebdavFolderExtras");
  if (!credentials.ok) return credentials;

  const headers = {};
  applyWebdavCompatibilityHeaders(headers, resolvedCfg);
  if (credentials.password) {
    headers["Authorization"] = safeBasicAuthHeader(credentials.username || "", credentials.password);
  }

  let configChanged = false;
  let conflictsChanged = false;
  if (!currentConfig.sync.lastSyncedExtraHashes || typeof currentConfig.sync.lastSyncedExtraHashes !== "object") {
    currentConfig.sync.lastSyncedExtraHashes = {};
  }
  if (!currentConfig.sync.lastSeenExtraUpdatedAt || typeof currentConfig.sync.lastSeenExtraUpdatedAt !== "object") {
    currentConfig.sync.lastSeenExtraUpdatedAt = {};
  }
  if (!currentConfig.sync.webdavExtraConflicts || typeof currentConfig.sync.webdavExtraConflicts !== "object") {
    currentConfig.sync.webdavExtraConflicts = {};
  }
  const lastHashes = currentConfig.sync.lastSyncedExtraHashes;
  const lastUpdatedAts = currentConfig.sync.lastSeenExtraUpdatedAt;
  const extraEnabledMap = {
    config: syncConfigEnabled,
    widgets: syncWidgetsEnabled,
    background: syncBackgroundEnabled,
    private: syncPrivateEnabled
  };

  const enabledSpecs = Object.entries(WEBDAV_EXTRA_SECTION_SPECS).filter(([key]) => extraEnabledMap[key]);
  const prefetchedSections = await Promise.all(
    enabledSpecs.map(async ([key, spec]) => {
      const fileUrl = `${folderBase}/${spec.filename}`;
      const remoteRes = await webdavGetJsonFile(fileUrl, headers);
      return [key, { spec, fileUrl, remoteRes }];
    })
  );

  for (const [key, { spec, fileUrl, remoteRes }] of prefetchedSections) {
    const res = await syncExtraJsonSection({
      key,
      fileUrl,
      headers,
      remoteRes,
      buildPayload: () => spec.buildPayload(currentConfig),
      lastHashes,
      lastUpdatedAts,
      applyRemote: (remoteData) => spec.applyRemote(currentConfig, remoteData)
    });
    if (res.changed) configChanged = true;
    if (res.conflict) {
      currentConfig.sync[spec.syncFlag] = false;
      currentConfig.sync.webdavExtraConflicts[key] = {
        detectedAt: Date.now(),
        remoteUpdatedAt: res.remoteUpdatedAt,
        localHash: res.localHash,
        remoteHash: res.remoteHash
      };
      conflictsChanged = true;
    }
  }

  // 4. backups/ (<folder>/backups/<type>/<filename> + <folder>/backups/index.json)
  if (syncBackupsEnabled) {
    try {
      await withAutoBackupLock(async () => {
        const retentionDays = Math.max(1, Number(currentConfig.backups?.remoteRetentionDays ?? currentConfig.backups?.retentionDays) || 14);
        const backupsRootUrl = `${folderBase}/backups`;
        const backupTypes = Object.keys(WEBDAV_BACKUP_STORAGE_KEYS);

        const backupStorage = await batchStorageGet([
          WEBDAV_BACKUP_STORAGE_KEYS.bookmarks,
          WEBDAV_BACKUP_STORAGE_KEYS.config
        ]);
        const localBackups = {
          bookmarks: Array.isArray(backupStorage[WEBDAV_BACKUP_STORAGE_KEYS.bookmarks]) ? backupStorage[WEBDAV_BACKUP_STORAGE_KEYS.bookmarks] : [],
          config: Array.isArray(backupStorage[WEBDAV_BACKUP_STORAGE_KEYS.config]) ? backupStorage[WEBDAV_BACKUP_STORAGE_KEYS.config] : []
        };

        const indexUrl = `${backupsRootUrl}/index.json`;
        const remoteIndexRes = await webdavGetJsonFile(indexUrl, headers);
        if (remoteIndexRes.ok && remoteIndexRes.notFound) {
          await ensureWebdavBackupDirs(backupsRootUrl, backupTypes, headers);
        }
        if (remoteIndexRes.ok) {
          const remoteIndex = remoteIndexRes.data?.data || {};
          const nextLocalBackups = {};
          const nextIndex = {};
          let localChanged = false;

          const stripData = (entry) => {
            const { data: _d, ...meta } = entry;
            return meta;
          };

          for (const type of backupTypes) {
            const localList = localBackups[type];
            const remoteMetaList = Array.isArray(remoteIndex[type]) ? remoteIndex[type] : [];
            const filteredLocalList = localList.filter(e => typeof e.data === "string" || remoteMetaList.some(r => r.filename === e.filename));
            const localByName = new Map(filteredLocalList.map(e => [e.filename, e]));
            const remoteByName = new Map(remoteMetaList.map(e => [e.filename, e]));

            const mergedMeta = mergeBackupArrays(
              filteredLocalList.map(stripData),
              remoteMetaList,
              retentionDays
            );
            const keptNames = new Set(mergedMeta.map(e => e.filename));

            // Upload new local backups not yet on remote (bounded concurrency)
            const failedUploadNames = new Set();
            const uploadTargets = mergedMeta
              .map(meta => ({ meta, localEntry: localByName.get(meta.filename) }))
              .filter(({ meta, localEntry }) => !remoteByName.has(meta.filename) && localEntry && typeof localEntry.data === "string");

            await runWithConcurrency(uploadTargets, 4, async ({ meta, localEntry: entry }) => {
              const fileUrl = `${backupsRootUrl}/${type}/${encodeURIComponent(entry.filename)}`;
              try {
                const putOptions = {
                  method: "PUT",
                  headers: { "Content-Type": "application/json", ...headers },
                  body: typeof entry.data === "string" ? entry.data : JSON.stringify(entry.data || {})
                };
                let putRes = await fetchWithTimeout(fileUrl, putOptions);
                if (putRes.status === 404 || putRes.status === 409) {
                  ensuredWebdavDirs.delete(`${backupsRootUrl}/${type}/`);
                  await ensureWebdavBackupDirs(backupsRootUrl, [type], headers, { forceCheck: true });
                  putRes = await fetchWithTimeout(fileUrl, putOptions);
                }
                if (!putRes.ok) {
                  console.warn(`syncWebdavFolderExtras: backup upload failed (${putRes.status}) for ${entry.filename}`);
                  failedUploadNames.add(meta.filename);
                }
              } catch (err) {
                console.warn(`syncWebdavFolderExtras: backup upload failed for ${entry.filename}`, err);
                failedUploadNames.add(meta.filename);
              }
            });

            // Delete expired remote backups that were pruned by retentionDays (bounded concurrency)
            const deleteTargets = remoteMetaList.filter(rMeta => !keptNames.has(rMeta.filename) && isSafeBackupFilename(rMeta.filename));
            await runWithConcurrency(deleteTargets, 4, async (rMeta) => {
              const fileUrl = `${backupsRootUrl}/${type}/${encodeURIComponent(rMeta.filename)}`;
              try {
                await fetchWithTimeout(fileUrl, { method: "DELETE", headers });
              } catch {}
            });

            // Reconstruct local list: keep local backups with data (marking syncedToRemote) and index remote-only entries
            const finalLocalList = [];
            for (const meta of mergedMeta) {
              if (localByName.has(meta.filename)) {
                const localEntry = localByName.get(meta.filename);
                if (typeof localEntry.data === "string") {
                  const isOnRemote = !failedUploadNames.has(meta.filename);
                  finalLocalList.push({ ...localEntry, syncedToRemote: isOnRemote });
                } else {
                  finalLocalList.push(localEntry);
                }
              } else {
                finalLocalList.push({ ...meta, remoteOnly: true });
              }
            }

            if (stableSerialize(finalLocalList.map(stripData)) !== stableSerialize(localList.map(stripData))) {
              localChanged = true;
            }
            nextLocalBackups[type] = finalLocalList;
            nextIndex[type] = mergedMeta.filter(meta => !failedUploadNames.has(meta.filename));
          }

          if (localChanged) {
            await chrome.storage.local.set({
              [WEBDAV_BACKUP_STORAGE_KEYS.bookmarks]: nextLocalBackups.bookmarks,
              [WEBDAV_BACKUP_STORAGE_KEYS.config]: nextLocalBackups.config
            });
          }

          if (remoteIndexRes.notFound || stableSerialize(nextIndex) !== stableSerialize(remoteIndex)) {
            const putIndexOpts = remoteIndexRes.notFound
              ? { ifNoneMatch: "*" }
              : { ifMatch: remoteIndexRes.etag || "" };
            const indexNow = Math.max(Date.now(), Number(lastUpdatedAts.backupsIndex || 0) + 1);
            let putIndexRes = await webdavPutJsonFile(indexUrl, headers, {
              updatedAt: indexNow,
              data: nextIndex
            }, putIndexOpts);
            if (putIndexRes.preconditionFailed) {
              webdavDebugLog("backups/index.json 412 precondition failed; re-fetching and re-merging");
              const retryRemoteRes = await webdavGetJsonFile(indexUrl, headers);
              if (retryRemoteRes.ok) {
                const retryRemoteIndex = retryRemoteRes.data?.data || {};
                const retryIndex = {};
                for (const type of backupTypes) {
                  const localMeta = nextLocalBackups[type].filter(e => typeof e.data === "string").map(stripData);
                  const retryRemoteMeta = Array.isArray(retryRemoteIndex[type]) ? retryRemoteIndex[type] : [];
                  retryIndex[type] = mergeBackupArrays(localMeta, retryRemoteMeta, retentionDays);
                }
                const retryNow = Math.max(Date.now(), Number(retryRemoteRes.data?.updatedAt || 0) + 1);
                putIndexRes = await webdavPutJsonFile(indexUrl, headers, {
                  updatedAt: retryNow,
                  data: retryIndex
                }, retryRemoteRes.notFound ? { ifNoneMatch: "*" } : { ifMatch: retryRemoteRes.etag || "" });
                if (putIndexRes.ok) {
                  lastUpdatedAts.backupsIndex = retryNow;
                }
              }
            } else if (putIndexRes.ok) {
              lastUpdatedAts.backupsIndex = indexNow;
            }
          }
        }
      });
    } catch (err) {
      console.warn("syncWebdavFolderExtras: backups sync failed", err);
    }
  }

  currentConfig.sync.lastFolderExtrasSync = Date.now();
  await saveConfig(currentConfig);

  if (configChanged && typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent("simpledial:config-synced", { detail: { config: currentConfig } }));
  }
  if (conflictsChanged) {
    emitSyncStatusChanged(currentConfig);
  }

  return { ok: true, configChanged, conflictsChanged };
}

export async function resolveWebdavExtraConflict(key, resolution) {
  const spec = WEBDAV_EXTRA_SECTION_SPECS[key];
  if (!spec) {
    return { ok: false, reason: "invalid-extra-key" };
  }

  return await withSyncLock(async () => {
    const config = await loadConfig();
    if (!config || config.sync?.type !== "webdav" || config.sync?.webdavMode !== "folder") {
      return { ok: false, reason: "webdav-folder-not-active" };
    }
    if (!config.sync.lastSyncedExtraHashes || typeof config.sync.lastSyncedExtraHashes !== "object") {
      config.sync.lastSyncedExtraHashes = {};
    }
    if (!config.sync.lastSeenExtraUpdatedAt || typeof config.sync.lastSeenExtraUpdatedAt !== "object") {
      config.sync.lastSeenExtraUpdatedAt = {};
    }
    if (!config.sync.webdavExtraConflicts || typeof config.sync.webdavExtraConflicts !== "object") {
      config.sync.webdavExtraConflicts = {};
    }

    if (resolution === "keep-disabled") {
      config.sync[spec.syncFlag] = false;
      delete config.sync.webdavExtraConflicts[key];
      await saveConfig(config);
      emitSyncStatusChanged(config);
      return { ok: true, resolution };
    }

    let folderBase;
    let headers;
    try {
      ({ folderBase, headers } = await buildWebdavFolderRequestContext("resolveWebdavExtraConflict"));
    } catch (err) {
      return { ok: false, reason: err?.message || "credentials-error" };
    }
    const fileUrl = `${folderBase}/${spec.filename}`;

    if (key === "private") {
      await loadPrivateBookmarks();
    }

    if (resolution === "remote") {
      const remoteRes = await webdavGetJsonFile(fileUrl, headers);
      if (!remoteRes.ok || remoteRes.notFound || remoteRes.data?.data === undefined) {
        return { ok: false, reason: remoteRes.notFound ? "not-found" : "http-error", status: remoteRes.status };
      }
      await spec.applyRemote(config, remoteRes.data.data);
      config.sync.lastSyncedExtraHashes[key] = await hashExtraPayload(spec.buildPayload(config));
      config.sync.lastSeenExtraUpdatedAt[key] = Number(remoteRes.data.updatedAt || 0) || 0;
      config.sync[spec.syncFlag] = true;
      delete config.sync.webdavExtraConflicts[key];
      config.sync.lastFolderExtrasSync = Date.now();
      await saveConfig(config);
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent("simpledial:config-synced", { detail: { config } }));
      }
      emitSyncStatusChanged(config);
      return { ok: true, resolution, configChanged: true };
    }

    if (resolution === "local") {
      const localPayload = spec.buildPayload(config);
      const prevUpdatedAt = Number(config.sync.lastSeenExtraUpdatedAt[key] || 0) || 0;
      const now = Math.max(Date.now(), prevUpdatedAt + 1);
      const putRes = await webdavPutJsonFile(fileUrl, headers, {
        updatedAt: now,
        data: localPayload
      });
      if (!putRes.ok) {
        return { ok: false, reason: "http-error", status: putRes.status };
      }
      config.sync.lastSyncedExtraHashes[key] = await hashExtraPayload(localPayload);
      config.sync.lastSeenExtraUpdatedAt[key] = now;
      config.sync[spec.syncFlag] = true;
      delete config.sync.webdavExtraConflicts[key];
      config.sync.lastFolderExtrasSync = Date.now();
      await saveConfig(config);
      emitSyncStatusChanged(config);
      return { ok: true, resolution };
    }

    return { ok: false, reason: "invalid-resolution" };
  });
}

async function buildWebdavFolderRequestContext(operationName) {
  const config = await loadConfig();
  if (!config || config.sync?.type !== "webdav" || config.sync?.webdavMode !== "folder") {
    throw new Error("webdav-folder-not-active");
  }
  const folderBase = resolveWebdavFolderBaseUrl(config.sync.serverUrl, config.sync.webdavFolderPath);
  if (!folderBase) throw new Error("invalid-url");

  const resolvedCfg = buildSyncConfigFromConfig(config);
  const credentials = await resolveSyncCredentials(resolvedCfg, operationName);
  if (!credentials.ok) {
    throw new Error(credentials.reason || "credentials-error");
  }

  const headers = {};
  applyWebdavCompatibilityHeaders(headers, resolvedCfg);
  if (credentials.password) {
    headers["Authorization"] = safeBasicAuthHeader(credentials.username || "", credentials.password);
  }
  return { folderBase, headers };
}

export async function fetchRemoteWebdavBackupData(type, filename) {
  if (!isSafeBackupFilename(filename)) {
    throw new Error("Invalid backup filename");
  }
  const { folderBase, headers } = await buildWebdavFolderRequestContext("fetchRemoteWebdavBackupData");
  const safeType = encodeURIComponent(String(type || "bookmarks"));
  const safeFilename = encodeURIComponent(String(filename || ""));
  const fileUrl = `${folderBase}/backups/${safeType}/${safeFilename}`;
  const res = await fetchWithTimeout(fileUrl, { method: "GET", cache: "no-cache", headers });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return await res.text();
}

let remoteBackupDeleteInFlight = false;

export async function deleteRemoteWebdavBackup(type, filename, options = {}) {
  if (!isSafeBackupFilename(filename)) {
    return { ok: false, filename, reason: "invalid-filename" };
  }
  if (remoteBackupDeleteInFlight) {
    return { ok: false, filename, inProgress: true };
  }
  remoteBackupDeleteInFlight = true;
  try {
    const run = async () => {
      const resolvedType = String(type || "bookmarks");
      const { folderBase, headers } = await buildWebdavFolderRequestContext("deleteRemoteWebdavBackup");
      const safeType = encodeURIComponent(resolvedType);
      const safeFilename = encodeURIComponent(String(filename || ""));
      const fileUrl = `${folderBase}/backups/${safeType}/${safeFilename}`;

      const delRes = await fetchWithTimeout(fileUrl, { method: "DELETE", headers });
      const notFoundOnRemote = delRes.status === 404;
      if (!delRes.ok && !notFoundOnRemote) {
        throw new Error(`HTTP ${delRes.status}`);
      }

      const indexUrl = `${folderBase}/backups/index.json`;
      const remoteIndexRes = await webdavGetJsonFile(indexUrl, headers);
      if (remoteIndexRes.ok && !remoteIndexRes.notFound && remoteIndexRes.data?.data && typeof remoteIndexRes.data.data === "object") {
        const nextData = { ...remoteIndexRes.data.data };
        if (Array.isArray(nextData[resolvedType])) {
          nextData[resolvedType] = nextData[resolvedType].filter(entry => entry?.filename !== filename);
        }
        const putRes = await webdavPutJsonFile(indexUrl, headers, {
          updatedAt: Date.now(),
          data: nextData
        });
        if (!putRes.ok) {
          throw new Error(`HTTP ${putRes.status ?? "?"}`);
        }
      }

      return { ok: true, filename, notFoundOnRemote };
    };
    return options?.skipSyncLock ? await run() : await withSyncLock(run);
  } finally {
    remoteBackupDeleteInFlight = false;
  }
}

let remoteBackupsFetchInFlight = false;

export async function syncWebdavFolderExtras(config = null, options = {}) {
  const isManual = !!(options?.backupsOnly || options?.manualOnly);
  if (isManual && remoteBackupsFetchInFlight) {
    return { ok: false, inProgress: true };
  }
  if (isManual) {
    remoteBackupsFetchInFlight = true;
  }
  try {
    const res = await withSyncLock(
      () => syncWebdavFolderExtrasLocked(config, options),
      isManual ? { ifAvailable: true } : {}
    );
    if (res?.skipped && res?.ok !== true) {
      return { ok: false, inProgress: true };
    }
    return res;
  } finally {
    if (isManual) {
      remoteBackupsFetchInFlight = false;
      resetSyncLoopTimer();
    }
  }
}
