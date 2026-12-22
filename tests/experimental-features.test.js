import test from "node:test";
import assert from "node:assert/strict";

globalThis.chrome = {
  runtime: { getURL: (p) => p },
  storage: {
    local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

const { defaultConfig } = await import("../newtab/config.js");
const { validateAndBuildTabBookmark } = await import("../newtab/popup.js");
const {
  MAX_COLLECTIONS,
  MAX_TABS_PER_COLLECTION,
  isAllowedCollectionUrl,
  sanitizeCollectionTab,
  captureTabsToCollectionData,
  normalizeCollectionsStore,
  mergeCollectionsStores,
  ensureTabCollectionsActivatedInConfig
} = await import("../newtab/widgets/collections-widget.js");

test("experimental feature flags default to false in defaultConfig.advanced", () => {
  assert.equal(defaultConfig.advanced.experimentalSaveTabBookmark, false);
  assert.equal(defaultConfig.advanced.experimentalTabCollections, false);
  assert.equal(defaultConfig.advanced.experimentalBackgroundWorker, false);
});

test("validateAndBuildTabBookmark accepts http/https and rejects internal/invalid URLs", () => {
  const ok = validateAndBuildTabBookmark({ title: "  Example  ", url: "https://example.com/path", sectionId: "sec_1" });
  assert.equal(ok.error, undefined);
  assert.equal(ok.bookmark.title, "Example");
  assert.equal(ok.bookmark.url, "https://example.com/path");
  assert.equal(ok.bookmark.sectionId, "sec_1");

  assert.equal(validateAndBuildTabBookmark({ url: "chrome://settings" }).error, "unsupportedProtocol");
  assert.equal(validateAndBuildTabBookmark({ url: "about:blank" }).error, "unsupportedProtocol");
  assert.equal(validateAndBuildTabBookmark({ url: "javascript:alert(1)" }).error, "unsupportedProtocol");
  assert.equal(validateAndBuildTabBookmark({ url: "not-a-url" }).error, "invalidUrl");
  assert.equal(validateAndBuildTabBookmark({ url: "" }).error, "invalidUrl");
});

test("collections URL filtering allows only http/https within max length", () => {
  assert.equal(isAllowedCollectionUrl("https://openai.com"), true);
  assert.equal(isAllowedCollectionUrl("http://localhost:3000/test"), true);
  assert.equal(isAllowedCollectionUrl("chrome://extensions"), false);
  assert.equal(isAllowedCollectionUrl("moz-extension://uuid/newtab.html"), false);
  assert.equal(isAllowedCollectionUrl("file:///C:/test.html"), false);
  assert.equal(isAllowedCollectionUrl("data:text/html,hi"), false);
  assert.equal(isAllowedCollectionUrl("https://example.com/" + "a".repeat(2100)), false);

  const sanitized = sanitizeCollectionTab({ url: "https://example.com", title: "x".repeat(250), pinned: 1 });
  assert.equal(sanitized.title.length, 200);
  assert.equal(sanitized.pinned, true);
});

test("captureTabsToCollectionData deduplicates and enforces max tabs cap", () => {
  const existing = [{ url: "https://a.com/", title: "A", pinned: false }];
  const captured = captureTabsToCollectionData(
    [
      { url: "https://a.com/", title: "A dup" },
      { url: "https://b.com/", title: "B", pinned: true },
      { url: "https://b.com/", title: "B dup" },
      { url: "about:config", title: "Blocked" }
    ],
    { existingTabs: existing, deduplicate: true }
  );
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, "https://b.com/");
  assert.equal(captured[0].pinned, true);

  const manyTabs = Array.from({ length: MAX_TABS_PER_COLLECTION + 20 }, (_, i) => ({
    url: `https://site${i}.example.com/`,
    title: `Site ${i}`
  }));
  const capped = captureTabsToCollectionData(manyTabs, { existingTabs: [], deduplicate: true });
  assert.equal(capped.length, MAX_TABS_PER_COLLECTION);
});

test("normalizeCollectionsStore and mergeCollectionsStores enforce caps and tombstones", () => {
  const rawCols = Array.from({ length: MAX_COLLECTIONS + 5 }, (_, i) => ({
    id: `c_${i}`,
    name: `Col ${i}`,
    updatedAt: 100 + i,
    tabs: [{ url: `https://s${i}.example.com/` }]
  }));
  const norm = normalizeCollectionsStore({ collections: rawCols, deletedIds: {} });
  assert.equal(norm.collections.length, MAX_COLLECTIONS);

  const local = {
    collections: [
      { id: "c1", name: "Local New", updatedAt: 200, tabs: [{ url: "https://one.com/" }] },
      { id: "c2", name: "Should Stay Deleted", updatedAt: 100, tabs: [] }
    ],
    deletedIds: {}
  };
  const remote = {
    collections: [
      { id: "c1", name: "Remote Old", updatedAt: 150, tabs: [{ url: "https://old.com/" }] },
      { id: "c3", name: "Remote Only", updatedAt: 180, tabs: [{ url: "https://three.com/" }] }
    ],
    deletedIds: { c2: 250 }
  };
  const merged = mergeCollectionsStores(local, remote);
  assert.deepEqual(merged.collections.map(c => c.id), ["c1", "c3"]);
  assert.equal(merged.collections[0].name, "Local New");
  assert.equal(merged.deletedIds.c2, 250);
});

test("ensureTabCollectionsActivatedInConfig activates system widget when disabled", () => {
  const cfg = structuredClone(defaultConfig);
  assert.equal(cfg.advanced.experimentalTabCollections, false);
  assert.equal(cfg.appearance.tabCollectionsSpace, "disabled");

  const changed = ensureTabCollectionsActivatedInConfig(cfg);
  assert.equal(changed, true);
  assert.equal(cfg.advanced.experimentalTabCollections, true);
  assert.equal(cfg.appearance.tabCollectionsSpace, "footer");
  assert.equal(cfg.appearance.widgetOrder.includes("tabCollections"), true);
  assert.equal(ensureTabCollectionsActivatedInConfig(cfg), false);
});
