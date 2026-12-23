import { state, saveState, isStackItem, getAllGroupBookmarks, cleanupStackIfNeeded, SYSTEM_TAG_DEAD_LINK_ID, getBookmarkSystemTagIds, setBookmarkSystemTag, saveSystemTags } from "./state.js";
import { loadConfig, saveConfig, logDebug } from "./config.js";
import { withSyncLock, persistPendingPurgedIdsInConfig } from "./sync-state.js";
import { fetchWithTimeout } from "./sync-http.js";

const deadLinkDebugLog = (...args) => logDebug("deadLink", ...args);

export async function cleanupDeletedItems(retentionDays) {
  return await withSyncLock(async () => {
    let deletedCount = 0;
    const purgedIds = [];
    const cutoffTime = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);

    for (const group of state.groups) {
      let groupChanged = false;
      // Filter out permanently deleted items
      const originalLength = group.items.length;
      group.items = group.items.filter(item => {
        if (item.deleted && item.deletedAt && item.deletedAt < cutoffTime) {
          deletedCount++;
          if (item.id) purgedIds.push(item.id);
          if (isStackItem(item) && Array.isArray(item.children)) {
            for (const child of item.children) {
              if (child?.id) purgedIds.push(child.id);
            }
          }
          return false; // Remove this item
        }
        if (isStackItem(item) && Array.isArray(item.children)) {
          const beforeChildren = item.children.length;
          item.children = item.children.filter(child => {
            if (child.deleted && child.deletedAt && child.deletedAt < cutoffTime) {
              deletedCount++;
              if (child.id) purgedIds.push(child.id);
              return false;
            }
            return true;
          });
          if (item.children.length < beforeChildren) {
            item.updatedAt = Date.now();
            groupChanged = true;
          }
        }
        return true;
      });

      let stackCleanupChanged = false;
      for (const item of [...group.items]) {
        if (isStackItem(item)) {
          const res = cleanupStackIfNeeded(group, item);
          if (res === "removed" || res === "unwrapped") {
            if (item.id) purgedIds.push(item.id);
            groupChanged = true;
            stackCleanupChanged = true;
          }
        }
      }

      if (Array.isArray(group.sections)) {
        const beforeSections = group.sections.length;
        group.sections = group.sections.filter(sec => {
          if (sec.deleted && sec.deletedAt && sec.deletedAt < cutoffTime) {
            deletedCount++;
            if (sec.id) purgedIds.push(sec.id);
            return false;
          }
          return true;
        });
        if (group.sections.length < beforeSections) {
          groupChanged = true;
        }
      }

      if (group.items.length < originalLength || groupChanged) {
        group.updatedAt = Date.now();
      }
    }

    if (Array.isArray(state.tags)) {
      state.tags = state.tags.filter(tag => {
        if (tag?.deleted && tag.deletedAt && tag.deletedAt < cutoffTime) {
          deletedCount++;
          if (tag.id) purgedIds.push(tag.id);
          return false;
        }
        return true;
      });
    }

    if (deletedCount > 0 || purgedIds.length > 0) {
      const config = await loadConfig();
      if (config.sync?.enabled && persistPendingPurgedIdsInConfig(config, purgedIds)) {
        await saveConfig(config);
      }
      await saveState();
      if (config.sync?.enabled) {
        const { syncWriteUnlocked } = await import("./sync.js");
        await syncWriteUnlocked(state, { purgedIds });
      }
    }

    return deletedCount;
  });
}

// ─────────────────────────────────────────────────────────────
//  HOUSEKEEPING - LINK VALIDATION
// ─────────────────────────────────────────────────────────────
const inFlightValidations = new Map();
const HEAD_GET_FALLBACK_STATUSES = new Set([400, 403, 405, 501]);
const ALIVE_HTTP_ERROR_STATUSES = new Set([401, 403, 429]);
const DEAD_LINK_HOST_DELAY_MS = 500;

function isHttpLinkUrl(url) {
  if (typeof url !== "string" || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function getLinkHostname(url) {
  try {
    return new URL(String(url).trim()).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function isPrivateOrIntranetHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".home") ||
    host.endsWith(".internal") ||
    host.endsWith(".arpa") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".intranet") ||
    host.endsWith(".corp")
  ) {
    return true;
  }
  // Single-label hostnames (e.g. nas, router, proxmox)
  if (!host.includes(".") && !host.includes(":")) {
    return true;
  }
  // IPv4 private / loopback / link-local / CGNAT ranges
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  // IPv6 loopback (::1), ULA (fc00::/7), link-local (fe80::/10)
  if (host.includes(":")) {
    if (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || /^fe[89ab]/i.test(host)) {
      return true;
    }
  }
  return false;
}

export function isWhitelistedLinkHost(hostname, whitelistDomains = []) {
  const host = String(hostname || "").trim().toLowerCase().replace(/\.+$/, "");
  if (!host || !Array.isArray(whitelistDomains) || whitelistDomains.length === 0) return false;
  for (const rawEntry of whitelistDomains) {
    const entry = String(rawEntry || "").trim().toLowerCase().replace(/^\*\./, "").replace(/\.+$/, "");
    if (!entry) continue;
    if (host === entry || host.endsWith(`.${entry}`)) {
      return true;
    }
  }
  return false;
}

function normalizeLinkCheckPolicy(options = {}, housekeeperCfg = {}) {
  return {
    strictNetwork: options?.strictNetwork !== undefined
      ? !!options.strictNetwork
      : (housekeeperCfg?.linkCheckStrictNetwork !== false),
    ignorePrivateHosts: options?.ignorePrivateHosts !== undefined
      ? !!options.ignorePrivateHosts
      : (housekeeperCfg?.linkCheckIgnorePrivateHosts !== false),
    whitelistDomains: Array.isArray(options?.whitelistDomains)
      ? options.whitelistDomains
      : (Array.isArray(housekeeperCfg?.linkCheckWhitelistDomains) ? housekeeperCfg.linkCheckWhitelistDomains : [])
  };
}

function createHostRateLimiter(hostDelayMs = DEAD_LINK_HOST_DELAY_MS) {
  const delayMs = Math.max(0, Number(hostDelayMs) || 0);
  const hostQueues = new Map();
  const lastHostRequestAt = new Map();
  const rateLimitedHosts = new Set();

  return {
    isRateLimited(url) {
      const host = getLinkHostname(url);
      return !!host && rateLimitedHosts.has(host);
    },
    markRateLimited(url) {
      const host = getLinkHostname(url);
      if (host) rateLimitedHosts.add(host);
    },
    async run(url, fn) {
      const host = getLinkHostname(url);
      if (!host || (delayMs === 0 && !rateLimitedHosts.has(host))) {
        return await fn();
      }
      const prev = hostQueues.get(host) || Promise.resolve();
      const next = prev.then(async () => {
        if (rateLimitedHosts.has(host)) return true;
        const prevAt = lastHostRequestAt.get(host) || 0;
        const waitMs = prevAt > 0 ? Math.max(0, (prevAt + delayMs) - Date.now()) : 0;
        if (waitMs > 0) {
          await new Promise(resolve => setTimeout(resolve, waitMs));
        }
        if (rateLimitedHosts.has(host)) return true;
        lastHostRequestAt.set(host, Date.now());
        return await fn();
      });
      hostQueues.set(host, next.catch(() => {}));
      return await next;
    }
  };
}

function isDeadHttpStatus(status) {
  return status >= 400 && status < 600 && !ALIVE_HTTP_ERROR_STATUSES.has(status);
}

function shouldIgnoreLinkNetworkError(url, policy = null) {
  if (policy && !policy.strictNetwork) return true;
  if (policy?.ignorePrivateHosts && isPrivateOrIntranetHost(getLinkHostname(url))) return true;
  return false;
}

async function probeLinkWithNoCors(url, timeoutMs, policy = null) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    deadLinkDebugLog(`skipping no-cors probe while offline: ${url}`);
    return true;
  }
  if (shouldIgnoreLinkNetworkError(url, policy)) {
    deadLinkDebugLog(`ignoring network/TLS check per policy: ${url}`);
    return true;
  }
  try {
    const response = await fetchWithTimeout(url, {
      method: "GET",
      mode: "no-cors",
      cache: "no-cache"
    }, timeoutMs);
    void response?.body?.cancel?.().catch(() => {});
    deadLinkDebugLog(`OK (no-cors probe): ${url} → type=${response?.type} status=${response?.status}`);
    return true;
  } catch (probeError) {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      deadLinkDebugLog(`no-cors probe aborted while offline (assuming alive): ${url}`);
      return true;
    }
    if (shouldIgnoreLinkNetworkError(url, policy)) {
      return true;
    }
    deadLinkDebugLog(`DEAD (no-cors probe failed): ${url} → name=${probeError.name} message=${probeError.message}`);
    return false;
  }
}

async function validateLinkWithGet(url, timeoutMs, rateLimiter = null, policy = null) {
  try {
    const response = await fetchWithTimeout(url, {
      method: "GET",
      cache: "no-cache"
    }, timeoutMs);
    void response?.body?.cancel?.().catch(() => {});

    deadLinkDebugLog(`GET fallback response: ${url} → status ${response.status}`);
    if (response.status === 429) {
      rateLimiter?.markRateLimited(url);
    }

    const isDead = isDeadHttpStatus(response.status);
    deadLinkDebugLog(isDead ? `[linkcheck] DEAD (GET fallback http error): ${url}` : `[linkcheck] OK (GET fallback): ${url}`);
    return !isDead;
  } catch (error) {
    deadLinkDebugLog(`GET fallback error: ${url} → name=${error.name} message=${error.message}`);
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return true;
    }
    if (shouldIgnoreLinkNetworkError(url, policy)) {
      deadLinkDebugLog(`ignoring GET network/timeout error per policy: ${url}`);
      return true;
    }
    if (error.name === "AbortError") {
      deadLinkDebugLog(`DEAD (GET fallback timeout): ${url}`);
      return false;
    }
    return await probeLinkWithNoCors(url, timeoutMs, policy);
  }
}

async function validateLinkOnce(url, timeoutMs, rateLimiter = null, policy = null) {
  if (!isHttpLinkUrl(url)) {
    deadLinkDebugLog(`skipping non-http(s) url: ${url}`);
    return true;
  }
  if (policy && isWhitelistedLinkHost(getLinkHostname(url), policy.whitelistDomains)) {
    deadLinkDebugLog(`skipping whitelisted host: ${url}`);
    return true;
  }
  const runCheck = async () => {
    if (rateLimiter?.isRateLimited(url)) {
      deadLinkDebugLog(`skipping rate-limited host: ${url}`);
      return true;
    }
    deadLinkDebugLog(`start: ${url} (timeout=${timeoutMs}ms)`);
    try {
      const response = await fetchWithTimeout(url, {
        method: "HEAD",
        cache: "no-cache"
      }, timeoutMs);

      deadLinkDebugLog(`response: ${url} → status ${response.status}`);
      if (response.status === 429) {
        rateLimiter?.markRateLimited(url);
      }

      if (HEAD_GET_FALLBACK_STATUSES.has(response.status)) {
        deadLinkDebugLog(`HEAD rejected (${response.status}), retrying with GET: ${url}`);
        return await validateLinkWithGet(url, timeoutMs, rateLimiter, policy);
      }

      if (isDeadHttpStatus(response.status)) {
        deadLinkDebugLog(`DEAD (http error): ${url}`);
        return false;
      }
      deadLinkDebugLog(`OK: ${url}`);
      return true;
    } catch (error) {
      deadLinkDebugLog(`error on first attempt: ${url} → name=${error.name} message=${error.message}`);

      if (error.name === "AbortError") {
        if (shouldIgnoreLinkNetworkError(url, policy)) {
          deadLinkDebugLog(`ignoring HEAD timeout per policy: ${url}`);
          return true;
        }
        deadLinkDebugLog(`retrying with GET and longer timeout: ${url}`);
        return await validateLinkWithGet(url, timeoutMs * 2, rateLimiter, policy);
      }

      return await probeLinkWithNoCors(url, timeoutMs, policy);
    }
  };
  return rateLimiter ? await rateLimiter.run(url, runCheck) : await runCheck();
}

async function validateLink(url, timeoutMs = 6000, rateLimiter = null, policy = null) {
  if (inFlightValidations.has(url)) {
    deadLinkDebugLog(`dedup: reusing in-flight validation for ${url}`);
    return inFlightValidations.get(url);
  }

  const promise = validateLinkOnce(url, timeoutMs, rateLimiter, policy).finally(() => {
    inFlightValidations.delete(url);
  });

  inFlightValidations.set(url, promise);
  return promise;
}

export async function validateSingleLink(url, options = {}) {
  const cfg = await loadConfig();
  const policy = normalizeLinkCheckPolicy(options, cfg?.housekeeper);
  return await validateLink(url, options?.timeoutMs || 6000, null, policy);
}

function countDeadLinksInState() {
  return (state.groups || []).reduce((sum, g) => {
    if (!g || g.deleted) return sum;
    return sum + getAllGroupBookmarks(g, { includeDeleted: false })
      .filter(i => getBookmarkSystemTagIds(i.id).includes(SYSTEM_TAG_DEAD_LINK_ID)).length;
  }, 0);
}

export async function checkDeadLinks(options = {}) {
  const onProgress = typeof options?.onProgress === "function" ? options.onProgress : null;
  const signal = options?.signal || null;
  if (signal?.aborted) {
    return countDeadLinksInState();
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    deadLinkDebugLog("skipping dead link check: browser is offline");
    return countDeadLinksInState();
  }
  const cfg = await loadConfig();
  const policy = normalizeLinkCheckPolicy(options, cfg?.housekeeper);
  let changed = false;
  const urlsToCheck = [];

  // Collect all items with URLs to check (skipping non-HTTP(S) and whitelisted domains)
  for (const group of (state.groups || [])) {
    if (!group || group.deleted) continue;
    for (const item of getAllGroupBookmarks(group, { includeDeleted: false })) {
      if (!item.url) continue;
      if (!isHttpLinkUrl(item.url) || isWhitelistedLinkHost(getLinkHostname(item.url), policy.whitelistDomains)) {
        if (setBookmarkSystemTag(item.id, SYSTEM_TAG_DEAD_LINK_ID, false)) {
          changed = true;
        }
        continue;
      }
      urlsToCheck.push({ item, url: item.url });
    }
  }

  const rateLimiter = createHostRateLimiter(options?.hostDelayMs ?? DEAD_LINK_HOST_DELAY_MS);
  const total = urlsToCheck.length;
  let checked = 0;
  onProgress?.({ checked, total, title: urlsToCheck[0]?.item?.title || "" });

  // Check links with reasonable parallelism (max 5 concurrent, paced per host)
  for (let i = 0; i < urlsToCheck.length; i += 5) {
    if (signal?.aborted) break;
    const batch = urlsToCheck.slice(i, i + 5);
    const results = await Promise.all(
      batch.map(({ item, url }) => {
        if (signal?.aborted) return true;
        return validateLink(url, 6000, rateLimiter, policy).then((isValid) => {
          if (!signal?.aborted) {
            checked++;
            onProgress?.({ checked, total, title: item.title || url });
          }
          return isValid;
        });
      })
    );

    if (signal?.aborted) break;
    results.forEach((isValid, index) => {
      const itemData = batch[index].item;
      if (setBookmarkSystemTag(itemData.id, SYSTEM_TAG_DEAD_LINK_ID, !isValid)) {
        changed = true;
      }
    });
  }

  const totalDead = countDeadLinksInState();

  if (changed) {
    await saveSystemTags();
  }

  return totalDead;
}
