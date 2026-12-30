import { loadConfig } from "./config.js";
import { normalizeNotesWidgetData, findDueNoteReminders } from "./widgets/notes-widget.js";

const NOTES_STORAGE_KEY = "myspeeddial-widget-notes";
const RSS_CACHE_KEY = "myspeeddial-rss-cache";
const RSS_READ_KEY = "myspeeddial-rss-read";
let badgeRefreshSeq = 0;

export function computeActionBadge({ dueRemindersCount = 0, unreadRssCount = 0 } = {}) {
  const reminders = Math.max(0, Math.floor(Number(dueRemindersCount) || 0));
  if (reminders > 0) {
    return {
      text: reminders > 99 ? "99+" : String(reminders),
      color: "#ef4444"
    };
  }
  const rss = Math.max(0, Math.floor(Number(unreadRssCount) || 0));
  if (rss > 0) {
    return {
      text: rss > 99 ? "99+" : String(rss),
      color: "#4a6bff"
    };
  }
  return { text: "", color: null };
}

let badgeWriteSeq = 0;

export async function setActionBadge({ dueRemindersCount = 0, unreadRssCount = 0, seq = null } = {}) {
  const actionApi = globalThis.browser?.action || globalThis.chrome?.action;
  if (!actionApi?.setBadgeText) return;
  const writeToken = ++badgeWriteSeq;
  const isStale = () => writeToken !== badgeWriteSeq || (seq !== null && seq !== badgeRefreshSeq);
  const { text, color } = computeActionBadge({ dueRemindersCount, unreadRssCount });
  try {
    if (isStale()) return;
    await actionApi.setBadgeText({ text });
    if (isStale()) return;
    if (color && actionApi.setBadgeBackgroundColor) {
      await actionApi.setBadgeBackgroundColor({ color });
    }
  } catch {
    // Ignore if action badge API is unavailable in current context
  }
}

export function countUnreadRssItems(customWidgets = [], cacheByWidget = {}, readByWidget = {}) {
  const list = Array.isArray(customWidgets) ? customWidgets : [];
  const enabledRss = list.filter(w => w && w.id && !w.disabled && w.type === "rss-feed");
  const pinnedGroupKeys = new Set(
    enabledRss
      .filter(w => !!w.showInPopup && typeof w.groupName === "string" && w.groupName.trim())
      .map(w => w.groupName.trim().toLowerCase())
  );
  const trackedRss = enabledRss.filter(w => {
    const gKey = typeof w.groupName === "string" ? w.groupName.trim().toLowerCase() : "";
    return !!w.showInPopup || (gKey && pinnedGroupKeys.has(gKey));
  });

  let unread = 0;
  for (const w of trackedRss) {
    const items = Array.isArray(cacheByWidget?.[w.id]?.items) ? cacheByWidget[w.id].items : [];
    const readSet = new Set(Array.isArray(readByWidget?.[w.id]) ? readByWidget[w.id] : []);
    for (const item of items) {
      if (item?.id && !readSet.has(item.id)) unread++;
    }
  }
  return unread;
}

export async function refreshActionBadgeFromStorage() {
  const storageApi = typeof browser !== "undefined" ? browser?.storage : chrome?.storage;
  if (!storageApi?.local?.get) return;
  const seq = ++badgeRefreshSeq;
  try {
    const [config, stored] = await Promise.all([
      loadConfig(),
      storageApi.local.get([NOTES_STORAGE_KEY, RSS_CACHE_KEY, RSS_READ_KEY])
    ]);
    if (seq !== badgeRefreshSeq) return;
    const rawNotes = stored?.[NOTES_STORAGE_KEY];
    const notesByWidgetId = {};
    if (rawNotes && typeof rawNotes === "object") {
      for (const [id, val] of Object.entries(rawNotes)) {
        notesByWidgetId[id] = normalizeNotesWidgetData(val);
      }
    }
    const dueNotesCount = findDueNoteReminders(notesByWidgetId).length;

    let dueCalendarCount = 0;
    const calendarSources = Array.isArray(config?.appearance?.calendarSources)
      ? config.appearance.calendarSources
      : [];
    if (calendarSources.length > 0) {
      try {
        const { getDueCalendarReminders } = await import("./calendar-reminders.js");
        const dueCal = await getDueCalendarReminders({ prune: false });
        if (seq !== badgeRefreshSeq) return;
        dueCalendarCount = Array.isArray(dueCal) ? dueCal.length : 0;
      } catch {
        dueCalendarCount = 0;
      }
    }

    if (seq !== badgeRefreshSeq) return;

    const customWidgets = Array.isArray(config?.appearance?.customWidgets)
      ? config.appearance.customWidgets
      : [];
    const unreadRssCount = countUnreadRssItems(
      customWidgets,
      stored?.[RSS_CACHE_KEY] || {},
      stored?.[RSS_READ_KEY] || {}
    );

    await setActionBadge({
      dueRemindersCount: dueNotesCount + dueCalendarCount,
      unreadRssCount,
      seq
    });
  } catch {
    // Ignore storage read errors
  }
}
