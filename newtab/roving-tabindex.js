export function isVisibleElement(el) {
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

export function getVisibleGroupTabs() {
  const header = document.getElementById("groups-header");
  if (!header) return [];
  return Array.from(header.querySelectorAll(".group-tab")).filter(isVisibleElement);
}

export function getVisibleBookmarkTiles() {
  const stackPopover = document.getElementById("stack-popover");
  if (stackPopover && !stackPopover.classList.contains("hidden")) {
    return Array.from(stackPopover.querySelectorAll(".stack-popover-grid .bookmark-tile")).filter(isVisibleElement);
  }
  const tiles = [];
  const sectionsContainer = document.getElementById("sections-container");
  if (sectionsContainer && !sectionsContainer.classList.contains("hidden")) {
    tiles.push(...sectionsContainer.querySelectorAll(".bookmark-tile"));
  }
  const grid = document.getElementById("bookmarks-grid");
  if (grid) {
    tiles.push(...grid.querySelectorAll(".bookmark-tile"));
  }
  return tiles.filter(isVisibleElement);
}

export function syncRovingTabIndex() {
  if (typeof document === "undefined") return;
  const groupTabs = getVisibleGroupTabs();
  if (groupTabs.length > 0) {
    const activeTab = groupTabs.find(t => t.classList.contains("active")) || groupTabs[0];
    groupTabs.forEach(t => {
      t.tabIndex = t === activeTab ? 0 : -1;
    });
  }
  const bookmarkTiles = getVisibleBookmarkTiles();
  if (bookmarkTiles.length > 0) {
    const current = bookmarkTiles.find(t => t === document.activeElement) || bookmarkTiles[0];
    bookmarkTiles.forEach(t => {
      t.tabIndex = t === current ? 0 : -1;
    });
  }
}
