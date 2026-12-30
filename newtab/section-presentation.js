export const MAX_SECTION_ROWS = 20;
export const DEFAULT_SECTION_BG_COLOR = "#4a6bff";
export const DEFAULT_SECTION_BG_OPACITY = 22;
export const VALID_SECTION_WIDTHS = new Set(["auto", "third", "half", "two-thirds", "full"]);

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

export function applySectionBgTint(el, color, opacity) {
  if (!el) return;
  if (color) {
    const borderOpacity = Math.min(90, Math.max(20, opacity + 24));
    el.classList.add("has-bg-tint");
    el.style.setProperty("--section-tint-color", color);
    el.style.setProperty("--section-tint-opacity", `${opacity}%`);
    el.style.setProperty("--section-border-tint-opacity", `${borderOpacity}%`);
  } else {
    el.classList.remove("has-bg-tint");
    el.style.removeProperty("--section-tint-color");
    el.style.removeProperty("--section-tint-opacity");
    el.style.removeProperty("--section-border-tint-opacity");
  }
}

export function normalizeSectionLayoutInt(value, max) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(max, Math.floor(num));
}

export function normalizeSectionWidth(value) {
  if (typeof value !== "string") return "auto";
  const normalized = value.trim().toLowerCase();
  return VALID_SECTION_WIDTHS.has(normalized) ? normalized : "auto";
}

export function normalizeSectionHexColor(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function normalizeSectionBgOpacity(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_SECTION_BG_OPACITY;
  return Math.max(0, Math.min(100, Math.round(num)));
}

const sessionCollapseOverrides = new Map();

export function isSectionEffectivelyCollapsed(section) {
  if (!section?.collapsible) return false;
  if (section.autoCollapse) {
    if (sessionCollapseOverrides.has(section.id)) {
      return Boolean(sessionCollapseOverrides.get(section.id));
    }
    return true;
  }
  return Boolean(section.collapsed);
}

export function setSectionSessionCollapsed(sectionId, collapsed) {
  if (!sectionId) return;
  sessionCollapseOverrides.set(sectionId, Boolean(collapsed));
}

export function clearSectionSessionCollapse(sectionId) {
  if (!sectionId) return;
  sessionCollapseOverrides.delete(sectionId);
}

export function normalizeSectionOptions(raw = {}) {
  const maxRows = normalizeSectionLayoutInt(raw?.maxRows, MAX_SECTION_ROWS);
  const width = normalizeSectionWidth(raw?.width);
  const bgColor = normalizeSectionHexColor(raw?.bgColor);
  const bgOpacity = normalizeSectionBgOpacity(raw?.bgOpacity);
  const collapsible = Boolean(raw?.collapsible);
  const autoCollapse = collapsible && Boolean(raw?.autoCollapse);
  const collapsed = collapsible && Boolean(raw?.collapsed);

  return { width, maxRows, bgColor, bgOpacity, collapsible, autoCollapse, collapsed };
}

export function applySectionPresentation(sectionEl, sectionGrid, section) {
  if (!sectionEl || !sectionGrid) return;
  const opts = normalizeSectionOptions(section);

  applySectionBgTint(sectionEl, opts.bgColor, opts.bgOpacity);

  sectionEl.classList.toggle("section-width-third", opts.width === "third");
  sectionEl.classList.toggle("section-width-half", opts.width === "half");
  sectionEl.classList.toggle("section-width-two-thirds", opts.width === "two-thirds");
  sectionEl.classList.toggle("section-width-full", opts.width === "full");

  const isCollapsed = isSectionEffectivelyCollapsed(section);
  sectionEl.classList.toggle("is-collapsible", opts.collapsible);
  sectionEl.classList.toggle("has-max-rows", opts.maxRows > 0);
  sectionEl.classList.toggle("is-collapsed", isCollapsed);

  if (opts.maxRows > 0) {
    sectionGrid.style.setProperty("--section-max-rows", String(opts.maxRows));
  } else {
    sectionGrid.style.removeProperty("--section-max-rows");
  }
}
