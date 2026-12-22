import assert from "node:assert/strict";
import test from "node:test";

const mem = {};
globalThis.chrome = {
  runtime: { getURL: (p) => p },
  storage: {
    local: {
      get: async (keys) => {
        if (typeof keys === "string") return { [keys]: mem[keys] };
        const out = {};
        for (const k of Array.isArray(keys) ? keys : []) out[k] = mem[k];
        return out;
      },
      set: async (obj) => { Object.assign(mem, obj); },
      remove: async (k) => { delete mem[k]; }
    },
    onChanged: { addListener: () => {} }
  }
};

const { filterRssModalItems, sortRssModalItems, toggleRssItemLocked } = await import("../newtab/widgets/rss-widget.js");

test("filterRssModalItems supports unreadOnly alongside search query", () => {
  const items = [
    { id: "1", title: "Release 1.1.6", widgetName: "News", link: "https://a.test/1", read: false },
    { id: "2", title: "Release 1.1.5", widgetName: "News", link: "https://a.test/2", read: true },
    { id: "3", title: "Other post", widgetName: "Blog", link: "https://b.test/3", read: false }
  ];

  assert.deepEqual(filterRssModalItems(items, "", { unreadOnly: true }).map(i => i.id), ["1", "3"]);
  assert.deepEqual(filterRssModalItems(items, "release", { unreadOnly: true }).map(i => i.id), ["1"]);
  assert.deepEqual(filterRssModalItems(items, "release", { unreadOnly: false }).map(i => i.id), ["1", "2"]);
});

test("toggleRssItemLocked persists and toggles locked article snapshots", async () => {
  const item = { id: "art-1", title: "Important", link: "https://example.com/1", publishedAt: 1700000000000 };
  const locked = await toggleRssItemLocked("rss-1", item);
  assert.equal(locked, true);
  assert.equal(mem["myspeeddial-rss-locked"]["rss-1"].length, 1);
  assert.equal(mem["myspeeddial-rss-locked"]["rss-1"][0].id, "art-1");

  const unlocked = await toggleRssItemLocked("rss-1", item);
  assert.equal(unlocked, false);
  assert.equal(mem["myspeeddial-rss-locked"]["rss-1"].length, 0);
});

test("sortRssModalItems pins locked articles on top sorted by publishedAt descending", () => {
  const sorted = sortRssModalItems([
    { id: "1", publishedAt: 300, locked: false },
    { id: "2", publishedAt: 100, locked: true },
    { id: "3", publishedAt: 200, locked: true },
    { id: "4", publishedAt: 400, locked: false }
  ]);
  assert.deepEqual(sorted.map(i => i.id), ["3", "2", "4", "1"]);
});
