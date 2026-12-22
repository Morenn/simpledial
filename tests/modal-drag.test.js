import assert from "node:assert/strict";
import test from "node:test";
import { clampModalDragOffset, resetModalPosition, openModal, closeModal } from "../newtab/modal-drag.js";

test("clampModalDragOffset keeps modal header within viewport bounds", () => {
  const rect = { left: 440, top: 200, width: 400, height: 300 };

  // Normal move inside viewport
  assert.deepEqual(
    clampModalDragOffset({ startX: 0, startY: 0, dx: 50, dy: -40, rect, viewportWidth: 1280, viewportHeight: 800 }),
    { x: 50, y: -40 }
  );

  // Cannot drag header above top of viewport (minTop = 8)
  const clampedTop = clampModalDragOffset({
    startX: 0,
    startY: 0,
    dx: 0,
    dy: -500,
    rect,
    viewportWidth: 1280,
    viewportHeight: 800
  });
  assert.equal(rect.top + clampedTop.y, 8);

  // Cannot drag header below bottom of viewport (viewportHeight - 56 = 744)
  const clampedBottom = clampModalDragOffset({
    startX: 0,
    startY: 0,
    dx: 0,
    dy: 900,
    rect,
    viewportWidth: 1280,
    viewportHeight: 800
  });
  assert.equal(rect.top + clampedBottom.y, 744);

  // Keeps at least 120px visible on left/right edges
  const clampedLeft = clampModalDragOffset({
    startX: 0,
    startY: 0,
    dx: -1000,
    dy: 0,
    rect,
    viewportWidth: 1280,
    viewportHeight: 800
  });
  assert.equal(rect.left + clampedLeft.x + rect.width, 120);

  const clampedRight = clampModalDragOffset({
    startX: 0,
    startY: 0,
    dx: 1500,
    dy: 0,
    rect,
    viewportWidth: 1280,
    viewportHeight: 800
  });
  assert.equal(rect.left + clampedRight.x, 1280 - 120);
});

test("resetModalPosition does not touch classList when is-dragging is absent", () => {
  let removeCalls = 0;
  const classes = new Set(["modal-content", "maximized"]);
  const content = {
    style: { transform: "translate(10px, 20px)" },
    dataset: { dragX: "10", dragY: "20" },
    classList: {
      contains: (c) => classes.has(c),
      remove: (c) => {
        removeCalls++;
        classes.delete(c);
      }
    }
  };

  resetModalPosition(content);

  assert.equal(content.style.transform, "");
  assert.equal("dragX" in content.dataset, false);
  assert.equal("dragY" in content.dataset, false);
  assert.equal(removeCalls, 0);

  // When is-dragging is present, it removes it once
  classes.add("is-dragging");
  resetModalPosition(content);
  assert.equal(removeCalls, 1);
  assert.equal(classes.has("is-dragging"), false);
});

test("openModal and closeModal toggle visibility and reset modal position", () => {
  const modalClasses = new Set(["hidden"]);
  const contentClasses = new Set(["modal-content", "is-dragging"]);
  let removedHiddenAttr = false;
  const content = {
    style: { transform: "translate(50px, 60px)" },
    dataset: { dragX: "50", dragY: "60" },
    classList: {
      contains: (c) => contentClasses.has(c),
      remove: (c) => contentClasses.delete(c)
    }
  };
  const modal = {
    classList: {
      add: (c) => modalClasses.add(c),
      remove: (c) => modalClasses.delete(c),
      contains: (c) => modalClasses.has(c)
    },
    hasAttribute: (a) => a === "hidden" && !removedHiddenAttr,
    removeAttribute: (a) => {
      if (a === "hidden") removedHiddenAttr = true;
    },
    querySelectorAll: () => [content]
  };

  openModal(modal);
  assert.equal(modalClasses.has("hidden"), false);
  assert.equal(removedHiddenAttr, true);
  assert.equal(content.style.transform, "");
  assert.equal("dragX" in content.dataset, false);
  assert.equal("dragY" in content.dataset, false);
  assert.equal(contentClasses.has("is-dragging"), false);

  content.style.transform = "translate(15px, 25px)";
  content.dataset.dragX = "15";
  content.dataset.dragY = "25";

  closeModal(modal);
  assert.equal(modalClasses.has("hidden"), true);
  assert.equal(content.style.transform, "");
  assert.equal("dragX" in content.dataset, false);
  assert.equal("dragY" in content.dataset, false);
});
