import test from "node:test";
import assert from "node:assert/strict";

const store = new Map();
globalThis.chrome = {
  runtime: { getManifest: () => ({ version: "1.1.6", permissions: [] }) },
  storage: {
    local: {
      get: async (key) => (store.has(key) ? { [key]: store.get(key) } : {}),
      set: async (obj) => {
        for (const [k, v] of Object.entries(obj)) store.set(k, v);
      },
      remove: async (key) => { store.delete(key); }
    },
    onChanged: { addListener: () => {} }
  }
};

const {
  PRIVATE_BOOKMARKS_KEY,
  loadPrivateBookmarks,
  isItemPrivate,
  hasAnyPrivateItems,
  getPrivateItemsCount,
  getPrivateBookmarksPayload,
  applyRemotePrivateBookmarks,
  toggleItemPrivate,
  pruneOrphanedPrivateBookmarks
} = await import("../newtab/private-bookmarks.js");

test("private bookmarks toggle, stack child pruning, and remote payload isolation", async () => {
  store.clear();
  await loadPrivateBookmarks({ force: true });
  assert.equal(hasAnyPrivateItems(), false);
  assert.equal(getPrivateItemsCount(), 0);

  // Toggle bookmark and stack on
  assert.equal(await toggleItemPrivate("bm-1"), true);
  assert.equal(await toggleItemPrivate("stack-1"), true);
  assert.equal(isItemPrivate("bm-1"), true);
  assert.equal(isItemPrivate("stack-1"), true);
  assert.equal(hasAnyPrivateItems(), true);
  assert.equal(getPrivateItemsCount(), 2);

  // Persisted under separate storage key
  const persisted = store.get(PRIVATE_BOOKMARKS_KEY);
  assert.ok(persisted["bm-1"] > 0);
  assert.ok(persisted["stack-1"] > 0);

  // Payload wraps items map cleanly for WebDAV private.json
  const payload = getPrivateBookmarksPayload();
  assert.ok(payload.items && payload.items["bm-1"] > 0);

  // Toggle off
  assert.equal(await toggleItemPrivate("bm-1"), false);
  assert.equal(isItemPrivate("bm-1"), false);

  // Apply remote data including dangerous keys stripped
  await applyRemotePrivateBookmarks({
    items: {
      "bm-keep": 1000,
      "bm-nested": 2000,
      "bm-orphan": 3000,
      "__proto__": 4000
    }
  });
  assert.equal(isItemPrivate("bm-keep"), true);
  assert.equal(isItemPrivate("bm-nested"), true);
  assert.equal(isItemPrivate("bm-orphan"), true);
  assert.equal(isItemPrivate("__proto__"), false);

  // Prune drops deleted/missing items but keeps group.items, stack children, and ignores empty groups
  assert.equal(await pruneOrphanedPrivateBookmarks([]), false);
  assert.equal(isItemPrivate("bm-keep"), true);

  const pruned = await pruneOrphanedPrivateBookmarks([
    {
      id: "g1",
      items: [
        { id: "bm-keep" },
        { id: "s1", children: [{ id: "bm-nested" }] }
      ]
    }
  ]);
  assert.equal(pruned, true);
  assert.equal(isItemPrivate("bm-keep"), true);
  assert.equal(isItemPrivate("bm-nested"), true);
  assert.equal(isItemPrivate("bm-orphan"), false);
});
