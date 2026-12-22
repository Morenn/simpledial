import { loadConfig, saveConfig } from "./config.js";
import { THEME_KEY } from "./state.js";
import { getStorageValue } from "./storage-cache.js";
import { t, initLanguage, getCurrentLanguage } from "./i18n.js";
import { applyThemeStyle } from "./theme.js";
import { syncCustomSearchWidgetElements, groupCustomSearchWidgets } from "./widgets/search-widget.js";
import {
  syncCustomTimeZoneWidgetElements,
  updateCustomTimeZoneWidgets,
  normalizeCustomTimeZones
} from "./widgets/timezone-widget.js";
import {
  normalizeNotesWidgetData,
  findDueNoteReminders,
  formatReminderCountdown
} from "./widgets/notes-widget.js";
import { groupRssFeedWidgets } from "./widgets/rss-widget.js";
import { syncCustomWeatherWidgetElements } from "./widgets/weather-widget.js";
import { setActionBadge, countUnreadRssItems, refreshActionBadgeFromStorage } from "./action-badge.js";

const NOTES_STORAGE_KEY = "myspeeddial-widget-notes";
const RSS_CACHE_KEY = "myspeeddial-rss-cache";
const RSS_READ_KEY = "myspeeddial-rss-read";
const POPUP_SUPPORTED_TYPES = new Set(["custom-search", "timezone", "notes", "rss-feed", "weather"]);
const POPUP_CATEGORY_ORDER = ["custom-search", "timezone", "weather", "rss-feed", "notes"];
const POPUP_ACTIVE_TAB_KEY = "myspeeddial-popup-active-tab";

export function normalizePopupTabbedCategories(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item === "string" && POPUP_SUPPORTED_TYPES.has(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function buildPopupTabsModel(selected, tabbedCategories = [], requestedTabId = "main") {
  const counts = {
    "custom-search": groupCustomSearchWidgets(selected?.searchWidgets || []).length,
    "timezone": (selected?.timezoneWidgets || []).filter(w => normalizeCustomTimeZones(w?.timeZones).length > 0).length,
    "weather": (selected?.weatherWidgets || []).length,
    "rss-feed": groupRssFeedWidgets(selected?.rssWidgets || []).length,
    "notes": (selected?.notesWidgets || []).length
  };
  const visibleCategories = POPUP_CATEGORY_ORDER.filter(c => counts[c] > 0);
  const tabbedSet = new Set(normalizePopupTabbedCategories(tabbedCategories).filter(c => counts[c] > 0));
  const totalSlots = visibleCategories.reduce((sum, c) => sum + counts[c], 0);

  if (tabbedSet.size === 0) {
    return {
      tabs: [],
      activeTab: "main",
      visibleInTab: new Set(visibleCategories),
      tabSlotCount: totalSlots,
      popupTwoColumn: shouldUseTwoColumnPopup(totalSlots)
    };
  }

  const mainCategories = visibleCategories.filter(c => !tabbedSet.has(c));
  const tabs = [];
  if (mainCategories.length > 0) {
    tabs.push({ id: "main", categories: mainCategories });
  }
  for (const cat of visibleCategories) {
    if (tabbedSet.has(cat)) {
      tabs.push({ id: cat, categories: [cat] });
    }
  }

  const maxTabSlots = tabs.reduce(
    (max, tb) => Math.max(max, tb.categories.reduce((sum, c) => sum + counts[c], 0)),
    0
  );
  const activeEntry = tabs.find(tb => tb.id === requestedTabId) || tabs[0] || { id: "main", categories: [] };
  const tabSlotCount = activeEntry.categories.reduce((sum, c) => sum + counts[c], 0);
  return {
    tabs,
    activeTab: activeEntry.id,
    visibleInTab: new Set(activeEntry.categories),
    tabSlotCount,
    popupTwoColumn: shouldUseTwoColumnPopup(maxTabSlots)
  };
}

export function shouldUseTwoColumnPopup(widgetCount = 0) {
  return Number(widgetCount) > 3;
}

export function countPopupWidgetSlots(selected) {
  if (!selected || typeof selected !== "object") return 0;
  const searchCount = groupCustomSearchWidgets(selected.searchWidgets || []).length;
  const rssCount = groupRssFeedWidgets(selected.rssWidgets || []).length;
  const tzCount = (selected.timezoneWidgets || []).filter(w => normalizeCustomTimeZones(w?.timeZones).length > 0).length;
  const weatherCount = (selected.weatherWidgets || []).length;
  const notesCount = (selected.notesWidgets || []).length;
  return searchCount + rssCount + tzCount + weatherCount + notesCount;
}

export function buildPopupManageGroups(customWidgets = []) {
  const list = Array.isArray(customWidgets) ? customWidgets : [];
  const enabled = list.filter(w => w && w.id && !w.disabled && POPUP_SUPPORTED_TYPES.has(w.type));
  const items = [];
  const seenGroupKeys = new Set();

  for (const w of enabled) {
    const isGroupable = w.type === "custom-search" || w.type === "rss-feed";
    const gName = typeof w.groupName === "string" ? w.groupName.trim() : "";
    if (isGroupable && gName) {
      const key = `${w.type}:${gName.toLowerCase()}`;
      if (seenGroupKeys.has(key)) continue;
      seenGroupKeys.add(key);
      const members = enabled.filter(m =>
        m.type === w.type && (typeof m.groupName === "string" ? m.groupName.trim().toLowerCase() : "") === gName.toLowerCase()
      );
      items.push({
        type: w.type,
        label: gName,
        icon: w.icon || (w.type === "rss-feed" ? "📰" : "🔎"),
        memberIds: members.map(m => m.id),
        checked: members.some(m => !!m.showInPopup)
      });
      continue;
    }

    const fallbackIcon = w.type === "timezone"
      ? "🕒"
      : (w.type === "weather" ? "🌤️" : (w.type === "notes" ? "📝" : (w.type === "rss-feed" ? "📰" : "🔎")));
    items.push({
      type: w.type,
      label: w.name || w.type,
      icon: w.icon || fallbackIcon,
      memberIds: [w.id],
      checked: !!w.showInPopup
    });
  }
  return items;
}

export function selectPopupWidgets(customWidgets = []) {
  const list = Array.isArray(customWidgets) ? customWidgets : [];
  const enabledSupported = list.filter(w =>
    w && w.id && !w.disabled && POPUP_SUPPORTED_TYPES.has(w.type)
  );
  const pinnedGroupKeysFor = (type) => new Set(
    enabledSupported
      .filter(w => w.type === type && !!w.showInPopup && typeof w.groupName === "string" && w.groupName.trim())
      .map(w => w.groupName.trim().toLowerCase())
  );
  const pinnedSearchGroupKeys = pinnedGroupKeysFor("custom-search");
  const pinnedRssGroupKeys = pinnedGroupKeysFor("rss-feed");

  const filterGroupedType = (type, groupKeys) => enabledSupported.filter(w => {
    if (w.type !== type) return false;
    const gKey = typeof w.groupName === "string" ? w.groupName.trim().toLowerCase() : "";
    return !!w.showInPopup || (gKey && groupKeys.has(gKey));
  });

  return {
    searchWidgets: filterGroupedType("custom-search", pinnedSearchGroupKeys),
    timezoneWidgets: enabledSupported.filter(w => w.type === "timezone" && !!w.showInPopup),
    notesWidgets: enabledSupported.filter(w => w.type === "notes" && !!w.showInPopup),
    rssWidgets: filterGroupedType("rss-feed", pinnedRssGroupKeys),
    weatherWidgets: enabledSupported.filter(w => w.type === "weather" && !!w.showInPopup)
  };
}

async function openExtensionTab(url) {
  const tabsApi = typeof browser !== "undefined" ? browser.tabs : chrome?.tabs;
  if (tabsApi?.create) {
    try {
      await tabsApi.create({ url });
    } catch {
      window.open(url, "_blank", "noopener,noreferrer");
    }
    window.close();
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
  window.close();
}

function openNewTabPage(query = "") {
  const runtimeApi = typeof browser !== "undefined" ? browser.runtime : chrome?.runtime;
  const suffix = query ? `?${query}` : "";
  const url = runtimeApi?.getURL ? runtimeApi.getURL(`newtab.html${suffix}`) : `newtab.html${suffix}`;
  void openExtensionTab(url);
}

function applyPopupTranslations() {
  document.querySelectorAll("[data-i18n]").forEach(el => {
    const key = el.getAttribute("data-i18n");
    if (!key) return;
    const translated = t(key);
    if (translated) el.textContent = translated;
  });
  document.querySelectorAll("[data-i18n-title]").forEach(el => {
    const key = el.getAttribute("data-i18n-title");
    if (!key) return;
    const translated = t(key);
    if (translated) el.title = translated;
  });
}

async function loadNotesStore() {
  try {
    const storageApi = typeof browser !== "undefined" ? browser.storage : chrome?.storage;
    const res = await storageApi?.local?.get?.(NOTES_STORAGE_KEY);
    const raw = res?.[NOTES_STORAGE_KEY];
    if (!raw || typeof raw !== "object") return {};
    const out = {};
    for (const [widgetId, data] of Object.entries(raw)) {
      out[widgetId] = normalizeNotesWidgetData(data);
    }
    return out;
  } catch {
    return {};
  }
}

async function saveNotesStore(notesByWidgetId) {
  const storageApi = typeof browser !== "undefined" ? browser.storage : chrome?.storage;
  await storageApi?.local?.set?.({ [NOTES_STORAGE_KEY]: notesByWidgetId });
}

function renderRemindersSection(sectionEl, notesByWidgetId, customWidgets, calendarReminders = [], onDismissCalendarReminder = null, onStateMutated = null) {
  if (!sectionEl) return false;
  const dueNotes = findDueNoteReminders(notesByWidgetId);
  const dueCalendar = Array.isArray(calendarReminders) ? calendarReminders : [];
  sectionEl.innerHTML = "";
  if (dueNotes.length === 0 && dueCalendar.length === 0) {
    sectionEl.classList.add("hidden");
    return false;
  }

  const widgetNames = new Map((Array.isArray(customWidgets) ? customWidgets : []).map(w => [w.id, w.name || "Notes"]));
  const heading = document.createElement("div");
  heading.className = "popup-section-title";
  heading.textContent = t("popupRemindersTitle") || "Reminders";
  sectionEl.appendChild(heading);

  const locale = getCurrentLanguage();
  for (const reminder of dueCalendar) {
    const ev = reminder?.event;
    if (!ev) continue;
    const row = document.createElement("div");
    row.className = "popup-reminder-row";

    const info = document.createElement("div");
    info.className = "popup-reminder-info";
    const title = document.createElement("div");
    title.className = "popup-reminder-text";
    title.textContent = ev.title || "";
    const meta = document.createElement("div");
    meta.className = "popup-reminder-meta";
    const timeLabel = ev.allDay
      ? (t("calendarAllDay") || "All day")
      : new Intl.DateTimeFormat(locale || "en", {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit"
        }).format(new Date(ev.startMs));
    const calLabel = `📅 ${ev.calendarName || (ev.source === "caldav" ? "CalDAV" : "WebCAL")}`;
    meta.textContent = `${calLabel} · ${timeLabel}`;
    info.append(title, meta);

    const actions = document.createElement("div");
    actions.className = "popup-reminder-actions";
    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "icon-btn";
    dismissBtn.textContent = "✕";
    dismissBtn.title = t("popupDismissReminder") || "Dismiss";
    dismissBtn.addEventListener("click", async () => {
      if (typeof onDismissCalendarReminder === "function") {
        await onDismissCalendarReminder(reminder);
      }
      const remaining = dueCalendar.filter(r => r.key !== reminder.key);
      const latestNotes = await loadNotesStore();
      if (typeof onStateMutated === "function") {
        onStateMutated({ nextNotes: latestNotes, nextCalendar: remaining });
      }
      renderRemindersSection(sectionEl, latestNotes, customWidgets, remaining, onDismissCalendarReminder, onStateMutated);
      void refreshActionBadgeFromStorage();
    });
    actions.appendChild(dismissBtn);
    row.append(info, actions);
    sectionEl.appendChild(row);
  }

  for (const item of dueNotes) {
    const row = document.createElement("div");
    row.className = "popup-reminder-row";

    const info = document.createElement("div");
    info.className = "popup-reminder-info";
    const title = document.createElement("div");
    title.className = "popup-reminder-text";
    title.textContent = item.todo?.text || "";
    const meta = document.createElement("div");
    meta.className = "popup-reminder-meta";
    const sourceLabel = widgetNames.get(item.widgetId) || "Notes";
    const countdown = formatReminderCountdown(item.todo?.remindAt);
    meta.textContent = countdown.label ? `${sourceLabel} · ${countdown.label}` : sourceLabel;
    info.append(title, meta);

    const actions = document.createElement("div");
    actions.className = "popup-reminder-actions";

    const doneBtn = document.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "icon-btn";
    doneBtn.textContent = "✓";
    doneBtn.title = t("notesTodoDone") || "Done";
    doneBtn.addEventListener("click", async () => {
      const store = await loadNotesStore();
      const entry = store[item.widgetId]?.entries?.find(e => e.id === item.entryId);
      const todo = entry?.todos?.find(td => td.id === item.todo?.id);
      if (todo) {
        todo.done = true;
        todo.notified = true;
        await saveNotesStore(store);
        if (typeof onStateMutated === "function") {
          onStateMutated({ nextNotes: store, rerenderNotes: true });
        }
        renderRemindersSection(sectionEl, store, customWidgets, dueCalendar, onDismissCalendarReminder, onStateMutated);
        void refreshActionBadgeFromStorage();
      }
    });

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "icon-btn";
    dismissBtn.textContent = "✕";
    dismissBtn.title = t("popupDismissReminder") || "Dismiss";
    dismissBtn.addEventListener("click", async () => {
      const store = await loadNotesStore();
      const entry = store[item.widgetId]?.entries?.find(e => e.id === item.entryId);
      const todo = entry?.todos?.find(td => td.id === item.todo?.id);
      if (todo) {
        todo.notified = true;
        await saveNotesStore(store);
        if (typeof onStateMutated === "function") {
          onStateMutated({ nextNotes: store, rerenderNotes: true });
        }
        renderRemindersSection(sectionEl, store, customWidgets, dueCalendar, onDismissCalendarReminder, onStateMutated);
        void refreshActionBadgeFromStorage();
      }
    });

    actions.append(doneBtn, dismissBtn);
    row.append(info, actions);
    sectionEl.appendChild(row);
  }

  sectionEl.classList.remove("hidden");
  return true;
}

async function loadRssStore() {
  try {
    const storageApi = typeof browser !== "undefined" ? browser.storage : chrome?.storage;
    const res = await storageApi?.local?.get?.([RSS_CACHE_KEY, RSS_READ_KEY]);
    const cacheByWidget = (res?.[RSS_CACHE_KEY] && typeof res[RSS_CACHE_KEY] === "object") ? res[RSS_CACHE_KEY] : {};
    const readByWidget = (res?.[RSS_READ_KEY] && typeof res[RSS_READ_KEY] === "object") ? res[RSS_READ_KEY] : {};
    return { cacheByWidget, readByWidget };
  } catch {
    return { cacheByWidget: {}, readByWidget: {} };
  }
}

function renderRssSection(sectionEl, rssWidgets, rssStore) {
  if (!sectionEl) return false;
  sectionEl.innerHTML = "";
  const groups = groupRssFeedWidgets(rssWidgets);
  if (groups.length === 0) {
    sectionEl.classList.add("hidden");
    return false;
  }

  appendSectionHeading(sectionEl, t("popupCategoryRss") || "RSS / Atom");
  const { cacheByWidget, readByWidget } = rssStore;

  for (const group of groups) {
    const rep = group.representative;
    let unreadCount = 0;
    let totalItems = 0;
    for (const member of group.members) {
      const items = Array.isArray(cacheByWidget?.[member.id]?.items) ? cacheByWidget[member.id].items : [];
      const readSet = new Set(Array.isArray(readByWidget?.[member.id]) ? readByWidget[member.id] : []);
      totalItems += items.length;
      for (const item of items) {
        if (item?.id && !readSet.has(item.id)) unreadCount++;
      }
    }

    const row = document.createElement("button");
    row.type = "button";
    row.className = "popup-rss-row";
    row.addEventListener("click", () => openNewTabPage(`openRssWidget=${encodeURIComponent(rep.id)}`));

    const title = document.createElement("span");
    title.className = "popup-rss-title";
    title.textContent = `${rep.icon || "📰"} ${group.groupName || rep.name || "RSS"}`;

    const badge = document.createElement("span");
    badge.className = `popup-rss-badge${unreadCount > 0 ? " has-unread" : ""}`;
    if (unreadCount > 0) {
      badge.textContent = (t("popupRssNewCount") || "{0} new").replace("{0}", String(unreadCount));
    } else if (totalItems > 0) {
      badge.textContent = t("popupRssAllRead") || "Up to date";
    } else {
      badge.textContent = t("rssEmpty") || "No articles available.";
    }

    row.append(title, badge);
    sectionEl.appendChild(row);
  }

  sectionEl.classList.remove("hidden");
  return true;
}

function appendSectionHeading(sectionEl, titleText) {
  const heading = document.createElement("div");
  heading.className = "popup-section-title";
  heading.textContent = titleText;
  sectionEl.appendChild(heading);
}

function renderNotesSection(sectionEl, notesWidgets, notesByWidgetId, onNotesMutated = null) {
  if (!sectionEl) return false;
  sectionEl.innerHTML = "";
  if (notesWidgets.length === 0) {
    sectionEl.classList.add("hidden");
    return false;
  }

  appendSectionHeading(sectionEl, t("popupCategoryNotes") || "Tasks & Reminders");

  for (const w of notesWidgets) {
    const card = document.createElement("div");
    card.className = "popup-notes-card";

    const header = document.createElement("button");
    header.type = "button";
    header.className = "popup-notes-card-header";
    header.title = t("popupOpenNewTab") || "Open New Tab";
    header.addEventListener("click", () => openNewTabPage(`openNotesWidget=${encodeURIComponent(w.id)}`));
    const nameSpan = document.createElement("span");
    nameSpan.textContent = `${w.icon || "📝"} ${w.name || (t("notesDefaultName") || "Notes")}`;
    header.appendChild(nameSpan);
    card.appendChild(header);

    const data = normalizeNotesWidgetData(notesByWidgetId[w.id]);
    const todoEntries = data.entries.filter(e => Array.isArray(e.todos) && e.todos.length > 0);
    if (todoEntries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "popup-notes-empty";
      empty.textContent = t("notesEmpty") || "No notes yet.";
      card.appendChild(empty);
    } else {
      const scrollWrap = document.createElement("div");
      scrollWrap.className = "popup-notes-entries-scroll";
      for (const entry of todoEntries) {
        const entryEl = document.createElement("div");
        entryEl.className = "popup-notes-entry";
        if (entry.title) {
          const titleEl = document.createElement("div");
          titleEl.className = "popup-notes-entry-title";
          titleEl.textContent = entry.title;
          entryEl.appendChild(titleEl);
        }
        const sortedTodos = [...entry.todos].sort((a, b) => Number(!!a.done) - Number(!!b.done));
        for (const todo of sortedTodos) {
          const label = document.createElement("label");
          label.className = `popup-notes-todo${todo.done ? " is-done" : ""}`;
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = !!todo.done;
          cb.addEventListener("change", async () => {
            const store = await loadNotesStore();
            const targetEntry = store[w.id]?.entries?.find(e => e.id === entry.id);
            const targetTodo = targetEntry?.todos?.find(td => td.id === todo.id);
            if (targetTodo) {
              targetTodo.done = cb.checked;
              await saveNotesStore(store);
              label.classList.toggle("is-done", cb.checked);
              if (typeof onNotesMutated === "function") {
                onNotesMutated({ nextNotes: store, rerenderReminders: true });
              }
              void refreshActionBadgeFromStorage();
            }
          });
          const textSpan = document.createElement("span");
          const countdown = todo.remindAt ? formatReminderCountdown(todo.remindAt, Date.now(), todo.done) : null;
          textSpan.textContent = countdown?.label ? `${todo.text} (${countdown.label})` : todo.text;
          label.append(cb, textSpan);
          entryEl.appendChild(label);
        }
        scrollWrap.appendChild(entryEl);
      }
      card.appendChild(scrollWrap);
    }
    sectionEl.appendChild(card);
  }

  sectionEl.classList.remove("hidden");
  return true;
}

function getCategoryLabel(type) {
  if (type === "custom-search") return t("popupCategorySearch") || "Search";
  if (type === "timezone") return t("popupCategoryTimeZones") || "Time Zones";
  if (type === "weather") return t("popupCategoryWeather") || "Weather";
  if (type === "rss-feed") return t("popupCategoryRss") || "RSS / Atom";
  if (type === "notes") return t("popupCategoryNotes") || "Tasks & Reminders";
  return type;
}

function renderManageSection(sectionEl, config, onChanged, onClose) {
  if (!sectionEl) return;
  sectionEl.innerHTML = "";

  const headerRow = document.createElement("div");
  headerRow.className = "popup-manage-header";
  const heading = document.createElement("div");
  heading.className = "popup-section-title";
  heading.textContent = t("popupManageBtn") || "Customize popup";
  const doneBtn = document.createElement("button");
  doneBtn.type = "button";
  doneBtn.className = "icon-btn";
  doneBtn.textContent = t("notesTodoDone") || "Done";
  doneBtn.addEventListener("click", onClose);
  headerRow.append(heading, doneBtn);
  sectionEl.appendChild(headerRow);

  const customWidgets = Array.isArray(config?.appearance?.customWidgets) ? config.appearance.customWidgets : [];
  const items = buildPopupManageGroups(customWidgets);

  if (items.length === 0) {
    const empty = document.createElement("div");
    empty.className = "popup-notes-empty";
    empty.textContent = t("popupManageEmpty") || "No eligible custom widgets found. Add Search, TimeZone, Weather, RSS, or Notes widgets in Settings first.";
    sectionEl.appendChild(empty);
    return;
  }

  const listEl = document.createElement("div");
  listEl.className = "popup-manage-list";
  for (const item of items) {
    const row = document.createElement("label");
    row.className = "popup-manage-row";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = item.checked;
    cb.addEventListener("change", async () => {
      const idSet = new Set(item.memberIds);
      const nextChecked = cb.checked;
      config.appearance.customWidgets = (config.appearance.customWidgets || []).map(w =>
        idSet.has(w.id) ? { ...w, showInPopup: nextChecked } : w
      );
      await saveConfig(config);
      await onChanged();
    });

    const title = document.createElement("span");
    title.textContent = `${item.icon} ${item.label}`;
    const typeSpan = document.createElement("span");
    typeSpan.className = "popup-manage-row-type";
    typeSpan.textContent = getCategoryLabel(item.type);
    row.append(cb, title, typeSpan);
    listEl.appendChild(row);
  }
  sectionEl.appendChild(listEl);

  const availableCategories = POPUP_CATEGORY_ORDER.filter(cat => items.some(i => i.type === cat));
  if (availableCategories.length > 0) {
    const tabsHeading = document.createElement("div");
    tabsHeading.className = "popup-section-title";
    tabsHeading.textContent = t("popupSplitTabsTitle") || "Separate tab per category";
    sectionEl.appendChild(tabsHeading);

    const tabsWrap = document.createElement("div");
    tabsWrap.className = "popup-manage-tabs-wrap";
    const tabbedSet = new Set(normalizePopupTabbedCategories(config?.appearance?.popupTabbedCategories));

    for (const cat of availableCategories) {
      const isTabbed = tabbedSet.has(cat);
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = `widget-order-btn popup-manage-tab-pill${isTabbed ? " active" : ""}`;
      pill.setAttribute("aria-pressed", String(isTabbed));
      pill.textContent = `📑 ${getCategoryLabel(cat)}`;
      pill.addEventListener("click", async () => {
        const current = new Set(normalizePopupTabbedCategories(config?.appearance?.popupTabbedCategories));
        if (current.has(cat)) {
          current.delete(cat);
        } else {
          current.add(cat);
        }
        config.appearance.popupTabbedCategories = [...current];
        await saveConfig(config);
        renderManageSection(sectionEl, config, onChanged, onClose);
        await onChanged();
      });
      tabsWrap.appendChild(pill);
    }
    sectionEl.appendChild(tabsWrap);
  }
}

async function initPopup() {
  if (typeof document === "undefined") return;

  const [savedThemeMode, config] = await Promise.all([
    getStorageValue(THEME_KEY),
    loadConfig(),
    initLanguage()
  ]);

  const modeClass = savedThemeMode === "theme-light" ? "theme-light" : "theme-dark";
  document.body.classList.remove("theme-light", "theme-dark");
  document.body.classList.add(modeClass);
  applyPopupTranslations();
  await applyThemeStyle(config);

  document.getElementById("popup-open-newtab-btn")?.addEventListener("click", () => openNewTabPage());
  document.getElementById("popup-empty-open-btn")?.addEventListener("click", () => openNewTabPage());

  const manageBtn = document.getElementById("popup-manage-btn");
  const manageSection = document.getElementById("popup-manage-section");
  const tabsNav = document.getElementById("popup-tabs");
  const searchSection = document.getElementById("popup-search-section");
  const timezoneSection = document.getElementById("popup-timezone-section");
  const weatherSection = document.getElementById("popup-weather-section");
  const rssSection = document.getElementById("popup-rss-section");
  const notesSection = document.getElementById("popup-notes-section");
  const remindersSection = document.getElementById("popup-reminders-section");
  const emptyState = document.getElementById("popup-empty-state");

  let tzIntervalId = 0;
  let renderSeq = 0;
  let isManageOpen = false;
  let activePopupTab = (() => {
    try { return localStorage.getItem(POPUP_ACTIVE_TAB_KEY) || "main"; } catch { return "main"; }
  })();
  let hasCalendarSources = Array.isArray(config?.appearance?.calendarSources) && config.appearance.calendarSources.length > 0;
  let calendarMod = null;
  let cachedNotesByWidgetId = null;
  let cachedDueCalendarReminders = null;

  const renderAllSections = async () => {
    const seq = ++renderSeq;
    const customWidgets = Array.isArray(config?.appearance?.customWidgets) ? config.appearance.customWidgets : [];
    const selected = selectPopupWidgets(customWidgets);
    const { searchWidgets, timezoneWidgets, notesWidgets, rssWidgets, weatherWidgets } = selected;
    const tabsModel = buildPopupTabsModel(selected, config?.appearance?.popupTabbedCategories, activePopupTab);
    activePopupTab = tabsModel.activeTab;

    if (tabsNav) {
      tabsNav.innerHTML = "";
      if (tabsModel.tabs.length > 1) {
        for (const tab of tabsModel.tabs) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.role = "tab";
          const isActive = tab.id === tabsModel.activeTab;
          btn.className = `popup-tab-btn${isActive ? " active" : ""}`;
          btn.setAttribute("aria-selected", String(isActive));
          btn.textContent = tab.id === "main" ? (t("popupTabMain") || "Overview") : getCategoryLabel(tab.id);
          btn.addEventListener("click", () => {
            activePopupTab = tab.id;
            try { localStorage.setItem(POPUP_ACTIVE_TAB_KEY, tab.id); } catch {}
            void renderAllSections();
          });
          tabsNav.appendChild(btn);
        }
        tabsNav.classList.remove("hidden");
      } else {
        tabsNav.classList.add("hidden");
      }
    }

    const popupContent = document.getElementById("popup-content");
    const singleCategoryTab = tabsModel.popupTwoColumn && tabsModel.visibleInTab.size === 1;
    const contentTwoColumn = tabsModel.popupTwoColumn && (tabsModel.visibleInTab.size >= 2 || tabsModel.tabSlotCount >= 2);
    document.body.classList.toggle("is-two-column", tabsModel.popupTwoColumn);
    popupContent?.classList.toggle("is-two-column", contentTwoColumn);
    popupContent?.classList.toggle("is-single-category-wide", singleCategoryTab);
    popupContent?.classList.toggle("is-single-category-two-col", singleCategoryTab && tabsModel.tabSlotCount >= 2);

    for (const sec of [searchSection, timezoneSection, weatherSection, rssSection, notesSection]) {
      if (sec) {
        sec.innerHTML = "";
        sec.classList.add("hidden");
      }
    }
    if (tzIntervalId) {
      clearInterval(tzIntervalId);
      tzIntervalId = 0;
    }

    let hasAnyContent = false;
    const showCategory = (cat) => tabsModel.visibleInTab.has(cat);

    if (showCategory("custom-search") && searchWidgets.length > 0 && searchSection) {
      const searchMap = syncCustomSearchWidgetElements(
        searchWidgets,
        config?.appearance?.customSearchAutoRouteDefaults || {},
        config?.appearance?.customSearchAutoRouteIcons || {}
      );
      const searchEls = Object.values(searchMap);
      if (searchEls.length > 0) {
        appendSectionHeading(searchSection, t("popupCategorySearch") || "Search");
        for (const el of searchEls) {
          searchSection.appendChild(el);
        }
        searchSection.classList.remove("hidden");
        hasAnyContent = true;
        if (!isManageOpen) {
          searchSection.querySelector(".custom-search-input")?.focus();
        }
      }
    }

    if (showCategory("timezone") && timezoneWidgets.length > 0 && timezoneSection) {
      const tzMap = syncCustomTimeZoneWidgetElements(timezoneWidgets);
      const tzEls = Object.values(tzMap);
      if (tzEls.length > 0) {
        appendSectionHeading(timezoneSection, t("popupCategoryTimeZones") || "Time Zones");
        for (const el of tzEls) {
          timezoneSection.appendChild(el);
        }
        timezoneSection.classList.remove("hidden");
        hasAnyContent = true;
        updateCustomTimeZoneWidgets();
        tzIntervalId = setInterval(() => updateCustomTimeZoneWidgets(), 1000);
      }
    }

    if (showCategory("weather") && weatherWidgets.length > 0 && weatherSection) {
      const weatherMap = syncCustomWeatherWidgetElements(weatherWidgets);
      const weatherEls = Object.values(weatherMap);
      if (weatherEls.length > 0) {
        appendSectionHeading(weatherSection, t("popupCategoryWeather") || "Weather");
        for (const el of weatherEls) {
          const wId = el.dataset.widgetId || "";
          el.onclick = () => openNewTabPage(wId ? `openWeatherWidget=${encodeURIComponent(wId)}` : "");
          weatherSection.appendChild(el);
        }
        weatherSection.classList.remove("hidden");
        hasAnyContent = true;
      }
    }

    const [notesByWidgetId, rssStore, dueCalendarReminders] = await Promise.all([
      cachedNotesByWidgetId ? Promise.resolve(cachedNotesByWidgetId) : loadNotesStore(),
      rssWidgets.length > 0 ? loadRssStore() : Promise.resolve({ cacheByWidget: {}, readByWidget: {} }),
      cachedDueCalendarReminders !== null
        ? Promise.resolve(cachedDueCalendarReminders)
        : (hasCalendarSources
          ? import("./calendar-reminders.js")
              .then(async (m) => {
                calendarMod = m;
                return await m.getDueCalendarReminders({ prune: true });
              })
              .catch(() => [])
          : Promise.resolve([]))
    ]);
    cachedNotesByWidgetId = notesByWidgetId;
    cachedDueCalendarReminders = dueCalendarReminders;
    if (seq !== renderSeq) return;

    const handlePopupNotesStateMutated = ({ nextNotes = null, nextCalendar = null, rerenderNotes = false, rerenderReminders = false } = {}) => {
      if (nextNotes) cachedNotesByWidgetId = nextNotes;
      if (nextCalendar !== null) cachedDueCalendarReminders = nextCalendar;
      if (rerenderNotes && showCategory("notes")) {
        renderNotesSection(notesSection, notesWidgets, cachedNotesByWidgetId, handlePopupNotesStateMutated);
      }
      if (rerenderReminders) {
        renderRemindersSection(
          remindersSection,
          cachedNotesByWidgetId,
          customWidgets,
          cachedDueCalendarReminders,
          calendarMod ? (r) => calendarMod.dismissCalendarReminder(r) : null,
          handlePopupNotesStateMutated
        );
      }
    };

    if (showCategory("rss-feed") && renderRssSection(rssSection, rssWidgets, rssStore)) {
      hasAnyContent = true;
    }
    if (renderRemindersSection(
      remindersSection,
      notesByWidgetId,
      customWidgets,
      dueCalendarReminders,
      calendarMod ? (r) => calendarMod.dismissCalendarReminder(r) : null,
      handlePopupNotesStateMutated
    )) {
      hasAnyContent = true;
    }
    if (showCategory("notes") && renderNotesSection(notesSection, notesWidgets, notesByWidgetId, handlePopupNotesStateMutated)) {
      hasAnyContent = true;
    }

    const dueRemindersCount = findDueNoteReminders(notesByWidgetId).length + (Array.isArray(dueCalendarReminders) ? dueCalendarReminders.length : 0);
    const unreadRssCount = countUnreadRssItems(customWidgets, rssStore.cacheByWidget, rssStore.readByWidget);
    void setActionBadge({ dueRemindersCount, unreadRssCount });

    if (emptyState) {
      emptyState.classList.toggle("hidden", hasAnyContent || tabsModel.tabs.length > 0 || isManageOpen);
    }
  };

  const setManageOpen = (open) => {
    isManageOpen = !!open;
    if (manageBtn) {
      manageBtn.classList.toggle("active", isManageOpen);
      manageBtn.setAttribute("aria-pressed", String(isManageOpen));
    }
    if (manageSection) {
      manageSection.classList.toggle("hidden", !isManageOpen);
      if (isManageOpen) {
        renderManageSection(manageSection, config, renderAllSections, () => setManageOpen(false));
      }
    }
    if (emptyState) {
      const hasVisible = [searchSection, timezoneSection, weatherSection, rssSection, notesSection, remindersSection]
        .some(s => s && !s.classList.contains("hidden"));
      emptyState.classList.toggle("hidden", hasVisible || isManageOpen);
    }
  };

  manageBtn?.addEventListener("click", () => setManageOpen(!isManageOpen));

  await renderAllSections();
}

void initPopup();
