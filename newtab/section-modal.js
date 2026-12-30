import { state, saveState, generateId } from "./state.js";
import { loadSyncModule } from "./lazy-modules.js";
import {
  MAX_SECTION_ROWS,
  DEFAULT_SECTION_BG_COLOR,
  DEFAULT_SECTION_BG_OPACITY,
  VALID_SECTION_WIDTHS,
  applySectionBgTint,
  normalizeSectionLayoutInt,
  normalizeSectionWidth,
  normalizeSectionHexColor,
  normalizeSectionBgOpacity,
  isSectionEffectivelyCollapsed,
  setSectionSessionCollapsed,
  clearSectionSessionCollapse,
  normalizeSectionOptions,
  applySectionPresentation
} from "./section-presentation.js";

export {
  MAX_SECTION_ROWS,
  DEFAULT_SECTION_BG_COLOR,
  DEFAULT_SECTION_BG_OPACITY,
  VALID_SECTION_WIDTHS,
  normalizeSectionLayoutInt,
  normalizeSectionWidth,
  normalizeSectionHexColor,
  normalizeSectionBgOpacity,
  isSectionEffectivelyCollapsed,
  setSectionSessionCollapsed,
  clearSectionSessionCollapse,
  normalizeSectionOptions,
  applySectionPresentation
};

const BLOCKED_INT_KEYS = new Set([".", ",", "Decimal", "e", "E", "+", "-"]);
const BLOCKED_INT_CODES = new Set(["NumpadDecimal", "Period", "Comma"]);

function t(key, fallback) {
  const fn = typeof window !== "undefined" ? window.t : null;
  if (typeof fn === "function") {
    const val = fn(key);
    if (val && val !== key) return val;
  }
  return fallback;
}

let listenersBound = false;
let activeContext = null;

function getElements() {
  return {
    modal: document.getElementById("section-modal"),
    title: document.getElementById("section-modal-title"),
    nameInput: document.getElementById("sec-name"),
    widthSelect: document.getElementById("sec-width"),
    maxRowsInput: document.getElementById("sec-max-rows"),
    bgEnabledCheckbox: document.getElementById("sec-bg-enabled"),
    bgColorInput: document.getElementById("sec-bg-color"),
    bgOpacityInput: document.getElementById("sec-bg-opacity"),
    bgOpacityValue: document.getElementById("sec-bg-opacity-value"),
    bgPreview: document.getElementById("sec-bg-preview"),
    collapsibleCheckbox: document.getElementById("sec-collapsible"),
    autoCollapseCheckbox: document.getElementById("sec-auto-collapse"),
    errorEl: document.getElementById("sec-modal-error"),
    resetBtn: document.getElementById("sec-reset-btn"),
    saveBtn: document.getElementById("sec-save"),
    cancelBtn: document.getElementById("sec-cancel")
  };
}

function updatePreview() {
  const els = getElements();
  if (!els.bgPreview) return;
  const enabled = Boolean(els.bgEnabledCheckbox?.checked);
  const color = normalizeSectionHexColor(els.bgColorInput?.value) || DEFAULT_SECTION_BG_COLOR;
  const opacity = normalizeSectionBgOpacity(els.bgOpacityInput?.value);

  if (els.bgColorInput) els.bgColorInput.disabled = !enabled;
  if (els.bgOpacityInput) els.bgOpacityInput.disabled = !enabled;
  if (els.bgOpacityValue) els.bgOpacityValue.textContent = `${opacity}%`;

  applySectionBgTint(els.bgPreview, enabled ? color : null, opacity);
}

function syncCollapseControls() {
  const els = getElements();
  const canCollapse = Boolean(els.collapsibleCheckbox?.checked);
  if (els.autoCollapseCheckbox) {
    els.autoCollapseCheckbox.disabled = !canCollapse;
    if (!canCollapse) els.autoCollapseCheckbox.checked = false;
  }
}

function setError(message) {
  const { errorEl } = getElements();
  if (!errorEl) return;
  errorEl.textContent = message || "";
  errorEl.classList.toggle("hidden", !message);
}

function closeSectionModal() {
  const { modal } = getElements();
  if (modal) modal.classList.add("hidden");
  activeContext = null;
  setError("");
}

function bindListeners() {
  if (listenersBound) return;
  const els = getElements();
  if (!els.modal) return;
  listenersBound = true;

  els.bgEnabledCheckbox?.addEventListener("change", updatePreview);
  els.bgColorInput?.addEventListener("input", updatePreview);
  els.bgOpacityInput?.addEventListener("input", updatePreview);
  els.collapsibleCheckbox?.addEventListener("change", syncCollapseControls);

  els.maxRowsInput?.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (BLOCKED_INT_KEYS.has(e.key) || BLOCKED_INT_CODES.has(e.code)) {
      e.preventDefault();
    }
  });
  els.maxRowsInput?.addEventListener("beforeinput", (e) => {
    if (typeof e.data === "string" && /\D/.test(e.data)) {
      e.preventDefault();
    }
  });
  els.maxRowsInput?.addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text") || "";
    if (/\D/.test(text)) {
      e.preventDefault();
      const digits = text.replace(/\D+/g, "");
      if (digits) {
        els.maxRowsInput.value = String(normalizeSectionLayoutInt(Number(digits), MAX_SECTION_ROWS));
      }
    }
  });
  els.maxRowsInput?.addEventListener("input", () => {
    const cleaned = (els.maxRowsInput.value || "").replace(/\D+/g, "");
    if (els.maxRowsInput.value !== cleaned) {
      els.maxRowsInput.value = cleaned;
    }
  });
  els.maxRowsInput?.addEventListener("blur", () => {
    const cleaned = (els.maxRowsInput.value || "").replace(/\D+/g, "");
    els.maxRowsInput.value = cleaned === ""
      ? "0"
      : String(normalizeSectionLayoutInt(Number(cleaned), MAX_SECTION_ROWS));
  });

  els.resetBtn?.addEventListener("click", () => {
    if (els.widthSelect) els.widthSelect.value = "auto";
    if (els.maxRowsInput) els.maxRowsInput.value = "0";
    if (els.bgEnabledCheckbox) els.bgEnabledCheckbox.checked = false;
    if (els.bgColorInput) els.bgColorInput.value = DEFAULT_SECTION_BG_COLOR;
    if (els.bgOpacityInput) els.bgOpacityInput.value = String(DEFAULT_SECTION_BG_OPACITY);
    if (els.collapsibleCheckbox) els.collapsibleCheckbox.checked = false;
    if (els.autoCollapseCheckbox) els.autoCollapseCheckbox.checked = false;
    setError("");
    updatePreview();
    syncCollapseControls();
  });

  els.cancelBtn?.addEventListener("click", closeSectionModal);

  els.modal.addEventListener("click", (e) => {
    if (e.target === els.modal) closeSectionModal();
  });

  els.modal.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeSectionModal();
    } else if (e.key === "Enter" && e.target.tagName !== "BUTTON") {
      e.preventDefault();
      els.saveBtn?.click();
    }
  });

  els.saveBtn?.addEventListener("click", async () => {
    if (!activeContext) return;
    const { groupId, sectionId, onSaved } = activeContext;
    const group = state.groups.find(g => g.id === groupId && !g.deleted);
    if (!group) {
      closeSectionModal();
      return;
    }

    const name = (els.nameInput?.value || "").trim();
    if (!name) {
      setError(t("sectionNameRequired", "Section name is required."));
      els.nameInput?.focus();
      return;
    }

    const width = normalizeSectionWidth(els.widthSelect?.value);
    const rawMaxRows = (els.maxRowsInput?.value || "").trim();
    if (rawMaxRows !== "" && !/^\d+$/.test(rawMaxRows)) {
      setError(t("sectionMaxRowsIntegerError", "Max rows must be a whole number."));
      els.maxRowsInput?.focus();
      return;
    }
    const maxRows = normalizeSectionLayoutInt(rawMaxRows === "" ? 0 : Number(rawMaxRows), MAX_SECTION_ROWS);

    const bgEnabled = Boolean(els.bgEnabledCheckbox?.checked);
    const bgColor = bgEnabled ? (normalizeSectionHexColor(els.bgColorInput?.value) || DEFAULT_SECTION_BG_COLOR) : null;
    const bgOpacity = normalizeSectionBgOpacity(els.bgOpacityInput?.value);
    const collapsible = Boolean(els.collapsibleCheckbox?.checked);
    const autoCollapse = collapsible && Boolean(els.autoCollapseCheckbox?.checked);

    if (!Array.isArray(group.sections)) group.sections = [];
    const now = Date.now();

    if (sectionId) {
      const existing = group.sections.find(s => s && s.id === sectionId);
      if (!existing) {
        closeSectionModal();
        return;
      }
      existing.name = name;
      existing.width = width;
      existing.maxRows = maxRows;
      existing.bgColor = bgColor;
      existing.bgOpacity = bgOpacity;
      existing.collapsible = collapsible;
      existing.autoCollapse = autoCollapse;
      if (!collapsible || autoCollapse) {
        existing.collapsed = false;
      }
      delete existing.minCols;
      delete existing.maxCols;
      delete existing.minRows;
      existing.updatedAt = now;
      if (!collapsible || !autoCollapse) {
        clearSectionSessionCollapse(sectionId);
      }
    } else {
      group.sections.push({
        id: generateId("sec"),
        name,
        width,
        maxRows,
        bgColor,
        bgOpacity,
        collapsible,
        autoCollapse,
        collapsed: false,
        updatedAt: now,
        deleted: false,
        deletedAt: null
      });
    }

    group.updatedAt = now;
    closeSectionModal();
    await saveState();
    const { queueSyncWrite } = await loadSyncModule();
    await queueSyncWrite();
    if (typeof onSaved === "function") {
      onSaved();
    } else {
      const { render } = await import("./render.js");
      render();
    }
  });
}

export function openSectionModal({ group, section = null, onSaved = null } = {}) {
  if (!group) return;
  bindListeners();
  const els = getElements();
  if (!els.modal) return;

  activeContext = {
    groupId: group.id,
    sectionId: section?.id || null,
    onSaved
  };

  const isEdit = Boolean(section?.id);
  const opts = normalizeSectionOptions(section || {});

  if (els.title) {
    els.title.textContent = isEdit
      ? t("editSection", "Edit section")
      : t("newSection", "New section");
  }
  if (els.nameInput) {
    els.nameInput.value = isEdit ? (section.name || "") : (t("defaultSectionName", "New section"));
  }
  if (els.widthSelect) els.widthSelect.value = opts.width;
  if (els.maxRowsInput) els.maxRowsInput.value = String(opts.maxRows);
  if (els.bgEnabledCheckbox) els.bgEnabledCheckbox.checked = Boolean(opts.bgColor);
  if (els.bgColorInput) els.bgColorInput.value = opts.bgColor || DEFAULT_SECTION_BG_COLOR;
  if (els.bgOpacityInput) els.bgOpacityInput.value = String(opts.bgOpacity);
  if (els.collapsibleCheckbox) els.collapsibleCheckbox.checked = opts.collapsible;
  if (els.autoCollapseCheckbox) els.autoCollapseCheckbox.checked = opts.autoCollapse;

  setError("");
  updatePreview();
  syncCollapseControls();
  els.modal.classList.remove("hidden");
  els.nameInput?.focus();
  els.nameInput?.select();
}
