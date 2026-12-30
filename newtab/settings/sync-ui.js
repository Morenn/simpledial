import { state, saveState } from "../state.js";
import { loadConfig, saveConfig, logDebug } from "../config.js";
import { testSyncConnection, syncNow, syncForceUpload, syncForceDownload, syncReadTest, syncWriteTest, syncWebdavFolderExtras, resetLogonCount, getStaleDeviceConflictDetails, resolveStaleDeviceConflict, clearSyncPauseState, getLocalDbUid, resolveWebdavExtraConflict } from "../sync.js";
import { requestHostPermission } from "../sync-admin.js";
import { getDeviceInfo, saveDeviceName } from "../backup.js";
import { t } from "../i18n.js";
import {
  importRawKey,
  decryptWithKey,
  setSecret,
  getSecret,
  isVaultUnlocked,
  tryAutoUnlockVault,
  isInsecureHttpUrl
} from "../crypto.js";
import { render } from "../render.js";
import { openModal, closeModal } from "../modal-drag.js";
import {
  settingsState,
  updateChoiceOptionStates,
  syncRadioGroupFromModel,
  bindRadioGroupToModel
} from "./context.js";

const manualSyncBtn = document.getElementById("manual-sync-btn");
const syncUrl = document.getElementById("sync-url");
const syncTest = document.getElementById("sync-test");
const syncReadTestBtn = document.getElementById("sync-read-test");
const syncWriteTestBtn = document.getElementById("sync-write-test");
const syncEnable = document.getElementById("sync-enable");
const syncType = document.getElementById("sync-type");
const syncWebdavMode = document.getElementById("sync-webdav-mode");
const syncWebdavModeRow = document.getElementById("sync-webdav-mode-row");
const syncWebdavModeChoices = document.querySelectorAll('input[name="sync-webdav-mode-choice"]');
const syncWebdavFolderRow = document.getElementById("sync-webdav-folder-row");
const syncWebdavContentsCard = document.getElementById("sync-webdav-contents-card");
const syncWebdavFolder = document.getElementById("sync-webdav-folder");
const syncWebdavWidgets = document.getElementById("sync-webdav-widgets");
const syncWebdavConfig = document.getElementById("sync-webdav-config");
const syncWebdavBackups = document.getElementById("sync-webdav-backups");
const syncWebdavBackground = document.getElementById("sync-webdav-background");
const syncWebdavPrivate = document.getElementById("sync-webdav-private");
const syncWebdavWidgetsMode = document.getElementById("sync-webdav-widgets-mode");
const syncWebdavConfigMode = document.getElementById("sync-webdav-config-mode");
const syncWebdavBackupsMode = document.getElementById("sync-webdav-backups-mode");
const syncWebdavBackgroundMode = document.getElementById("sync-webdav-background-mode");
const syncWebdavPrivateMode = document.getElementById("sync-webdav-private-mode");
const syncWebdavManualBtn = document.getElementById("sync-webdav-manual-btn");
const syncWebdavManualStatus = document.getElementById("sync-webdav-manual-status");
const syncWebdavDeviceName = document.getElementById("sync-webdav-device-name");

const WEBDAV_EXTRA_PARTS = [
  { key: "widgets", checkbox: syncWebdavWidgets, modeSelect: syncWebdavWidgetsMode, syncField: "webdavSyncWidgets", modeField: "webdavWidgetsMode", conflictBtn: document.getElementById("sync-webdav-widgets-conflict-btn"), labelKey: "syncWebdavWidgetsFile", fallbackLabel: "Custom Widgets (widgets.json)" },
  { key: "config", checkbox: syncWebdavConfig, modeSelect: syncWebdavConfigMode, syncField: "webdavSyncConfig", modeField: "webdavConfigMode", conflictBtn: document.getElementById("sync-webdav-config-conflict-btn"), labelKey: "syncWebdavConfigFile", fallbackLabel: "Settings (config.json)" },
  { key: "backups", checkbox: syncWebdavBackups, modeSelect: syncWebdavBackupsMode, syncField: "webdavSyncBackups", modeField: "webdavBackupsMode" },
  { key: "background", checkbox: syncWebdavBackground, modeSelect: syncWebdavBackgroundMode, syncField: "webdavSyncBackground", modeField: "webdavBackgroundMode", conflictBtn: document.getElementById("sync-webdav-background-conflict-btn"), labelKey: "syncWebdavBackgroundFile", fallbackLabel: "Background (background.json)" },
  { key: "private", checkbox: syncWebdavPrivate, modeSelect: syncWebdavPrivateMode, syncField: "webdavSyncPrivate", modeField: "webdavPrivateMode", conflictBtn: document.getElementById("sync-webdav-private-conflict-btn"), labelKey: "syncWebdavPrivateFile", fallbackLabel: "Private flags (private.json)" }
];

const SYNC_DECRYPT_FAILED = Symbol("SYNC_DECRYPT_FAILED");

async function resolveEffectiveSyncPassword(config, rawPassword) {
  if (rawPassword) return rawPassword;
  const hasEncryptedSync = typeof config?.sync?.enc === "string" && Boolean(config.sync.enc);
  if (!settingsState.hasSavedVaultSyncPassword && !hasEncryptedSync) {
    return "";
  }
  if (!isVaultUnlocked() && config.vaultHeader?.check) {
    await tryAutoUnlockVault(config.vaultHeader);
    if (!isVaultUnlocked() && typeof window.promptUnlockVault === "function") {
      await window.promptUnlockVault();
    }
    if (!isVaultUnlocked()) {
      return null;
    }
  }
  const existingRes = await getSecret(config.sync.enc, "sync:credentials", { vaultHeader: config.vaultHeader || null });
  if (existingRes.ok) {
    try {
      return JSON.parse(existingRes.value)?.password || "";
    } catch {
      return "";
    }
  }
  if (existingRes.error === "DECRYPT_FAILED") {
    return SYNC_DECRYPT_FAILED;
  }
  return existingRes.locked ? null : "";
}

function updateWebdavExtraConflictButtons(config) {
  const conflicts = config?.sync?.webdavExtraConflicts || {};
  for (const part of WEBDAV_EXTRA_PARTS) {
    if (!part.conflictBtn || !part.key) continue;
    const hasConflict = Boolean(conflicts[part.key]);
    part.conflictBtn.classList.toggle("hidden", !hasConflict);
    if (part.checkbox && hasConflict) {
      part.checkbox.checked = !!config?.sync?.[part.syncField];
    }
  }
  updateWebdavPartModeStates();
}

function updateWebdavPartModeStates() {
  let hasManualPart = false;
  for (const part of WEBDAV_EXTRA_PARTS) {
    const enabled = !!part.checkbox?.checked;
    if (part.modeSelect) {
      part.modeSelect.disabled = !enabled;
      if (enabled && part.modeSelect.value === "manual") {
        hasManualPart = true;
      }
    }
  }
  if (syncWebdavManualBtn) {
    const isFolder = syncType?.value === "webdav" && syncWebdavMode?.value === "folder";
    syncWebdavManualBtn.disabled = !isFolder || !hasManualPart;
  }
}
const syncAuthMode = document.getElementById("sync-auth-mode");
const syncUsername = document.getElementById("sync-username");
const syncPassword = document.getElementById("sync-password");
const syncStatus = document.getElementById("sync-status");
const syncCredentialsSaveBtn = document.getElementById("sync-credentials-save");
const syncCredentialsRow = document.getElementById("sync-credentials-row");
const syncImmediate = document.getElementById("sync-immediate");
const syncManual = document.getElementById("sync-manual");
const syncNowBtn = document.getElementById("sync-now-btn");
const syncUploadBtn = document.getElementById("sync-upload-btn");
const syncDownloadBtn = document.getElementById("sync-download-btn");
const syncMergeWizardBtn = document.getElementById("sync-merge-wizard-btn");
const syncForceModal = document.getElementById("sync-force-overwrite-modal");
const syncForceTitle = document.getElementById("sync-force-overwrite-title");
const syncForceBody = document.getElementById("sync-force-overwrite-body");
const syncForceCheckbox = document.getElementById("sync-force-overwrite-checkbox");
const syncForceCheckboxLabel = document.getElementById("sync-force-overwrite-checkbox-label");
const syncForceConfirmBtn = document.getElementById("sync-force-overwrite-confirm");
const syncForceCancelBtn = document.getElementById("sync-force-overwrite-cancel");

function confirmSyncForceOverwrite(direction) {
  const isUpload = direction === "upload";
  if (!syncForceModal || !syncForceCheckbox || !syncForceConfirmBtn) {
    const fallback = isUpload
      ? (t("syncForceUploadBody") || "This will overwrite remote bookmarks and tags without merging. Continue?")
      : (t("syncForceDownloadBody") || "This will overwrite local bookmarks and tags without merging. Continue?");
    return Promise.resolve(confirm(fallback));
  }

  if (syncForceTitle) {
    syncForceTitle.textContent = "⚠️ " + (isUpload
      ? (t("syncForceUploadTitle") || "Force Upload (Overwrite Remote)")
      : (t("syncForceDownloadTitle") || "Force Download (Overwrite Local)"));
  }
  if (syncForceBody) {
    syncForceBody.textContent = isUpload
      ? (t("syncForceUploadBody") || "This will force-overwrite remote bookmarks and tags with your local data without merging. Any unmerged remote changes will be lost.")
      : (t("syncForceDownloadBody") || "This will force-overwrite your local bookmarks and tags with remote data without merging. Any unmerged local changes will be lost.");
  }
  if (syncForceCheckboxLabel) {
    syncForceCheckboxLabel.textContent = isUpload
      ? (t("syncForceUploadCheckbox") || "I understand that remote bookmarks and tags will be overwritten without merging")
      : (t("syncForceDownloadCheckbox") || "I understand that local bookmarks and tags will be overwritten without merging");
  }
  syncForceConfirmBtn.textContent = "⚠️ " + (isUpload
    ? (t("syncForceUploadConfirm") || "Overwrite & Upload")
    : (t("syncForceDownloadConfirm") || "Overwrite & Download"));

  syncForceCheckbox.checked = false;
  syncForceConfirmBtn.disabled = true;
  openModal(syncForceModal);

  return new Promise((resolve) => {
    const cleanup = (accepted) => {
      closeModal(syncForceModal);
      syncForceCheckbox.removeEventListener("change", onCheck);
      syncForceConfirmBtn.removeEventListener("click", onConfirm);
      syncForceCancelBtn?.removeEventListener("click", onCancel);
      syncForceModal.removeEventListener("click", onBackdrop);
      document.removeEventListener("keydown", onKeyDown);
      resolve(accepted);
    };
    const onCheck = () => {
      syncForceConfirmBtn.disabled = !syncForceCheckbox.checked;
    };
    const onConfirm = () => {
      if (syncForceCheckbox.checked) cleanup(true);
    };
    const onCancel = () => cleanup(false);
    const onBackdrop = (e) => {
      if (e.target === syncForceModal) cleanup(false);
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cleanup(false);
      }
    };
    syncForceCheckbox.addEventListener("change", onCheck);
    syncForceConfirmBtn.addEventListener("click", onConfirm);
    syncForceCancelBtn?.addEventListener("click", onCancel);
    syncForceModal.addEventListener("click", onBackdrop);
    document.addEventListener("keydown", onKeyDown);
  });
}
const syncTestStatus = document.getElementById("sync-test-status");
const syncNowStatus = document.getElementById("sync-now-status");
const lastSyncInfo = document.getElementById("last-sync-info");
const syncTypeChoices = document.querySelectorAll('input[name="sync-type-choice"]');
const syncAuthChoices = document.querySelectorAll('input[name="sync-auth-choice"]');
const syncEncryptChoices = document.querySelectorAll('input[name="sync-encrypt-choice"]');
const syncBrowserHint = document.getElementById("sync-browser-hint");
const syncAuthCard = document.getElementById("sync-auth-card");
const syncCredentialsCard = document.getElementById("sync-credentials-card");
const syncEncryptSection = document.getElementById("sync-encrypt-section");
const syncUsernameRow = document.getElementById("sync-username-row");
const syncPasswordRow = document.getElementById("sync-password-row");
const syncAuthResetNote = document.getElementById("sync-auth-reset-note");

const REMOTE_MARKER_LABELS = { sha256: "X-JSON-SHA256", etag: "ETag", "last-modified": "Last-Modified" };

export function setSyncStatusMessage(message = "") {
  if (syncStatus) syncStatus.textContent = message;
}

export function clearSyncStatuses() {
  if (syncStatus) syncStatus.textContent = "";
  if (syncTestStatus) syncTestStatus.textContent = "";
  if (syncNowStatus) syncNowStatus.textContent = "";
  if (syncWebdavManualStatus) syncWebdavManualStatus.textContent = "";
}

export function clearSyncCredentialsInConfig(config) {
  if (!config || !config.sync) return;
  config.sync.username = "";
  config.sync.password = "";
  delete config.sync.enc;
  delete config.sync.localKey;
  config.sync.encryptionMode = "none";
}

export function clearSyncCredentialsInUi() {
  if (syncUsername) syncUsername.value = "";
  if (syncPassword) {
    syncPassword.value = "";
    syncPassword.placeholder = "";
  }
  settingsState.hasSavedVaultSyncPassword = false;
  const syncEncryptMode = document.getElementById("sync-encrypt-mode");
  if (syncEncryptMode) {
    syncEncryptMode.value = "none";
    syncRadioGroupFromModel(syncEncryptMode, syncEncryptChoices);
  }
  settingsState.credentialsTouched = false;
  updateCredentialsSaveButton();
  updateWebdavPartModeStates();
}

export function updateSyncFields() {
  const isBrowserSync = syncType && syncType.value === "browser";
  const isDirect = syncType && syncType.value === "direct";
  const isWebdav = syncType && syncType.value === "webdav";
  const isWebdavFolder = isWebdav && syncWebdavMode && syncWebdavMode.value === "folder";
  const syncUrlDiv = document.getElementById("sync-url-row");
  const authDiv = syncAuthCard;
  const encryptDiv = syncEncryptSection;
  const userDiv = syncUsernameRow;
  const passDiv = syncPasswordRow;

  if (syncUrlDiv) syncUrlDiv.style.display = isBrowserSync ? "none" : "";
  if (syncWebdavModeRow) syncWebdavModeRow.classList.toggle("hidden", !isWebdav);
  if (syncWebdavFolderRow) syncWebdavFolderRow.classList.toggle("hidden", !isWebdavFolder);
  if (syncWebdavContentsCard) syncWebdavContentsCard.classList.toggle("hidden", !isWebdavFolder);
  if (syncUrl) {
    syncUrl.placeholder = isWebdavFolder
      ? "https://cloud.example/remote.php/dav/files/user"
      : "https://sync.local/speeddial.json";
  }
  if (syncTest) syncTest.style.display = isBrowserSync ? "none" : "";
  if (authDiv) authDiv.style.display = isBrowserSync ? "none" : "";
  if (syncBrowserHint) syncBrowserHint.classList.toggle("hidden", !isBrowserSync);

  const usingBasic = (isDirect || isWebdav) && syncAuthMode && syncAuthMode.value === "basic";
  if (syncCredentialsCard) syncCredentialsCard.style.display = usingBasic ? "" : "none";
  if (userDiv) userDiv.style.display = usingBasic ? "" : "none";
  if (passDiv) passDiv.style.display = usingBasic ? "" : "none";

  const showEncrypt = usingBasic;
  if (encryptDiv) encryptDiv.style.display = showEncrypt ? "" : "none";

  if (syncUsername) syncUsername.required = usingBasic;
  if (syncPassword) syncPassword.required = usingBasic;

  const userLabel = document.getElementById("sync-username-label");
  const passLabel = document.getElementById("sync-password-label");
  if (userLabel) userLabel.textContent = (userLabel.textContent || "").replace(" *", "") + (usingBasic ? " *" : "");
  if (passLabel) passLabel.textContent = (passLabel.textContent || "").replace(" *", "") + (usingBasic ? " *" : "");

  if (syncCredentialsRow) {
    syncCredentialsRow.style.display = usingBasic ? "" : "none";
  }
  if (syncAuthResetNote) {
    syncAuthResetNote.classList.toggle("hidden", !!usingBasic || isBrowserSync);
  }
  updateCredentialsSaveButton();
  updateWebdavPartModeStates();
}

export function confirmInsecureHttpBasicAuth(url, useBasic = true) {
  if (!useBasic || !isInsecureHttpUrl(url)) return true;
  return window.confirm(
    t("insecureHttpAuthConfirm")
      || "Warning: This URL uses unencrypted HTTP (not HTTPS). Basic Auth credentials and sync data will be sent in plaintext over the network.\n\nContinue anyway?"
  );
}

function updateSyncNowButtonDisabledState() {
  if (!syncNowBtn) return;
  syncNowBtn.disabled = !(syncEnable && syncEnable.checked);
}

function updateCredentialsSaveButton() {
  if (!syncCredentialsSaveBtn) return;
  const isBasic = syncAuthMode && syncAuthMode.value === "basic";
  syncCredentialsSaveBtn.disabled = !settingsState.credentialsTouched || !isBasic;
}

function markCredentialsTouched() {
  settingsState.credentialsTouched = true;
  updateCredentialsSaveButton();
  updateWebdavPartModeStates();
}

function formatSupportedHeadersSummary(supportedHeaders) {
  if (!supportedHeaders) return "";

  const supported = Object.keys(supportedHeaders).filter(type => supportedHeaders[type]);
  if (supported.length === 0) return t("noChangeMarkerHeaders");

  return t("supportedChangeMarkerHeaders") + ": " + supported.map(type => REMOTE_MARKER_LABELS[type] || type).join(", ");
}

export function getSyncFailureMessage(result) {
  switch (result?.reason) {
    case "not-configured":
      return t("syncNotConfigured");
    case "host-permission-required":
      return t("hostPermissionRequired") || t("permissionDenied");
    case "credentials-missing":
      return t("syncCredentialsMissing");
    case "credentials-locked":
      return t("syncCredentialsLocked");
    case "credentials-decrypt-failed":
      return t("syncCredentialsDecryptFailed");
    case "stale-device-conflict":
      return t("syncStaleConflictLabel") || "Sync paused: device out of date";
    case "dbuid-mismatch":
      return t("syncDbuidMismatchLabel") || "Sync paused: different bookmark database detected";
    case "unexpected-html-response":
      return t("syncUnexpectedHtmlResponse");
    case "empty-response":
      return t("syncEmptyResponse");
    case "invalid-json":
      return t("syncInvalidJson");
    case "locked":
      return t("syncRemoteLocked");
    case "auth-redirect":
      return t("syncAuthRedirectOpened");
    case "auth":
      return t("wrongCredentials");
    case "timeout":
      return t("connectionTimeout");
    case "network-or-cors":
      return t("unreachableServer");
    case "auth-encoding-failed":
      return t("invalidCredentialsEncoding");
    case "invalid-url":
      return t("invalidUrl");
    case "http-error":
      return `${t("serverError")} (${result.status ?? "?"})`;
    case "browser-sync-error":
      return t("browserSyncUnavailable");
    default:
      return t("syncFailed");
  }
}

export function updateManualSyncButtonVisibility(config) {
  if (!manualSyncBtn) return;

  const isSyncEnabled = config && config.sync && config.sync.enabled;
  const intervalMode = config && config.sync ? (config.sync.intervalMode || "default") : "default";
  const isManualMode = isSyncEnabled && intervalMode === "manual";

  logDebug("sync", `[Manual Sync] Enabled: ${isSyncEnabled}, Mode: ${intervalMode}, Show: ${isManualMode}`);

  if (isManualMode) {
    manualSyncBtn.classList.remove("hidden");
    logDebug("sync", "[Manual Sync] Button shown");
  } else {
    manualSyncBtn.classList.add("hidden");
    logDebug("sync", "[Manual Sync] Button hidden");
  }
}

export function updateLastSyncInfo(config) {
  if (syncMergeWizardBtn) {
    const canWizard = config?.sync?.pausedReason === "stale-device-conflict" || config?.sync?.pausedReason === "dbuid-mismatch";
    syncMergeWizardBtn.classList.toggle("hidden", !canWizard);
  }
  const syncDbuidInfo = document.getElementById("sync-dbuid-info");
  if (syncDbuidInfo) {
    getLocalDbUid().then(dbuid => {
      syncDbuidInfo.textContent = "DBUID: ";
      const code = document.createElement("code");
      code.style.userSelect = "all";
      code.textContent = dbuid || "(none)";
      syncDbuidInfo.appendChild(code);
    }).catch(() => {});
  }
  if (!lastSyncInfo) return;
  if (!config.sync.lastSync) {
    lastSyncInfo.textContent = "Never synced";
    return;
  }

  const now = Date.now();
  const diffMs = now - config.sync.lastSync;
  const diffMins = Math.floor(diffMs / 60000);

  let timeStr = "";
  if (diffMins === 0) {
    timeStr = "just now";
  } else if (diffMins === 1) {
    timeStr = "1 minute ago";
  } else if (diffMins < 60) {
    timeStr = `${diffMins} minutes ago`;
  } else {
    const diffHours = Math.floor(diffMins / 60);
    if (diffHours === 1) {
      timeStr = "1 hour ago";
    } else if (diffHours < 24) {
      timeStr = `${diffHours} hours ago`;
    } else {
      const diffDays = Math.floor(diffHours / 24);
      if (diffDays === 1) {
        timeStr = "1 day ago";
      } else {
        timeStr = `${diffDays} days ago`;
      }
    }
  }

  lastSyncInfo.textContent = `Last sync: ${timeStr}`;
}

export async function populateSyncSettings(config) {
  if (syncUrl) syncUrl.value = config.sync.serverUrl || "";
  if (syncEnable) syncEnable.checked = config.sync.enabled;
  if (syncType) syncType.value = config.sync.type || "direct";
  if (syncWebdavMode) syncWebdavMode.value = config.sync.webdavMode === "folder" ? "folder" : "file";
  if (syncWebdavFolder) syncWebdavFolder.value = config.sync.webdavFolderPath || "";
  if (syncWebdavWidgets) syncWebdavWidgets.checked = config.sync.webdavSyncWidgets !== false;
  if (syncWebdavConfig) syncWebdavConfig.checked = config.sync.webdavSyncConfig !== false;
  if (syncWebdavBackups) syncWebdavBackups.checked = !!config.sync.webdavSyncBackups;
  if (syncWebdavBackground) syncWebdavBackground.checked = !!config.sync.webdavSyncBackground;
  if (syncWebdavPrivate) syncWebdavPrivate.checked = !!config.sync.webdavSyncPrivate;
  for (const part of WEBDAV_EXTRA_PARTS) {
    if (part.modeSelect) {
      part.modeSelect.value = config.sync[part.modeField] === "manual" ? "manual" : "auto";
    }
  }
  updateWebdavPartModeStates();
  updateWebdavExtraConflictButtons(config);
  if (syncWebdavDeviceName) {
    getDeviceInfo().then(info => {
      syncWebdavDeviceName.value = info.deviceName || "";
    }).catch(() => {});
  }
  if (syncAuthMode) syncAuthMode.value = config.sync.authMode || (config.sync.password ? "basic" : "none");
  syncRadioGroupFromModel(syncType, syncTypeChoices);
  syncRadioGroupFromModel(syncWebdavMode, syncWebdavModeChoices);
  syncRadioGroupFromModel(syncAuthMode, syncAuthChoices);

  const syncEncryptMode = document.getElementById("sync-encrypt-mode");
  if (syncEncryptMode) {
    syncEncryptMode.value = config.sync.encryptionMode === "vault" ? "vault" : "none";
    syncRadioGroupFromModel(syncEncryptMode, syncEncryptChoices);
  }

  try {
    if (config.sync.authMode === "basic") {
      if (config.sync.encryptionMode === "none") {
        if (syncUsername) syncUsername.value = config.sync.username || "";
        if (syncPassword) syncPassword.value = config.sync.password || "";
      } else if (config.sync.encryptionMode === "local" && config.sync.localKey && config.sync.enc) {
        try {
          const key = await importRawKey(config.sync.localKey);
          const plain = await decryptWithKey(key, config.sync.enc.ciphertext, config.sync.enc.iv);
          const obj = JSON.parse(plain);
          if (syncUsername) syncUsername.value = obj.username || "";
          if (syncPassword) syncPassword.value = obj.password || "";
        } catch (e) {
          console.warn("Failed to decrypt local credentials", e);
        }
      } else if (config.sync.encryptionMode === "vault" && typeof config.sync.enc === "string") {
        const res = await getSecret(config.sync.enc, "sync:credentials", { vaultHeader: config.vaultHeader || null });
        if (res.ok) {
          const obj = JSON.parse(res.value);
          if (syncUsername) syncUsername.value = obj.username || "";
          if (syncPassword) {
            syncPassword.value = "";
            syncPassword.placeholder = obj.password ? (t("secretSavedPlaceholder") || "<secret saved>") : "";
          }
          settingsState.hasSavedVaultSyncPassword = Boolean(obj.password);
        } else {
          if (syncUsername) syncUsername.value = "";
          if (syncPassword) {
            syncPassword.value = "";
            syncPassword.placeholder = t("secretSavedPlaceholder") || "<secret saved>";
          }
          settingsState.hasSavedVaultSyncPassword = false;
          if (syncStatus) syncStatus.textContent = "🔒 " + (t("securityStatusLocked") || "Vault locked");
        }
      }
    }
  } catch (e) {
    console.warn("Error while loading encrypted credentials", e);
  }

  settingsState.credentialsTouched = false;
  updateSyncFields();
  updateSyncNowButtonDisabledState();

  const intervalMode = config?.sync?.intervalMode === "manual" ? "manual" : "immediate";
  if (intervalMode === "manual") {
    if (syncManual) syncManual.checked = true;
  } else {
    if (syncImmediate) syncImmediate.checked = true;
  }
  updateChoiceOptionStates();

  updateLastSyncInfo(config);
  updateManualSyncButtonVisibility(config);
}

function applyServerUrlChange(config, rawNextUrl) {
  const prevUrl = (config.sync.serverUrl || "").trim().replace(/\/$/, "");
  const nextUrl = (rawNextUrl || "").trim().replace(/\/$/, "");
  if (nextUrl === prevUrl) return false;

  config.sync.serverUrl = nextUrl;
  config.sync.enabled = false;
  config.sync.lastSync = 0;
  config.sync.lastSyncedLocalHash = "";
  config.sync.lastSeenRemoteMarker = "";
  config.sync.remoteChangeHeaderType = null;
  config.sync.lastMarkerCheckUrl = "";
  config.sync.lastSyncedExtraHashes = {};
  config.sync.lastSeenExtraUpdatedAt = {};
  config.sync.webdavExtraConflicts = {};
  config.sync.lastFolderExtrasSync = 0;
  if (syncEnable) syncEnable.checked = false;
  updateSyncNowButtonDisabledState();
  updateManualSyncButtonVisibility(config);
  updateWebdavExtraConflictButtons(config);
  return true;
}

export function applySyncToConfig(config) {
  clearSyncPauseState(config);
  if (syncType) {
    config.sync.type = syncType.value || "direct";
  }
  if (syncWebdavMode) {
    config.sync.webdavMode = syncWebdavMode.value === "folder" ? "folder" : "file";
  }
  if (syncWebdavFolder) {
    config.sync.webdavFolderPath = syncWebdavFolder.value.trim().replace(/^\/+|\/+$/g, "");
  }
  if (syncWebdavWidgets) config.sync.webdavSyncWidgets = !!syncWebdavWidgets.checked;
  if (syncWebdavConfig) config.sync.webdavSyncConfig = !!syncWebdavConfig.checked;
  if (syncWebdavBackups) config.sync.webdavSyncBackups = !!syncWebdavBackups.checked;
  if (syncWebdavBackground) config.sync.webdavSyncBackground = !!syncWebdavBackground.checked;
  if (syncWebdavPrivate) config.sync.webdavSyncPrivate = !!syncWebdavPrivate.checked;
  for (const part of WEBDAV_EXTRA_PARTS) {
    if (part.modeSelect) {
      config.sync[part.modeField] = part.modeSelect.value === "manual" ? "manual" : "auto";
    }
  }

  let urlChanged = false;
  if (syncType && syncType.value === "browser") {
    urlChanged = applyServerUrlChange(config, "");
    clearSyncCredentialsInConfig(config);
    clearSyncCredentialsInUi();
    settingsState.credentialsTouched = false;
  } else {
    urlChanged = applyServerUrlChange(config, syncUrl?.value || "");
  }

  if (syncType && (syncType.value === "direct" || syncType.value === "webdav") && syncAuthMode) {
    config.sync.authMode = syncAuthMode.value || "none";
    if (config.sync.authMode === "none") {
      clearSyncCredentialsInConfig(config);
      clearSyncCredentialsInUi();
      settingsState.credentialsTouched = false;
    }
  }

  if (settingsState.credentialsTouched && config.sync.authMode === "basic") {
    if (syncStatus) syncStatus.textContent = "❌ " + t("saveCredentialsFirst");
    return false;
  }

  if (!urlChanged) {
    config.sync.enabled = !!syncEnable?.checked;
  }

  config.sync.intervalMode = syncManual?.checked ? "manual" : "immediate";

  return true;
}

export function initSyncSettings({ persistSettings }) {
  bindRadioGroupToModel(syncType, syncTypeChoices);
  bindRadioGroupToModel(syncWebdavMode, syncWebdavModeChoices);
  bindRadioGroupToModel(syncAuthMode, syncAuthChoices);
  bindRadioGroupToModel(document.getElementById("sync-encrypt-mode"), syncEncryptChoices);

  if (syncWebdavMode) {
    syncWebdavMode.addEventListener("change", updateSyncFields);
  }
  if (syncWebdavDeviceName) {
    syncWebdavDeviceName.addEventListener("change", () => {
      saveDeviceName(syncWebdavDeviceName.value).then(info => {
        syncWebdavDeviceName.value = info.deviceName || "";
      }).catch(() => {});
    });
  }

  if (syncImmediate) {
    syncImmediate.addEventListener("change", updateChoiceOptionStates);
  }
  if (syncManual) {
    syncManual.addEventListener("change", updateChoiceOptionStates);
  }

  if (syncAuthMode) {
    syncAuthMode.addEventListener("change", () => {
      updateSyncFields();
      markCredentialsTouched();
    });
  }
  if (syncEnable) syncEnable.addEventListener("change", updateSyncNowButtonDisabledState);
  if (syncType) syncType.addEventListener("change", updateSyncFields);
  for (const part of WEBDAV_EXTRA_PARTS) {
    part.checkbox?.addEventListener("change", updateWebdavPartModeStates);
    part.modeSelect?.addEventListener("change", updateWebdavPartModeStates);
    if (part.conflictBtn && part.key) {
      part.conflictBtn.addEventListener("click", () => {
        void openWebdavExtraConflictModal(part.key);
      });
    }
  }
  if (syncUsername) syncUsername.addEventListener("input", markCredentialsTouched);
  if (syncPassword) syncPassword.addEventListener("input", markCredentialsTouched);
  const syncEncryptModeEl = document.getElementById("sync-encrypt-mode");
  if (syncEncryptModeEl) syncEncryptModeEl.addEventListener("change", markCredentialsTouched);

  if (syncCredentialsSaveBtn) {
    syncCredentialsSaveBtn.addEventListener("click", async () => {
      const config = await loadConfig();

      if (!(syncType && (syncType.value === "direct" || syncType.value === "webdav") && syncAuthMode && syncAuthMode.value === "basic")) {
        if (syncStatus) syncStatus.textContent = "❌ " + t("syncAuthCredentialsRequired");
        return;
      }

      const encryptModeEl = document.getElementById("sync-encrypt-mode");
      const encryptMode = encryptModeEl?.value === "vault" ? "vault" : "none";

      const targetServerUrl = syncType && syncType.value === "browser" ? "" : (syncUrl?.value || "");
      const formUsername = syncUsername ? syncUsername.value.trim() : "";
      const formPassword = await resolveEffectiveSyncPassword(config, syncPassword ? syncPassword.value : "");
      if (formPassword === SYNC_DECRYPT_FAILED) {
        if (syncStatus) syncStatus.textContent = "❌ " + (t("syncCredentialsDecryptFailed") || "Failed to decrypt saved sync credentials.");
        return;
      }
      if (formPassword === null) {
        if (syncStatus) syncStatus.textContent = "🔒 " + (t("securityStatusLocked") || "Vault locked");
        return;
      }
      if (!formUsername || !formPassword) {
        if (syncStatus) syncStatus.textContent = "❌ " + t("syncAuthCredentialsRequired");
        return;
      }

      if (!confirmInsecureHttpBasicAuth(targetServerUrl, true)) {
        if (syncStatus) syncStatus.textContent = "❌ " + (t("insecureHttpAuthWarning") || "HTTP URL sends credentials unencrypted.");
        return;
      }

      config.sync.type = syncType.value || "direct";
      if (syncType && syncType.value === "browser") {
        applyServerUrlChange(config, "");
        config.sync.authMode = "none";
        clearSyncCredentialsInConfig(config);
      } else {
        applyServerUrlChange(config, targetServerUrl);
      }

      config.sync.authMode = "basic";
      config.sync.encryptionMode = encryptMode;

      if (encryptMode === "none") {
        config.sync.username = formUsername;
        config.sync.password = formPassword;
        delete config.sync.enc;
        delete config.sync.localKey;
      } else if (encryptMode === "vault") {
        if (!config.vaultHeader?.check) {
          if (syncStatus) syncStatus.textContent = "❌ " + (t("syncVaultNotSetupError") || "Enable the Vault in the Security tab first.");
          return;
        }
        if (!isVaultUnlocked()) {
          await tryAutoUnlockVault(config.vaultHeader);
        }
        if (!isVaultUnlocked() && typeof window.promptUnlockVault === "function") {
          await window.promptUnlockVault();
        }
        if (!isVaultUnlocked()) {
          if (syncStatus) syncStatus.textContent = "🔒 " + (t("securityStatusLocked") || "Vault locked");
          return;
        }
        try {
          const payload = JSON.stringify({ username: formUsername, password: formPassword });
          config.sync.enc = await setSecret(payload, "sync:credentials", { requireVault: true });
          config.sync.username = "";
          config.sync.password = "";
          delete config.sync.localKey;
        } catch (e) {
          console.error("Failed to encrypt with vault", e);
          if (syncStatus) syncStatus.textContent = "❌ Encryption failed";
          return;
        }
      }

      await saveConfig(config);
      settingsState.hasSavedVaultSyncPassword = encryptMode === "vault" && Boolean(formPassword);
      if (encryptMode === "vault" && syncPassword) {
        syncPassword.value = "";
        syncPassword.placeholder = formPassword ? (t("secretSavedPlaceholder") || "<secret saved>") : "";
      }
      settingsState.credentialsTouched = false;
      updateCredentialsSaveButton();
      if (syncStatus) {
        const warnings = [];
        if (encryptMode !== "vault") {
          warnings.push(t("syncPlaintextVaultWarning") || "Consider enabling Vault encryption in Security tab.");
        }
        if (isInsecureHttpUrl(config.sync.serverUrl)) {
          warnings.push(t("insecureHttpAuthWarning") || "HTTP URL sends credentials unencrypted.");
        }
        syncStatus.textContent = warnings.length > 0
          ? `✅ ${t("credentialsSaved")} (⚠️ ${warnings.join(" ")})`
          : `✅ ${t("credentialsSaved")}`;
      }
    });
  }

  if (syncTest) {
    syncTest.addEventListener("click", async () => {
      resetLogonCount();
      const url = syncUrl ? syncUrl.value.trim() : "";

      if (!url) {
        if (syncTestStatus) syncTestStatus.textContent = "❌ " + t("fillUrl");
        return;
      }

      const useBasic = syncAuthMode && syncAuthMode.value === "basic";
      // Fire permission request synchronously before window.confirm() so Firefox preserves the user gesture.
      const permPromise = requestHostPermission(url, syncType && syncType.value ? syncType.value : "direct");
      if (!confirmInsecureHttpBasicAuth(url, useBasic)) {
        if (syncTestStatus) syncTestStatus.textContent = "❌ " + (t("insecureHttpAuthWarning") || "HTTP URL sends credentials unencrypted.");
        return;
      }

      const granted = await permPromise;
      if (!granted) {
        if (syncTestStatus) syncTestStatus.textContent = "❌ " + t("permissionDenied");
        return;
      }
      // Clear a previous missing-permission pause once host permission is granted again.
      try {
        const currentCfg = await loadConfig();
        if (currentCfg?.sync?.pausedReason === "host-permission-required") {
          await clearSyncPauseState(currentCfg);
          await saveConfig(currentCfg);
        }
      } catch {
        // non-fatal
      }

      if (syncTestStatus) syncTestStatus.textContent = "🔍 " + t("testingConnection");
      syncTest.disabled = true;

      try {
        const webdavMode = syncWebdavMode && syncWebdavMode.value === "folder" ? "folder" : "file";
        const webdavFolderPath = syncWebdavFolder ? syncWebdavFolder.value.trim() : "";
        const effectivePassword = useBasic
          ? await resolveEffectiveSyncPassword(await loadConfig(), syncPassword ? syncPassword.value : "")
          : "";
        if (effectivePassword === SYNC_DECRYPT_FAILED) {
          if (syncTestStatus) syncTestStatus.textContent = "❌ " + (t("syncCredentialsDecryptFailed") || "Failed to decrypt saved sync credentials.");
          return;
        }
        if (effectivePassword === null) {
          if (syncTestStatus) syncTestStatus.textContent = "🔒 " + (t("securityStatusLocked") || "Vault locked");
          return;
        }
        const result = await testSyncConnection(
          url,
          useBasic ? (syncUsername ? syncUsername.value : "") : "",
          effectivePassword,
          syncType && syncType.value ? syncType.value : "direct",
          { webdavMode, webdavFolderPath }
        );

        let message = "";
        if (result.ok) {
          if (result.reason === "folder-ready") {
            message = "✅ " + (t("syncWebdavFolderReady") || "WebDAV folder read/write permissions verified.");
          } else if (result.reason === "not-found-will-create") {
            message = "✅ " + t("serverResponds") + " " + t("fileWillBeCreated");
          } else {
            message = "✅ " + t("serverResponds");
          }
        } else {
          switch (result.reason) {
            case "host-permission-required":
              message = "❌ " + (t("hostPermissionRequired") || t("permissionDenied"));
              break;
            case "folder-create-failed":
              message = "❌ " + (t("syncWebdavFolderCreateFailed") || "Cannot create WebDAV folder.") + ` (${result.status ?? "?"})`;
              break;
            case "folder-not-writable":
              message = "❌ " + (t("syncWebdavFolderNotWritable") || "WebDAV folder is not writable.") + ` (${result.status ?? "?"})`;
              break;
            case "folder-not-readable":
              message = "❌ " + (t("syncWebdavFolderNotReadable") || "WebDAV folder is not readable.") + ` (${result.status ?? "?"})`;
              break;
            case "auth-redirect":
              message = "❌ " + t("syncAuthRedirectOpened");
              break;
            case "auth":
              message = "❌ " + t("wrongCredentials");
              break;
            case "timeout":
              message = "❌ " + t("connectionTimeout");
              break;
            case "network-or-cors":
              message = "❌ " + t("unreachableServer");
              break;
            case "auth-encoding-failed":
              message = "❌ " + t("invalidCredentialsEncoding");
              break;
            case "invalid-url":
              message = "❌ " + t("invalidUrl");
              break;
            case "http-error":
              message = "❌ " + t("serverError") + ` (${result.status})`;
              break;
            default:
              message = "❌ " + t("serverNotResponds");
          }
        }
        if (syncTestStatus) syncTestStatus.textContent = message;
      } catch (err) {
        if (syncTestStatus) {
          syncTestStatus.textContent = "❌ " + (err?.message || t("serverNotResponds"));
        }
      } finally {
        syncTest.disabled = false;
      }
    });
  }

  if (syncReadTestBtn) {
    syncReadTestBtn.addEventListener("click", async () => {
      syncReadTestBtn.disabled = true;
      if (syncTestStatus) syncTestStatus.textContent = "🔍 " + t("readingFromServer");

      try {
        if (settingsState.settingsDirty) {
          const saved = await persistSettings(false);
          if (!saved) {
            if (syncTestStatus) syncTestStatus.textContent = "❌ " + t("saveCredentialsFirst");
            return;
          }
        }

        const result = await syncReadTest();
        if (result.ok) {
          const groupCount = Array.isArray(result.data?.groups) ? result.data.groups.length : 0;
          const headerSummary = formatSupportedHeadersSummary(result.supportedHeaders);
          if (syncTestStatus) syncTestStatus.textContent = "✅ " + t("readTestSuccessful") + ` (${groupCount})` + (headerSummary ? ` — ${headerSummary}` : "");
        } else {
          if (syncTestStatus) syncTestStatus.textContent = "❌ " + getSyncFailureMessage(result);
        }
      } finally {
        syncReadTestBtn.disabled = false;
      }
    });
  }

  if (syncWriteTestBtn) {
    syncWriteTestBtn.addEventListener("click", async () => {
      syncWriteTestBtn.disabled = true;
      if (syncTestStatus) syncTestStatus.textContent = "🔍 " + t("writingToServer");

      try {
        if (settingsState.settingsDirty) {
          const saved = await persistSettings(false);
          if (!saved) {
            if (syncTestStatus) syncTestStatus.textContent = "❌ " + t("saveCredentialsFirst");
            return;
          }
        }

        const result = await syncWriteTest();
        if (result.ok) {
          if (syncTestStatus) syncTestStatus.textContent = "✅ " + t("writeTestSuccessful");
        } else {
          if (syncTestStatus) syncTestStatus.textContent = "❌ " + getSyncFailureMessage(result);
        }
      } finally {
        syncWriteTestBtn.disabled = false;
      }
    });
  }

  if (syncNowBtn) {
    syncNowBtn.addEventListener("click", async () => {
      if (!(syncEnable && syncEnable.checked)) {
        if (syncNowStatus) syncNowStatus.textContent = "❌ " + t("syncNotConfigured");
        updateSyncNowButtonDisabledState();
        return;
      }

      syncNowBtn.disabled = true;
      syncNowBtn.textContent = "⬆️ " + t("syncing");

      if (settingsState.settingsDirty) {
        const saved = await persistSettings(false);
        if (!saved) {
          if (syncNowStatus) syncNowStatus.textContent = "❌ " + t("saveCredentialsFirst");
          syncNowBtn.disabled = false;
          syncNowBtn.textContent = "⬆️ " + t("syncNow");
          return;
        }
      }

      const result = await syncNow({ includeManualExtras: true, force: true });

      if (result.ok) {
        if (syncNowStatus) syncNowStatus.textContent = "✅ " + t("syncSuccessful");
        if (result.changed) {
          window.dispatchEvent(new CustomEvent("speeddial:data-changed"));
        }
      } else {
        if (syncNowStatus) syncNowStatus.textContent = "❌ " + getSyncFailureMessage(result);
      }

      setTimeout(() => {
        updateSyncNowButtonDisabledState();
        syncNowBtn.textContent = "⬆️ " + t("syncNow");
        loadConfig().then(config => updateLastSyncInfo(config));
      }, 2000);
    });
  }

  if (syncUploadBtn) {
    syncUploadBtn.addEventListener("click", async () => {
      const confirmed = await confirmSyncForceOverwrite("upload");
      if (!confirmed) return;

      syncUploadBtn.disabled = true;
      if (syncNowStatus) syncNowStatus.textContent = "⏫ " + t("syncing");

      if (settingsState.settingsDirty) {
        const saved = await persistSettings(false);
        if (!saved) {
          if (syncNowStatus) syncNowStatus.textContent = "❌ " + t("saveCredentialsFirst");
          syncUploadBtn.disabled = false;
          return;
        }
      }

      const result = await syncForceUpload(state);
      if (syncNowStatus) {
        syncNowStatus.textContent = result?.ok
          ? "✅ " + t("syncUploadSuccessful")
          : "❌ " + getSyncFailureMessage(result);
      }

      syncUploadBtn.disabled = false;
      loadConfig().then(config => updateLastSyncInfo(config));
    });
  }

  if (syncMergeWizardBtn) {
    syncMergeWizardBtn.addEventListener("click", () => {
      void openSyncMergeWizard();
    });
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("speeddial:sync-status-changed", () => {
      void loadConfig().then(cfg => {
        updateLastSyncInfo(cfg);
        updateWebdavExtraConflictButtons(cfg);
      }).catch(() => {});
    });
  }

  if (syncDownloadBtn) {
    syncDownloadBtn.addEventListener("click", async () => {
      const confirmed = await confirmSyncForceOverwrite("download");
      if (!confirmed) return;

      syncDownloadBtn.disabled = true;
      if (syncNowStatus) syncNowStatus.textContent = "⏬ " + t("syncing");

      if (settingsState.settingsDirty) {
        const saved = await persistSettings(false);
        if (!saved) {
          if (syncNowStatus) syncNowStatus.textContent = "❌ " + t("saveCredentialsFirst");
          syncDownloadBtn.disabled = false;
          return;
        }
      }

      const result = await syncForceDownload();
      if (result?.ok) {
        await render();
        if (syncNowStatus) syncNowStatus.textContent = "✅ " + t("syncDownloadSuccessful");
      } else {
        if (syncNowStatus) syncNowStatus.textContent = "❌ " + getSyncFailureMessage(result);
      }

      syncDownloadBtn.disabled = false;
      loadConfig().then(config => updateLastSyncInfo(config));
    });
  }

  if (syncWebdavManualBtn) {
    syncWebdavManualBtn.addEventListener("click", async () => {
      const url = syncUrl?.value.trim() || "";
      if (url && !await requestHostPermission(url, syncType?.value || "webdav")) {
        if (syncWebdavManualStatus) syncWebdavManualStatus.textContent = "❌ " + t("hostPermissionRequired");
        return;
      }
      if (settingsState.settingsDirty) {
        const saved = await persistSettings(false);
        if (!saved) {
          if (syncWebdavManualStatus) syncWebdavManualStatus.textContent = "❌ " + t("saveCredentialsFirst");
          return;
        }
      }
      syncWebdavManualBtn.disabled = true;
      if (syncWebdavManualStatus) syncWebdavManualStatus.textContent = "⏳ " + t("syncing");
      try {
        const result = await syncWebdavFolderExtras(null, { includeManual: true, manualOnly: true });
        if (result?.skipped) {
          if (syncWebdavManualStatus) syncWebdavManualStatus.textContent = "ℹ️ " + (t("syncWebdavNoManualParts") || "No manual parts selected");
        } else if (result?.ok) {
          if (syncWebdavManualStatus) syncWebdavManualStatus.textContent = "✅ " + t("syncSuccessful");
        } else {
          if (syncWebdavManualStatus) syncWebdavManualStatus.textContent = "❌ " + getSyncFailureMessage(result);
        }
      } finally {
        updateWebdavPartModeStates();
      }
    });
  }
}

export async function openSyncMergeWizard() {
  const modal = document.getElementById("sync-merge-wizard-modal");
  const datesEl = document.getElementById("sync-merge-wizard-dates");
  const statusEl = document.getElementById("sync-merge-wizard-status");
  const smartBtn = document.getElementById("sync-merge-wizard-smart");
  const reviewToggleBtn = document.getElementById("sync-merge-wizard-review-toggle");
  const forceDownloadBtn = document.getElementById("sync-merge-wizard-force-download");
  const forceUploadBtn = document.getElementById("sync-merge-wizard-force-upload");
  const reviewBox = document.getElementById("sync-merge-wizard-review");
  const selectAllBtn = document.getElementById("sync-merge-wizard-select-all");
  const deselectAllBtn = document.getElementById("sync-merge-wizard-deselect-all");
  const listEl = document.getElementById("sync-merge-wizard-list");
  const applySelectiveBtn = document.getElementById("sync-merge-wizard-apply-selective");
  const cancelBtn = document.getElementById("sync-merge-wizard-cancel");
  if (!modal) return;

  if (statusEl) statusEl.textContent = "⏳ " + (t("syncing") || "Checking...");
  if (datesEl) datesEl.innerHTML = "";
  if (listEl) listEl.innerHTML = "";
  reviewBox?.classList.add("hidden");
  openModal(modal);

  const setButtonsDisabled = (disabled) => {
    for (const btn of [smartBtn, reviewToggleBtn, forceDownloadBtn, forceUploadBtn, applySelectiveBtn, selectAllBtn, deselectAllBtn]) {
      if (btn) btn.disabled = disabled;
    }
  };

  setButtonsDisabled(true);
  const details = await getStaleDeviceConflictDetails();
  if (!details?.ok) {
    if (statusEl) statusEl.textContent = "❌ " + getSyncFailureMessage(details);
    setButtonsDisabled(false);
  } else {
    if (statusEl) statusEl.textContent = "";
    if (datesEl) {
      const lastSyncStr = details.lastSync ? new Date(details.lastSync).toLocaleString() : (t("footerNeverSynced") || "Never");
      const cutoffStr = details.tombstonePrunedBefore ? new Date(details.tombstonePrunedBefore).toLocaleString() : "-";
      const line1 = document.createElement("div");
      line1.textContent = `${t("syncMergeWizardLastSync") || "This device last synced"}: ${lastSyncStr}`;
      const line2 = document.createElement("div");
      line2.textContent = `${t("syncMergeWizardCutoff") || "Remote deletion history cutoff"}: ${cutoffStr}`;
      datesEl.append(line1, line2);
      if (details.dbuidMismatch) {
        const line3 = document.createElement("div");
        line3.className = "sync-merge-wizard-dbuid-mismatch";
        const badge = document.createElement("strong");
        badge.textContent = "⚠️ " + (t("syncDbuidMismatchTitle") || "DBUID mismatch");
        const localRow = document.createElement("div");
        const localLabel = document.createElement("span");
        localLabel.textContent = `${t("syncDbuidLocalLabel") || "Local"}: `;
        const localCode = document.createElement("code");
        localCode.textContent = details.localDbuid || "(none)";
        localRow.append(localLabel, localCode);
        const remoteRow = document.createElement("div");
        const remoteLabel = document.createElement("span");
        remoteLabel.textContent = `${t("syncDbuidRemoteLabel") || "Remote"}: `;
        const remoteCode = document.createElement("code");
        remoteCode.textContent = details.remoteDbuid || "(none)";
        remoteRow.append(remoteLabel, remoteCode);
        line3.append(badge, localRow, remoteRow);
        datesEl.append(line3);
      }
    }

    if (listEl) {
      const byGroup = new Map();
      for (const entry of (details.ambiguousItems || [])) {
        const gLabel = entry.groupName || (entry.kind === "tag" ? (t("tags") || "Tags") : (t("defaultGroupName") || "General"));
        if (!byGroup.has(gLabel)) byGroup.set(gLabel, []);
        byGroup.get(gLabel).push(entry);
      }
      if (byGroup.size === 0) {
        const empty = document.createElement("div");
        empty.textContent = t("syncMergeWizardNoAmbiguous") || "No ambiguous local-only items found.";
        listEl.appendChild(empty);
      } else {
        for (const [gLabel, items] of byGroup.entries()) {
          const heading = document.createElement("div");
          heading.className = "sync-merge-wizard-group-heading";
          heading.textContent = gLabel;
          listEl.appendChild(heading);
          for (const entry of items) {
            const row = document.createElement("label");
            row.className = "sync-merge-wizard-item";
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.value = entry.id;
            cb.name = "sync-merge-wizard-item";
            cb.dataset.kind = entry.kind || "";
            cb.dataset.groupId = entry.groupId || "";
            cb.dataset.stackId = entry.stackId || "";
            if ((entry.kind !== "group" && entry.groupId) || entry.stackId) {
              cb.addEventListener("change", () => {
                if (!cb.checked) return;
                if (entry.kind !== "group" && entry.groupId) {
                  const parentGroupCb = Array.from(listEl.querySelectorAll('input[type="checkbox"][data-kind="group"]'))
                    .find(el => el.dataset.groupId === entry.groupId);
                  if (parentGroupCb) parentGroupCb.checked = true;
                }
                if (entry.stackId) {
                  const parentStackCb = Array.from(listEl.querySelectorAll('input[type="checkbox"][data-kind="stack"]'))
                    .find(el => el.value === entry.stackId);
                  if (parentStackCb) parentStackCb.checked = true;
                }
              });
            }
            const span = document.createElement("span");
            span.textContent = `[${entry.kind}] ${entry.title}${entry.url ? ` (${entry.url})` : ""}`;
            row.append(cb, span);
            listEl.appendChild(row);
          }
        }
      }
    }
    setButtonsDisabled(false);
  }

  const runResolution = async (mode) => {
    setButtonsDisabled(true);
    if (statusEl) statusEl.textContent = "⏳ " + (t("syncing") || "Syncing...");
    const keepIds = mode === "selective" && listEl
      ? Array.from(listEl.querySelectorAll('input[type="checkbox"]:checked')).map(el => el.value)
      : [];
    const res = await resolveStaleDeviceConflict({ mode, keepIds });
    if (res?.ok) {
      closeModal(modal);
      render();
      window.dispatchEvent(new CustomEvent("speeddial:data-changed"));
      loadConfig().then(cfg => updateLastSyncInfo(cfg));
    } else {
      if (statusEl) statusEl.textContent = "❌ " + getSyncFailureMessage(res);
      setButtonsDisabled(false);
    }
  };

  if (smartBtn) smartBtn.onclick = () => void runResolution("smart");
  if (forceDownloadBtn) forceDownloadBtn.onclick = () => void runResolution("force-download");
  if (forceUploadBtn) forceUploadBtn.onclick = () => void runResolution("force-upload");
  if (applySelectiveBtn) applySelectiveBtn.onclick = () => void runResolution("selective");
  if (reviewToggleBtn) {
    reviewToggleBtn.onclick = () => reviewBox?.classList.toggle("hidden");
  }
  if (selectAllBtn && listEl) {
    selectAllBtn.onclick = () => listEl.querySelectorAll('input[type="checkbox"]').forEach(cb => { cb.checked = true; });
  }
  if (deselectAllBtn && listEl) {
    deselectAllBtn.onclick = () => listEl.querySelectorAll('input[type="checkbox"]').forEach(cb => { cb.checked = false; });
  }
  if (cancelBtn) {
    cancelBtn.onclick = () => closeModal(modal);
  }
}

async function openWebdavExtraConflictModal(key) {
  const part = WEBDAV_EXTRA_PARTS.find(p => p.key === key);
  const modal = document.getElementById("sync-webdav-extra-conflict-modal");
  const descEl = document.getElementById("sync-webdav-extra-conflict-desc");
  const statusEl = document.getElementById("sync-webdav-extra-conflict-status");
  const useRemoteBtn = document.getElementById("sync-webdav-extra-use-remote");
  const useLocalBtn = document.getElementById("sync-webdav-extra-use-local");
  const keepDisabledBtn = document.getElementById("sync-webdav-extra-keep-disabled");
  const cancelBtn = document.getElementById("sync-webdav-extra-cancel");
  if (!modal || !part) return;

  const config = await loadConfig();
  const conflict = config?.sync?.webdavExtraConflicts?.[key] || {};
  const partLabel = t(part.labelKey) || part.fallbackLabel;
  const remoteTime = conflict.remoteUpdatedAt ? new Date(conflict.remoteUpdatedAt).toLocaleString() : "-";
  if (descEl) {
    const baseDesc = t("syncWebdavExtraConflictDesc") || "Both local and remote versions differ for {part}. Sync for this part was paused automatically.";
    descEl.textContent = `${baseDesc.replace("{part}", partLabel)} (Remote: ${remoteTime})`;
  }
  if (statusEl) statusEl.textContent = "";
  openModal(modal);

  const setDisabled = (disabled) => {
    for (const btn of [useRemoteBtn, useLocalBtn, keepDisabledBtn]) {
      if (btn) btn.disabled = disabled;
    }
  };
  const setNetworkChoicesDisabled = (disabled) => {
    for (const btn of [useRemoteBtn, useLocalBtn]) {
      if (btn) btn.disabled = disabled;
    }
  };
  setDisabled(false);

  // Check remote URL and credentials/vault availability before allowing Use Remote / Use Local
  const rawServerUrl = typeof config?.sync?.serverUrl === "string" ? config.sync.serverUrl.trim() : "";
  let networkBlockReason = "";
  if (!rawServerUrl) {
    networkBlockReason = t("syncInvalidUrl") || "Remote server URL is missing or invalid.";
  } else if (config?.sync?.authMode === "basic" && config?.sync?.encryptionMode === "vault") {
    try {
      const { isVaultUnlocked, tryAutoUnlockVault } = await import("../crypto.js");
      let unlocked = isVaultUnlocked();
      if (!unlocked && config.vaultHeader?.check) {
        unlocked = await tryAutoUnlockVault(config.vaultHeader, {
          autoLockMinutes: config.vaultAutoLockMinutes || 0
        });
      }
      if (!unlocked) {
        networkBlockReason = t("vaultLockedClickToUnlock") || "Vault is locked. Unlock it to use remote or local sync resolution.";
      }
    } catch {
      networkBlockReason = t("vaultLockedClickToUnlock") || "Vault is locked. Unlock it to use remote or local sync resolution.";
    }
  } else if (config?.sync?.authMode === "basic" && !config?.sync?.password) {
    networkBlockReason = t("syncCredentialsMissing") || "Sync credentials are missing.";
  }

  if (networkBlockReason) {
    setNetworkChoicesDisabled(true);
    if (statusEl) statusEl.textContent = "🔒 " + networkBlockReason;
  }

  const runChoice = async (resolution) => {
    if ((resolution === "remote" || resolution === "local") && networkBlockReason) {
      if (statusEl) statusEl.textContent = "🔒 " + networkBlockReason;
      return;
    }
    setDisabled(true);
    if (statusEl) statusEl.textContent = "⏳ " + (t("syncing") || "Syncing...");
    let res;
    try {
      res = await resolveWebdavExtraConflict(key, resolution);
    } catch (err) {
      res = { ok: false, reason: err?.message || "sync-error" };
    }
    if (res?.ok) {
      closeModal(modal);
      const latest = await loadConfig();
      if (part.checkbox) part.checkbox.checked = !!latest?.sync?.[part.syncField];
      updateWebdavExtraConflictButtons(latest);
      if (res.configChanged) {
        render();
      }
    } else {
      if (statusEl) statusEl.textContent = "❌ " + getSyncFailureMessage(res);
      setDisabled(false);
      if (networkBlockReason) {
        setNetworkChoicesDisabled(true);
      }
    }
  };

  if (useRemoteBtn) useRemoteBtn.onclick = () => void runChoice("remote");
  if (useLocalBtn) useLocalBtn.onclick = () => void runChoice("local");
  if (keepDisabledBtn) keepDisabledBtn.onclick = () => void runChoice("keep-disabled");
  if (cancelBtn) cancelBtn.onclick = () => closeModal(modal);
}
