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
  const permissionsApi = typeof browser !== "undefined" ? browser?.permissions : chrome?.permissions;
  if (!permissionsApi?.request) return true;
  const origins = ["https://raw.githubusercontent.com/*"];
  try {
    if (permissionsApi.contains && await permissionsApi.contains({ origins })) {
      return true;
    }
    return await permissionsApi.request({ origins });
  } catch {
    return false;
  }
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
      return "Search";
    case "timezone":
      return "TimeZone";
    case "rest-status":
      return "REST";
    case "notes":
      return "Notes";
    case "rss-feed":
    case "rss":
      return "RSS";
    case "weather":
      return "Weather";
    default:
      return type || "Widget";
  }
}

function ensureModalDom() {
  if (examplesModalEl) return examplesModalEl;
  const modal = document.createElement("div");
  modal.id = "widget-examples-modal";
  modal.className = "modal hidden";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "widget-examples-modal-title");
  modal.innerHTML = `
    <div class="modal-content widget-examples-modal-content">
      <div class="widget-examples-modal-header">
        <h2 id="widget-examples-modal-title" class="widget-examples-modal-title">🧩 Browse Widget Examples</h2>
        <div class="widget-examples-header-actions">
          <a class="icon-btn" href="${EXAMPLES_REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub ↗</a>
          <button type="button" id="widget-examples-refresh-btn" class="icon-btn" title="Refresh" aria-label="Refresh">↻</button>
          <button type="button" id="widget-examples-close-btn" class="icon-btn" aria-label="Close">✕</button>
        </div>
      </div>
      <div class="widget-examples-controls">
        <input type="search" id="widget-examples-search" class="sync-compact-input" placeholder="Search examples..." aria-label="Search examples">
        <select id="widget-examples-type-filter" class="appearance-select" aria-label="Filter by widget type">
          <option value="all">All types</option>
          <option value="search">Search</option>
          <option value="timezone">TimeZone</option>
          <option value="rest-status">REST</option>
          <option value="notes">Notes</option>
          <option value="rss-feed">RSS</option>
          <option value="weather">Weather</option>
        </select>
      </div>
      <div id="widget-examples-status" class="status"></div>
      <div class="widget-examples-body">
        <div id="widget-examples-list" class="widget-examples-list"></div>
        <div id="widget-examples-preview" class="widget-examples-preview"></div>
      </div>
    </div>
  `;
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
    empty.textContent = "Select an example to preview and import.";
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
    default: "Default",
    header: "Header",
    left: "Left",
    center: "Center",
    right: "Right",
    footer: "Footer"
  };

  const spaceWrap = document.createElement("div");
  spaceWrap.className = "widget-examples-space-picker";

  const spaceHeader = document.createElement("div");
  spaceHeader.className = "widget-examples-space-header";
  const spaceTitle = document.createElement("span");
  spaceTitle.textContent = "Target space";
  const spaceResetBtn = document.createElement("button");
  spaceResetBtn.type = "button";
  spaceResetBtn.className = `widget-examples-space-default${selectedTargetSpace === "default" ? " is-active" : ""}`;
  spaceResetBtn.textContent = selectedTargetSpace === "default"
    ? "Preset default"
    : `${spaceLabels[selectedTargetSpace]} · Reset`;
  spaceResetBtn.title = "Use the preset's default space";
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
      ? "Preset default"
      : `${spaceLabels[selectedTargetSpace]} · Reset`;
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
    btn.title = `Place widget in ${spaceLabels[key]}`;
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
    importBtn.textContent = "⏳ Importing...";
    try {
      const targetSpace = selectedTargetSpace === "default" ? null : selectedTargetSpace;
      const result = await activeOnImport(entry, { targetSpace });
      if (result?.ok) {
        setStatus(targetSpace
          ? `✅ Imported "${entry.name}" to ${spaceLabels[targetSpace]}.`
          : `✅ Imported "${entry.name}".`);
      } else if (result?.cancelled) {
        setStatus("");
      } else {
        setStatus(`❌ ${result?.error || "Import failed."}`, true);
      }
    } catch (err) {
      setStatus(`❌ ${err?.message || "Import failed."}`, true);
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
      ? "No examples loaded."
      : "No examples match your filter.";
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
  setStatus("⏳ Loading examples index...");
  const allowed = await ensureRawGithubPermission();
  if (!allowed) {
    setStatus("Host permission for raw.githubusercontent.com was denied.", true);
    renderExamples();
    return;
  }
  try {
    const raw = await fetchIndexJson();
    cachedIndexEntries = normalizeExamplesIndex(raw);
    if (cachedIndexEntries.length === 0) {
      setStatus("No valid entries found in index.json.");
    } else {
      setStatus(`${cachedIndexEntries.length} examples available.`);
    }
  } catch (err) {
    cachedIndexEntries = [];
    setStatus(`Could not load index.json (${err?.message || "network error"}). You can still browse them on GitHub.`, true);
  }
  renderExamples();
}

export async function openWidgetExamplesModal({ onImport } = {}) {
  activeOnImport = typeof onImport === "function" ? onImport : null;
  const modal = ensureModalDom();
  openModal(modal);
  modal.querySelector("#widget-examples-search")?.focus({ preventScroll: true });
  await loadAndRenderExamples();
}
