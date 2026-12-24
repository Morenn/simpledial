import { state, saveState, isStackItem } from "./state.js";
import { loadConfig, updateLastSyncTime } from "./config.js";
import {
  withSyncLock,
  toPositiveFiniteTimestamp,
  setLastSyncErrorReason,
  ensureNoTrailingSlash,
  normalizeWebdavUrl,
  resolveWebdavFolderBaseUrl
} from "./sync-state.js";
import {
  getSyncFetchUrl,
  maybeOpenAuthRedirectTab,
  getAuthRedirectInfo,
  fetchWithTimeout,
  REMOTE_MARKER_HEADERS,
  REMOTE_MARKER_TYPES,
  isValidRemoteMarker,
  applyRemoteMarkerToConfig,
  resetRemoteMarkerStateIfUrlChanged,
  getRemoteChangeMarker,
  buildSyncConfigFromConfig,
  loadSyncConfig,
  safeBasicAuthHeader,
  applyWebdavCompatibilityHeaders,
  isValidHttpSyncUrl,
  resolveSyncCredentials
} from "./sync-http.js";
import {
  syncReadDetailed,
  syncWriteDetailed,
  clearQueuedSyncWriteState,
  loadLocalTombstoneState,
  saveLocalTombstoneState,
  sanitizeTombstonesMap,
  generateDbUid,
  getGroupsHash,
  hasMeaningfulGroups,
  getRecordActivityTimestamp,
  collectLocalRecordIds,
  syncNow
} from "./sync.js";

export async function probeSupportedRemoteMarkers(cfg = null, options = {}) {
  const resolvedCfg = cfg || await loadSyncConfig();
  if (!resolvedCfg || resolvedCfg.type === 'browser') {
    return null;
  }

  const url = getSyncFetchUrl(resolvedCfg.url, resolvedCfg.type, resolvedCfg);
  const credentials = options?.credentials?.ok
    ? options.credentials
    : await resolveSyncCredentials(resolvedCfg, 'syncRead');
  if (!credentials.ok) {
    return null;
  }

  const headers = {};
  applyWebdavCompatibilityHeaders(headers, resolvedCfg);
  const credUser = credentials.username || '';
  const credPass = credentials.password || '';
  if (credPass) {
    headers['Authorization'] = safeBasicAuthHeader(credUser, credPass);
  }

  try {
    const res = await fetchWithTimeout(url, { method: 'HEAD', cache: 'no-store', headers }, 5000);
    if (!res.ok) return null;

    const support = {};
    for (const type of REMOTE_MARKER_TYPES) {
      support[type] = isValidRemoteMarker(type, res.headers.get(REMOTE_MARKER_HEADERS[type]));
    }
    return support;
  } catch {
    return null;
  }
}

async function createWebdavFolderRecursive(serverUrl, folderPath, headers) {
  const base = ensureNoTrailingSlash(normalizeWebdavUrl((serverUrl || "").trim()));
  const segments = String(folderPath || "").trim().replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (!base || segments.length === 0) {
    return { ok: false, reason: 'folder-create-failed', status: 409 };
  }

  let current = base;
  for (const seg of segments) {
    current = `${current}/${seg}`;
    const mkRes = await fetchWithTimeout(`${current}/`, { method: "MKCOL", headers });
    if (mkRes.status === 401 || mkRes.status === 403) {
      return { ok: false, reason: 'auth', status: mkRes.status };
    }
    // 405 Method Not Allowed usually means the collection already exists on WebDAV
    if (!mkRes.ok && mkRes.status !== 405) {
      return { ok: false, reason: 'folder-create-failed', status: mkRes.status };
    }
  }
  return { ok: true };
}

async function testWebdavFolderPermissions(folderBaseUrl, headers, serverUrl = "", folderPath = "") {
  const folderCheckUrl = `${folderBaseUrl}/`;
  const checkRes = await fetchWithTimeout(folderCheckUrl, {
    method: "PROPFIND",
    headers: { Depth: "0", ...headers }
  });

  const redirectInfo = getAuthRedirectInfo(folderCheckUrl, checkRes);
  if (redirectInfo) {
    await maybeOpenAuthRedirectTab(redirectInfo.redirectUrl);
    return { ok: false, ...redirectInfo };
  }

  if (checkRes.status === 401 || checkRes.status === 403) {
    return { ok: false, reason: 'auth', status: checkRes.status };
  }

  if (checkRes.status === 404) {
    const mkcolRes = await fetchWithTimeout(folderCheckUrl, {
      method: "MKCOL",
      headers
    });
    if (mkcolRes.status === 401 || mkcolRes.status === 403) {
      return { ok: false, reason: 'auth', status: mkcolRes.status };
    }
    if (mkcolRes.status === 409 && folderPath) {
      const recRes = await createWebdavFolderRecursive(serverUrl, folderPath, headers);
      if (!recRes.ok) return recRes;
    } else if (!mkcolRes.ok && mkcolRes.status !== 405) {
      return { ok: false, reason: 'folder-create-failed', status: mkcolRes.status };
    }
  } else if (!checkRes.ok && checkRes.status !== 207 && checkRes.status !== 405) {
    return { ok: false, reason: 'http-error', status: checkRes.status };
  }

  const probeUrl = `${folderBaseUrl}/.simple-dial-permission-test.tmp`;
  const probeBody = JSON.stringify({ probe: true, ts: Date.now() });
  const putRes = await fetchWithTimeout(probeUrl, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...headers },
    body: probeBody
  });
  if (putRes.status === 401 || putRes.status === 403) {
    return { ok: false, reason: 'auth', status: putRes.status };
  }
  if (!putRes.ok) {
    return { ok: false, reason: 'folder-not-writable', status: putRes.status };
  }

  const getRes = await fetchWithTimeout(probeUrl, {
    method: "GET",
    cache: "no-cache",
    headers
  });
  if (getRes.status === 401 || getRes.status === 403) {
    return { ok: false, reason: 'auth', status: getRes.status };
  }
  if (!getRes.ok) {
    return { ok: false, reason: 'folder-not-readable', status: getRes.status };
  }

  let deleteSupported = true;
  try {
    const delRes = await fetchWithTimeout(probeUrl, { method: "DELETE", headers });
    deleteSupported = delRes.ok || delRes.status === 404;
  } catch {
    deleteSupported = false;
  }

  return { ok: true, reason: 'folder-ready', folderUrl: folderBaseUrl, deleteSupported };
}

export async function testSyncConnection(url, username = '', password = '', type = 'direct', options = {}) {
  const webdavMode = options?.webdavMode === 'folder' ? 'folder' : 'file';
  const webdavFolderPath = options?.webdavFolderPath || '';
  const cfgObj = { type, webdavMode, webdavFolderPath };

  try {
    const endpoint = getSyncFetchUrl(url, type, cfgObj);

    // Validate URL format and restrict to http/https
    if (!isValidHttpSyncUrl(endpoint)) {
      return { ok: false, reason: 'invalid-url' };
    }

    const headers = {};
    applyWebdavCompatibilityHeaders(headers, { type });
    if (password) {
      try {
        headers['Authorization'] = safeBasicAuthHeader(username, password);
      } catch (e) {
        return { ok: false, reason: 'auth-encoding-failed' };
      }
    }

    if (type === 'webdav' && webdavMode === 'folder') {
      const folderBase = resolveWebdavFolderBaseUrl(url, webdavFolderPath);
      return await testWebdavFolderPermissions(folderBase, headers, url, webdavFolderPath);
    }

    const res = await fetchWithTimeout(endpoint, {
      method: "GET",
      cache: "no-cache",
      headers
    });

    const redirectInfo = getAuthRedirectInfo(endpoint, res);
    if (redirectInfo) {
      await maybeOpenAuthRedirectTab(redirectInfo.redirectUrl);
      return { ok: false, ...redirectInfo };
    }

    if (res.ok) return { ok: true, reason: 'ok' };
    if (res.status === 404) return { ok: true, reason: 'not-found-will-create' };
    if (res.status === 401 || res.status === 403) {
      return { ok: false, reason: 'auth', status: res.status };
    }
    return { ok: false, reason: 'http-error', status: res.status };
  } catch (e) {
    if (e.message === 'auth-encoding-failed') {
      return { ok: false, reason: 'auth-encoding-failed' };
    }
    if (e.name === 'AbortError') {
      return { ok: false, reason: 'timeout' };
    }

    // Some external auth proxies complete login via browser redirect flow.
    // If fetch is blocked by CORS before redirect info is exposed, open endpoint
    // directly so the user can authenticate in a regular tab.
    const endpoint = getSyncFetchUrl(url, type, cfgObj);
    if (!isValidHttpSyncUrl(endpoint)) {
      return { ok: false, reason: 'invalid-url' };
    }
    const opened = await maybeOpenAuthRedirectTab(endpoint);
    if (opened) {
      return { ok: false, reason: 'auth-redirect', redirectUrl: endpoint };
    }

    // A CORS block and a real DNS/network failure both throw a generic
    // TypeError here — the browser doesn't expose which one happened.
    return { ok: false, reason: 'network-or-cors' };
  }
}

export async function requestHostPermission(url, type = 'direct') {
  const normalizedUrl = getSyncFetchUrl(url, type);

  try {
    const parsed = new URL(normalizedUrl);
    const origin = `${parsed.protocol}//${parsed.host}/*`;
    const granted = await chrome.permissions.request({
      origins: [origin]
    });
    return granted;
  } catch (e) {
    console.warn('requestHostPermission: invalid URL', normalizedUrl, e);
    return false;
  }
}

export function findAmbiguousLocalOnlyRecords(localGroups = [], localTags = [], cloudGroups = [], cloudTags = [], tombstonePrunedBefore = 0) {
  if (!(tombstonePrunedBefore > 0)) return [];
  const cloudIds = collectLocalRecordIds(cloudGroups, cloudTags);
  const ambiguous = [];

  for (const group of (localGroups || [])) {
    if (!group?.id) continue;
    if (!group.deleted && !cloudIds.has(group.id) && getRecordActivityTimestamp(group) <= tombstonePrunedBefore) {
      ambiguous.push({
        kind: "group",
        id: group.id,
        groupId: group.id,
        groupName: group.name || "",
        title: group.name || group.id,
        url: "",
        updatedAt: getRecordActivityTimestamp(group)
      });
    }
    for (const sec of (group.sections || [])) {
      if (sec?.id && !sec.deleted && !cloudIds.has(sec.id) && getRecordActivityTimestamp(sec) <= tombstonePrunedBefore) {
        ambiguous.push({
          kind: "section",
          id: sec.id,
          groupId: group.id,
          groupName: group.name || "",
          title: sec.name || sec.title || sec.id,
          url: "",
          updatedAt: getRecordActivityTimestamp(sec)
        });
      }
    }
    for (const item of (group.items || [])) {
      if (!item?.id) continue;
      if (!item.deleted && !cloudIds.has(item.id) && getRecordActivityTimestamp(item) <= tombstonePrunedBefore) {
        ambiguous.push({
          kind: isStackItem(item) ? "stack" : "bookmark",
          id: item.id,
          groupId: group.id,
          groupName: group.name || "",
          title: item.title || item.url || item.id,
          url: item.url || "",
          updatedAt: getRecordActivityTimestamp(item)
        });
      }
      if (isStackItem(item)) {
        for (const child of (item.children || [])) {
          if (child?.id && !child.deleted && !cloudIds.has(child.id) && getRecordActivityTimestamp(child) <= tombstonePrunedBefore) {
            ambiguous.push({
              kind: "bookmark",
              id: child.id,
              groupId: group.id,
              stackId: item.id,
              groupName: group.name || "",
              title: child.title || child.url || child.id,
              url: child.url || "",
              updatedAt: getRecordActivityTimestamp(child)
            });
          }
        }
      }
    }
  }

  for (const tag of (localTags || [])) {
    if (tag?.id && !tag.deleted && !cloudIds.has(tag.id) && getRecordActivityTimestamp(tag) <= tombstonePrunedBefore) {
      ambiguous.push({
        kind: "tag",
        id: tag.id,
        groupId: "",
        groupName: "",
        title: tag.name || tag.id,
        url: "",
        updatedAt: getRecordActivityTimestamp(tag)
      });
    }
  }

  return ambiguous;
}

export function applyStaleResolutionToLocalData(groups = [], tags = [], ambiguousIds = new Set(), { mode, keepIdSet = new Set(), now = Date.now() }) {
  const isKeptInSelective = (id) => mode === "selective" && !!id && keepIdSet.has(id);
  const dropUnselected = (rec, forceKeep = false) => {
    if (!rec?.id || !ambiguousIds.has(rec.id)) return { keep: true, rec };
    if (mode === "selective" && (forceKeep || keepIdSet.has(rec.id))) {
      return { keep: true, rec: { ...rec, updatedAt: Math.max(Number(rec.updatedAt) || 0, now) } };
    }
    return { keep: false, rec };
  };

  const nextGroups = [];
  for (const group of (groups || [])) {
    const hasSelectedDescendant = mode === "selective" && (
      (group.sections || []).some(s => isKeptInSelective(s?.id)) ||
      (group.items || []).some(item =>
        isKeptInSelective(item?.id) ||
        (isStackItem(item) && (item.children || []).some(c => isKeptInSelective(c?.id)))
      )
    );
    const gRes = dropUnselected(group, hasSelectedDescendant);
    if (!gRes.keep) continue;
    const nextSections = Array.isArray(gRes.rec.sections)
      ? gRes.rec.sections.map(s => dropUnselected(s)).filter(r => r.keep).map(r => r.rec)
      : undefined;
    const nextItems = [];
    for (const item of (gRes.rec.items || [])) {
      const hasSelectedChild = mode === "selective" && isStackItem(item) && (item.children || []).some(c => isKeptInSelective(c?.id));
      const iRes = dropUnselected(item, hasSelectedChild);
      if (!iRes.keep) continue;
      if (isStackItem(iRes.rec)) {
        const nextChildren = (iRes.rec.children || []).map(c => dropUnselected(c)).filter(r => r.keep).map(r => r.rec);
        if (nextChildren.length === 0 && !iRes.rec.deleted) continue;
        nextItems.push({ ...iRes.rec, children: nextChildren });
      } else {
        nextItems.push(iRes.rec);
      }
    }
    const nextGroup = { ...gRes.rec, items: nextItems };
    if (nextSections !== undefined) nextGroup.sections = nextSections;
    nextGroups.push(nextGroup);
  }
  const nextTags = (tags || []).map(t => dropUnselected(t)).filter(r => r.keep).map(r => r.rec);
  return { groups: nextGroups, tags: nextTags };
}

export async function syncReadTest() {
  const result = await syncReadDetailed();
  if (result.ok) {
    result.supportedHeaders = await probeSupportedRemoteMarkers();
  }
  return result;
}

export async function syncWriteTest() {
  return await withSyncLock(async () => {
    const config = await loadConfig();
    const syncConfig = buildSyncConfigFromConfig(config);
    if (!syncConfig) {
      return { ok: false, reason: 'not-configured' };
    }

    if (syncConfig.type === 'webdav' && syncConfig.webdavMode === 'folder') {
      const folderBase = resolveWebdavFolderBaseUrl(syncConfig.url, syncConfig.webdavFolderPath);
      if (!isValidHttpSyncUrl(folderBase)) {
        return { ok: false, reason: 'invalid-url' };
      }
      const credentials = await resolveSyncCredentials(syncConfig, 'syncWriteTest');
      if (!credentials.ok) {
        return credentials;
      }
      const headers = {};
      applyWebdavCompatibilityHeaders(headers, syncConfig);
      if (credentials.password) {
        headers['Authorization'] = safeBasicAuthHeader(credentials.username || '', credentials.password);
      }
      const probeUrl = `${folderBase}/.simpledial-write-test-${Date.now()}.tmp`;
      try {
        const putRes = await fetchWithTimeout(probeUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'text/plain', ...headers },
          body: 'ok'
        });
        if (!putRes.ok) {
          if (putRes.status === 401 || putRes.status === 403) {
            return { ok: false, reason: 'auth', status: putRes.status };
          }
          return { ok: false, reason: 'http-error', status: putRes.status };
        }
        try {
          await fetchWithTimeout(probeUrl, { method: 'DELETE', headers });
        } catch {}
        return { ok: true, reason: 'ok' };
      } catch (e) {
        if (e.name === 'AbortError') return { ok: false, reason: 'timeout' };
        return { ok: false, reason: 'network-or-cors' };
      }
    }

    const tombstoneState = await loadLocalTombstoneState();
    const remote = await syncReadDetailed(syncConfig, { allowInitialize: false });
    if (remote.ok) {
      const localDbuid = tombstoneState.dbuid || "";
      const remoteDbuid = typeof remote.data?.dbuid === "string" ? remote.data.dbuid.trim() : "";
      if (remoteDbuid && localDbuid !== remoteDbuid) {
        return { ok: false, reason: 'dbuid-mismatch', localDbuid, remoteDbuid };
      }
      if (!syncConfig.lastSync && hasMeaningfulGroups(remote.data?.groups)) {
        return { ok: false, reason: 'protected-remote-data' };
      }
    } else if (remote.status !== 404) {
      return remote;
    }

    return await syncWriteDetailed(syncConfig, state.groups, state.tags, {
      dbuid: tombstoneState.dbuid,
      tombstones: tombstoneState.tombstones,
      tombstonePrunedBefore: tombstoneState.tombstonePrunedBefore
    });
  });
}

export async function syncForceUpload(sourceState = state) {
  return await withSyncLock(async () => {
    const config = await loadConfig();
    resetRemoteMarkerStateIfUrlChanged(config);
    const syncCfg = await loadSyncConfig();
    if (!syncCfg) {
      return { ok: false, reason: 'not-configured' };
    }

    const groups = Array.isArray(sourceState?.groups) ? sourceState.groups : state.groups;
    const tags = Array.isArray(sourceState?.tags) ? sourceState.tags : (Array.isArray(state.tags) ? state.tags : []);
    const epochNow = Date.now();
    const nextDbuid = generateDbUid();
    const writeResult = await syncWriteDetailed(
      { ...syncCfg, lastSync: epochNow },
      groups,
      tags,
      {
        skipBootstrapGuard: true,
        dbuid: nextDbuid,
        tombstones: {},
        tombstonePrunedBefore: epochNow
      }
    );
    if (!writeResult.ok) {
      setLastSyncErrorReason(writeResult.reason || 'sync-failed');
      return writeResult;
    }

    setLastSyncErrorReason(null);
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
    const nextTombstoneState = { dbuid: nextDbuid, tombstones: new Map(), tombstonePrunedBefore: epochNow };
    await saveLocalTombstoneState(nextTombstoneState);
    if (config.sync) {
      config.sync.pendingPurgedIds = [];
      config.sync.pausedReason = null;
      config.sync.consecutiveErrors = 0;
      config.sync.nextRetryAt = 0;
    }
    config.sync.lastSyncedLocalHash = await getGroupsHash(groups, tags, nextTombstoneState);
    await updateLastSyncTime(config);
    return { ok: true, reason: writeResult.reason || 'ok' };
  });
}

export async function syncForceDownload() {
  return await withSyncLock(async () => {
    const config = await loadConfig();
    resetRemoteMarkerStateIfUrlChanged(config);
    const syncCfg = await loadSyncConfig();
    if (!syncCfg) {
      return { ok: false, reason: 'not-configured' };
    }

    const readResult = await syncReadDetailed(syncCfg, { allowInitialize: false });
    if (!readResult.ok) {
      setLastSyncErrorReason(readResult.reason || 'sync-failed');
      return readResult;
    }

    state.groups = Array.isArray(readResult.data?.groups) ? readResult.data.groups : [];
    state.tags = Array.isArray(readResult.data?.tags) ? readResult.data.tags : [];
    await saveState();

    const nextTombstoneState = {
      dbuid: (typeof readResult.data?.dbuid === "string" && readResult.data.dbuid.trim()) ? readResult.data.dbuid.trim() : "",
      tombstones: sanitizeTombstonesMap(readResult.data?.tombstones),
      tombstonePrunedBefore: toPositiveFiniteTimestamp(readResult.data?.tombstonePrunedBefore)
    };
    await saveLocalTombstoneState(nextTombstoneState);

    setLastSyncErrorReason(null);
    if (!applyRemoteMarkerToConfig(config, readResult.remoteMarker)) {
      config.sync.lastSeenRemoteMarker = '';
    }
    if (config.sync) {
      config.sync.pendingPurgedIds = [];
      config.sync.pausedReason = null;
      config.sync.consecutiveErrors = 0;
      config.sync.nextRetryAt = 0;
    }
    clearQueuedSyncWriteState();
    config.sync.lastSyncedLocalHash = await getGroupsHash(state.groups, state.tags, nextTombstoneState);
    await updateLastSyncTime(config);
    return { ok: true, reason: 'ok', data: readResult.data };
  });
}

export async function getStaleDeviceConflictDetails() {
  return await withSyncLock(async () => {
    const config = await loadConfig();
    const syncCfg = buildSyncConfigFromConfig(config);
    const readResult = await syncReadDetailed(syncCfg, { allowInitialize: false });
    if (!readResult.ok) return readResult;

    const localTombstoneState = await loadLocalTombstoneState();
    const localDbuid = localTombstoneState.dbuid || "";
    const remoteDbuid = typeof readResult.data?.dbuid === "string" ? readResult.data.dbuid.trim() : "";
    const remotePrunedBefore = toPositiveFiniteTimestamp(readResult.data?.tombstonePrunedBefore);
      // normalized via toPositiveFiniteTimestamp above

    const cutoffForReview = remotePrunedBefore > 0 ? remotePrunedBefore : Number.MAX_SAFE_INTEGER;
    const ambiguousItems = findAmbiguousLocalOnlyRecords(
      state.groups,
      Array.isArray(state.tags) ? state.tags : [],
      readResult.data?.groups || [],
      readResult.data?.tags || [],
      cutoffForReview
    );
    return {
      ok: true,
      localDbuid,
      remoteDbuid,
      dbuidMismatch: !!remoteDbuid && localDbuid !== remoteDbuid,
      lastSync: config.sync?.lastSync || 0,
      tombstonePrunedBefore: remotePrunedBefore,
      ambiguousItems
    };
  });
}

export async function resolveStaleDeviceConflict({ mode = "smart", keepIds = [] } = {}) {
  if (mode === "force-download") {
    return await syncForceDownload();
  }
  if (mode === "force-upload") {
    return await syncForceUpload();
  }
  return await syncNow({
    force: true,
    staleResolution: mode === "selective" ? "selective" : "smart",
    keepIds
  });
}

// ─────────────────────────────────────────────────────────────
//  HOUSEKEEPING - CLEANUP DELETED ITEMS
// ─────────────────────────────────────────────────────────────
