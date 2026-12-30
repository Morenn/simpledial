import { loadConfig, defaultConfig } from "../config.js";
import { t, getCurrentLanguage, setLanguage, resetLanguageToBrowser } from "../i18n.js";
import { normalizeCalendarSources } from "../calendar-sources.js";
import { render, calculateGridLayout } from "../render.js";
import {
  applyBackground,
  applyBgDim,
  applyBarOpacity,
  applyTileOpacity,
  applyTileSize,
  applyGroupTileSize,
  applySideSpaces,
  applyThemeStyle,
  fetchAndCacheThemeUrl,
  fetchBackgroundImageFromUrl,
  downscaleBackgroundImage,
  isAllowedThemeUrl,
  isAllowedBackgroundImage,
  getCustomThemeUrlCache
} from "../theme.js";
import { normalizeWidgetOrder } from "../custom-widgets.js";
import { updateUIText, updateClock, updateShowDeletedButtonAppearance } from "../main.js";
import {
  applyMassTileColorFromIcon,
  isValidFallbackBookmarkIcon,
  setCustomFallbackBookmarkIcon
} from "../bookmarks.js";
import { renderGroups } from "../groups.js";
import { settingsState, markSettingsDirty } from "./context.js";
import { requestHostPermissions } from "../permissions.js";

const showDeletedBtn = document.getElementById("show-deleted-btn");
const showDeletedToggle = document.getElementById("show-deleted-toggle");
const languageSelect = document.getElementById("language-select");
const themeSelect = document.getElementById("theme-select");
const themeCustomFileRow = document.getElementById("theme-custom-file-row");
const themeCssFileInput = document.getElementById("theme-css-file-input");
const themeCssFileName = document.getElementById("theme-css-file-name");
const themeCustomUrlRow = document.getElementById("theme-custom-url-row");
const themeCssUrlInput = document.getElementById("theme-css-url-input");
const themeCssUrlApply = document.getElementById("theme-css-url-apply");
const themeStatus = document.getElementById("theme-status");
const themeBackgroundsLink = document.getElementById("theme-backgrounds-link");
const themeBackgroundsPixabayLink = document.getElementById("theme-backgrounds-pixabay-link");
const themeBackgroundsPexelsLink = document.getElementById("theme-backgrounds-pexels-link");
const bgImageInput = document.getElementById("bg-image-input");
const bgImageUrlInput = document.getElementById("bg-image-url-input");
const bgImageUrlApply = document.getElementById("bg-image-url-apply");
const bgImageUrlStatus = document.getElementById("bg-image-url-status");
const bgSizeSelect = document.getElementById("bg-size-select");
const bgDimSlider = document.getElementById("bg-dim-slider");
const bgDimValue = document.getElementById("bg-dim-value");
const bgRemoveBtn = document.getElementById("bg-remove-btn");
const resetAppearanceBtn = document.getElementById("reset-appearance-btn");
const tileOpacitySlider = document.getElementById("tile-opacity-slider");
const tileOpacityValue = document.getElementById("tile-opacity-value");
const barOpacitySlider = document.getElementById("bar-opacity-slider");
const barOpacityValue = document.getElementById("bar-opacity-value");
const tileSizeSlider = document.getElementById("tile-size-slider");
const tileSizeValue = document.getElementById("tile-size-value");
const tileWidthSlider = document.getElementById("tile-width-slider");
const tileWidthValue = document.getElementById("tile-width-value");
const tileHeightSlider = document.getElementById("tile-height-slider");
const tileHeightValue = document.getElementById("tile-height-value");
const groupTileSizeSlider = document.getElementById("group-tile-size-slider");
const groupTileSizeValue = document.getElementById("group-tile-size-value");
const groupCountToggle = document.getElementById("group-count-toggle");
const showSideSpacesToggle = document.getElementById("show-side-spaces-toggle");
const highlightSideSpacesToggle = document.getElementById("highlight-side-spaces-toggle");
const tallBookmarkTilesToggle = document.getElementById("tall-bookmark-tiles-toggle");
const clickableTagsToggle = document.getElementById("clickable-tags-toggle");
const privacyVeilEnabledToggle = document.getElementById("privacy-veil-enabled-toggle");
const privacyVeilModeSelect = document.getElementById("privacy-veil-mode-select");
const privacyVeilBookmarksToggle = document.getElementById("privacy-veil-bookmarks-toggle");
const privacyVeilWidgetsToggle = document.getElementById("privacy-veil-widgets-toggle");
const privacyVeilBgToggle = document.getElementById("privacy-veil-bg-toggle");
const privateRevealBookmarksHoverToggle = document.getElementById("private-reveal-bookmarks-hover-toggle");
const privateRevealGroupsHoverToggle = document.getElementById("private-reveal-groups-hover-toggle");
const searchStyleSelect = document.getElementById("search-style-select");
const headerSingleRowToggle = document.getElementById("header-single-row-toggle");
const calendarWeekStartSelect = document.getElementById("calendar-week-start-select");
const massEnableColorFromIconBtn = document.getElementById("mass-enable-color-from-icon");
const massDisableColorFromIconBtn = document.getElementById("mass-disable-color-from-icon");
const massColorFromIconStatus = document.getElementById("mass-color-from-icon-status");

const SEASONAL_BACKGROUND_THEMES = new Set(["spring", "summer", "autumn", "winter"]);

export { updateShowDeletedButtonAppearance };

export function updateDateTimeVisibility(isVisible) {
  if (typeof window.setDateTimePreviewEnabled === "function") {
    window.setDateTimePreviewEnabled(!!isVisible);
    return;
  }

  const dateTimeDisplay = document.getElementById("date-time-display");
  if (dateTimeDisplay) {
    dateTimeDisplay.style.display = isVisible ? "block" : "none";
  }
}

export async function revertDateTimePreviewToSaved() {
  try {
    if (typeof window.clearDateTimePreview === "function") {
      window.clearDateTimePreview();
    }
  } catch (err) {
    console.warn("Failed to revert date/time preview", err);
  }
}

function getThemeBackgroundQuery(themeValue) {
  return encodeURIComponent(SEASONAL_BACKGROUND_THEMES.has(themeValue) ? themeValue : "wallpaper");
}

export function updateThemeCustomRowsVisibility(themeValue) {
  if (themeCustomFileRow) {
    themeCustomFileRow.classList.toggle("hidden", themeValue !== "custom-file");
  }
  if (themeCustomUrlRow) {
    themeCustomUrlRow.classList.toggle("hidden", themeValue !== "custom-url");
  }
  const query = getThemeBackgroundQuery(themeValue);
  if (themeBackgroundsLink) {
    themeBackgroundsLink.href = `https://unsplash.com/s/photos/${query}?license=free`;
  }
  if (themeBackgroundsPixabayLink) {
    themeBackgroundsPixabayLink.href = `https://pixabay.com/photos/search/${query}`;
  }
  if (themeBackgroundsPexelsLink) {
    themeBackgroundsPexelsLink.href = `https://www.pexels.com/search/?q=${query}&orientation=landscape`;
  }
}

export function setBackgroundUrlStatusMessage(message = "", isError = false) {
  if (!bgImageUrlStatus) return;
  bgImageUrlStatus.textContent = message;
  bgImageUrlStatus.style.color = message ? (isError ? "#e53935" : "#4caf50") : "";
}

export function setThemeStatusMessage(message = "", isError = false) {
  if (!themeStatus) return;
  themeStatus.textContent = message;
  themeStatus.style.color = message ? (isError ? "#e53935" : "#4caf50") : "";
}

export function applyThemeDraftToControls(draft) {
  if (!draft) return;
  if (themeSelect) themeSelect.value = draft.theme;
  if (themeCssFileName) themeCssFileName.textContent = draft.customThemeFileName;
  if (themeCssUrlInput) themeCssUrlInput.value = draft.customThemeUrl;
  if (themeCssFileInput) themeCssFileInput.value = "";
  setThemeStatusMessage("");
  updateThemeCustomRowsVisibility(draft.theme);
}

export function createAppearanceDraftFromConfig(config) {
  const appearance = config?.appearance || {};
  return {
    theme: appearance.theme || "default",
    customThemeCss: appearance.customThemeCss || "",
    customThemeFileName: appearance.customThemeFileName || "",
    customThemeUrl: appearance.customThemeUrl || "",
    backgroundImage: appearance.backgroundImage ?? null,
    backgroundImageUrl: appearance.backgroundImageUrl || "",
    backgroundSize: appearance.backgroundSize || "stretched",
    bgDim: appearance.bgDim ?? 0,
    tileOpacity: appearance.tileOpacity ?? 1,
    barOpacity: appearance.barOpacity ?? 1,
    tileSize: appearance.tileSize ?? 1,
    tileWidthScale: appearance.tileWidthScale ?? 1,
    tileHeightScale: appearance.tileHeightScale ?? 1,
    groupTileSize: appearance.groupTileSize ?? 1,
    showDateTime: appearance.showDateTime ?? true,
    showDeleted: appearance.showDeleted ?? false,
    showGroupBookmarkCount: appearance.showGroupBookmarkCount ?? true,
    showSideSpaces: appearance.showSideSpaces ?? false,
    highlightSideSpaces: appearance.highlightSideSpaces ?? false,
    tallBookmarkTiles: appearance.tallBookmarkTiles ?? false,
    clickableTags: appearance.clickableTags ?? true,
    privacyVeilEnabled: Boolean(appearance.privacyVeilEnabled),
    privacyVeilMode: appearance.privacyVeilMode === "hide" ? "hide" : "blur",
    privacyVeilHideBookmarks: appearance.privacyVeilHideBookmarks !== false,
    privacyVeilHideWidgets: appearance.privacyVeilHideWidgets !== false,
    privacyVeilHideBackground: Boolean(appearance.privacyVeilHideBackground),
    privateRevealBookmarksOnHover: appearance.privateRevealBookmarksOnHover !== false,
    privateRevealGroupsOnHover: appearance.privateRevealGroupsOnHover !== false,
    dateTimeSpace: (appearance.dateTimeSpace === "disabled" || appearance.showDateTime === false)
      ? "disabled"
      : (appearance.dateTimeSpace || "footer"),
    calendarWeekStartsOn: appearance.calendarWeekStartsOn === "sunday" ? "sunday" : "monday",
    calendarSources: normalizeCalendarSources(appearance.calendarSources),
    groupsSpace: appearance.groupsSpace || "header",
    searchSpace: appearance.searchSpace || "center",
    manageSpace: appearance.manageSpace || "header",
    syncStatusSpace: appearance.syncStatusSpace || "footer",
    shortcutPaletteSpace: appearance.shortcutPaletteSpace || "footer",
    bookmarksCountSpace: appearance.bookmarksCountSpace || "footer",
    storageUsageSpace: appearance.storageUsageSpace || "disabled",
    tabCollectionsSpace: appearance.tabCollectionsSpace || "disabled",
    headerSingleRow: appearance.headerSingleRow !== false,
    searchStyle: appearance.searchStyle || "full",
    customWidgets: Array.isArray(appearance.customWidgets) ? appearance.customWidgets.map(w => ({ ...w })) : [],
    customSearchAutoRouteDefaults: { ...(appearance.customSearchAutoRouteDefaults || {}) },
    customSearchAutoRouteIcons: { ...(appearance.customSearchAutoRouteIcons || {}) },
    defaultBookmarkIcon: isValidFallbackBookmarkIcon(appearance.defaultBookmarkIcon) ? appearance.defaultBookmarkIcon.trim() : null,
    widgetOrder: normalizeWidgetOrder(appearance.widgetOrder, appearance.customWidgets),
    widgetAlign: { ...(appearance.widgetAlign || {}) },
    widgetNewRow: { ...(appearance.widgetNewRow || {}) }
  };
}

export async function ensureAppearanceDraft() {
  if (!settingsState.appearanceDraft) {
    const config = await loadConfig();
    settingsState.appearanceDraft = createAppearanceDraftFromConfig(config);
  }
  return settingsState.appearanceDraft;
}

export function syncAppearanceControlsFromDraft(draft) {
  applyThemeDraftToControls(draft);

  if (bgSizeSelect) bgSizeSelect.value = draft.backgroundSize;

  if (bgDimSlider) {
    const dimPercent = Math.round((draft.bgDim ?? 0) * 100);
    bgDimSlider.value = dimPercent;
    if (bgDimValue) bgDimValue.textContent = `${dimPercent}%`;
  }

  if (tileOpacitySlider) {
    const opacityPercent = Math.round((draft.tileOpacity ?? 1) * 100);
    tileOpacitySlider.value = opacityPercent;
    if (tileOpacityValue) tileOpacityValue.textContent = `${opacityPercent}%`;
  }

  if (barOpacitySlider) {
    const barOpacityPercent = Math.round((draft.barOpacity ?? 1) * 100);
    barOpacitySlider.value = barOpacityPercent;
    if (barOpacityValue) barOpacityValue.textContent = `${barOpacityPercent}%`;
  }

  if (tileSizeSlider) {
    const sizePercent = Math.round((draft.tileSize ?? 1) * 100);
    tileSizeSlider.value = sizePercent;
    if (tileSizeValue) tileSizeValue.textContent = `${sizePercent}%`;
  }
  if (tileWidthSlider) {
    const widthPercent = Math.round((draft.tileWidthScale ?? 1) * 100);
    tileWidthSlider.value = widthPercent;
    if (tileWidthValue) tileWidthValue.textContent = `${widthPercent}%`;
  }
  if (tileHeightSlider) {
    const heightPercent = Math.round((draft.tileHeightScale ?? 1) * 100);
    tileHeightSlider.value = heightPercent;
    if (tileHeightValue) tileHeightValue.textContent = `${heightPercent}%`;
  }

  if (groupTileSizeSlider) {
    const groupSizePercent = Math.round((draft.groupTileSize ?? 1) * 100);
    groupTileSizeSlider.value = groupSizePercent;
    if (groupTileSizeValue) groupTileSizeValue.textContent = `${groupSizePercent}%`;
  }

  if (showDeletedToggle) {
    showDeletedToggle.checked = !!draft.showDeleted;
    showDeletedToggle.dispatchEvent(new Event("change"));
    updateShowDeletedButtonAppearance();
  }

  if (groupCountToggle) {
    groupCountToggle.checked = !!draft.showGroupBookmarkCount;
  }
  if (headerSingleRowToggle) {
    headerSingleRowToggle.checked = !!draft.headerSingleRow;
  }
  if (calendarWeekStartSelect) {
    calendarWeekStartSelect.value = draft.calendarWeekStartsOn === "sunday" ? "sunday" : "monday";
  }
  window.groupCountPreviewEnabled = null;

  if (showSideSpacesToggle) {
    showSideSpacesToggle.checked = !!draft.showSideSpaces;
  }
  if (highlightSideSpacesToggle) {
    highlightSideSpacesToggle.checked = !!draft.highlightSideSpaces;
  }
  if (tallBookmarkTilesToggle) {
    tallBookmarkTilesToggle.checked = !!draft.tallBookmarkTiles;
  }
  if (clickableTagsToggle) {
    clickableTagsToggle.checked = draft.clickableTags !== false;
  }
  if (privacyVeilEnabledToggle) {
    privacyVeilEnabledToggle.checked = Boolean(draft.privacyVeilEnabled);
  }
  if (privacyVeilModeSelect) {
    privacyVeilModeSelect.value = draft.privacyVeilMode === "hide" ? "hide" : "blur";
  }
  if (privacyVeilBookmarksToggle) {
    privacyVeilBookmarksToggle.checked = draft.privacyVeilHideBookmarks !== false;
  }
  if (privacyVeilWidgetsToggle) {
    privacyVeilWidgetsToggle.checked = draft.privacyVeilHideWidgets !== false;
  }
  if (privacyVeilBgToggle) {
    privacyVeilBgToggle.checked = Boolean(draft.privacyVeilHideBackground);
  }
  if (privateRevealBookmarksHoverToggle) {
    privateRevealBookmarksHoverToggle.checked = draft.privateRevealBookmarksOnHover !== false;
  }
  if (privateRevealGroupsHoverToggle) {
    privateRevealGroupsHoverToggle.checked = draft.privateRevealGroupsOnHover !== false;
  }
  if (searchStyleSelect) {
    searchStyleSelect.value = draft.searchStyle || "full";
  }
  window.renderWidgetOrderList?.(draft);

  if (bgImageInput) bgImageInput.value = "";
  if (bgImageUrlInput) bgImageUrlInput.value = draft.backgroundImageUrl || "";
  setBackgroundUrlStatusMessage("");
}

export async function revertAppearancePreviewToSaved() {
  try {
    const config = await loadConfig();
    settingsState.appearanceDraft = createAppearanceDraftFromConfig(config);
    settingsState.appearancePreviewUrlCss = "";
    settingsState.appearancePreviewUrlTarget = "";

    syncAppearanceControlsFromDraft(settingsState.appearanceDraft);

    await applyThemeStyle(config);
    await applyBackground(config);
    await applyBgDim(config);
    await applyTileOpacity(config);
    await applyBarOpacity(config);
    await applyTileSize(config);
    await applyGroupTileSize(config);
    await applySideSpaces(config);
    await revertDateTimePreviewToSaved();
    if (settingsState.savedLanguageSnapshot) {
      const currentLang = getCurrentLanguage();
      if (settingsState.savedLanguageSnapshot.override) {
        if (currentLang !== settingsState.savedLanguageSnapshot.override) {
          await setLanguage(settingsState.savedLanguageSnapshot.override, { persist: true });
        }
      } else {
        await resetLanguageToBrowser({ persist: true });
      }
      if (languageSelect) {
        languageSelect.value = getCurrentLanguage();
      }
      settingsState.pendingLanguageReset = false;
      updateUIText();
      updateClock();
    }
    await render();
  } catch (err) {
    console.warn("Failed to revert appearance preview", err);
  }
}

export function populateAppearanceSettings(config) {
  if (bgSizeSelect) {
    bgSizeSelect.value = config.appearance?.backgroundSize || "stretched";
  }
  if (bgDimSlider) {
    const dimPercent = Math.round((config.appearance?.bgDim ?? 0) * 100);
    bgDimSlider.value = dimPercent;
    if (bgDimValue) bgDimValue.textContent = `${dimPercent}%`;
  }
  if (bgImageUrlInput) {
    bgImageUrlInput.value = config.appearance?.backgroundImageUrl || "";
  }
  setBackgroundUrlStatusMessage("");

  if (tileOpacitySlider) {
    const opacityPercent = Math.round((config.appearance?.tileOpacity ?? 1) * 100);
    tileOpacitySlider.value = opacityPercent;
    if (tileOpacityValue) tileOpacityValue.textContent = `${opacityPercent}%`;
  }

  if (barOpacitySlider) {
    const barOpacityPercent = Math.round((config.appearance?.barOpacity ?? 1) * 100);
    barOpacitySlider.value = barOpacityPercent;
    if (barOpacityValue) barOpacityValue.textContent = `${barOpacityPercent}%`;
  }

  if (tileSizeSlider) {
    const sizePercent = Math.round((config.appearance?.tileSize ?? 1) * 100);
    tileSizeSlider.value = sizePercent;
    if (tileSizeValue) tileSizeValue.textContent = `${sizePercent}%`;
  }
  if (tileWidthSlider) {
    const widthPercent = Math.round((config.appearance?.tileWidthScale ?? 1) * 100);
    tileWidthSlider.value = widthPercent;
    if (tileWidthValue) tileWidthValue.textContent = `${widthPercent}%`;
  }
  if (tileHeightSlider) {
    const heightPercent = Math.round((config.appearance?.tileHeightScale ?? 1) * 100);
    tileHeightSlider.value = heightPercent;
    if (tileHeightValue) tileHeightValue.textContent = `${heightPercent}%`;
  }

  if (groupTileSizeSlider) {
    const groupSizePercent = Math.round((config.appearance?.groupTileSize ?? 1) * 100);
    groupTileSizeSlider.value = groupSizePercent;
    if (groupTileSizeValue) groupTileSizeValue.textContent = `${groupSizePercent}%`;
  }

  if (groupCountToggle) {
    groupCountToggle.checked = config.appearance?.showGroupBookmarkCount ?? true;
  }
  if (showSideSpacesToggle) {
    showSideSpacesToggle.checked = config.appearance?.showSideSpaces ?? false;
  }
  if (highlightSideSpacesToggle) {
    highlightSideSpacesToggle.checked = config.appearance?.highlightSideSpaces ?? false;
  }
  if (tallBookmarkTilesToggle) {
    tallBookmarkTilesToggle.checked = config.appearance?.tallBookmarkTiles ?? false;
  }
  if (clickableTagsToggle) {
    clickableTagsToggle.checked = config.appearance?.clickableTags ?? true;
  }
  if (privacyVeilEnabledToggle) {
    privacyVeilEnabledToggle.checked = Boolean(config.appearance?.privacyVeilEnabled);
  }
  if (privacyVeilModeSelect) {
    privacyVeilModeSelect.value = config.appearance?.privacyVeilMode === "hide" ? "hide" : "blur";
  }
  if (privacyVeilBookmarksToggle) {
    privacyVeilBookmarksToggle.checked = config.appearance?.privacyVeilHideBookmarks !== false;
  }
  if (privacyVeilWidgetsToggle) {
    privacyVeilWidgetsToggle.checked = config.appearance?.privacyVeilHideWidgets !== false;
  }
  if (privacyVeilBgToggle) {
    privacyVeilBgToggle.checked = Boolean(config.appearance?.privacyVeilHideBackground);
  }
  if (privateRevealBookmarksHoverToggle) {
    privateRevealBookmarksHoverToggle.checked = config.appearance?.privateRevealBookmarksOnHover !== false;
  }
  if (privateRevealGroupsHoverToggle) {
    privateRevealGroupsHoverToggle.checked = config.appearance?.privateRevealGroupsOnHover !== false;
  }
  if (searchStyleSelect) {
    searchStyleSelect.value = config.appearance?.searchStyle || "full";
  }
  if (calendarWeekStartSelect) {
    calendarWeekStartSelect.value = config.appearance?.calendarWeekStartsOn === "sunday" ? "sunday" : "monday";
  }
  window.renderWidgetOrderList?.(config.appearance || {});

  if (showDeletedToggle) {
    showDeletedToggle.checked = config.appearance?.showDeleted ?? false;
  }

  settingsState.appearanceDraft = createAppearanceDraftFromConfig(config);
  settingsState.appearancePreviewUrlCss = "";
  settingsState.appearancePreviewUrlTarget = "";
  resetThemeUrlConfirmState();
  applyThemeDraftToControls(settingsState.appearanceDraft);
  if (massColorFromIconStatus) massColorFromIconStatus.textContent = "";
  const cacheSeedSeq = ++themeUrlCacheSeedSeq;
  void getCustomThemeUrlCache().then((cachedEntry) => {
    if (cacheSeedSeq !== themeUrlCacheSeedSeq) return;
    lastKnownThemeUrlCache = (cachedEntry?.url && cachedEntry?.css)
      ? { url: cachedEntry.url, css: cachedEntry.css }
      : null;
  }).catch(() => {});
}

let lastKnownThemeUrlCache = null;
let themeUrlCacheSeedSeq = 0;

export function getCachedThemeUrlSync() {
  return lastKnownThemeUrlCache;
}

export async function applyAppearanceToConfig(config, { setSyncStatusMessage, permPromise: permPromiseOverride = null }) {
  const draft = settingsState.appearanceDraft;
  const selectedTheme = themeSelect
    ? (themeSelect.value || "default")
    : (draft?.theme || config.appearance.theme || "default");
  config.appearance.theme = selectedTheme;
  if (draft) {
    config.appearance.customThemeCss = draft.customThemeCss || "";
    config.appearance.customThemeFileName = draft.customThemeFileName || "";
    config.appearance.customThemeUrl = themeCssUrlInput
      ? themeCssUrlInput.value.trim()
      : (draft.customThemeUrl || "");
  } else if (themeCssUrlInput) {
    config.appearance.customThemeUrl = themeCssUrlInput.value.trim();
  }

  let themePreviewCssForSave = "";
  if (selectedTheme === "custom-url") {
    const targetUrl = (config.appearance.customThemeUrl || "").trim();
    if (!isAllowedThemeUrl(targetUrl)) {
      setThemeStatusMessage("❌ " + t("invalidThemeUrl"), true);
      setSyncStatusMessage("❌ " + t("invalidThemeUrl"));
      return false;
    }

    if (settingsState.appearancePreviewUrlCss && settingsState.appearancePreviewUrlTarget === targetUrl) {
      themePreviewCssForSave = settingsState.appearancePreviewUrlCss;
      themeUrlCacheSeedSeq += 1;
      lastKnownThemeUrlCache = { url: targetUrl, css: themePreviewCssForSave };
    } else {
      const cacheReadSeq = ++themeUrlCacheSeedSeq;
      const cachedEntry = await getCustomThemeUrlCache();
      if (cacheReadSeq === themeUrlCacheSeedSeq) {
        lastKnownThemeUrlCache = (cachedEntry?.url && cachedEntry?.css)
          ? { url: cachedEntry.url, css: cachedEntry.css }
          : null;
      }
      if (!cachedEntry || cachedEntry.url !== targetUrl || !cachedEntry.css) {
        try {
          const granted = permPromiseOverride
            ? await permPromiseOverride
            : await requestHostPermissions(targetUrl);
          if (!granted) {
            throw new Error(t("widgetExamplesPermissionDenied") || "Host permission denied.");
          }
          const fetched = await fetchAndCacheThemeUrl(targetUrl, { saveCache: true, allowRequest: false });
          config.appearance.customThemeUrl = fetched.url;
          if (draft) draft.customThemeUrl = fetched.url;
          if (themeCssUrlInput) themeCssUrlInput.value = fetched.url;
          themePreviewCssForSave = fetched.css;
          themeUrlCacheSeedSeq += 1;
          lastKnownThemeUrlCache = { url: fetched.url, css: fetched.css };
        } catch (error) {
          const detail = error?.message === "INVALID_THEME_URL" || !error?.message
            ? t("invalidThemeUrl")
            : error.message;
          setThemeStatusMessage("❌ " + detail, true);
          setSyncStatusMessage("❌ " + detail);
          return false;
        }
      }
    }
  }

  await applyThemeStyle(config, {
    persistCache: true,
    previewUrlCss: themePreviewCssForSave
  });
  settingsState.appearancePreviewUrlCss = "";
  settingsState.appearancePreviewUrlTarget = "";

  if (bgSizeSelect) {
    config.appearance.backgroundSize = bgSizeSelect.value || "stretched";
  }
  if (bgDimSlider) {
    config.appearance.bgDim = (Number(bgDimSlider.value) || 0) / 100;
    await applyBgDim(config);
  }
  if (tileOpacitySlider) {
    config.appearance.tileOpacity = tileOpacitySlider.value / 100;
  }
  if (barOpacitySlider) {
    config.appearance.barOpacity = barOpacitySlider.value / 100;
    await applyBarOpacity(config);
  }
  if (tileSizeSlider) {
    config.appearance.tileSize = tileSizeSlider.value / 100;
  }
  if (tileWidthSlider) {
    config.appearance.tileWidthScale = tileWidthSlider.value / 100;
  }
  if (tileHeightSlider) {
    config.appearance.tileHeightScale = tileHeightSlider.value / 100;
  }
  if (tileSizeSlider || tileWidthSlider || tileHeightSlider) {
    await applyTileSize(config);
  }
  if (groupTileSizeSlider) {
    config.appearance.groupTileSize = groupTileSizeSlider.value / 100;
    await applyGroupTileSize(config);
  }
  if (draft) {
    config.appearance.backgroundImage = draft.backgroundImage ?? null;
    config.appearance.backgroundImageUrl = draft.backgroundImageUrl || "";
  }

  if (showDeletedToggle) {
    config.appearance.showDeleted = showDeletedToggle.checked;
  }

  if (groupCountToggle) {
    config.appearance.showGroupBookmarkCount = groupCountToggle.checked;
  }
  window.groupCountPreviewEnabled = null;

  if (showSideSpacesToggle) {
    config.appearance.showSideSpaces = showSideSpacesToggle.checked;
  }
  if (highlightSideSpacesToggle) {
    config.appearance.highlightSideSpaces = highlightSideSpacesToggle.checked;
  }
  if (tallBookmarkTilesToggle) {
    config.appearance.tallBookmarkTiles = tallBookmarkTilesToggle.checked;
  }
  if (clickableTagsToggle) {
    config.appearance.clickableTags = clickableTagsToggle.checked;
  }
  if (privacyVeilEnabledToggle) {
    config.appearance.privacyVeilEnabled = privacyVeilEnabledToggle.checked;
  }
  if (privacyVeilModeSelect) {
    config.appearance.privacyVeilMode = privacyVeilModeSelect.value === "hide" ? "hide" : "blur";
  }
  if (privacyVeilBookmarksToggle) {
    config.appearance.privacyVeilHideBookmarks = privacyVeilBookmarksToggle.checked;
  }
  if (privacyVeilWidgetsToggle) {
    config.appearance.privacyVeilHideWidgets = privacyVeilWidgetsToggle.checked;
  }
  if (privacyVeilBgToggle) {
    config.appearance.privacyVeilHideBackground = privacyVeilBgToggle.checked;
  }
  if (privateRevealBookmarksHoverToggle) {
    config.appearance.privateRevealBookmarksOnHover = privateRevealBookmarksHoverToggle.checked;
  }
  if (privateRevealGroupsHoverToggle) {
    config.appearance.privateRevealGroupsOnHover = privateRevealGroupsHoverToggle.checked;
  }
  void import("../privacy-veil.js").then(m => m.syncPrivacyVeilConfig(config)).catch(() => {});
  if (draft) {
    config.appearance.dateTimeSpace = draft.dateTimeSpace || "footer";
    config.appearance.showDateTime = config.appearance.dateTimeSpace !== "disabled";
    config.appearance.groupsSpace = draft.groupsSpace || "header";
    config.appearance.searchSpace = draft.searchSpace || "center";
    config.appearance.manageSpace = draft.manageSpace || "header";
    config.appearance.syncStatusSpace = draft.syncStatusSpace || "footer";
    config.appearance.shortcutPaletteSpace = draft.shortcutPaletteSpace || "footer";
    config.appearance.bookmarksCountSpace = draft.bookmarksCountSpace || "footer";
  config.appearance.storageUsageSpace = draft.storageUsageSpace || "disabled";
    config.appearance.tabCollectionsSpace = draft.tabCollectionsSpace || "disabled";
    config.appearance.headerSingleRow = !!draft.headerSingleRow;
  }
  if (searchStyleSelect) {
    config.appearance.searchStyle = searchStyleSelect.value || "full";
  }
  if (calendarWeekStartSelect) {
    config.appearance.calendarWeekStartsOn = calendarWeekStartSelect.value === "sunday" ? "sunday" : "monday";
  } else if (draft?.calendarWeekStartsOn) {
    config.appearance.calendarWeekStartsOn = draft.calendarWeekStartsOn === "sunday" ? "sunday" : "monday";
  }
  if (Array.isArray(draft?.calendarSources)) {
    config.appearance.calendarSources = normalizeCalendarSources(draft.calendarSources);
  }
  if (draft?.customWidgets) {
    config.appearance.customWidgets = draft.customWidgets.map(w => ({ ...w }));
  }
  if (draft?.customSearchAutoRouteDefaults) {
    config.appearance.customSearchAutoRouteDefaults = { ...draft.customSearchAutoRouteDefaults };
  }
  if (draft?.customSearchAutoRouteIcons) {
    config.appearance.customSearchAutoRouteIcons = { ...draft.customSearchAutoRouteIcons };
  }
  if (draft && "defaultBookmarkIcon" in draft) {
    config.appearance.defaultBookmarkIcon = isValidFallbackBookmarkIcon(draft.defaultBookmarkIcon)
      ? draft.defaultBookmarkIcon.trim()
      : null;
    setCustomFallbackBookmarkIcon(config.appearance.defaultBookmarkIcon);
  }
  if (draft?.widgetOrder) {
    config.appearance.widgetOrder = normalizeWidgetOrder(draft.widgetOrder, config.appearance.customWidgets);
  }
  if (draft?.widgetAlign) {
    config.appearance.widgetAlign = { ...draft.widgetAlign };
  }
  if (draft?.widgetNewRow) {
    config.appearance.widgetNewRow = { ...draft.widgetNewRow };
  }
  await applyTileSize(config);
  await applySideSpaces(config);
  return true;
}

async function applyBackgroundFromUrlInput() {
  if (!bgImageUrlInput) return;
  const rawUrl = bgImageUrlInput.value.trim();
  if (!isAllowedThemeUrl(rawUrl)) {
    setBackgroundUrlStatusMessage(t("invalidBackgroundUrl") || "Please enter a valid image URL.", true);
    return;
  }

  try {
    setBackgroundUrlStatusMessage("...");
    const { url, dataUrl } = await fetchBackgroundImageFromUrl(rawUrl);
    const draft = await ensureAppearanceDraft();
    draft.backgroundImage = dataUrl;
    draft.backgroundImageUrl = url;
    bgImageUrlInput.value = url;
    if (bgImageInput) bgImageInput.value = "";

    await applyBackground({ appearance: { ...draft } });
    setBackgroundUrlStatusMessage("✅");
    markSettingsDirty();
  } catch (err) {
    setBackgroundUrlStatusMessage(err?.message || t("invalidBackgroundUrl") || "Failed to load image URL.", true);
  }
}

let pendingThemeUrlConfirm = "";
let themeCssUrlApplyDefaultLabel = "";

export function resetThemeUrlConfirmState() {
  pendingThemeUrlConfirm = "";
  if (themeCssUrlApply && themeCssUrlApplyDefaultLabel) {
    themeCssUrlApply.textContent = themeCssUrlApplyDefaultLabel;
    themeCssUrlApplyDefaultLabel = "";
  }
}

async function handleApplyThemeUrlPreview() {
  const rawUrl = themeCssUrlInput ? themeCssUrlInput.value.trim() : "";
  if (!isAllowedThemeUrl(rawUrl)) {
    resetThemeUrlConfirmState();
    setThemeStatusMessage("❌ " + t("invalidThemeUrl"), true);
    return false;
  }

  if (pendingThemeUrlConfirm !== rawUrl) {
    pendingThemeUrlConfirm = rawUrl;
    if (themeCssUrlApply) {
      if (!themeCssUrlApplyDefaultLabel) {
        themeCssUrlApplyDefaultLabel = themeCssUrlApply.textContent || "Apply";
      }
      const confirmLabel = t("confirm");
      themeCssUrlApply.textContent = confirmLabel && confirmLabel !== "confirm" ? confirmLabel : "Confirm";
    }
    setThemeStatusMessage(
      "⚠️ " + (t("appearanceCustomCssTrustConfirm")
        || "Only load custom CSS from URLs you trust. Untrusted CSS can alter or spoof interface elements. Click Confirm to continue."),
      true
    );
    return false;
  }

  // Confirmed click directly triggers permission request with intact Firefox user gesture.
  resetThemeUrlConfirmState();
  if (themeCssUrlApply) {
    themeCssUrlApply.disabled = true;
  }
  const permPromise = requestHostPermissions(rawUrl);
  setThemeStatusMessage("⏳ ...");

  try {
    const granted = await permPromise;
    if (!granted) {
      throw new Error(t("widgetExamplesPermissionDenied") || "Host permission denied.");
    }
    const fetched = await fetchAndCacheThemeUrl(rawUrl, { saveCache: false, allowRequest: false });
    const draft = await ensureAppearanceDraft();
    draft.theme = "custom-url";
    draft.customThemeUrl = fetched.url;
    settingsState.appearancePreviewUrlCss = fetched.css;
    settingsState.appearancePreviewUrlTarget = fetched.url;

    if (themeSelect) {
      themeSelect.value = "custom-url";
    }
    if (themeCssUrlInput) {
      themeCssUrlInput.value = fetched.url;
    }
    updateThemeCustomRowsVisibility("custom-url");

    await applyThemeStyle(
      { appearance: { ...draft } },
      { persistCache: false, previewUrlCss: fetched.css }
    );
    setThemeStatusMessage(`✅ ${fetched.url}`);
    markSettingsDirty();
    return true;
  } catch (error) {
    const detail = error?.message === "INVALID_THEME_URL" || !error?.message
      ? t("invalidThemeUrl")
      : error.message;
    setThemeStatusMessage("❌ " + detail, true);
    return false;
  } finally {
    if (themeCssUrlApply) {
      themeCssUrlApply.disabled = false;
    }
  }
}

async function handleMassColorFromIconAction(enable) {
  if (massEnableColorFromIconBtn) massEnableColorFromIconBtn.disabled = true;
  if (massDisableColorFromIconBtn) massDisableColorFromIconBtn.disabled = true;
  if (massColorFromIconStatus) {
    massColorFromIconStatus.textContent = "";
    massColorFromIconStatus.style.color = "";
  }

  try {
    const result = await applyMassTileColorFromIcon(enable);
    const totalUpdated = (result?.groupsUpdated || 0) + (result?.bookmarksUpdated || 0);
    if (massColorFromIconStatus) {
      const msgKey = enable ? "massColorFromIconActivated" : "massColorFromIconDeactivated";
      massColorFromIconStatus.textContent = `✅ ${t(msgKey)} (${totalUpdated})`;
    }
  } catch (err) {
    console.error("Mass color from icon action failed", err);
    if (massColorFromIconStatus) {
      massColorFromIconStatus.textContent = `❌ ${err?.message || "Error"}`;
    }
  } finally {
    if (massEnableColorFromIconBtn) massEnableColorFromIconBtn.disabled = false;
    if (massDisableColorFromIconBtn) massDisableColorFromIconBtn.disabled = false;
  }
}

export function initAppearanceSettings() {
  if (bgImageInput) {
    bgImageInput.addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file) return;

      try {
        const base64Data = await downscaleBackgroundImage(file);
        const draft = await ensureAppearanceDraft();
        draft.backgroundImage = base64Data;
        draft.backgroundImageUrl = "";
        if (bgImageUrlInput) bgImageUrlInput.value = "";
        setBackgroundUrlStatusMessage("");

        await applyBackground({ appearance: { ...draft } });
        markSettingsDirty();
      } catch (error) {
        alert("Failed to load image: " + (error?.message || "Invalid image"));
        console.error("Image load error", error);
      } finally {
        bgImageInput.value = "";
      }
    });
  }

  if (bgImageUrlApply) {
    bgImageUrlApply.addEventListener("click", () => {
      void applyBackgroundFromUrlInput();
    });
  }

  if (bgImageUrlInput) {
    bgImageUrlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void applyBackgroundFromUrlInput();
      }
    });
  }

  if (bgRemoveBtn) {
    bgRemoveBtn.addEventListener("click", async () => {
      if (!confirm(t("confirmRemoveBackgroundImage") || "Are you sure you want to remove the background image?")) {
        return;
      }

      const draft = await ensureAppearanceDraft();
      draft.backgroundImage = null;
      draft.backgroundImageUrl = "";

      if (bgImageInput) bgImageInput.value = "";
      if (bgImageUrlInput) bgImageUrlInput.value = "";
      setBackgroundUrlStatusMessage("");

      await applyBackground({ appearance: { ...draft } });
      markSettingsDirty();
    });
  }

  if (bgDimSlider) {
    bgDimSlider.addEventListener("input", async (e) => {
      const value = Number(e.target.value) || 0;
      if (bgDimValue) bgDimValue.textContent = `${value}%`;
      const dimValue = value / 100;
      document.body.style.setProperty("--bg-dim", dimValue);

      const draft = await ensureAppearanceDraft();
      draft.bgDim = dimValue;
      markSettingsDirty();
    });
  }

  if (resetAppearanceBtn) {
    resetAppearanceBtn.addEventListener("click", async () => {
      if (!confirm(t("confirmResetAppearance") || "Reset all appearance settings to defaults?")) {
        return;
      }

      const existingCustomWidgets = Array.isArray(settingsState.appearanceDraft?.customWidgets)
        ? settingsState.appearanceDraft.customWidgets
        : ((await loadConfig()).appearance?.customWidgets || []);
      const disabledCustomWidgets = existingCustomWidgets.map(w => ({ ...w, space: "disabled" }));

      const existingCalendarSources = Array.isArray(settingsState.appearanceDraft?.calendarSources)
        ? settingsState.appearanceDraft.calendarSources
        : ((await loadConfig()).appearance?.calendarSources || []);
      const disabledCalendarSources = existingCalendarSources.map(s => ({ ...s, enabled: false }));

      settingsState.appearanceDraft = createAppearanceDraftFromConfig({
        appearance: {
          ...defaultConfig.appearance,
          customWidgets: disabledCustomWidgets,
          calendarSources: disabledCalendarSources,
          widgetOrder: normalizeWidgetOrder(defaultConfig.appearance.widgetOrder, disabledCustomWidgets)
        }
      });
      settingsState.appearancePreviewUrlCss = "";
      settingsState.appearancePreviewUrlTarget = "";
      setThemeStatusMessage("");

      syncAppearanceControlsFromDraft(settingsState.appearanceDraft);

      const previewConfig = { appearance: { ...settingsState.appearanceDraft } };
      await applyThemeStyle(previewConfig);
      await applyBackground(previewConfig);
      await applyBgDim(previewConfig);
      await applyTileOpacity(previewConfig);
      await applyBarOpacity(previewConfig);
      await applyTileSize(previewConfig);
      await applyGroupTileSize(previewConfig);
      await applySideSpaces(previewConfig);
      updateDateTimeVisibility(true);
      await render();
      calculateGridLayout();
      markSettingsDirty();
    });
  }

  if (bgSizeSelect) {
    bgSizeSelect.addEventListener("change", async () => {
      if (!settingsState.appearanceDraft) {
        const config = await loadConfig();
        settingsState.appearanceDraft = {
          backgroundImage: config.appearance?.backgroundImage ?? null,
          backgroundSize: config.appearance?.backgroundSize || "stretched",
          tileOpacity: config.appearance?.tileOpacity ?? 1,
          showDateTime: config.appearance?.showDateTime ?? true,
          showDeleted: config.appearance?.showDeleted ?? false
        };
      }
      settingsState.appearanceDraft.backgroundSize = bgSizeSelect.value || "stretched";

      await applyBackground({ appearance: { ...settingsState.appearanceDraft } });
      markSettingsDirty();
    });
  }

  if (themeSelect) {
    themeSelect.addEventListener("change", async () => {
      const draft = await ensureAppearanceDraft();
      draft.theme = themeSelect.value || "default";
      updateThemeCustomRowsVisibility(draft.theme);
      setThemeStatusMessage("");

      const previewOptions = { persistCache: false };
      const currentUrl = (draft.customThemeUrl || "").trim();
      if (draft.theme === "custom-url" && settingsState.appearancePreviewUrlCss && settingsState.appearancePreviewUrlTarget === currentUrl) {
        previewOptions.previewUrlCss = settingsState.appearancePreviewUrlCss;
      }

      await applyThemeStyle({ appearance: { ...draft } }, previewOptions);
      markSettingsDirty();
    });
  }

  if (themeCssFileInput) {
    themeCssFileInput.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = async (ev) => {
        try {
          const cssText = typeof ev.target?.result === "string" ? ev.target.result : "";
          if (!cssText.trim()) {
            setThemeStatusMessage("❌ Theme CSS file is empty", true);
            return;
          }

          const draft = await ensureAppearanceDraft();
          draft.theme = "custom-file";
          draft.customThemeCss = cssText;
          draft.customThemeFileName = file.name || "custom.css";

          if (themeSelect) themeSelect.value = "custom-file";
          if (themeCssFileName) themeCssFileName.textContent = draft.customThemeFileName;
          updateThemeCustomRowsVisibility("custom-file");

          await applyThemeStyle({ appearance: { ...draft } }, { persistCache: false });
          setThemeStatusMessage(`✅ ${draft.customThemeFileName}`);
          markSettingsDirty();
        } catch (error) {
          setThemeStatusMessage("❌ " + (error?.message || "Failed to load CSS file"), true);
          console.error("Theme CSS load error", error);
        } finally {
          themeCssFileInput.value = "";
        }
      };

      reader.onerror = () => {
        setThemeStatusMessage("❌ Failed to read CSS file", true);
        themeCssFileInput.value = "";
      };

      reader.readAsText(file, "UTF-8");
    });
  }

  if (themeCssUrlApply) {
    themeCssUrlApply.addEventListener("click", () => {
      void handleApplyThemeUrlPreview();
    });
  }

  if (themeCssUrlInput) {
    themeCssUrlInput.addEventListener("input", () => {
      const enteredUrl = themeCssUrlInput.value.trim();
      if (settingsState.appearanceDraft) {
        settingsState.appearanceDraft.customThemeUrl = enteredUrl;
      }
      if (pendingThemeUrlConfirm && pendingThemeUrlConfirm !== enteredUrl) {
        resetThemeUrlConfirmState();
        setThemeStatusMessage("");
      }
      if (settingsState.appearancePreviewUrlTarget !== enteredUrl) {
        settingsState.appearancePreviewUrlCss = "";
      }
    });
    themeCssUrlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void handleApplyThemeUrlPreview();
      }
    });
  }

  if (tileOpacitySlider) {
    tileOpacitySlider.addEventListener("input", (e) => {
      const value = e.target.value;
      if (tileOpacityValue) tileOpacityValue.textContent = `${value}%`;
      const opacityValue = value / 100;
      document.body.style.setProperty("--tile-opacity", opacityValue);

      if (settingsState.appearanceDraft) {
        settingsState.appearanceDraft.tileOpacity = opacityValue;
      }
      markSettingsDirty();
    });
  }

  if (barOpacitySlider) {
    barOpacitySlider.addEventListener("input", (e) => {
      const value = e.target.value;
      if (barOpacityValue) barOpacityValue.textContent = `${value}%`;
      const opacityValue = value / 100;
      document.body.style.setProperty("--bar-opacity", opacityValue);

      if (settingsState.appearanceDraft) {
        settingsState.appearanceDraft.barOpacity = opacityValue;
      }
      markSettingsDirty();
    });
  }

  const bindTileScaleSlider = (slider, valueEl, cssVar, draftField) => {
    if (!slider) return;
    let raf = 0;
    const scheduleLayout = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        calculateGridLayout();
      });
    };
    slider.addEventListener("input", (e) => {
      const value = e.target.value;
      if (valueEl) valueEl.textContent = `${value}%`;
      const scaleValue = value / 100;
      document.body.style.setProperty(cssVar, scaleValue);
      scheduleLayout();
      if (settingsState.appearanceDraft) {
        settingsState.appearanceDraft[draftField] = scaleValue;
      }
      markSettingsDirty();
    });
    slider.addEventListener("change", () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      calculateGridLayout();
    });
  };

  bindTileScaleSlider(tileSizeSlider, tileSizeValue, "--tile-scale", "tileSize");
  bindTileScaleSlider(tileWidthSlider, tileWidthValue, "--tile-width-scale", "tileWidthScale");
  bindTileScaleSlider(tileHeightSlider, tileHeightValue, "--tile-height-scale", "tileHeightScale");

  if (groupTileSizeSlider) {
    let groupTileSizeRaf = 0;
    const scheduleGroupTileLayout = () => {
      if (groupTileSizeRaf) return;
      groupTileSizeRaf = requestAnimationFrame(() => {
        groupTileSizeRaf = 0;
        renderGroups(true);
        calculateGridLayout();
      });
    };
    groupTileSizeSlider.addEventListener("input", (e) => {
      const value = e.target.value;
      if (groupTileSizeValue) groupTileSizeValue.textContent = `${value}%`;
      const sizeValue = value / 100;
      document.body.style.setProperty("--group-tile-scale", sizeValue);
      scheduleGroupTileLayout();

      if (settingsState.appearanceDraft) {
        settingsState.appearanceDraft.groupTileSize = sizeValue;
      }
      markSettingsDirty();
    });
    groupTileSizeSlider.addEventListener("change", () => {
      if (groupTileSizeRaf) {
        cancelAnimationFrame(groupTileSizeRaf);
        groupTileSizeRaf = 0;
      }
      renderGroups(true);
      calculateGridLayout();
    });
  }

  if (calendarWeekStartSelect) {
    calendarWeekStartSelect.addEventListener("change", async (e) => {
      const value = e.target.value === "sunday" ? "sunday" : "monday";
      const draft = await ensureAppearanceDraft();
      draft.calendarWeekStartsOn = value;
      markSettingsDirty();
      window.refreshDateTimeCalendarPopover?.(value);
    });
  }

  if (massEnableColorFromIconBtn) {
    massEnableColorFromIconBtn.addEventListener("click", () => {
      void handleMassColorFromIconAction(true);
    });
  }

  if (massDisableColorFromIconBtn) {
    massDisableColorFromIconBtn.addEventListener("click", () => {
      void handleMassColorFromIconAction(false);
    });
  }

  [
    [privacyVeilEnabledToggle, "privacyVeilEnabled", (el) => el.checked],
    [privacyVeilModeSelect, "privacyVeilMode", (el) => (el.value === "hide" ? "hide" : "blur")],
    [privacyVeilBookmarksToggle, "privacyVeilHideBookmarks", (el) => el.checked],
    [privacyVeilWidgetsToggle, "privacyVeilHideWidgets", (el) => el.checked],
    [privacyVeilBgToggle, "privacyVeilHideBackground", (el) => el.checked],
    [privateRevealBookmarksHoverToggle, "privateRevealBookmarksOnHover", (el) => el.checked],
    [privateRevealGroupsHoverToggle, "privateRevealGroupsOnHover", (el) => el.checked]
  ].forEach(([el, field, read]) => {
    if (!el) return;
    el.addEventListener("change", () => {
      if (settingsState.appearanceDraft) {
        settingsState.appearanceDraft[field] = read(el);
      }
      markSettingsDirty();
    });
  });

  updateShowDeletedButtonAppearance();
}
