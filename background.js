import { CONFIG_STORAGE_KEY, loadConfig } from "./newtab/config.js";
import { refreshActionBadgeFromStorage } from "./newtab/action-badge.js";
import { hasNamedPermission } from "./newtab/permissions.js";

const BG_ALARM_NAME = "simpledial-bg-poll";
const BG_POLL_MINUTES = 2;

const extApi = typeof browser !== "undefined" ? browser : chrome;

async function hasAlarmsPermission() {
  return hasNamedPermission("alarms");
}

async function clearBackgroundAlarm() {
  try {
    if (extApi?.alarms?.clear) {
      await extApi.alarms.clear(BG_ALARM_NAME);
    }
  } catch {
    // Ignore if alarms API is not granted/available
  }
}

async function ensureBackgroundAlarm() {
  if (!(await hasAlarmsPermission())) return false;
  const alarmsApi = extApi?.alarms;
  if (!alarmsApi?.create) return false;
  try {
    const existing = alarmsApi.get ? await alarmsApi.get(BG_ALARM_NAME) : null;
    if (!existing) {
      alarmsApi.create(BG_ALARM_NAME, { periodInMinutes: BG_POLL_MINUTES });
    }
    return true;
  } catch {
    return false;
  }
}

async function runBackgroundTick() {
  try {
    const config = await loadConfig();
    if (!config?.advanced?.experimentalBackgroundWorker) {
      await clearBackgroundAlarm();
      return;
    }
    await ensureBackgroundAlarm();
    await refreshActionBadgeFromStorage();
  } catch {
    // Non-fatal in background worker
  }
}

if (extApi?.runtime?.onStartup?.addListener) {
  extApi.runtime.onStartup.addListener(() => {
    void runBackgroundTick();
  });
}

if (extApi?.runtime?.onInstalled?.addListener) {
  extApi.runtime.onInstalled.addListener(() => {
    void runBackgroundTick();
  });
}

if (extApi?.alarms?.onAlarm?.addListener) {
  extApi.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name === BG_ALARM_NAME) {
      void runBackgroundTick();
    }
  });
}

if (extApi?.storage?.onChanged?.addListener) {
  extApi.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes?.[CONFIG_STORAGE_KEY]) return;
    const oldVal = changes[CONFIG_STORAGE_KEY].oldValue;
    const newVal = changes[CONFIG_STORAGE_KEY].newValue;
    if (
      oldVal && newVal &&
      Boolean(oldVal.advanced?.experimentalBackgroundWorker) === Boolean(newVal.advanced?.experimentalBackgroundWorker) &&
      JSON.stringify(oldVal.appearance?.calendarSources ?? null) === JSON.stringify(newVal.appearance?.calendarSources ?? null) &&
      JSON.stringify(oldVal.appearance?.customWidgets ?? null) === JSON.stringify(newVal.appearance?.customWidgets ?? null)
    ) {
      return;
    }
    void runBackgroundTick();
  });
}

if (extApi?.permissions?.onAdded?.addListener) {
  extApi.permissions.onAdded.addListener(() => {
    void runBackgroundTick();
  });
}

if (extApi?.permissions?.onRemoved?.addListener) {
  extApi.permissions.onRemoved.addListener(() => {
    void runBackgroundTick();
  });
}
