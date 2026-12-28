import { loadConfig } from "../config.js";
import { t } from "../i18n.js";
import {
  toOriginMatchPattern,
  hasHostPermission,
  requestHostPermissions,
  hasNamedPermission,
  requestNamedPermission,
  requestPermissions
} from "../permissions.js";
import { openModal, closeModal, isTopmostOpenModal } from "../modal-drag.js";
import { normalizeCalendarSourceUrl, resolveCalendarSourceUrl } from "../calendar-sources.js";
import { getSyncFetchUrl } from "../sync-http.js";
import { getWeatherProviderEndpointUrl } from "../widgets/weather-widget.js";

let modalEl = null;
let renderGeneration = 0;

function addOriginRequirement(byOrigin, rawUrl, featureLabel) {
  const pattern = toOriginMatchPattern(rawUrl);
  if (!pattern) return;
  if (!byOrigin.has(pattern)) {
    byOrigin.set(pattern, { kind: "origin", pattern, features: new Set() });
  }
  byOrigin.get(pattern).features.add(featureLabel);
}

async function collectPermissionRequirements() {
  const config = await loadConfig();
  const byOrigin = new Map();
  const named = new Map();
  let lockedPrivateCalendarCount = 0;

  // Sync server
  if (config?.sync?.enabled && config.sync.type && config.sync.type !== "browser") {
    const syncUrl = getSyncFetchUrl(config.sync.serverUrl, config.sync.type, config.sync);
    if (syncUrl) {
      addOriginRequirement(byOrigin, syncUrl, t("permFeatureSync") || "Sync");
    }
  }

  // Calendar sources (WebCAL / CalDAV)
  const calendarSources = Array.isArray(config?.appearance?.calendarSources)
    ? config.appearance.calendarSources
    : [];
  for (const src of calendarSources) {
    if (!src || src.enabled === false) continue;
    if (src.privateUrl || src.encryptCache) {
      const res = await resolveCalendarSourceUrl(src);
      if (res?.ok && res.url) {
        addOriginRequirement(byOrigin, res.url, t("permFeatureCalendar") || "Calendar");
      } else if (res?.error === "Vault locked") {
        lockedPrivateCalendarCount++;
      }
      continue;
    }
    if (src.url) {
      const normalizedCalUrl = normalizeCalendarSourceUrl(src.url);
      if (normalizedCalUrl) {
        addOriginRequirement(byOrigin, normalizedCalUrl, t("permFeatureCalendar") || "Calendar");
      }
    }
  }

  // Custom widgets (RSS, REST, Weather)
  const widgets = Array.isArray(config?.appearance?.customWidgets)
    ? config.appearance.customWidgets
    : [];
  for (const w of widgets) {
    if (!w || w.disabled || w.space === "disabled") continue;
    if (w.type === "rss-feed" && w.feedUrl) {
      addOriginRequirement(byOrigin, w.feedUrl, t("permFeatureRss") || "RSS");
    } else if (w.type === "rest-status" && w.endpointUrl) {
      addOriginRequirement(byOrigin, w.endpointUrl, t("permFeatureRest") || "REST");
    } else if (w.type === "weather") {
      addOriginRequirement(
        byOrigin,
        getWeatherProviderEndpointUrl(w.provider),
        t("permFeatureWeather") || "Weather"
      );
    }
  }

  // Custom CSS theme URL / remote background URL
  if (config?.appearance?.theme === "custom-url" && config.appearance.customThemeUrl) {
    addOriginRequirement(byOrigin, config.appearance.customThemeUrl, t("permFeatureTheme") || "Custom Theme");
  }
  if (
    typeof config?.appearance?.backgroundImageUrl === "string" &&
    /^https?:\/\//i.test(config.appearance.backgroundImageUrl.trim())
  ) {
    addOriginRequirement(byOrigin, config.appearance.backgroundImageUrl.trim(), t("permFeatureBackground") || "Background");
  }

  // Optional "*://*/*" host permission for experimental favicon fetching
  if (config?.advanced?.faviconFetchLink || config?.advanced?.faviconFetchManifest) {
    if (!byOrigin.has("*://*/*")) {
      byOrigin.set("*://*/*", { kind: "origin", pattern: "*://*/*", features: new Set() });
    }
    byOrigin.get("*://*/*").features.add(t("experimentalFeatures") || "Favicon Fetch");
  }

  // Optional "tabs" permission (only required when an experimental tabs feature is active)
  const needsTabs =
    Boolean(config?.advanced?.experimentalSaveTabBookmark) ||
    Boolean(config?.advanced?.experimentalTabCollections);
  const tabCollectionsConfiguredButInactive =
    !config?.advanced?.experimentalTabCollections &&
    Boolean(config?.appearance?.tabCollectionsSpace && config.appearance.tabCollectionsSpace !== "disabled");
  if (needsTabs) {
    named.set("tabs", {
      kind: "permission",
      name: "tabs",
      features: new Set([t("permFeatureTabs") || "Tab Collections / Save Tab"])
    });
  }
  if (config?.advanced?.experimentalBackgroundWorker) {
    named.set("alarms", {
      kind: "permission",
      name: "alarms",
      features: new Set([t("experimentalBackgroundWorker") || "Background Worker"])
    });
  }

  const missing = [];
  const optionalInactive = [];
  for (const item of byOrigin.values()) {
    const ok = await hasHostPermission(item.pattern);
    if (!ok) {
      missing.push({
        kind: "origin",
        value: item.pattern,
        features: Array.from(item.features)
      });
    }
  }
  for (const item of named.values()) {
    const ok = await hasNamedPermission(item.name);
    if (!ok) {
      missing.push({
        kind: "permission",
        value: item.name,
        features: Array.from(item.features)
      });
    }
  }
  if (!needsTabs && tabCollectionsConfiguredButInactive && !(await hasNamedPermission("tabs"))) {
    optionalInactive.push({
      kind: "permission",
      value: "tabs",
      features: [t("permFeatureTabs") || "Tab Collections / Save Tab"]
    });
  }

  return { missing, optionalInactive, lockedPrivateCalendarCount };
}

function ensureModalDom() {
  if (modalEl) return modalEl;

  const modal = document.createElement("div");
  modal.id = "permissions-check-modal";
  modal.className = "modal hidden";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "permissions-check-title");

  const content = document.createElement("div");
  content.className = "modal-content perm-check-modal-content";

  const header = document.createElement("div");
  header.className = "perm-check-modal-header";

  const title = document.createElement("h2");
  title.id = "permissions-check-title";
  title.className = "perm-check-title";

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.id = "perm-check-close-btn";
  closeBtn.className = "icon-btn";
  closeBtn.textContent = "✕";

  header.append(title, closeBtn);

  const summary = document.createElement("div");
  summary.id = "perm-check-summary";
  summary.className = "perm-check-summary";

  const list = document.createElement("div");
  list.id = "perm-check-list";
  list.className = "perm-check-list";

  const note = document.createElement("div");
  note.id = "perm-check-note";
  note.className = "perm-check-note hidden";

  const footer = document.createElement("div");
  footer.className = "modal-buttons";

  const grantAllBtn = document.createElement("button");
  grantAllBtn.type = "button";
  grantAllBtn.id = "perm-check-grant-all-btn";
  grantAllBtn.className = "icon-btn primary hidden";

  const doneBtn = document.createElement("button");
  doneBtn.type = "button";
  doneBtn.id = "perm-check-done-btn";
  doneBtn.className = "icon-btn";

  footer.append(grantAllBtn, doneBtn);
  content.append(header, summary, list, note, footer);
  modal.appendChild(content);
  document.body.appendChild(modal);

  const close = () => closeModal(modal);
  closeBtn.addEventListener("click", close);
  doneBtn.addEventListener("click", close);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isTopmostOpenModal(modal)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    }
  });

  modalEl = modal;
  return modal;
}

async function renderPermissionsCheck() {
  const gen = ++renderGeneration;
  const modal = ensureModalDom();
  const titleEl = modal.querySelector("#permissions-check-title");
  const closeBtn = modal.querySelector("#perm-check-close-btn");
  const summaryEl = modal.querySelector("#perm-check-summary");
  const listEl = modal.querySelector("#perm-check-list");
  const noteEl = modal.querySelector("#perm-check-note");
  const grantAllBtn = modal.querySelector("#perm-check-grant-all-btn");
  const doneBtn = modal.querySelector("#perm-check-done-btn");

  titleEl.textContent = `🔐 ${t("permCheckModalTitle") || "Permissions Check"}`;
  closeBtn.setAttribute("aria-label", t("close") || "Close");
  doneBtn.textContent = t("close") || "Close";
  grantAllBtn.textContent = t("permCheckGrantAllBtn") || "Grant all missing";
  summaryEl.className = "perm-check-summary";
  summaryEl.textContent = `⏳ ${t("loading") || "Checking permissions..."}`;
  listEl.replaceChildren();
  noteEl.classList.add("hidden");
  grantAllBtn.classList.add("hidden");

  const { missing, optionalInactive, lockedPrivateCalendarCount } = await collectPermissionRequirements();
  if (gen !== renderGeneration || modal.classList.contains("hidden")) return;

  if (lockedPrivateCalendarCount > 0) {
    noteEl.textContent = `🔒 ${(t("permCheckLockedCalendars") || "{count} private calendar source(s) could not be checked because the Vault is locked.")
      .replace("{count}", String(lockedPrivateCalendarCount))}`;
    noteEl.classList.remove("hidden");
  }

  const appendInactiveRows = () => {
    for (const item of optionalInactive) {
      const row = document.createElement("div");
      row.className = "perm-check-row is-inactive";

      const info = document.createElement("div");
      info.className = "perm-check-row-info";

      const label = document.createElement("div");
      label.className = "perm-check-row-value";
      label.textContent = item.kind === "permission" ? `${item.value} (permission)` : item.value;

      const meta = document.createElement("div");
      meta.className = "perm-check-row-features";
      meta.textContent = `${item.features.join(", ")} — ${t("permCheckNotRequiredInactive") || "Not required (experimental feature is not active)"}`;

      info.append(label, meta);
      row.appendChild(info);
      listEl.appendChild(row);
    }
  };

  if (missing.length === 0) {
    summaryEl.className = "perm-check-summary is-ok";
    summaryEl.textContent = `✅ ${t("permCheckAllOk") || "Everything OK — all configured permissions are granted."}`;
    grantAllBtn.classList.add("hidden");
    grantAllBtn.onclick = null;
    appendInactiveRows();
    return;
  }

  summaryEl.className = "perm-check-summary is-missing";
  summaryEl.textContent = `⚠️ ${(t("permCheckMissingCount") || "{count} missing permission(s) found.")
    .replace("{count}", String(missing.length))}`;

  const missingOrigins = missing.filter(m => m.kind === "origin").map(m => m.value);
  const missingPerms = missing.filter(m => m.kind === "permission").map(m => m.value);

  const setAllGrantButtonsDisabled = (disabled) => {
    grantAllBtn.disabled = disabled;
    listEl.querySelectorAll(".perm-check-grant-btn").forEach((btn) => {
      btn.disabled = disabled;
    });
  };

  grantAllBtn.classList.remove("hidden");
  grantAllBtn.onclick = () => {
    // Call requestPermissions() synchronously inside the click handler (Firefox user-gesture rule).
    const permPromise = requestPermissions({ origins: missingOrigins, permissions: missingPerms });
    setAllGrantButtonsDisabled(true);
    void permPromise.finally(() => {
      setAllGrantButtonsDisabled(false);
      void renderPermissionsCheck();
    });
  };

  for (const item of missing) {
    const row = document.createElement("div");
    row.className = "perm-check-row";

    const info = document.createElement("div");
    info.className = "perm-check-row-info";

    const label = document.createElement("div");
    label.className = "perm-check-row-value";
    label.textContent = item.kind === "permission" ? `${item.value} (permission)` : item.value;

    const meta = document.createElement("div");
    meta.className = "perm-check-row-features";
    meta.textContent = item.features.join(", ");

    info.append(label, meta);

    const grantBtn = document.createElement("button");
    grantBtn.type = "button";
    grantBtn.className = "icon-btn primary perm-check-grant-btn";
    grantBtn.textContent = t("permCheckGrantBtn") || "Grant";
    grantBtn.addEventListener("click", () => {
      // Call request*() synchronously inside the click handler (Firefox user-gesture rule).
      const req = item.kind === "permission"
        ? requestNamedPermission(item.value)
        : requestHostPermissions(item.value);
      setAllGrantButtonsDisabled(true);
      void req.finally(() => {
        setAllGrantButtonsDisabled(false);
        void renderPermissionsCheck();
      });
    });

    row.append(info, grantBtn);
    listEl.appendChild(row);
  }
  appendInactiveRows();
}

export async function openPermissionsCheckModal() {
  const modal = ensureModalDom();
  openModal(modal);
  await renderPermissionsCheck();
}
