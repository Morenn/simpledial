import test from "node:test";
import assert from "node:assert/strict";

globalThis.chrome = {
  runtime: { getURL: (p) => p },
  storage: {
    local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

const { shouldCollapseSideSpacesToDrawers } = await import("../newtab/theme.js");

test("shouldCollapseSideSpacesToDrawers keeps side spaces inline when no side space is active", () => {
  assert.equal(shouldCollapseSideSpacesToDrawers({ mainWidth: 500, hasLeft: false, hasRight: false }), false);
});

test("shouldCollapseSideSpacesToDrawers collapses on narrow viewports or when center is squeezed", () => {
  assert.equal(shouldCollapseSideSpacesToDrawers({ mainWidth: 760, hasLeft: true, hasRight: false }), true);
  assert.equal(shouldCollapseSideSpacesToDrawers({ mainWidth: 920, columnWidth: 540, columnGap: 16, hasLeft: true, hasRight: true }), true);
  assert.equal(shouldCollapseSideSpacesToDrawers({ mainWidth: 1400, columnWidth: 360, columnGap: 16, hasLeft: true, hasRight: true }), false);
});
