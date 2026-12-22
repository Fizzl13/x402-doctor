"use strict";
// One finger on a 3D view that sits in a page that scrolls: sideways turns the view, up and down scrolls the page. Two
// fingers go to OrbitControls (zoom and tilt). Without this OrbitControls keeps every touch, and a phone can't scroll past
// the view. zone is the canvas, or the box around it when labels lie on it (a swipe that starts on a label turns too); it
// needs touch-action: pan-y in the CSS. getControls() gives the OrbitControls, onStart runs at every one-finger touch.
window.fingerTurn = function (zone, getControls, onStart) {
  const opts = { passive: true, capture: true }; // before OrbitControls' own listeners
  const one = (e) => e.touches.length === 1;
  let x = null, x0 = 0, y0 = 0, way = "", resume = false; // way: "" not known yet, "turn", or "scroll" (then the view keeps still)
  const from = (e) => { x = x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; };
  const hold = () => { const c = getControls(); if (c && c.autoRotate) { c.autoRotate = false; resume = true; } }; // no turning under a finger
  const release = () => { const c = getControls(); if (c && resume) c.autoRotate = true; resume = false; };
  zone.addEventListener("touchstart", (e) => {
    x = null; way = "";
    if (!one(e)) return;
    e.stopImmediatePropagation();
    if (onStart) onStart();
    hold(); from(e);
  }, opts);
  zone.addEventListener("touchmove", (e) => {
    if (!one(e)) return;
    e.stopImmediatePropagation();
    const now = e.touches[0].clientX, dx = Math.abs(now - x0), dy = Math.abs(e.touches[0].clientY - y0), controls = getControls();
    if (x === null || !controls || way === "scroll") return;
    if (!way) { if (Math.max(dx, dy) < 12) return; way = dy > dx ? "scroll" : "turn"; if (way === "scroll") return; }
    // A swipe over the whole width is half a turn.
    const a = ((x - now) / Math.max(1, zone.clientWidth)) * Math.PI, p = controls.object.position, t = controls.target;
    const px = p.x - t.x, pz = p.z - t.z;
    p.x = t.x + px * Math.cos(a) + pz * Math.sin(a); p.z = t.z - px * Math.sin(a) + pz * Math.cos(a);
    x = now;
  }, opts);
  zone.addEventListener("touchend", (e) => {
    if (one(e)) { from(e); way = "turn"; hold(); } else x = null; // one finger left after a pinch: it turns on from where it is
    if (![...e.touches].some((t) => zone.contains(t.target))) release(); // a finger elsewhere on the page doesn't count
  }, opts);
  zone.addEventListener("touchcancel", () => { x = null; release(); }, opts);
};
