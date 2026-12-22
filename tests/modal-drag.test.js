import assert from "node:assert/strict";
import test from "node:test";
import { clampModalDragOffset, resetModalPosition } from "../newtab/modal-drag.js";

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
