// Shared cross-browser WebExtensions optional permissions helpers (Chromium & Gecko/Firefox).
// All request*() helpers invoke permissions.request() directly with no preceding await
// so Firefox preserves the click user-gesture token.

export function getPermissionsApi() {
  return globalThis.browser?.permissions || globalThis.chrome?.permissions || null;
}

export function toOriginMatchPattern(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    // WebExtensions match patterns do not support bracketed IPv6 host literals.
    if (parsed.hostname.startsWith("[")) return null;
    return `${parsed.protocol}//${parsed.hostname}/*`;
  } catch {
    return null;
  }
}

function normalizeOriginPatterns(rawUrls) {
  const list = Array.isArray(rawUrls) ? rawUrls : [rawUrls];
  const patterns = new Set();
  for (const item of list) {
    if (typeof item !== "string" || !item.trim()) continue;
    const trimmed = item.trim();
    if (trimmed === "*://*/*") {
      patterns.add(trimmed);
      continue;
    }
    const pattern = toOriginMatchPattern(trimmed);
    if (pattern) patterns.add(pattern);
  }
  return Array.from(patterns);
}

export async function hasHostPermission(rawUrls) {
  const origins = normalizeOriginPatterns(rawUrls);
  if (origins.length === 0) return false;
  const permApi = getPermissionsApi();
  if (!permApi?.contains) return true;
  try {
    return await permApi.contains({ origins });
  } catch (err) {
    console.warn("hasHostPermission failed:", origins, err);
    return false;
  }
}

export async function requestHostPermissions(rawUrls) {
  const origins = normalizeOriginPatterns(rawUrls);
  if (origins.length === 0) return false;
  const permApi = getPermissionsApi();
  if (!permApi?.request) return true;
  try {
    return !!(await permApi.request({ origins }));
  } catch (err) {
    console.warn("requestHostPermissions failed:", origins, err);
    return false;
  }
}

export async function hasNamedPermission(name) {
  if (!name || typeof name !== "string") return false;
  const permApi = getPermissionsApi();
  if (!permApi?.contains) return false;
  try {
    return !!(await permApi.contains({ permissions: [name] }));
  } catch (err) {
    console.warn("hasNamedPermission failed:", name, err);
    return false;
  }
}

export async function requestNamedPermission(name) {
  if (!name || typeof name !== "string") return false;
  const permApi = getPermissionsApi();
  if (!permApi?.request) return false;
  try {
    return !!(await permApi.request({ permissions: [name] }));
  } catch (err) {
    console.warn("requestNamedPermission failed:", name, err);
    return false;
  }
}

export async function requestPermissions({ origins = [], permissions = [] } = {}) {
  const normOrigins = normalizeOriginPatterns(origins);
  const normPerms = Array.from(new Set(
    (Array.isArray(permissions) ? permissions : [])
      .filter(p => typeof p === "string" && p.trim())
      .map(p => p.trim())
  ));
  if (normOrigins.length === 0 && normPerms.length === 0) return true;
  const permApi = getPermissionsApi();
  if (!permApi?.request) return true;
  const payload = {};
  if (normOrigins.length > 0) payload.origins = normOrigins;
  if (normPerms.length > 0) payload.permissions = normPerms;
  try {
    return !!(await permApi.request(payload));
  } catch (err) {
    console.warn("requestPermissions failed:", payload, err);
    return false;
  }
}
