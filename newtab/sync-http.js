import { loadConfig, saveConfig, logDebug, parseJsonSafely } from "./config.js";
import { loadCryptoModule } from "./lazy-modules.js";
import {
  ensureNoTrailingSlash,
  normalizeWebdavUrl,
  resolveWebdavFolderBaseUrl,
  emitSyncStatusChanged
} from "./sync-state.js";

const syncDebugLog = (...args) => logDebug("sync", ...args);

export function getSyncFetchUrl(url, type, cfg = null) {
  const normalized = ensureNoTrailingSlash((url || "").trim());
  if (type === 'webdav') {
    if (cfg?.webdavMode === 'folder') {
      const folderBase = resolveWebdavFolderBaseUrl(normalized, cfg?.webdavFolderPath || "");
      return folderBase ? `${folderBase}/bookmarks-db.json` : "";
    }
    return normalizeWebdavUrl(normalized);
  }
  return normalized;
}

const AUTH_REDIRECT_TAB_COOLDOWN_MS = 60 * 1000;
let lastAuthRedirect = { url: '', timestamp: 0 };
let logonCount = 0;

export function resetLogonCount() {
  logonCount = 0;
}

export function normalizeComparableUrl(url) {
  try {
    const parsed = new URL(url);
    const normalizedPath = parsed.pathname.replace(/\/$/, '');
    return `${parsed.origin}${normalizedPath}${parsed.search}`;
  } catch {
    return String(url || '').trim();
  }
}

export async function maybeOpenAuthRedirectTab(redirectUrl) {
  if (!redirectUrl) return false;

  if (logonCount >= 1) return false;

  const now = Date.now();
  const normalized = normalizeComparableUrl(redirectUrl);
  if (normalized === lastAuthRedirect.url && (now - lastAuthRedirect.timestamp) < AUTH_REDIRECT_TAB_COOLDOWN_MS) {
    return false;
  }

  lastAuthRedirect = { url: normalized, timestamp: now };
  logonCount++;

  try {
    const browserTabs = globalThis.browser?.tabs;
    const chromeTabs = globalThis.chrome?.tabs;
    if (browserTabs?.create || chromeTabs?.create) {
      let timeoutId = 0;
      const createPromise = browserTabs?.create
        ? Promise.resolve(browserTabs.create({ url: redirectUrl })).then(() => true, () => false)
        : new Promise(resolve => {
            try {
              chromeTabs.create({ url: redirectUrl }, () => {
                resolve(!globalThis.chrome?.runtime?.lastError);
              });
            } catch {
              resolve(false);
            }
          });
      const created = await Promise.race([
        createPromise.finally(() => { if (timeoutId) clearTimeout(timeoutId); }),
        new Promise(resolve => { timeoutId = setTimeout(() => resolve(false), 3000); })
      ]);
      if (created) {
        return true;
      }
    }
  } catch (e) {
    console.warn('Unable to open auth redirect in browser tab via tabs.create', e);
  }

  try {
    // Per HTML spec, window.open() with 'noopener' always returns null even on success.
    window.open(redirectUrl, '_blank', 'noopener,noreferrer');
    return true;
  } catch (e) {
    console.warn('Unable to open auth redirect in browser tab via window.open', e);
    return false;
  }
}

export function getAuthRedirectInfo(requestUrl, response) {
  if (!response?.redirected || !response?.url) {
    return null;
  }

  const requestNormalized = normalizeComparableUrl(requestUrl);
  const responseNormalized = normalizeComparableUrl(response.url);
  if (requestNormalized === responseNormalized) {
    return null;
  }

  const contentType = (response.headers?.get('content-type') || '').toLowerCase();
  const isHtml = contentType.includes('text/html') || contentType.includes('application/xhtml+xml');
  if (!isHtml) {
    return null;
  }

  return {
    reason: 'auth-redirect',
    redirectUrl: response.url,
    status: response.status
  };
}

// ─────────────────────────────────────────────────────────────
//  FETCH WITH TIMEOUT
// ─────────────────────────────────────────────────────────────

export async function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      credentials: "omit",
      ...options,
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);
    throw error;
  }
}

export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export const REMOTE_MARKER_HEADERS = {
  sha256: 'X-JSON-SHA256',
  etag: 'ETag',
  'last-modified': 'Last-Modified'
};
export const REMOTE_MARKER_TYPES = ['sha256', 'etag', 'last-modified'];

export function isValidRemoteMarker(type, value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  const trimmed = value.trim();
  if (type === 'sha256') return /^[a-fA-F0-9]{64}$/.test(trimmed);
  if (type === 'etag') return trimmed.length > 0;
  if (type === 'last-modified') return !Number.isNaN(Date.parse(trimmed));
  return false;
}

export function extractRemoteMarkerFromHeaders(headers, preferredType = null) {
  if (!headers || typeof headers.get !== 'function') return null;
  const typesToTry = preferredType
    ? [preferredType, ...REMOTE_MARKER_TYPES.filter(t => t !== preferredType)]
    : REMOTE_MARKER_TYPES;
  for (const type of typesToTry) {
    const raw = headers.get(REMOTE_MARKER_HEADERS[type]);
    if (isValidRemoteMarker(type, raw)) {
      let value = raw.trim();
      if (type === 'etag') {
        value = value.replace(/-gzip("?)$/i, '$1');
      }
      return { type, value };
    }
  }
  return null;
}

export function applyRemoteMarkerToConfig(config, marker) {
  if (!config?.sync || !marker?.type || !marker?.value) return false;
  config.sync.remoteChangeHeaderType = marker.type;
  config.sync.lastSeenRemoteMarker = marker.value;
  config.sync.lastRemoteMarkerCheck = Date.now();
  return true;
}

// Marker capability is scoped to a specific backend; a new/changed URL
// must be re-probed rather than inheriting a stale supported/unsupported verdict.
export function resetRemoteMarkerStateIfUrlChanged(config) {
  const isFolder = config.sync.type === 'webdav' && config.sync.webdavMode === 'folder';
  const currentKey = isFolder
    ? `${config.sync.type}::folder::${config.sync.webdavFolderPath || ''}::${config.sync.serverUrl || ''}`
    : `${config.sync.type || 'direct'}::${config.sync.serverUrl || ''}`;
  if (config.sync.lastMarkerCheckUrl === currentKey) {
    return false;
  }

  syncDebugLog('backend URL changed, resetting remote-marker state', {
    previousUrl: config.sync.lastMarkerCheckUrl,
    currentUrl: currentKey
  });

  config.sync.remoteChangeHeaderType = null;
  config.sync.lastSeenRemoteMarker = '';
  config.sync.lastRemoteMarkerCheck = 0;
  config.sync.lastMarkerCheckUrl = currentKey;
  return true;
}

export function logRemoteMarkerCapabilityChange(config, nowType) {
  const previous = config.sync.remoteChangeHeaderType;
  if (previous === nowType) return;

  syncDebugLog(
    nowType ? `remote change marker ACTIVATED (${nowType})` : 'remote change marker DEACTIVATED',
    { previous, nowType }
  );
}

// Probes HEAD/GET responses for a usable change-marker header, trying the
// previously-successful type first so steady-state checks stay cheap.
export async function getRemoteChangeMarker(cfg, options = {}) {
  const { allowFallback = true, preferredType = null } = options;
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

  // Extra request headers (auth, webdav compat) turn this into a preflighted
  // request, which some backends handle differently for Expose-Headers.
  syncDebugLog('marker probe request headers', {
    url,
    sentHeaderNames: Object.keys(headers),
    willPreflight: Object.keys(headers).length > 0
  });

  const typesToTry = preferredType
    ? [preferredType, ...REMOTE_MARKER_TYPES.filter(t => t !== preferredType)]
    : REMOTE_MARKER_TYPES;

  const attempts = [
    { method: 'HEAD', cache: 'no-store' },
    ...(allowFallback ? [{ method: 'GET', cache: 'no-store' }] : [])
  ];

  for (const attempt of attempts) {
    try {
      const res = await fetchWithTimeout(url, {
        method: attempt.method,
        cache: attempt.cache,
        headers
      }, 5000);

      if (!res.ok) {
        syncDebugLog(`marker probe ${attempt.method} failed`, { status: res.status });
        continue;
      }

      const marker = extractRemoteMarkerFromHeaders(res.headers, preferredType);
      if (marker) {
        syncDebugLog(`marker probe ${attempt.method} succeeded`, marker);
        return marker;
      }

      // No usable marker header is most often a CORS exposure issue: the
      // server must list the header in Access-Control-Expose-Headers for
      // cross-origin fetch() to read it at all.
      syncDebugLog(`marker probe ${attempt.method} found no usable change marker`, {
        exposedHeaders: [...res.headers.keys()].join(', ') || '(none)',
        requestOrigin: window.location.origin,
        targetUrl: url
      });
    } catch (e) {
      syncDebugLog(`marker probe ${attempt.method} threw`, { name: e.name, message: e.message });
    }
  }

  return null;
}


export function xhrPutWithBasicAuth(url, body, username, password, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true, username, password);
    xhr.timeout = timeoutMs;
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.setRequestHeader('OCS-APIRequest', 'true');
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');

    xhr.onload = () => {
      resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, statusText: xhr.statusText });
    };

    xhr.onerror = () => {
      reject(new Error('xhr-network-error'));
    };

    xhr.ontimeout = () => {
      const err = new Error('xhr-timeout');
      err.name = 'AbortError';
      reject(err);
    };

    xhr.send(body);
  });
}

// ─────────────────────────────────────────────────────────────
//  CONFIG STORAGE (DEPRECATED - use config.js)
// ─────────────────────────────────────────────────────────────

export async function saveSyncConfig({ url, type, username, password }) {
  const config = await loadConfig();
  config.sync.serverUrl = ensureNoTrailingSlash((url || "").trim());
  if (type) config.sync.type = type;
  if (typeof username !== 'undefined') config.sync.username = username;
  if (typeof password !== 'undefined') config.sync.password = password;
  await saveConfig(config);
  emitSyncStatusChanged();
}

export const CLOUD_STORAGE_KEY = "myspeeddial-data";

export function buildSyncConfigFromConfig(config) {
  if (!config?.sync?.serverUrl && config?.sync?.type !== 'browser') return null;
  return {
    url: config.sync.serverUrl,
    type: config.sync.type || 'direct',
    webdavMode: config.sync.webdavMode === 'folder' ? 'folder' : 'file',
    webdavFolderPath: config.sync.webdavFolderPath || '',
    username: config.sync.username || '',
    password: config.sync.password || '',
    authMode: config.sync.authMode || (config.sync.password ? 'basic' : 'none'),
    encryptionMode: config.sync.encryptionMode || 'none',
    enc: config.sync.enc || null,
    localKey: config.sync.localKey || null,
    vaultHeader: config.vaultHeader || null,
    remoteChangeHeaderType: config.sync.remoteChangeHeaderType ?? null,
    lastSync: config.sync.lastSync || 0
  };
}

export async function loadSyncConfig() {
  const config = await loadConfig();
  return buildSyncConfigFromConfig(config);
}

// ─────────────────────────────────────────────────────────────
//  SAFE BASIC AUTH HEADER
// ─────────────────────────────────────────────────────────────

export function safeBasicAuthHeader(username, password) {
  const credentials = `${username}:${password}`;

  // Prefer the browser's native Latin1-compatible encoding path first,
  // because that matches how Basic auth prompts are typically encoded.
  try {
    return 'Basic ' + btoa(credentials);
  } catch (latin1Error) {
    // Fall back to explicit UTF-8 encoding only when the credentials
    // contain characters that btoa cannot encode directly.
  }

  try {
    const bytes = new TextEncoder().encode(credentials);
    let binary = '';
    bytes.forEach(b => binary += String.fromCharCode(b));
    return 'Basic ' + btoa(binary);
  } catch (e) {
    console.error('Failed to create Basic auth header:', e);
    throw new Error('auth-encoding-failed');
  }
}

export function applyWebdavCompatibilityHeaders(headers, cfg) {
  if (!cfg || cfg.type !== 'webdav') return;

  headers['OCS-APIRequest'] = 'true';
  headers['X-Requested-With'] = 'XMLHttpRequest';
}

// ─────────────────────────────────────────────────────────────
//  TEST CONNECTION
// ─────────────────────────────────────────────────────────────

export function isValidHttpSyncUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export async function resolveSyncCredentials(cfg, operation) {
  let username = cfg.username || '';
  let password = cfg.password || '';

  try {
    const hasEncryptedCreds =
      (cfg.encryptionMode === 'local' && cfg.localKey && cfg.enc) ||
      (cfg.encryptionMode === 'vault' && cfg.enc);
    const hasPlainCreds = !!(cfg.username || cfg.password);
    const effectiveAuthMode = (cfg.authMode === 'basic' || hasEncryptedCreds || hasPlainCreds) ? 'basic' : 'none';

    if (effectiveAuthMode !== 'basic') {
      return { ok: true, username, password };
    }

    if (cfg.encryptionMode === 'local' && cfg.localKey && cfg.enc) {
      const { importRawKey, decryptWithKey } = await loadCryptoModule();
      const key = await importRawKey(cfg.localKey);
      const plain = await decryptWithKey(key, cfg.enc.ciphertext, cfg.enc.iv);
      const obj = parseJsonSafely(plain);
      username = obj.username || '';
      password = obj.password || '';
      return {
        ok: true,
        username: username.trim(),
        password: password.replace(/[\r\n]/g, '')
      };
    }

    if (cfg.encryptionMode === 'vault' && typeof cfg.enc === 'string') {
      const { getSecret } = await loadCryptoModule();
      const res = await getSecret(cfg.enc, 'sync:credentials', { vaultHeader: cfg.vaultHeader || null });
      if (!res.ok) {
        return { ok: false, reason: res.error === 'DECRYPT_FAILED' ? 'credentials-decrypt-failed' : 'credentials-locked' };
      }
      const obj = parseJsonSafely(res.value);
      username = obj.username || '';
      password = obj.password || '';
      return {
        ok: true,
        username: username.trim(),
        password: password.replace(/[\r\n]/g, '')
      };
    }

    if (!username || !password) {
      console.warn(`${operation}: basic auth is enabled but credentials are missing`);
      return { ok: false, reason: 'credentials-missing' };
    }

    return {
      ok: true,
      username: username.trim(),
      password: password.replace(/[\r\n]/g, '')
    };
  } catch (e) {
    console.warn(`Error while decrypting credentials for ${operation}`, e);
    return { ok: false, reason: 'credentials-decrypt-failed' };
  }
}

export function normalizeWebdavEtagForIfMatch(etag) {
  if (typeof etag !== "string") return "";
  const trimmed = etag.trim();
  if (!trimmed) return "";
  // Strip weak ETag prefix and Apache/Nginx mod_deflate "-gzip" suffix inside quotes
  return trimmed.replace(/^W\//i, "").replace(/-gzip("?)$/i, "$1");
}
