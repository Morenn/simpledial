import { hasHostPermission, requestHostPermissions } from "../permissions.js";
import { openModal, closeModal, isTopmostOpenModal } from "../modal-drag.js";
import { t } from "../i18n.js";

export const EXAMPLES_REPO_URL = "https://github.com/Morenn/simpledial-widget-examples";
export const EXAMPLES_RAW_BASE_URL = "https://raw.githubusercontent.com/Morenn/simpledial-widget-examples/main/";
export const EXAMPLES_INDEX_URL = `${EXAMPLES_RAW_BASE_URL}index.json`;
const MAX_INDEX_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 10000;

let examplesModalEl = null;
let cachedIndexEntries = null;
let activeOnImport = null;
let selectedEntryId = null;
let selectedTargetSpace = "default";
const collapsedFolders = new Set();

function resolveExampleUrl(rawPathOrUrl) {
  if (typeof rawPathOrUrl !== "string") return "";
  const trimmed = rawPathOrUrl.trim();
  if (!trimmed) return "";
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:") return "";
      if (parsed.origin !== new URL(EXAMPLES_RAW_BASE_URL).origin) return "";
      return parsed.href;
    }
    const cleanRel = trimmed.replace(/^\/+/, "");
    const resolved = new URL(cleanRel, EXAMPLES_RAW_BASE_URL);
    if (resolved.origin !== new URL(EXAMPLES_RAW_BASE_URL).origin) return "";
    return resolved.href;
  } catch {
    return "";
  }
}

export function normalizeExamplesIndex(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (Array.isArray(raw?.examples) ? raw.examples : (Array.isArray(raw?.widgets) ? raw.widgets : []));

  const normalized = [];
  const seen = new Set();
  for (let i = 0; i < list.length && normalized.length < 200; i++) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const url = resolveExampleUrl(item.url || item.rawUrl || item.file || item.path || "");
    if (!url) continue;
    const rawId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : url;
    if (seen.has(rawId)) continue;
    seen.add(rawId);

    const name = String(item.name || item.title || rawId).trim().slice(0, 120);
    const type = String(item.type || item.category || "custom-search").trim().toLowerCase().slice(0, 40);
    const description = String(item.description || "").trim().slice(0, 300);
    const icon = typeof item.icon === "string" ? item.icon.trim().slice(0, 16) : "";
    const groupName = typeof item.groupName === "string" ? item.groupName.trim().slice(0, 80) : "";

    normalized.push({ id: rawId, name, type, description, icon, groupName, url });
  }
  return normalized;
}

async function ensureRawGithubPermission() {
  const origins = ["https://raw.githubusercontent.com/*"];
  if (await hasHostPermission(origins)) {
    return true;
  }
  return requestHostPermissions(origins);
}

async function fetchIndexJson() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(EXAMPLES_INDEX_URL, {
      credentials: "omit",
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const text = await res.text();
    if (text.length > MAX_INDEX_BYTES) {
      throw new Error("Index too large");
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

function getTypeLabel(type) {
  switch (type) {
    case "custom-search":
    case "search":
      return t("widgetExamplesTypeSearch") || "Search";
    case "timezone":
      return t("widgetExamplesTypeTimezone") || "TimeZone";
    case "rest-status":
      return t("widgetExamplesTypeRest") || "REST";
    case "notes":
      return t("notesDefaultName") || "Notes";
    case "rss-feed":
    case "rss":
      return t("widgetExamplesTypeRss") || "RSS";
    case "weather":
      return t("widgetExamplesTypeWeather") || "Weather";
    default:
      return type || "Widget";
  }
}

function ensureModalDom() {
  if (examplesModalEl) return examplesModalEl;
  const titleText = t("widgetExamplesTitle") || "Browse Widget Examples";
  const refreshText = t("refresh") || "Refresh";
  const closeText = t("close") || "Close";
  const searchPlaceholder = t("widgetExamplesSearchPlaceholder") || "Search examples...";
  const filterAria = t("widgetExamplesFilterByType") || "Filter by widget type";
  const allTypesText = t("widgetExamplesAllTypes") || "All types";

  const modal = document.createElement("div");
  modal.id = "widget-examples-modal";
  modal.className = "modal hidden";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "widget-examples-modal-title");

  const content = document.createElement("div");
  content.className = "modal-content widget-examples-modal-content";

  const header = document.createElement("div");
  header.className = "widget-examples-modal-header";

  const titleEl = document.createElement("h2");
  titleEl.id = "widget-examples-modal-title";
  titleEl.className = "widget-examples-modal-title";
  titleEl.textContent = `🧩 ${titleText}`;

  const headerActions = document.createElement("div");
  headerActions.className = "widget-examples-header-actions";

  const githubLink = document.createElement("a");
  githubLink.className = "icon-btn";
  githubLink.href = EXAMPLES_REPO_URL;
  githubLink.target = "_blank";
  githubLink.rel = "noopener noreferrer";
  githubLink.textContent = "GitHub ↗";

  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.id = "widget-examples-refresh-btn";
  refreshBtn.className = "icon-btn";
  refreshBtn.textContent = "↻";
  refreshBtn.title = refreshText;
  refreshBtn.setAttribute("aria-label", refreshText);

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.id = "widget-examples-close-btn";
  closeBtn.className = "icon-btn";
  closeBtn.textContent = "✕";
  closeBtn.setAttribute("aria-label", closeText);

  headerActions.append(githubLink, refreshBtn, closeBtn);
  header.append(titleEl, headerActions);

  const controls = document.createElement("div");
  controls.className = "widget-examples-controls";

  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.id = "widget-examples-search";
  searchInput.className = "sync-compact-input";
  searchInput.placeholder = searchPlaceholder;
  searchInput.setAttribute("aria-label", searchPlaceholder);

  const typeSelect = document.createElement("select");
  typeSelect.id = "widget-examples-type-filter";
  typeSelect.className = "appearance-select";
  typeSelect.setAttribute("aria-label", filterAria);

  const optLabels = {
    all: allTypesText,
    search: getTypeLabel("search"),
    timezone: getTypeLabel("timezone"),
    "rest-status": getTypeLabel("rest-status"),
    notes: getTypeLabel("notes"),
    "rss-feed": getTypeLabel("rss-feed"),
    weather: getTypeLabel("weather")
  };
  for (const [val, label] of Object.entries(optLabels)) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    typeSelect.appendChild(opt);
  }
  controls.append(searchInput, typeSelect);

  const statusEl = document.createElement("div");
  statusEl.id = "widget-examples-status";
  statusEl.className = "status";

  const body = document.createElement("div");
  body.className = "widget-examples-body";

  const listEl = document.createElement("div");
  listEl.id = "widget-examples-list";
  listEl.className = "widget-examples-list";

  const previewEl = document.createElement("div");
  previewEl.id = "widget-examples-preview";
  previewEl.className = "widget-examples-preview";

  body.append(listEl, previewEl);
  content.append(header, controls, statusEl, body);
  modal.appendChild(content);
  document.body.appendChild(modal);

  const close = () => closeModal(modal);
  modal.querySelector("#widget-examples-close-btn")?.addEventListener("click", close);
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

  modal.querySelector("#widget-examples-search")?.addEventListener("input", () => renderExamples());
  modal.querySelector("#widget-examples-type-filter")?.addEventListener("change", () => renderExamples());
  modal.querySelector("#widget-examples-refresh-btn")?.addEventListener("click", () => {
    cachedIndexEntries = null;
    void loadAndRenderExamples({ force: true });
  });

  examplesModalEl = modal;
  return modal;
}

function setStatus(text, isError = false) {
  const el = examplesModalEl?.querySelector("#widget-examples-status");
  if (!el) return;
  el.textContent = text || "";
  el.classList.toggle("error", isError);
}

function matchesTypeFilter(entryType, filterVal) {
  if (filterVal === "all") return true;
  if (filterVal === "search") return entryType === "search" || entryType === "custom-search";
  if (filterVal === "rss-feed") return entryType === "rss-feed" || entryType === "rss";
  return entryType === filterVal;
}

function renderPreview(entry) {
  const previewEl = examplesModalEl?.querySelector("#widget-examples-preview");
  if (!previewEl) return;
  previewEl.innerHTML = "";
  if (!entry) {
    const empty = document.createElement("div");
    empty.className = "widget-examples-empty";
    empty.textContent = t("widgetExamplesSelectPreview") || "Select an example to preview and import.";
    previewEl.appendChild(empty);
    return;
  }

  const head = document.createElement("div");
  head.className = "widget-examples-preview-head";
  if (entry.icon) {
    const iconSpan = document.createElement("span");
    iconSpan.className = "widget-examples-preview-icon";
    iconSpan.textContent = entry.icon;
    head.appendChild(iconSpan);
  }
  const titleWrap = document.createElement("div");
  const title = document.createElement("h3");
  title.className = "widget-examples-preview-title";
  title.textContent = entry.name;
  const meta = document.createElement("div");
  meta.className = "widget-examples-preview-meta";
  meta.textContent = entry.groupName
    ? `${getTypeLabel(entry.type)} · ${entry.groupName}`
    : getTypeLabel(entry.type);
  titleWrap.append(title, meta);
  head.appendChild(titleWrap);
  previewEl.appendChild(head);

  if (entry.description) {
    const desc = document.createElement("p");
    desc.className = "widget-examples-preview-desc";
    desc.textContent = entry.description;
    previewEl.appendChild(desc);
  }

  const urlEl = document.createElement("div");
  urlEl.className = "widget-examples-preview-url";
  urlEl.textContent = entry.url;
  previewEl.appendChild(urlEl);

  const spaceLabels = {
    default: t("widgetExamplesSpaceDefault") || "Default",
    header: t("spaceHeader") || "Header",
    left: t("widgetExamplesSpaceLeft") || "Left",
    center: t("widgetExamplesSpaceCenter") || "Center",
    right: t("widgetExamplesSpaceRight") || "Right",
    footer: t("spaceFooter") || "Footer"
  };

  const spaceWrap = document.createElement("div");
  spaceWrap.className = "widget-examples-space-picker";

  const spaceHeader = document.createElement("div");
  spaceHeader.className = "widget-examples-space-header";
  const spaceTitle = document.createElement("span");
  spaceTitle.textContent = t("widgetExamplesTargetSpace") || "Target space";
  const spaceResetBtn = document.createElement("button");
  spaceResetBtn.type = "button";
  spaceResetBtn.className = `widget-examples-space-default${selectedTargetSpace === "default" ? " is-active" : ""}`;
  spaceResetBtn.textContent = selectedTargetSpace === "default"
    ? (t("widgetExamplesPresetDefault") || "Preset default")
    : `${spaceLabels[selectedTargetSpace]} · ${t("widgetExamplesReset") || "Reset"}`;
  spaceResetBtn.title = t("widgetExamplesUsePresetDefault") || "Use the preset's default space";
  spaceHeader.append(spaceTitle, spaceResetBtn);

  const spaceMap = document.createElement("div");
  spaceMap.className = "widget-examples-space-map";

  const spaceButtons = [];
  const syncSpaceSelection = () => {
    for (const btn of spaceButtons) {
      const active = btn.dataset.space === selectedTargetSpace;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
    spaceResetBtn.classList.toggle("is-active", selectedTargetSpace === "default");
    spaceResetBtn.textContent = selectedTargetSpace === "default"
      ? (t("widgetExamplesPresetDefault") || "Preset default")
      : `${spaceLabels[selectedTargetSpace]} · ${t("widgetExamplesReset") || "Reset"}`;
  };

  spaceResetBtn.addEventListener("click", () => {
    selectedTargetSpace = "default";
    syncSpaceSelection();
  });

  for (const key of ["header", "left", "center", "right", "footer"]) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `widget-examples-space-btn area-${key}`;
    btn.dataset.space = key;
    btn.textContent = spaceLabels[key];
    btn.title = (t("widgetExamplesPlaceIn") || "Place widget in {space}").replace("{space}", spaceLabels[key]);
    btn.addEventListener("click", () => {
      selectedTargetSpace = selectedTargetSpace === key ? "default" : key;
      syncSpaceSelection();
    });
    spaceButtons.push(btn);
    spaceMap.appendChild(btn);
  }
  syncSpaceSelection();
  spaceWrap.append(spaceHeader, spaceMap);
  previewEl.appendChild(spaceWrap);

  const importBtn = document.createElement("button");
  importBtn.type = "button";
  importBtn.className = "icon-btn primary widget-examples-import-btn";
  importBtn.textContent = t("import") ? `📥 ${t("import")}` : "📥 Import widget";
  importBtn.addEventListener("click", async () => {
    if (typeof activeOnImport !== "function") return;
    importBtn.disabled = true;
    const origText = importBtn.textContent;
    importBtn.textContent = `⏳ ${t("widgetExamplesImporting") || "Importing..."}`;
    try {
      const targetSpace = selectedTargetSpace === "default" ? null : selectedTargetSpace;
      const result = await activeOnImport(entry, { targetSpace });
      if (result?.ok) {
        const msg = targetSpace
          ? (t("widgetExamplesImportedTo") || 'Imported "{name}" to {space}.')
              .replace("{name}", entry.name)
              .replace("{space}", spaceLabels[targetSpace])
          : (t("widgetExamplesImported") || 'Imported "{name}".')
              .replace("{name}", entry.name);
        setStatus(`✅ ${msg}`);
      } else if (result?.cancelled) {
        setStatus("");
      } else {
        setStatus(`❌ ${result?.error || t("widgetExamplesImportFailed") || "Import failed."}`, true);
      }
    } catch (err) {
      setStatus(`❌ ${err?.message || t("widgetExamplesImportFailed") || "Import failed."}`, true);
    } finally {
      importBtn.disabled = false;
      importBtn.textContent = origText;
    }
  });
  previewEl.appendChild(importBtn);
}

function renderExamples() {
  const listEl = examplesModalEl?.querySelector("#widget-examples-list");
  if (!listEl) return;
  listEl.innerHTML = "";

  const entries = Array.isArray(cachedIndexEntries) ? cachedIndexEntries : [];
  const query = (examplesModalEl?.querySelector("#widget-examples-search")?.value || "").trim().toLowerCase();
  const typeFilter = examplesModalEl?.querySelector("#widget-examples-type-filter")?.value || "all";

  const filtered = entries.filter((entry) => {
    if (!matchesTypeFilter(entry.type, typeFilter)) return false;
    if (!query) return true;
    return entry.name.toLowerCase().includes(query)
      || entry.description.toLowerCase().includes(query)
      || entry.groupName.toLowerCase().includes(query)
      || entry.type.toLowerCase().includes(query);
  });

  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "widget-examples-empty";
    empty.textContent = entries.length === 0
      ? (t("widgetExamplesNoneLoaded") || "No examples loaded.")
      : (t("widgetExamplesNoMatches") || "No examples match your filter.");
    listEl.appendChild(empty);
    renderPreview(null);
    return;
  }

  let selectedEntry = filtered.find(e => e.id === selectedEntryId) || filtered[0];
  selectedEntryId = selectedEntry.id;

  const grouped = new Map();
  for (const entry of filtered) {
    const folderKey = getTypeLabel(entry.type);
    if (!grouped.has(folderKey)) {
      grouped.set(folderKey, []);
    }
    grouped.get(folderKey).push(entry);
  }

  for (const [folderLabel, items] of grouped.entries()) {
    const details = document.createElement("details");
    details.className = "widget-examples-folder";
    details.open = Boolean(query) || typeFilter !== "all" || !collapsedFolders.has(folderLabel);
    details.addEventListener("toggle", () => {
      if (query || typeFilter !== "all") return;
      if (details.open) {
        collapsedFolders.delete(folderLabel);
      } else {
        collapsedFolders.add(folderLabel);
      }
    });

    const summary = document.createElement("summary");
    summary.className = "widget-examples-folder-summary";
    const summaryTitle = document.createElement("span");
    summaryTitle.textContent = `📁 ${folderLabel}`;
    const summaryCount = document.createElement("span");
    summaryCount.className = "widget-examples-item-badge";
    summaryCount.textContent = String(items.length);
    summary.append(summaryTitle, summaryCount);
    details.appendChild(summary);

    const itemsWrap = document.createElement("div");
    itemsWrap.className = "widget-examples-folder-items";

    for (const entry of items) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = `widget-examples-item${entry.id === selectedEntryId ? " is-selected" : ""}`;

      const label = document.createElement("span");
      label.className = "widget-examples-item-name";
      label.textContent = entry.icon ? `${entry.icon} ${entry.name}` : entry.name;

      row.appendChild(label);
      row.addEventListener("click", () => {
        selectedEntryId = entry.id;
        listEl.querySelectorAll(".widget-examples-item.is-selected").forEach(el => el.classList.remove("is-selected"));
        row.classList.add("is-selected");
        renderPreview(entry);
      });
      itemsWrap.appendChild(row);
    }

    details.appendChild(itemsWrap);
    listEl.appendChild(details);
  }

  renderPreview(selectedEntry);
}

async function loadAndRenderExamples({ force = false } = {}) {
  if (!force && Array.isArray(cachedIndexEntries)) {
    renderExamples();
    return;
  }
  setStatus(`⏳ ${t("widgetExamplesLoadingIndex") || "Loading examples index..."}`);
  const allowed = await ensureRawGithubPermission();
  if (!allowed) {
    setStatus(t("widgetExamplesPermissionDenied") || "Host permission for raw.githubusercontent.com was denied.", true);
    renderExamples();
    return;
  }
  try {
    const raw = await fetchIndexJson();
    cachedIndexEntries = normalizeExamplesIndex(raw);
    if (cachedIndexEntries.length === 0) {
      setStatus(t("widgetExamplesIndexEmpty") || "No valid entries found in index.json.");
    } else {
      setStatus(
        (t("widgetExamplesAvailableCount") || "{count} examples available.")
          .replace("{count}", String(cachedIndexEntries.length))
      );
    }
  } catch (err) {
    cachedIndexEntries = null;
    setStatus(
      (t("widgetExamplesLoadError") || "Could not load index.json ({error}). You can still browse them on GitHub.")
        .replace("{error}", err?.message || "network error"),
      true
    );
  }
  renderExamples();
}

export async function openWidgetExamplesModal({ onImport } = {}) {
  activeOnImport = typeof onImport === "function" ? onImport : null;
  selectedTargetSpace = "default";
  const modal = ensureModalDom();
  openModal(modal);
  modal.querySelector("#widget-examples-search")?.focus({ preventScroll: true });
  await loadAndRenderExamples();
}
