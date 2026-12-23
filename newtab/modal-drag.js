// Generic drag-to-move support for .modal > .modal-content and .stack-popover-backdrop > .stack-popover-card dialogs.

const INTERACTIVE_SELECTOR = [
  "button",
  "a",
  "input",
  "textarea",
  "select",
  "option",
  "label",
  "summary",
  "[contenteditable='true']",
  "[role='button']",
  "[draggable='true']",
  ".bookmark-tile"
].join(", ");
const TEXT_CONTENT_SELECTOR = "p, li, pre, code, td, th, .selectable";
const DIALOG_CONTENT_SELECTOR = ".modal > .modal-content, .stack-popover-backdrop > .stack-popover-card";

/**
 * Clamp modal translation offset so the modal header stays reachable inside the viewport.
 */
export function clampModalDragOffset({
  startX = 0,
  startY = 0,
  dx = 0,
  dy = 0,
  rect,
  viewportWidth = 1280,
  viewportHeight = 800
}) {
  if (!rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.top)) {
    return { x: Math.round(startX + dx), y: Math.round(startY + dy) };
  }
  const width = Math.max(0, Number(rect.width) || 0);
  const height = Math.max(0, Number(rect.height) || 0);
  const baseLeft = rect.left - startX;
  const baseTop = rect.top - startY;

  const minVisibleX = Math.min(120, width);
  const minLeft = minVisibleX - width;
  const maxLeft = Math.max(minLeft, viewportWidth - minVisibleX);

  const minTop = 8;
  const minVisibleHeaderY = Math.min(56, height || 56);
  const maxTop = Math.max(minTop, viewportHeight - minVisibleHeaderY);

  const rawLeft = baseLeft + startX + dx;
  const rawTop = baseTop + startY + dy;

  const clampedLeft = Math.min(maxLeft, Math.max(minLeft, rawLeft));
  const clampedTop = Math.min(maxTop, Math.max(minTop, rawTop));

  return {
    x: Math.round(clampedLeft - baseLeft),
    y: Math.round(clampedTop - baseTop)
  };
}

const activeDragCancelListeners = new Set();

export function resetModalPosition(modalEl) {
  if (!modalEl) return;
  const contents = (modalEl.classList?.contains("modal-content") || modalEl.classList?.contains("stack-popover-card"))
    ? [modalEl]
    : [...modalEl.querySelectorAll(".modal-content, .stack-popover-card")];
  for (const content of contents) {
    for (const cancelActive of activeDragCancelListeners) {
      cancelActive(content);
    }
    if (content.style.transform) content.style.transform = "";
    if (content.classList.contains("is-dragging")) {
      content.classList.remove("is-dragging");
    }
    if (content.dataset && "dragX" in content.dataset) delete content.dataset.dragX;
    if (content.dataset && "dragY" in content.dataset) delete content.dataset.dragY;
  }
}

let modalsCssReady = false;
let modalsCssPromise = null;

export function ensureModalsCssLoaded() {
  if (modalsCssReady || typeof document === "undefined" || !document.head) {
    modalsCssReady = true;
    return Promise.resolve();
  }
  if (modalsCssPromise) return modalsCssPromise;

  modalsCssPromise = new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      modalsCssReady = true;
      resolve();
    };

    let link = document.getElementById("simpledial-modals-css");
    if (!link) {
      link = document.createElement("link");
      link.id = "simpledial-modals-css";
      link.rel = "stylesheet";
      link.href = "modals.css";
      link.addEventListener("load", finish, { once: true });
      link.addEventListener("error", finish, { once: true });
      const styleLink = document.head.querySelector('link[rel="stylesheet"][href$="style.css"]');
      if (styleLink) {
        styleLink.before(link);
      } else {
        document.head.appendChild(link);
      }
    } else if (link.sheet) {
      finish();
      return;
    } else {
      link.addEventListener("load", finish, { once: true });
      link.addEventListener("error", finish, { once: true });
    }
    setTimeout(finish, 150);
  });

  return modalsCssPromise;
}

export function openModal(modalEl) {
  if (!modalEl) return;
  const needsCssWait = !modalsCssReady && typeof document !== "undefined" && !!document.head;
  if (needsCssWait && modalEl.style) {
    modalEl.style.visibility = "hidden";
  }
  const cssPromise = ensureModalsCssLoaded();
  resetModalPosition(modalEl);
  modalEl.classList?.remove("hidden");
  if (modalEl.hasAttribute?.("hidden")) {
    modalEl.removeAttribute("hidden");
  }
  if (needsCssWait) {
    void cssPromise.finally(() => {
      if (modalEl.style) {
        modalEl.style.visibility = "";
      }
    });
  }
}

export function closeModal(modalEl) {
  if (!modalEl) return;
  modalEl.classList?.add("hidden");
  resetModalPosition(modalEl);
}

export function isTopmostOpenModal(modalEl) {
  if (!modalEl || modalEl.classList?.contains("hidden")) return false;
  if (typeof document === "undefined") return true;
  const openModals = Array.from(document.querySelectorAll(".modal:not(.hidden)"));
  if (openModals.length <= 1) return true;
  const getZ = (el) => {
    const raw = typeof getComputedStyle === "function" ? getComputedStyle(el).zIndex : "";
    const num = parseInt(raw, 10);
    return Number.isFinite(num) ? num : 0;
  };
  let top = openModals[0];
  let topZ = getZ(top);
  for (let i = 1; i < openModals.length; i++) {
    const candidate = openModals[i];
    const candidateZ = getZ(candidate);
    if (candidateZ >= topZ) {
      top = candidate;
      topZ = candidateZ;
    }
  }
  return top === modalEl;
}

export function initDraggableModals() {
  if (typeof document === "undefined") return;

  let activeDrag = null;
  let suppressNextBackdropClick = false;

  activeDragCancelListeners.add((resetContent) => {
    if (!activeDrag || activeDrag.modalContent !== resetContent) return;
    try {
      if (activeDrag.handle.hasPointerCapture?.(activeDrag.pointerId)) {
        activeDrag.handle.releasePointerCapture(activeDrag.pointerId);
      }
    } catch {
      // Ignore if pointer capture already released
    }
    activeDrag = null;
    suppressNextBackdropClick = false;
    document.body?.classList?.remove("modal-dragging");
  });

  const findHandle = (target, event = null) => {
    if (!(target instanceof Element)) return null;
    if (target.closest(INTERACTIVE_SELECTOR)) return null;
    if (target.closest(TEXT_CONTENT_SELECTOR)) return null;
    const modalContent = target.closest(DIALOG_CONTENT_SELECTOR);
    if (!modalContent || modalContent.classList.contains("maximized")) return null;
    // Don't hijack scrollbar clicks on scrollable containers (inline elements report clientWidth/Height = 0)
    if (
      event &&
      target.clientWidth > 0 &&
      target.clientHeight > 0 &&
      (
        (target.scrollHeight > target.clientHeight && event.offsetX > target.clientWidth) ||
        (target.scrollWidth > target.clientWidth && event.offsetY > target.clientHeight)
      )
    ) {
      return null;
    }
    return { modalContent, handle: target };
  };

  document.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    const found = findHandle(e.target, e);
    if (!found) return;

    const { modalContent, handle } = found;
    const startX = Number(modalContent.dataset.dragX) || 0;
    const startY = Number(modalContent.dataset.dragY) || 0;

    activeDrag = {
      modalContent,
      handle,
      pointerId: e.pointerId,
      originClientX: e.clientX,
      originClientY: e.clientY,
      startX,
      startY,
      rect: modalContent.getBoundingClientRect(),
      moved: false
    };
  });

  document.addEventListener("pointermove", (e) => {
    if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
    const dx = e.clientX - activeDrag.originClientX;
    const dy = e.clientY - activeDrag.originClientY;
    if (!activeDrag.moved && Math.hypot(dx, dy) < 4) return;

    if (!activeDrag.moved) {
      activeDrag.moved = true;
      activeDrag.modalContent.classList.add("is-dragging");
      document.body.classList.add("modal-dragging");
      try {
        activeDrag.handle.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore if pointer cannot be captured
      }
    }

    const next = clampModalDragOffset({
      startX: activeDrag.startX,
      startY: activeDrag.startY,
      dx,
      dy,
      rect: activeDrag.rect,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight
    });

    activeDrag.modalContent.dataset.dragX = String(next.x);
    activeDrag.modalContent.dataset.dragY = String(next.y);
    activeDrag.modalContent.style.transform = `translate(${next.x}px, ${next.y}px)`;
  });

  const finishDrag = (e) => {
    if (!activeDrag || (e && e.pointerId !== undefined && e.pointerId !== activeDrag.pointerId)) return;
    if (activeDrag.moved) {
      suppressNextBackdropClick = true;
      setTimeout(() => {
        suppressNextBackdropClick = false;
      }, 0);
      try {
        if (activeDrag.handle.hasPointerCapture?.(activeDrag.pointerId)) {
          activeDrag.handle.releasePointerCapture(activeDrag.pointerId);
        }
      } catch {
        // Ignore if pointer capture already released
      }
    }
    activeDrag.modalContent.classList.remove("is-dragging");
    document.body.classList.remove("modal-dragging");
    activeDrag = null;
  };

  document.addEventListener("pointerup", finishDrag);
  document.addEventListener("pointercancel", finishDrag);
  window.addEventListener("blur", () => finishDrag());

  window.addEventListener("resize", () => {
    for (const content of document.querySelectorAll(DIALOG_CONTENT_SELECTOR)) {
      if (content.dataset.dragX === undefined && content.dataset.dragY === undefined) continue;
      const parent = content.parentElement;
      if (!parent || parent.classList.contains("hidden") || parent.hasAttribute("hidden")) continue;
      const startX = Number(content.dataset.dragX) || 0;
      const startY = Number(content.dataset.dragY) || 0;
      const next = clampModalDragOffset({
        startX,
        startY,
        dx: 0,
        dy: 0,
        rect: content.getBoundingClientRect(),
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight
      });
      content.dataset.dragX = String(next.x);
      content.dataset.dragY = String(next.y);
      content.style.transform = `translate(${next.x}px, ${next.y}px)`;
    }
  });

  document.addEventListener("click", (e) => {
    if (!suppressNextBackdropClick) return;
    suppressNextBackdropClick = false;
    if (
      e.target instanceof Element &&
      (e.target.classList.contains("modal") || e.target.classList.contains("stack-popover-backdrop"))
    ) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
  }, true);

  document.addEventListener("dblclick", (e) => {
    const found = findHandle(e.target);
    if (!found) return;
    resetModalPosition(found.modalContent);
  });
}
