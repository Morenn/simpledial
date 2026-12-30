import test from "node:test";
import assert from "node:assert/strict";

globalThis.chrome = {
  runtime: {
    getManifest: () => ({ version: "1.1.6", permissions: [] }),
    getURL: (p) => `chrome-extension://test/${p}`
  },
  storage: {
    local: {
      get: async () => ({}),
      set: async () => {},
      remove: async () => {}
    },
    onChanged: { addListener: () => {} }
  }
};

const {
  MAX_SECTION_ROWS,
  DEFAULT_SECTION_BG_OPACITY,
  normalizeSectionLayoutInt,
  normalizeSectionWidth,
  normalizeSectionHexColor,
  normalizeSectionBgOpacity,
  normalizeSectionOptions,
  isSectionEffectivelyCollapsed,
  setSectionSessionCollapsed,
  clearSectionSessionCollapse
} = await import("../newtab/section-modal.js");

test("normalizeSectionLayoutInt clamps to 0..max and treats invalid/negative as 0", () => {
  assert.equal(normalizeSectionLayoutInt(0, MAX_SECTION_ROWS), 0);
  assert.equal(normalizeSectionLayoutInt(-3, MAX_SECTION_ROWS), 0);
  assert.equal(normalizeSectionLayoutInt("abc", MAX_SECTION_ROWS), 0);
  assert.equal(normalizeSectionLayoutInt(2.9, MAX_SECTION_ROWS), 2);
  assert.equal(normalizeSectionLayoutInt(99, MAX_SECTION_ROWS), MAX_SECTION_ROWS);
});

test("normalizeSectionWidth accepts valid fractions and falls back to auto", () => {
  assert.equal(normalizeSectionWidth("auto"), "auto");
  assert.equal(normalizeSectionWidth("third"), "third");
  assert.equal(normalizeSectionWidth("half"), "half");
  assert.equal(normalizeSectionWidth("two-thirds"), "two-thirds");
  assert.equal(normalizeSectionWidth("full"), "full");
  assert.equal(normalizeSectionWidth("  TWO-THIRDS "), "two-thirds");
  assert.equal(normalizeSectionWidth("quarter"), "auto");
  assert.equal(normalizeSectionWidth(null), "auto");
});

test("normalizeSectionHexColor accepts only strict #rrggbb hex colors", () => {
  assert.equal(normalizeSectionHexColor("#4A6BFF"), "#4a6bff");
  assert.equal(normalizeSectionHexColor("  #00ff00 "), "#00ff00");
  assert.equal(normalizeSectionHexColor("#fff"), null);
  assert.equal(normalizeSectionHexColor("red"), null);
  assert.equal(normalizeSectionHexColor("javascript:alert(1)"), null);
  assert.equal(normalizeSectionHexColor(null), null);
});

test("normalizeSectionBgOpacity clamps to 0..100 with default", () => {
  assert.equal(normalizeSectionBgOpacity(undefined), DEFAULT_SECTION_BG_OPACITY);
  assert.equal(normalizeSectionBgOpacity(Number.NaN), DEFAULT_SECTION_BG_OPACITY);
  assert.equal(normalizeSectionBgOpacity(-10), 0);
  assert.equal(normalizeSectionBgOpacity(150), 100);
  assert.equal(normalizeSectionBgOpacity(35.6), 36);
});

test("normalizeSectionOptions enforces collapsible gating", () => {
  const normalized = normalizeSectionOptions({
    width: "two-thirds",
    maxRows: 3,
    bgColor: "#123456",
    bgOpacity: 40,
    collapsible: true,
    autoCollapse: true,
    collapsed: true
  });
  assert.deepEqual(normalized, {
    width: "two-thirds",
    maxRows: 3,
    bgColor: "#123456",
    bgOpacity: 40,
    collapsible: true,
    autoCollapse: true,
    collapsed: true
  });

  const nonCollapsible = normalizeSectionOptions({
    collapsible: false,
    autoCollapse: true,
    collapsed: true
  });
  assert.equal(nonCollapsible.collapsible, false);
  assert.equal(nonCollapsible.autoCollapse, false);
  assert.equal(nonCollapsible.collapsed, false);
});

test("isSectionEffectivelyCollapsed respects collapsible, autoCollapse, and session overrides", () => {
  const sec = { id: "sec_1", collapsible: false, autoCollapse: true, collapsed: true };
  assert.equal(isSectionEffectivelyCollapsed(sec), false);

  const autoSec = { id: "sec_2", collapsible: true, autoCollapse: true, collapsed: false };
  clearSectionSessionCollapse(autoSec.id);
  assert.equal(isSectionEffectivelyCollapsed(autoSec), true);
  setSectionSessionCollapsed(autoSec.id, false);
  assert.equal(isSectionEffectivelyCollapsed(autoSec), false);
  clearSectionSessionCollapse(autoSec.id);
  assert.equal(isSectionEffectivelyCollapsed(autoSec), true);

  const manualSec = { id: "sec_3", collapsible: true, autoCollapse: false, collapsed: true };
  assert.equal(isSectionEffectivelyCollapsed(manualSec), true);
  manualSec.collapsed = false;
  assert.equal(isSectionEffectivelyCollapsed(manualSec), false);
});
