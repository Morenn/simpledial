import { loadConfig, saveConfig } from "./config.js";
import {
  getWidgetGroupMemberIds,
  normalizeWidgetOrder,
  moveWidgetGroupInOrder
} from "./widgets/shared.js";

const WIDGET_DRAG_MIME = "application/x-simpledial-widget";

const BUILTIN_SPACE_FIELDS = {
  groups: "groupsSpace",
  search: "searchSpace",
  manage: "manageSpace",
  syncStatus: "syncStatusSpace",
  dateTime: "dateTimeSpace",
  shortcutPalette: "shortcutPaletteSpace",
  bookmarksCount: "bookmarksCountSpace",
  storageUsage: "storageUsageSpace",
  tabCollections: "tabCollectionsSpace"
};

const DROP_CONTAINER_SPECS = [
  { id: "top-bar", space: "header", centerPos: null },
  { id: "left-space", space: "left", centerPos: null },
  { id: "center-space-widgets", space: "center", centerPos: "before" },
  { id: "center-space-bottom-widgets", space: "center", centerPos: "after" },
  { id: "right-space", space: "right", centerPos: null },
  { id: "footer-widgets", space: "footer", centerPos: null }
];

const INTERACTIVE_SELECTOR = "input, textarea, select, [contenteditable='true'], .group-tab, .bookmark-tile, .modal, #context-menu, #stack-popover";

let widgetDragInitialized = false;
let activeWidgetDrag = null;
let onApplyLayout = null;
let widgetDropQueue = Promise.resolve();

function toElement(node) {
  if (!node) return null;
  return node instanceof Element ? node : (node.parentElement || null);
}

function isTilesLocked() {
  return typeof document !== "undefined" && Boolean(document.body?.classList.contains("tiles-locked"));
}

function clearDropIndicators() {
  if (typeof document === "undefined") return;
  document.querySelectorAll(".widget-drop-target-active").forEach(el => {
    el.classList.remove("widget-drop-target-active");
  });
  document.querySelectorAll(".widget-drop-before, .widget-drop-after").forEach(el => {
    el.classList.remove("widget-drop-before", "widget-drop-after");
  });
}

function finishWidgetDrag() {
  if (activeWidgetDrag?.el) {
    activeWidgetDrag.el.classList.remove("widget-is-dragging");
  }
  activeWidgetDrag = null;
  clearDropIndicators();
  if (typeof document !== "undefined") {
    document.body?.classList.remove("widget-dragging");
  }
}

export function syncWidgetDragState() {
  if (typeof document === "undefined") return;
  const locked = isTilesLocked();
  document.querySelectorAll("[data-widget-key]").forEach(el => {
    const disabled = el.dataset.space === "disabled";
    el.draggable = !locked && !disabled;
  });
  if (activeWidgetDrag && (locked || !activeWidgetDrag.el?.isConnected)) {
    finishWidgetDrag();
  }
}

function getDropSpecForTarget(target) {
  const el = toElement(target);
  if (!el) return null;
  for (const spec of DROP_CONTAINER_SPECS) {
    const container = document.getElementById(spec.id);
    if (!container) continue;
    if (container === el || container.contains(el)) {
      return { ...spec, container };
    }
  }
  // Allow dropping anywhere on the revealed #page-footer bar during widget drag
  const pageFooter = document.getElementById("page-footer");
  const footerWidgets = document.getElementById("footer-widgets");
  if (pageFooter && footerWidgets && (el === pageFooter || pageFooter.contains(el))) {
    return { id: "footer-widgets", space: "footer", centerPos: null, container: footerWidgets };
  }
  return null;
}

function getInsertAnchor(container, clientX, clientY, movingKey, movingGroupKey, isHorizontal) {
  const siblings = Array.from(container.children).filter(child =>
    child instanceof HTMLElement
    && !child.classList.contains("widget-row-break")
    && child.dataset.widgetKey
    && child.dataset.widgetKey !== movingKey
    && (!movingGroupKey || child.dataset.widgetGroupKey !== movingGroupKey)
    && child.style.display !== "none"
  );
  if (siblings.length === 0) return { targetKey: null, position: null, anchorEl: null };

  for (const el of siblings) {
    const rect = el.getBoundingClientRect();
    const before = isHorizontal
      ? clientX < rect.left + rect.width / 2
      : clientY < rect.top + rect.height / 2;
    if (before) {
      return { targetKey: el.dataset.widgetKey, position: "before", anchorEl: el };
    }
  }
  const last = siblings[siblings.length - 1];
  return { targetKey: last.dataset.widgetKey, position: "after", anchorEl: last };
}

function applyWidgetSpaceChange(config, movingKey, targetSpace) {
  if (!config.appearance) config.appearance = {};
  if (Object.prototype.hasOwnProperty.call(BUILTIN_SPACE_FIELDS, movingKey)) {
    config.appearance[BUILTIN_SPACE_FIELDS[movingKey]] = targetSpace;
    return;
  }
  const customWidgets = Array.isArray(config.appearance.customWidgets)
    ? config.appearance.customWidgets
    : [];
  const memberIds = new Set(getWidgetGroupMemberIds(movingKey, customWidgets));
  if (memberIds.size === 0) memberIds.add(movingKey);
  config.appearance.customWidgets = customWidgets.map(cw =>
    cw && cw.id && memberIds.has(cw.id)
      ? { ...cw, space: targetSpace }
      : cw
  );
}

function queueWidgetDropMutation(fn) {
  const next = widgetDropQueue.then(fn, fn);
  widgetDropQueue = next.catch(() => {});
  return next;
}

export function initWidgetDrag(applyLayoutFn = null) {
  if (typeof applyLayoutFn === "function") {
    onApplyLayout = applyLayoutFn;
  }
  syncWidgetDragState();
  if (widgetDragInitialized || typeof document === "undefined") return;
  widgetDragInitialized = true;

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && activeWidgetDrag) {
      finishWidgetDrag();
    }
  });

  document.addEventListener("dragstart", (e) => {
    if (isTilesLocked()) return;
    const target = toElement(e.target);
    if (!target) return;
    if (target.closest(INTERACTIVE_SELECTOR)) return;

    const widgetEl = target.closest("[data-widget-key]");
    if (!widgetEl || widgetEl.dataset.space === "disabled") return;
    const key = widgetEl.dataset.widgetKey;
    if (!key) return;

    activeWidgetDrag = {
      key,
      groupKey: widgetEl.dataset.widgetGroupKey || key,
      el: widgetEl
    };
    widgetEl.classList.add("widget-is-dragging");
    document.body?.classList.add("widget-dragging");
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      try {
        e.dataTransfer.setData(WIDGET_DRAG_MIME, key);
        e.dataTransfer.setData("text/plain", key);
      } catch {
        // Ignore restricted dataTransfer implementations
      }
    }
  });

  document.addEventListener("dragover", (e) => {
    if (!activeWidgetDrag) return;
    if (isTilesLocked() || !activeWidgetDrag.el?.isConnected) {
      finishWidgetDrag();
      return;
    }
    const spec = getDropSpecForTarget(e.target);
    if (!spec) {
      clearDropIndicators();
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    clearDropIndicators();
    spec.container.classList.add("widget-drop-target-active");

    const isHorizontal = spec.space === "header" || spec.space === "center" || spec.space === "footer";
    const { anchorEl, position } = getInsertAnchor(
      spec.container,
      e.clientX,
      e.clientY,
      activeWidgetDrag.key,
      activeWidgetDrag.groupKey,
      isHorizontal
    );
    if (anchorEl && position) {
      anchorEl.classList.add(position === "before" ? "widget-drop-before" : "widget-drop-after");
    }
  });

  document.addEventListener("drop", (e) => {
    if (!activeWidgetDrag) return;
    if (isTilesLocked() || !activeWidgetDrag.el?.isConnected) {
      finishWidgetDrag();
      return;
    }
    const spec = getDropSpecForTarget(e.target);
    const { key: movingKey, groupKey: movingGroupKey } = activeWidgetDrag;
    if (!spec) {
      finishWidgetDrag();
      return;
    }
    e.preventDefault();
    e.stopPropagation();

    const isHorizontal = spec.space === "header" || spec.space === "center" || spec.space === "footer";
    const { targetKey, position } = getInsertAnchor(
      spec.container,
      e.clientX,
      e.clientY,
      movingKey,
      movingGroupKey,
      isHorizontal
    );
    finishWidgetDrag();

    void queueWidgetDropMutation(async () => {
      try {
        const config = await loadConfig();
        if (!config.appearance) config.appearance = {};
        const customWidgets = Array.isArray(config.appearance.customWidgets)
          ? config.appearance.customWidgets
          : [];
        applyWidgetSpaceChange(config, movingKey, spec.space);

        const baseOrder = normalizeWidgetOrder(config.appearance.widgetOrder, customWidgets);
        let nextOrder = baseOrder;
        if (targetKey && position) {
          nextOrder = moveWidgetGroupInOrder(baseOrder, movingKey, targetKey, customWidgets, { position });
        } else if (spec.space === "center" && spec.centerPos) {
          nextOrder = moveWidgetGroupInOrder(baseOrder, movingKey, "bookmarks", customWidgets, {
            position: spec.centerPos
          });
        }
        config.appearance.widgetOrder = nextOrder;
        await saveConfig(config);
        if (typeof onApplyLayout === "function") {
          await onApplyLayout(config);
        }
      } catch (err) {
        console.warn("Widget drag-and-drop move failed", err);
      }
    });
  });

  document.addEventListener("dragend", () => {
    if (activeWidgetDrag) {
      finishWidgetDrag();
    }
  });
}
