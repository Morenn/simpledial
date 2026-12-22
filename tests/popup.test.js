import assert from "node:assert/strict";
import test from "node:test";

globalThis.chrome = {
  runtime: { getURL: (p) => p },
  storage: {
    local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

const { selectPopupWidgets, shouldUseTwoColumnPopup, countPopupWidgetSlots, buildPopupManageGroups, buildPopupTabsModel } = await import("../newtab/popup.js");
const { computeActionBadge, countUnreadRssItems } = await import("../newtab/action-badge.js");
const { parseImportedCustomWidgets, serializeCustomWidgetsExport, applyCustomWidgetUpdate } = await import("../newtab/custom-widgets.js");

test("selectPopupWidgets returns only enabled Search, TimeZone, Notes, RSS, and Weather widgets with showInPopup", () => {
  const result = selectPopupWidgets([
    { id: "s1", type: "custom-search", name: "Google", showInPopup: true },
    { id: "s2", type: "custom-search", name: "Hidden", showInPopup: false },
    { id: "s3", type: "custom-search", name: "Disabled", showInPopup: true, disabled: true },
    { id: "tz1", type: "timezone", name: "Clocks", showInPopup: true, timeZones: [{ timeZone: "UTC" }] },
    { id: "n1", type: "notes", name: "Tasks", showInPopup: true },
    { id: "r1", type: "rss-feed", name: "Feed", groupName: "News", showInPopup: true },
    { id: "r2", type: "rss-feed", name: "Feed 2", groupName: "news", showInPopup: false },
    { id: "w1", type: "weather", name: "Weather", showInPopup: true },
    { id: "w2", type: "weather", name: "Weather Hidden", showInPopup: false }
  ]);

  assert.deepEqual(result.searchWidgets.map(w => w.id), ["s1"]);
  assert.deepEqual(result.timezoneWidgets.map(w => w.id), ["tz1"]);
  assert.deepEqual(result.notesWidgets.map(w => w.id), ["n1"]);
  assert.deepEqual(result.rssWidgets.map(w => w.id), ["r1", "r2"]);
  assert.deepEqual(result.weatherWidgets.map(w => w.id), ["w1"]);
});

test("selectPopupWidgets includes all enabled members of a pinned Search widget group", () => {
  const result = selectPopupWidgets([
    { id: "g1", type: "custom-search", name: "Google", groupName: "Web", showInPopup: true },
    { id: "g2", type: "custom-search", name: "DDG", groupName: "web", showInPopup: false },
    { id: "g3", type: "custom-search", name: "Disabled", groupName: "Web", showInPopup: true, disabled: true },
    { id: "u1", type: "custom-search", name: "Ungrouped", showInPopup: false }
  ]);

  assert.deepEqual(result.searchWidgets.map(w => w.id), ["g1", "g2"]);
});

test("parseImportedCustomWidgets preserves showInPopup flag for supported widget types", () => {
  const parsed = parseImportedCustomWidgets([
    {
      type: "custom-search",
      name: "DDG",
      urlTemplate: "https://duckduckgo.com/?q={query}",
      showInPopup: true
    },
    {
      type: "timezone",
      name: "UTC",
      timeZones: [{ label: "UTC", timeZone: "UTC" }],
      showInPopup: true
    },
    {
      type: "notes",
      name: "Quick Notes",
      showInPopup: true
    }
  ]);

  assert.equal(parsed.widgets.length, 3);
  assert.equal(parsed.widgets[0].showInPopup, true);
  assert.equal(parsed.widgets[1].showInPopup, true);
  assert.equal(parsed.widgets[2].showInPopup, true);
});

test("shouldUseTwoColumnPopup switches to 2 columns when more than 3 widgets are rendered", () => {
  assert.equal(shouldUseTwoColumnPopup(0), false);
  assert.equal(shouldUseTwoColumnPopup(3), false);
  assert.equal(shouldUseTwoColumnPopup(4), true);
  assert.equal(shouldUseTwoColumnPopup(7), true);
});

test("countPopupWidgetSlots counts grouped Search/RSS slots plus TimeZone, Weather, and Notes", () => {
  const selected = selectPopupWidgets([
    { id: "s1", type: "custom-search", name: "Google", urlTemplate: "https://google.com/?q={query}", groupName: "Web", showInPopup: true },
    { id: "s2", type: "custom-search", name: "DDG", urlTemplate: "https://duckduckgo.com/?q={query}", groupName: "Web", showInPopup: false },
    { id: "r1", type: "rss-feed", name: "HN", feedUrl: "https://news.ycombinator.com/rss", groupName: "News", showInPopup: true },
    { id: "r2", type: "rss-feed", name: "Lobsters", feedUrl: "https://lobste.rs/rss", groupName: "News", showInPopup: false },
    { id: "tz1", type: "timezone", name: "Clocks", showInPopup: true, timeZones: [{ timeZone: "UTC" }] },
    { id: "w1", type: "weather", name: "Weather", showInPopup: true }
  ]);
  assert.equal(countPopupWidgetSlots(selected), 4);
  assert.equal(shouldUseTwoColumnPopup(countPopupWidgetSlots(selected)), true);
});

test("buildPopupManageGroups groups Search and RSS widgets and preserves checked state", () => {
  const items = buildPopupManageGroups([
    { id: "s1", type: "custom-search", name: "Google", groupName: "Web", showInPopup: true },
    { id: "s2", type: "custom-search", name: "DDG", groupName: "web", showInPopup: false },
    { id: "tz1", type: "timezone", name: "Clocks", showInPopup: false },
    { id: "r1", type: "rss-feed", name: "HN", groupName: "Tech", showInPopup: false },
    { id: "r2", type: "rss-feed", name: "Lobsters", groupName: "tech", showInPopup: true },
    { id: "rest1", type: "rest-status", name: "API", showInPopup: true }
  ]);

  assert.equal(items.length, 3);
  assert.deepEqual(items[0].memberIds, ["s1", "s2"]);
  assert.equal(items[0].checked, true);
  assert.deepEqual(items[1].memberIds, ["tz1"]);
  assert.equal(items[1].checked, false);
  assert.deepEqual(items[2].memberIds, ["r1", "r2"]);
  assert.equal(items[2].checked, true);
});

test("computeActionBadge prioritizes due reminders over unread RSS counts", () => {
  assert.deepEqual(computeActionBadge({ dueRemindersCount: 2, unreadRssCount: 5 }), { text: "2", color: "#ef4444" });
  assert.deepEqual(computeActionBadge({ dueRemindersCount: 120, unreadRssCount: 0 }), { text: "99+", color: "#ef4444" });
  assert.deepEqual(computeActionBadge({ dueRemindersCount: 0, unreadRssCount: 4 }), { text: "4", color: "#4a6bff" });
  assert.deepEqual(computeActionBadge({ dueRemindersCount: 0, unreadRssCount: 0 }), { text: "", color: null });
});

test("countUnreadRssItems counts unread items only for pinned RSS widgets and groups", () => {
  const widgets = [
    { id: "r1", type: "rss-feed", groupName: "News", showInPopup: true },
    { id: "r2", type: "rss-feed", groupName: "news", showInPopup: false },
    { id: "r3", type: "rss-feed", showInPopup: false }
  ];
  const cache = {
    r1: { items: [{ id: "a1" }, { id: "a2" }] },
    r2: { items: [{ id: "b1" }] },
    r3: { items: [{ id: "c1" }, { id: "c2" }] }
  };
  const read = {
    r1: ["a1"]
  };
  assert.equal(countUnreadRssItems(widgets, cache, read), 2);
});

test("buildPopupTabsModel splits selected categories into dedicated tabs and keeps remaining in main", () => {
  const selected = selectPopupWidgets([
    { id: "s1", type: "custom-search", name: "Google", urlTemplate: "https://google.com/?q={query}", showInPopup: true },
    { id: "tz1", type: "timezone", name: "Clocks", showInPopup: true, timeZones: [{ timeZone: "UTC" }] },
    { id: "n1", type: "notes", name: "Tasks", showInPopup: true }
  ]);

  const noTabs = buildPopupTabsModel(selected, []);
  assert.equal(noTabs.tabs.length, 0);
  assert.equal(noTabs.visibleInTab.has("custom-search"), true);
  assert.equal(noTabs.visibleInTab.has("timezone"), true);
  assert.equal(noTabs.visibleInTab.has("notes"), true);

  const splitNotes = buildPopupTabsModel(selected, ["notes"], "notes");
  assert.deepEqual(splitNotes.tabs.map(t => t.id), ["main", "notes"]);
  assert.equal(splitNotes.activeTab, "notes");
  assert.deepEqual([...splitNotes.visibleInTab], ["notes"]);
  assert.equal(splitNotes.tabSlotCount, 1);
  assert.equal(splitNotes.popupTwoColumn, false);

  const splitMain = buildPopupTabsModel(selected, ["notes"], "main");
  assert.equal(splitMain.activeTab, "main");
  assert.deepEqual([...splitMain.visibleInTab], ["custom-search", "timezone"]);
  assert.equal(splitMain.tabSlotCount, 2);
  assert.equal(splitMain.popupTwoColumn, false);
});

test("serializeCustomWidgetsExport and applyCustomWidgetUpdate preserve showInPopup", () => {
  const original = {
    id: "s1",
    type: "custom-search",
    name: "Google",
    urlTemplate: "https://google.com/?q={query}",
    showInPopup: true
  };
  const exported = serializeCustomWidgetsExport([original]);
  assert.equal(exported.widgets[0].showInPopup, true);

  const updated = applyCustomWidgetUpdate(original, {
    id: "s1",
    type: "custom-search",
    name: "Google Updated",
    urlTemplate: "https://google.com/?q={query}",
    showInPopup: false
  });
  assert.equal(updated.showInPopup, true);
});
