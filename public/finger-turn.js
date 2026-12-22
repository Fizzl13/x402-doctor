"use strict";
// One finger on a 3D view that sits in a page that scrolls: sideways turns the view, up and down scrolls the page. Two
// fingers go to OrbitControls (zoom and move). Without this OrbitControls keeps every touch, and a phone can't scroll past
// the view. zone is the canvas, or the box around it when labels lie on it (a swipe that starts on a label turns too); it
// needs touch-action: pan-y in the CSS. getControls() gives the OrbitControls, onStart runs at every one-finger touch.
window.fingerTurn = function (zone, getControls, onStart) {
  const opts = { passive: true, capture: true }; // before OrbitControls' own listeners on the canvas
  const one = (e) => e.touches.length === 1;
  let x = null;
  zone.addEventListener("touchstart", (e) => {
    x = one(e) ? e.touches[0].clientX : null;
    if (one(e)) { e.stopImmediatePropagation(); if (onStart) onStart(); }
  }, opts);
  zone.addEventListener("touchmove", (e) => {
    if (!one(e)) return;
    e.stopImmediatePropagation();
    const now = e.touches[0].clientX, controls = getControls();
    if (x !== null && controls) {
      // A swipe over the whole width is half a turn.
      const a = ((x - now) / Math.max(1, zone.clientWidth)) * Math.PI, p = controls.object.position, t = controls.target;
      const dx = p.x - t.x, dz = p.z - t.z;
      p.x = t.x + dx * Math.cos(a) + dz * Math.sin(a); p.z = t.z - dx * Math.sin(a) + dz * Math.cos(a);
    }
    x = now;
  }, opts);
  zone.addEventListener("touchend", (e) => { x = one(e) ? e.touches[0].clientX : null; }, opts);
  zone.addEventListener("touchcancel", () => { x = null; }, opts);
};
