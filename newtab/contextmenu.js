import { handleGroupContext } from "./groups.js";
import { handleBookmarkContext, moveBookmarkToGroup, isBookmarkIconExcludedById } from "./bookmarks.js";
import { state, isStackItem, findBookmarkLocation } from "./state.js";
import { isItemPrivate } from "./private-bookmarks.js";

// ---------- Context menu ----------
const contextMenu = document.getElementById("context-menu");
const moveToItem = document.getElementById("context-move-to");
const moveToSubmenu = document.getElementById("context-move-to-submenu");
let contextTarget = null;

// Move submenu to <body> so it isn't clipped by #context-menu's overflow:auto
if (moveToSubmenu) {
  document.body.appendChild(moveToSubmenu);
}

// Show/position submenu on hover over the "Move to" item
if (moveToItem && moveToSubmenu) {
  let hideTimeout = null;

  function showSubmenu() {
    clearTimeout(hideTimeout);

    const rect = moveToItem.getBoundingClientRect();

    moveToSubmenu.style.visibility = "hidden";
    moveToSubmenu.classList.add("show");
    const submenuHeight = moveToSubmenu.offsetHeight;
    const submenuWidth = moveToSubmenu.offsetWidth;

    let left = rect.right;
    if (left + submenuWidth > window.innerWidth) {
      left = Math.max(0, rect.left - submenuWidth);
    }

    let top = rect.top;
    if (top + submenuHeight > window.innerHeight) {
      top = Math.max(0, window.innerHeight - submenuHeight - 4);
    }

    moveToSubmenu.style.left = `${left}px`;
    moveToSubmenu.style.top = `${top}px`;
    moveToSubmenu.style.visibility = "visible";
  }

  function scheduleHideSubmenu() {
    clearTimeout(hideTimeout);
    hideTimeout = setTimeout(() => {
      moveToSubmenu.classList.remove("show");
    }, 150);
  }

  moveToItem.addEventListener("mouseenter", showSubmenu);
  moveToItem.addEventListener("mouseleave", scheduleHideSubmenu);

  moveToSubmenu.addEventListener("mouseenter", () => clearTimeout(hideTimeout));
  moveToSubmenu.addEventListener("mouseleave", scheduleHideSubmenu);
}

// Open context menu on right-click
export function handleContextMenu(e) {
  const groupTab = e.target.closest(".group-tab");
  const bookmarkTile = e.target.closest(".bookmark-tile");

  if (!groupTab && !bookmarkTile) return;
  if (groupTab && groupTab.classList.contains("add-group")) return;
  if (bookmarkTile && bookmarkTile.classList.contains("add-bookmark")) return;

  e.preventDefault();
  contextTarget = groupTab || bookmarkTile;

  // Update menu visibility for bookmarks
  if (bookmarkTile) {
    updateContextMenuForBookmark(bookmarkTile);
  }

  // Update menu visibility for groups
  if (groupTab) {
    updateContextMenuForGroup(groupTab);
  }

  const margin = 8;
  contextMenu.style.left = "0px";
  contextMenu.style.top = "0px";
  contextMenu.classList.remove("hidden");

  const rect = contextMenu.getBoundingClientRect();
  const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin);
  const maxTop = Math.max(margin, window.innerHeight - rect.height - margin);
  const nextLeft = Math.max(margin, Math.min(e.clientX, maxLeft));
  const nextTop = Math.max(margin, Math.min(e.clientY, maxTop));
  contextMenu.style.left = `${Math.round(nextLeft)}px`;
  contextMenu.style.top = `${Math.round(nextTop)}px`;
}

document.addEventListener("contextmenu", handleContextMenu);

// Update context menu visibility based on bookmark state
function updateContextMenuForBookmark(bookmarkTile) {
  const bookmarkId = bookmarkTile.dataset.bookmarkId;

  const group = state.groups.find(g => g.id === window.activeGroupId);
  const loc = (group && findBookmarkLocation(bookmarkId, group)) || findBookmarkLocation(bookmarkId);
  const item = loc?.item;

  const deleteBtn = contextMenu.querySelector('[data-action="delete"]');
  const restoreBtn = contextMenu.querySelector('[data-action="restore"]');
  const deletePermanentBtn = contextMenu.querySelector('[data-action="delete-permanent"]');
  const editBtn = contextMenu.querySelector('[data-action="edit"]');
  const refreshIconBtn = contextMenu.querySelector('[data-action="refresh-icon"]');
  const excludeIconBtn = contextMenu.querySelector('[data-action="toggle-exclude-icon"]');
  const togglePrivateBtn = contextMenu.querySelector('[data-action="toggle-private"]');
  const openNewTabBtn = contextMenu.querySelector('[data-action="open-new-tab"]');
  const copyUrlBtn = contextMenu.querySelector('[data-action="copy-url"]');
  const removeFromStackBtn = contextMenu.querySelector('[data-action="remove-from-stack"]');
  const unstackBtn = contextMenu.querySelector('[data-action="unstack"]');

  if (!item) return;

  const isStack = isStackItem(item);
  const isChildInStack = !!loc?.parentStack;
  const isDeleted = !!(item.deleted || loc?.parentStack?.deleted || loc?.group?.deleted);

  // Show/hide based on deleted status
  if (isDeleted) {
    // Item is deleted: show restore and delete-permanent, hide delete
    if (deleteBtn) deleteBtn.classList.add("hidden");
    if (restoreBtn) restoreBtn.classList.remove("hidden");
    if (deletePermanentBtn) deletePermanentBtn.classList.remove("hidden");
    if (editBtn) editBtn.classList.add("hidden");
    if (refreshIconBtn) refreshIconBtn.classList.add("hidden");
    if (excludeIconBtn) excludeIconBtn.classList.add("hidden");
    if (togglePrivateBtn) togglePrivateBtn.classList.add("hidden");
    if (openNewTabBtn) openNewTabBtn.classList.add("hidden");
    if (copyUrlBtn) copyUrlBtn.classList.toggle("hidden", isStack || !item.url);
    if (removeFromStackBtn) removeFromStackBtn.classList.add("hidden");
    if (unstackBtn) unstackBtn.classList.add("hidden");
    if (moveToItem) moveToItem.classList.add("hidden");
  } else {
    // Item is not deleted: show delete and edit, hide restore and delete-permanent
    if (deleteBtn) deleteBtn.classList.remove("hidden");
    if (restoreBtn) restoreBtn.classList.add("hidden");
    if (deletePermanentBtn) deletePermanentBtn.classList.add("hidden");
    if (editBtn) editBtn.classList.remove("hidden");
    if (refreshIconBtn) refreshIconBtn.classList.toggle("hidden", isStack);
    if (excludeIconBtn) {
      excludeIconBtn.classList.toggle("hidden", isStack);
      if (!isStack) {
        const excluded = isBookmarkIconExcludedById(bookmarkId);
        const tFn = window.t || (k => k);
        excludeIconBtn.textContent = excluded
          ? `✅ ${tFn("includeIconRefreshLocal")}`
          : `🚫 ${tFn("excludeIconRefreshLocal")}`;
      }
    }
    if (togglePrivateBtn) {
      togglePrivateBtn.classList.remove("hidden");
      const priv = isItemPrivate(bookmarkId);
      const tFn = window.t || (k => k);
      const labelKey = priv ? "removePrivateFlag" : "markAsPrivate";
      const fallback = priv ? "Remove private flag" : "Mark as private";
      const translated = tFn(labelKey);
      togglePrivateBtn.textContent = `🕶️ ${translated && translated !== labelKey ? translated : fallback}`;
    }
    if (openNewTabBtn) openNewTabBtn.classList.remove("hidden");
    if (copyUrlBtn) copyUrlBtn.classList.toggle("hidden", isStack || !item.url);
    if (removeFromStackBtn) removeFromStackBtn.classList.toggle("hidden", !isChildInStack);
    if (unstackBtn) unstackBtn.classList.toggle("hidden", !isStack);
    if (moveToItem) moveToItem.classList.remove("hidden");
    populateMoveToSubmenu(bookmarkId, loc?.group?.id || window.activeGroupId);
  }
}

// Populate the "Move to" submenu with all non-deleted groups except the item's current one
function populateMoveToSubmenu(bookmarkId, sourceGroupId = window.activeGroupId) {
  if (!moveToSubmenu) return;
  moveToSubmenu.innerHTML = "";

  const availableGroups = state.groups.filter(g => !g.deleted && g.id !== sourceGroupId);

  if (availableGroups.length === 0) {
    const empty = document.createElement("div");
    empty.className = "disabled";
    empty.textContent = window.t ? window.t("noOtherGroups") : "No other groups";
    moveToSubmenu.appendChild(empty);
    return;
  }

  availableGroups.forEach(group => {
    const option = document.createElement("div");
    option.textContent = group.name;
    option.dataset.targetGroupId = group.id;
    option.addEventListener("click", async (e) => {
      e.stopPropagation();
      await moveBookmarkToGroup(bookmarkId, group.id);
      contextMenu.classList.add("hidden");
      moveToSubmenu.classList.remove("show");
      contextTarget = null;
    });
    moveToSubmenu.appendChild(option);
  });
}

// Update context menu visibility based on group state
function updateContextMenuForGroup(groupTab) {
  const groupId = groupTab.dataset.groupId;

  const group = state.groups.find(g => g.id === groupId);

  const editBtn = contextMenu.querySelector('[data-action="edit"]');
  const deleteBtn = contextMenu.querySelector('[data-action="delete"]');
  const restoreBtn = contextMenu.querySelector('[data-action="restore"]');
  const deletePermanentBtn = contextMenu.querySelector('[data-action="delete-permanent"]');
  const refreshIconBtn = contextMenu.querySelector('[data-action="refresh-icon"]');
  const toggleExcludeIconBtn = contextMenu.querySelector('[data-action="toggle-exclude-icon"]');
  const togglePrivateBtn = contextMenu.querySelector('[data-action="toggle-private"]');
  const openNewTabBtn = contextMenu.querySelector('[data-action="open-new-tab"]');
  const copyUrlBtn = contextMenu.querySelector('[data-action="copy-url"]');
  const removeFromStackBtn = contextMenu.querySelector('[data-action="remove-from-stack"]');
  const unstackBtn = contextMenu.querySelector('[data-action="unstack"]');

  if (!group) return;

  if (moveToItem) moveToItem.classList.add("hidden");
  if (openNewTabBtn) openNewTabBtn.classList.add("hidden");
  if (copyUrlBtn) copyUrlBtn.classList.add("hidden");
  if (removeFromStackBtn) removeFromStackBtn.classList.add("hidden");
  if (unstackBtn) unstackBtn.classList.add("hidden");
  if (toggleExcludeIconBtn) toggleExcludeIconBtn.classList.add("hidden");
  if (togglePrivateBtn) togglePrivateBtn.classList.add("hidden");

  // Show/hide based on deleted status
  if (group.deleted) {
    // Group is deleted: show restore and delete-permanent, hide edit and delete
    if (editBtn) editBtn.classList.add("hidden");
    if (deleteBtn) deleteBtn.classList.add("hidden");
    if (restoreBtn) restoreBtn.classList.remove("hidden");
    if (deletePermanentBtn) deletePermanentBtn.classList.remove("hidden");
    if (refreshIconBtn) refreshIconBtn.classList.add("hidden");
  } else {
    // Group is not deleted: show edit and delete, hide restore and delete-permanent
    if (editBtn) editBtn.classList.remove("hidden");
    if (deleteBtn) deleteBtn.classList.remove("hidden");
    if (restoreBtn) restoreBtn.classList.add("hidden");
    if (deletePermanentBtn) deletePermanentBtn.classList.add("hidden");
    if (refreshIconBtn) refreshIconBtn.classList.add("hidden");
    if (togglePrivateBtn) {
      togglePrivateBtn.classList.remove("hidden");
      const priv = isItemPrivate(groupId);
      const tFn = window.t || (k => k);
      const labelKey = priv ? "removePrivateFlag" : "markAsPrivate";
      const fallback = priv ? "Remove private flag" : "Mark as private";
      const translated = tFn(labelKey);
      togglePrivateBtn.textContent = `🕶️ ${translated && translated !== labelKey ? translated : fallback}`;
    }
  }
}

// Click outside to close menu
document.addEventListener("click", e => {
  if (!e.target.closest("#context-menu") && !e.target.closest("#context-move-to-submenu")) {
    contextMenu.classList.add("hidden");
    if (moveToSubmenu) moveToSubmenu.classList.remove("show");
    contextTarget = null;
  }
});

// Click on menu item
contextMenu.addEventListener("click", async e => {
  const actionEl = e.target.closest("[data-action]");
  const action = actionEl?.dataset.action;
  if (!action || !contextTarget) return;

  const target = contextTarget;
  contextMenu.classList.add("hidden");
  if (moveToSubmenu) moveToSubmenu.classList.remove("show");
  contextTarget = null;

  if (target.classList.contains("group-tab")) {
    await handleGroupContext(action, target);
  } else if (target.classList.contains("bookmark-tile")) {
    await handleBookmarkContext(action, target);
  }
});