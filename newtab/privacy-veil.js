import { t } from "./i18n.js";

export const PRIVACY_VEIL_ACTIVE_KEY = "myspeeddial-privacy-veil-active";

export const BLANK_CONTEXT_IGNORED_SELECTOR = ".modal, #context-menu, #context-move-to-submenu, #stack-popover, input, textarea, select, button, a, label, [role='button'], [contenteditable='true']";

const IGNORED_DBLCLICK_SELECTOR = [
  ".bookmark-tile",
  ".group-tab",
  ".section-title",
  ".section-header",
  ".section-actions",
  ".modal",
  "#context-menu",
  "#stack-popover",
  "input",
  "textarea",
  "select",
  "button",
  "a",
  "label",
  "[role='button']",
  "[contenteditable='true']"
].join(", ");

let veilInitialized = false;
let veilActive = false;
let currentVeilConfig = {
  enabled: false,
  mode: "blur",
  hideBookmarks: true,
  hideWidgets: true,
  hideBackground: false,
  privateRevealBookmarksOnHover: true,
  privateRevealGroupsOnHover: true
};
let restoreBtnEl = null;

function getStorageApi() {
  return globalThis.browser?.storage || globalThis.chrome?.storage || null;
}

function persistVeilActive(active) {
  const local = getStorageApi()?.local;
  if (!local?.set) return;
  try {
    void Promise.resolve(local.set({ [PRIVACY_VEIL_ACTIVE_KEY]: Boolean(active) })).catch(() => {});
  } catch {
    // Ignore storage write errors
  }
}

async function loadPersistedVeilActive() {
  const local = getStorageApi()?.local;
  if (!local?.get) return false;
  try {
    const res = await local.get(PRIVACY_VEIL_ACTIVE_KEY);
    return Boolean(res?.[PRIVACY_VEIL_ACTIVE_KEY]);
  } catch {
    return false;
  }
}

function ensureRestoreButton() {
  if (restoreBtnEl || typeof document === "undefined") return restoreBtnEl;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = "privacy-veil-restore-btn";
  btn.className = "privacy-veil-restore-btn hidden";
  const label = t("privacyVeilRestoreBtn");
  btn.textContent = label && label !== "privacyVeilRestoreBtn"
    ? `👁 ${label}`
    : "👁 Restore visibility";
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    setPrivacyVeilActive(false);
  });
  document.body?.appendChild(btn);
  restoreBtnEl = btn;
  return btn;
}

function applyVeilClasses() {
  if (typeof document === "undefined" || !document.body) return;
  const body = document.body;
  const active = veilActive && currentVeilConfig.enabled;
  body.classList.toggle("privacy-veil-active", active);
  body.classList.toggle("privacy-veil-mode-hide", active && currentVeilConfig.mode === "hide");
  body.classList.toggle("privacy-veil-bookmarks", active && currentVeilConfig.hideBookmarks);
  body.classList.toggle("privacy-veil-widgets", active && currentVeilConfig.hideWidgets);
  body.classList.toggle("privacy-veil-bg", active && currentVeilConfig.hideBackground);
  body.classList.toggle("private-reveal-bookmarks-on-hover", Boolean(currentVeilConfig.privateRevealBookmarksOnHover));
  body.classList.toggle("private-reveal-groups-on-hover", Boolean(currentVeilConfig.privateRevealGroupsOnHover));
  const btn = active ? ensureRestoreButton() : restoreBtnEl;
  if (btn) {
    if (active) {
      const label = t("privacyVeilRestoreBtn");
      btn.textContent = label && label !== "privacyVeilRestoreBtn"
        ? `👁 ${label}`
        : "👁 Restore visibility";
    }
    btn.classList.toggle("hidden", !active);
  }
}

export function setPrivacyVeilActive(active, { persist = true } = {}) {
  const next = Boolean(active);
  veilActive = next;
  applyVeilClasses();
  if (persist) {
    persistVeilActive(next);
  }
}

export function isPrivacyVeilActive() {
  return veilActive && currentVeilConfig.enabled;
}

export function isPrivacyVeilEnabled() {
  return Boolean(currentVeilConfig.enabled);
}

export function syncPrivacyVeilConfig(config) {
  const a = config?.appearance || {};
  currentVeilConfig = {
    enabled: Boolean(a.privacyVeilEnabled),
    mode: a.privacyVeilMode === "hide" ? "hide" : "blur",
    hideBookmarks: a.privacyVeilHideBookmarks !== false,
    hideWidgets: a.privacyVeilHideWidgets !== false,
    hideBackground: Boolean(a.privacyVeilHideBackground),
    privateRevealBookmarksOnHover: a.privateRevealBookmarksOnHover !== false,
    privateRevealGroupsOnHover: a.privateRevealGroupsOnHover !== false
  };
  if (!currentVeilConfig.enabled && veilActive) {
    veilActive = false;
    persistVeilActive(false);
  }
  applyVeilClasses();
}

export function initPrivacyVeil(config = null, { initialActive = undefined } = {}) {
  if (config) syncPrivacyVeilConfig(config);
  if (veilInitialized || typeof document === "undefined") return;
  veilInitialized = true;

  if (typeof initialActive === "boolean") {
    if (initialActive && currentVeilConfig.enabled && !veilActive) {
      setPrivacyVeilActive(true, { persist: false });
    }
  } else {
    void loadPersistedVeilActive().then((savedActive) => {
      if (savedActive && currentVeilConfig.enabled && !veilActive) {
        setPrivacyVeilActive(true, { persist: false });
      }
    });
  }

  const storageApi = getStorageApi();
  if (storageApi?.onChanged?.addListener) {
    storageApi.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes?.[PRIVACY_VEIL_ACTIVE_KEY]) return;
      const next = Boolean(changes[PRIVACY_VEIL_ACTIVE_KEY].newValue);
      setPrivacyVeilActive(next && currentVeilConfig.enabled, { persist: false });
    });
  }

  const handleDoubleClick = (e) => {
    if (!currentVeilConfig.enabled) return;
    const rawTarget = e.target;
    const isRootTarget = rawTarget === window || rawTarget === document || rawTarget === document.documentElement || rawTarget === document.body;
    const target = rawTarget instanceof Element ? rawTarget : rawTarget?.parentElement;
    if (!isRootTarget && !target) return;
    if (target?.id === "privacy-veil-restore-btn") return;
    if (veilActive) {
      setPrivacyVeilActive(false);
      return;
    }
    if (!isRootTarget && target?.closest(IGNORED_DBLCLICK_SELECTOR)) return;
    // Only skip for text selection when the double-click actually targeted a Text node
    // (Firefox can auto-select nearby text when double-clicking empty flex/grid space).
    if (rawTarget?.nodeType === 3 && typeof window !== "undefined" && window.getSelection?.()?.toString().trim()) {
      return;
    }
    setPrivacyVeilActive(true);
  };

  window.addEventListener("dblclick", handleDoubleClick, true);
}
