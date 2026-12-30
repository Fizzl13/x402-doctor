// The canal houses of Trust City. No models: every house is built from its own numbers (width, height, windows, gable, colours),
// so no two in a row are alike. The walls are plain shapes; windows, doors, sashes and the rooms behind them are worked out per pixel.
// Gables as in the centre of Amsterdam: step, neck, bell, spout and cornice, and stone palaces for the largest sellers.
import * as THREE from '../vendor/three-town.js?v=1';
import { hash } from './plan.js?v=3';
const V3 = THREE.Vector3, C = THREE.Color, clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const GABLES = ['step', 'neck', 'bell', 'spout', 'cornice', 'palace'];
export const KIND = { WALL: 0, SIDE: 1, TILE: 2, STONE: 3, WOOD: 4, STEP: 5, GLASSY: 6, SLATE: 7, METAL: 8, ROAD: 9, LIGHT: 10, DIAL: 11, GOLD: 12, COPPER: 13 };
const { WALL, SIDE, TILE, STONE, WOOD, STEP, GLASSY, SLATE, METAL } = KIND;
const BRICK = ['#6f4a3a', '#5f4034', '#7d5342', '#553a32', '#8a6148', '#4a3431', '#8f6a50', '#6a4c40', '#74483d', '#5a463d', '#93745a', '#6e5648', '#3b3532', '#2c3532', '#383d42', '#7b5a45'],
  PLASTER = ['#d9cfb8', '#cbbfa3', '#d6c08e', '#bfae90', '#cfc6b8', '#a9b0aa', '#c98f6a', '#b9a68c', '#e2dccd'],
  PAINT = ['#12352b', '#1a2f2a', '#5a1917', '#1b3550', '#2a2d2e', '#6b4a1d', '#0f4038', '#3f1f1c', '#20404a', '#a87a2c', '#d8d2c2'];
const lin = (h) => { const c = new C(h); return [c.r, c.g, c.b]; };

// What a house looks like follows from its seed and its size, so it looks the same every day.
export function style(h) {
  const r = (k) => hash(h.seed * 971.3 + k * 7.77), palace = h.w > 15 || h.n >= 700;
  let g = palace ? 5 : 0; if (!palace) { const x = r(1); g = h.w > 10.5 ? (x < .7 ? 4 : 0) : h.n < 2 ? (x < .22 ? 0 : x < .38 ? 1 : x < .60 ? 2 : x < .80 ? 3 : 4) : x < .19 ? 0 : x < .41 ? 1 : x < .63 ? 2 : x < .74 ? 3 : 4; }
  const plaster = g === 5 || (g !== 0 && g !== 3 && r(2) < .20), tint = lin(plaster ? (g === 5 ? ['#cfc4ab', '#d8d0bd', '#c4b698', '#bfb39c'][Math.floor(r(3) * 4)] : PLASTER[Math.floor(r(3) * PLASTER.length)]) : BRICK[Math.floor(r(3) * BRICK.length)]), j = .88 + .24 * r(4);
  const ware = g === 3 && r(5) < .75, shop = !ware && g !== 5 && r(6) < .42, paint = lin(ware ? ['#5a1917', '#12352b', '#7a5320', '#1b3550'][Math.floor(r(7) * 4)] : PAINT[Math.floor(r(7) * PAINT.length)]);
  const stoop = !shop && !ware && g !== 5 && h.w > 4.9 && r(8) < .7 ? .85 : ware || shop ? .12 : .2, g0 = clamp(h.h * .285, 2.95, 4.5) + (stoop > .5 ? .5 : 0);
  const cols = g === 5 && h.cols % 2 === 0 ? h.cols + 1 : h.cols, door = g === 5 ? (cols - 1) / 2 : shop ? 0 : r(9) < .5 ? 0 : cols - 1;
  return { g, plaster, tint: tint.map((v) => v * j), paint, ware, shop, stoop, g0, cols, door, sash: ware ? 3 : g === 4 && r(10) < .5 ? 2 : r(10) < .62 ? 0 : 1, r };
}

// ---------- a growing list of triangles
// Once the graphics card has the numbers, the page lets go of its own copy (about 130 MB for the whole city).
const free = (a) => a.onUpload(function () { this.array = null; });
export class Buf {
  constructor() { this.n = 0; this.P = new Float32Array(3e5); this.N = new Int8Array(4e5); this.U = new Int16Array(2e5); this.K = new Uint16Array(2e5); }
  room(k) { if ((this.n + k) * 3 <= this.P.length) return; for (const f of ['P', 'N', 'U', 'K']) { const a = new this[f].constructor(this[f].length * 2); a.set(this[f]); this[f] = a; } }
  tri(a, b, c, ua, ub, uc, kind) {
    const x = b[0] - a[0], y = b[1] - a[1], z = b[2] - a[2], X = c[0] - a[0], Y = c[1] - a[1], Z = c[2] - a[2]; let i = y * Z - z * Y, j = z * X - x * Z, k = x * Y - y * X; const l = Math.hypot(i, j, k); if (l < 1e-9) return; i /= l; j /= l; k /= l;
    this.room(3); const h = this.h, nx = h.nz * i + h.nx * k, nz = -h.nx * i + h.nz * k;
    for (const [p, u] of [[a, ua], [b, ub], [c, uc]]) { const n = this.n++; this.P[n * 3] = h.x + h.nz * p[0] + h.nx * p[2]; this.P[n * 3 + 1] = p[1]; this.P[n * 3 + 2] = h.z - h.nx * p[0] + h.nz * p[2]; this.N[n * 4] = nx * 127; this.N[n * 4 + 1] = j * 127; this.N[n * 4 + 2] = nz * 127; this.U[n * 2] = u[0] * 100; this.U[n * 2 + 1] = u[1] * 100; this.K[n * 2] = h.i; this.K[n * 2 + 1] = kind; }
  }
  // four corners, anticlockwise seen from outside
  quad(a, b, c, d, kind, uv) { const f = uv || ((p) => [p[0] + this.h.w / 2, p[1]]), [ua, ub, uc, ud] = [a, b, c, d].map(f); this.tri(a, b, c, ua, ub, uc, kind); this.tri(a, c, d, ua, uc, ud, kind); }
  box(x0, x1, y0, y1, z0, z1, kind, skip = '') {
    const u = (p) => [p[0] + p[2] * .7, p[1] + p[2] * .3]; if (!skip.includes('f')) this.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], kind, u); if (!skip.includes('k')) this.quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], kind, u);
    if (!skip.includes('l')) this.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], kind, u); if (!skip.includes('r')) this.quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], kind, u); if (!skip.includes('t')) this.quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], kind, u); if (!skip.includes('b')) this.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], kind, u);
  }
  geometry() {
    const g = new THREE.BufferGeometry(), n = this.n; g.setAttribute('position', free(new THREE.BufferAttribute(this.P.slice(0, n * 3), 3))); g.setAttribute('normal', free(new THREE.BufferAttribute(this.N.slice(0, n * 4), 4, true))); g.setAttribute('aU', free(new THREE.BufferAttribute(this.U.slice(0, n * 2), 2))); g.setAttribute('aK', free(new THREE.BufferAttribute(this.K.slice(0, n * 2), 2))); g.computeBoundingSphere(); return g;
  }
}

// ---------- the outline of a gable: points from left to right, above the eaves
function outline(g, w, H, r) {
  const o = [], W = w / 2, m = (l) => [...l, ...l.slice().reverse().map(([x, y]) => [-x, y])];
  if (g === 0) { const n = w > 9 ? 6 : w > 5.5 ? 5 : 4, top = .55, rise = (W - top) * 1.18 / n, run = (W - top) / n; for (let i = 0; i < n; i++) o.push([-W + run * i, H + rise * (i + .55)], [-W + run * (i + 1), H + rise * (i + .55)]); o.push([-top, H + rise * (n + .8)]); return m(o); }
  if (g === 1) { const k = clamp(w * .27, 1.02, 2.1), h = clamp(w * .52, 2.1, 4.4), t = h * .22; o.push([-W, H + .25], [-W + .25, H + .25]); for (let i = 0; i <= 6; i++) { const a = i / 6 * Math.PI / 2; o.push([-k - (W - .25 - k) * (1 - Math.sin(a)), H + .25 + h * .72 * (1 - Math.cos(a)) + .12 * Math.sin(a * 2)]); } o.push([-k, H + h], [-k - .16, H + h], [-k - .16, H + h + .2]); if (r < .5) o.push([0, H + h + .2 + t + .35]); else for (let i = 1; i <= 5; i++) { const a = i / 5 * Math.PI / 2; o.push([-(k + .16) * Math.cos(a), H + h + .2 + (t + .2) * Math.sin(a)]); } const q = m(o); return q.filter((p, i) => !i || p[0] !== q[i - 1][0] || p[1] !== q[i - 1][1]); }
  if (g === 2) { const k = clamp(w * .20, .62, 1.6), h = clamp(w * .55, 2.1, 4.6); o.push([-W, H + .3]); for (let i = 1; i <= 9; i++) { const t = i / 9, s = t * t * (3 - 2 * t); o.push([-W + (W - k) * (t < .5 ? .5 * Math.pow(2 * t, 1.9) : 1 - .5 * Math.pow(2 - 2 * t, 1.9)) * 1, H + .3 + h * (.62 * t + .38 * s)]); } o.push([-k, H + h + .55]); for (let i = 1; i <= 4; i++) { const a = i / 4 * Math.PI / 2; o.push([-k * Math.cos(a), H + h + .55 + k * .62 * Math.sin(a)]); } const q = m(o); return q.filter((p, i) => !i || p[0] !== q[i - 1][0] || p[1] !== q[i - 1][1]); }
  const k = .52, h = W * 1.12; return m([[-W, H + .35], [-k, H + .35 + h * (W - k) / W], [-k, H + .35 + h * (W - k) / W + .85]]);
}

function house(b, h, s) {
  const w = h.w, W = w / 2, H = h.h, D = h.d, T = .34, r = s.r, side = (p) => [p[2] + D, p[1]]; b.h = h;
  // walls: front, both sides, back
  b.quad([-W, 0, 0], [W, 0, 0], [W, H, 0], [-W, H, 0], WALL); b.quad([W, 0, 0], [W, 0, -D], [W, H, -D], [W, H, 0], SIDE, side); b.quad([-W, 0, -D], [-W, 0, 0], [-W, H, 0], [-W, H, -D], SIDE, side); b.quad([W, 0, -D], [-W, 0, -D], [-W, H, -D], [W, H, -D], SIDE);
  const dark = (x0, x1, y0, y1, z0, z1, skip) => b.box(x0, x1, y0, y1, z0, z1, WOOD, skip); let ridge;
  if (s.g < 4) {
    const O = outline(s.g, w, H, r(20)), top = O.reduce((m, p) => Math.max(m, p[1]), 0), k = (x) => (s.g === 1 && Math.abs(x) > clamp(w * .27, 1.02, 2.1) - .01 ? STONE : WALL);
    for (let i = 1; i < O.length; i++) {
      const [a, c] = [O[i - 1], O[i]]; if (c[0] - a[0] > 1e-4) { const m = (a[0] + c[0]) / 2, z = s.g === 1 && (Math.abs(m) > clamp(w * .27, 1.02, 2.1) || a[1] > top - 1.6) && a[1] > H + .3 ? .05 : 0; b.quad([a[0], H, z], [c[0], H, z], [c[0], c[1], z], [a[0], a[1], z], s.g === 1 && a[1] >= top - clamp(w * .52, 2.1, 4.4) * .22 - .75 ? STONE : k(m)); b.quad([c[0], H, -T], [a[0], H, -T], [a[0], a[1], -T], [c[0], c[1], -T], SIDE); }
      // the coping: a band of light stone that follows the outline
      const dx = c[0] - a[0], dy = c[1] - a[1], l = Math.hypot(dx, dy); if (l < .02) continue; const n = [-dy / l, dx / l], q = s.g === 0 ? (Math.abs(dx) > .01 ? .15 : 0) : .13, f = .09; if (!q) { b.quad([a[0], a[1], dy > 0 ? -T : 0], [a[0], a[1], dy > 0 ? 0 : -T], [c[0], c[1], dy > 0 ? 0 : -T], [c[0], c[1], dy > 0 ? -T : 0], SIDE, side); continue; }
      const e = s.g === 0 ? .06 : 0, A = [a[0] - (dx / l) * e, a[1] - (dy / l) * e], B = [c[0] + (dx / l) * e, c[1] + (dy / l) * e], o = [n[0] * .05, n[1] * .05], i_ = [-n[0] * q, -n[1] * q], P = (p, v, z) => [p[0] + v[0], p[1] + v[1], z];
      b.quad(P(A, i_, f), P(B, i_, f), P(B, o, f), P(A, o, f), STONE); b.quad(P(A, o, f), P(B, o, f), P(B, o, -T - .05), P(A, o, -T - .05), STONE); b.quad(P(A, i_, 0), P(B, i_, 0), P(B, i_, f), P(A, i_, f), STONE); if (s.g === 0) { b.quad(P(A, i_, -T), P(A, i_, f), P(A, o, f), P(A, o, -T), STONE, side); b.quad(P(B, i_, f), P(B, i_, -T), P(B, o, -T), P(B, o, f), STONE, side); }
    }
    // the roof runs back from the gable
    ridge = Math.min(top - .5, H + W * (s.g === 3 ? 1.12 : 1.02)); const sl = Math.hypot(W, ridge - H), k2 = s.plaster || r(21) < .3 ? SLATE : TILE; b.quad([-W, H, -D], [-W, H, -T], [0, ridge, -T], [0, ridge, -D], k2, (p) => [p[2], p[0] < -.01 ? 0 : sl]); b.quad([W, H, -T], [W, H, -D], [0, ridge, -D], [0, ridge, -T], k2, (p) => [p[2], p[0] > .01 ? 0 : sl]); b.tri([W, H, -D], [-W, H, -D], [0, ridge, -D], [w, H], [0, H], [W, ridge], SIDE); b.box(-.13, .13, ridge - .06, ridge + .10, -D, -T, k2, 'kb');
    // the beam that furniture is still hoisted with
    const by = s.g === 0 ? top - 1.05 : s.g === 1 ? top - clamp(w * .52, 2.1, 4.4) * .22 - .85 : s.g === 2 ? top - 1.1 : top - .75; dark(-.09, .09, by, by + .2, 0, 1.05, 'k'); b.box(-.03, .03, by - .22, by, .82, .88, METAL, 't');
  } else if (s.g === 4) {
    // a straight cornice on brackets, the roof slopes back behind it
    const ph = clamp(H * .045, .42, .8), e = .5; b.box(-W, W, H - ph, H - ph * .35, 0, .16, STONE, 'k'); b.box(-W, W, H - ph * .35, H + .05, 0, e, STONE, 'k'); b.box(-W, W, H + .05, H + .14, 0, e + .07, STONE, 'k'); const n = Math.max(3, Math.round(w / .95)); for (let i = 0; i <= n; i++) { const x = -W + .18 + (w - .36) * i / n; b.box(x - .07, x + .07, H - ph * .85, H - ph * .35, .16, .42, STONE, 'kt'); }
    ridge = H + clamp(D * .33, 2.4, 3.6); const m = -D * .46, u = (p) => [p[0] + W, Math.abs(p[1] - H) * 1.7], k2 = r(21) < .5 ? SLATE : TILE; b.quad([-W, H, 0], [W, H, 0], [W, ridge, m], [-W, ridge, m], k2, u); b.quad([W, H, -D], [-W, H, -D], [-W, ridge, m], [W, ridge, m], k2, u); b.tri([W, H, 0], [W, H, -D], [W, ridge, m], [0, H], [D, H], [D / 2, ridge], SIDE); b.tri([-W, H, -D], [-W, H, 0], [-W, ridge, m], [0, H], [D, H], [D / 2, ridge], SIDE); b.box(-W, W, ridge - .05, ridge + .1, m - .12, m + .12, k2, 'blr');
    const nd = w > 8 ? 3 : w > 6.2 ? 2 : 1; for (let i = 0; i < nd; i++) { const x = (i + .5) / nd * w - W, y0 = H + .35, y1 = y0 + 1.55, z = -.9; b.quad([x - .62, y0, z], [x + .62, y0, z], [x + .62, y1, z], [x - .62, y1, z], GLASSY, (p) => [p[0] - x + .62, p[1] - y0]); b.quad([x + .62, y0, z], [x + .62, y0, z - 2.6], [x + .62, y1, z - 2.6], [x + .62, y1, z], WOOD); b.quad([x - .62, y0, z - 2.6], [x - .62, y0, z], [x - .62, y1, z], [x - .62, y1, z - 2.6], WOOD); b.box(x - .78, x + .78, y1, y1 + .16, z - 2.8, z + .16, STONE, 'k'); if (i === (nd >> 1) && r(22) < .6) { dark(x - .08, x + .08, y1 + .16, y1 + .36, z - 1, z + 1.75, 'k'); b.box(x - .03, x + .03, y1 - .05, y1 + .16, z + 1.5, z + 1.56, METAL, 't'); } }
  } else {
    // a palace: stone, a middle part that comes forward under a pediment, a balustrade; the largest have a dome
    const c = Math.max(3, Math.round(s.cols * .28) | 1), mw = w / s.cols * c / 2, f = .7, ph = .95; ridge = H + 3.4;
    b.quad([-mw, 0, f], [mw, 0, f], [mw, H, f], [-mw, H, f], WALL); b.quad([mw, 0, f], [mw, 0, 0], [mw, H, 0], [mw, H, f], STONE); b.quad([-mw, 0, 0], [-mw, 0, f], [-mw, H, f], [-mw, H, 0], STONE);
    for (const [x0, x1, z] of [[-W, -mw, 0], [mw, W, 0], [-mw - .02, mw + .02, f]]) { b.box(x0, x1, H - ph, H - .3, z, z + .18, STONE, 'k'); b.box(x0, x1, H - .3, H + .12, z, z + .62, STONE, 'k'); b.box(x0, x1, s.g0 - .1, s.g0 + .22, z, z + .16, STONE, 'k'); }
    const pt = H + .12 + mw * .42, z = f + .12; b.tri([-mw, H + .12, z], [mw, H + .12, z], [0, pt, z], [0, 0], [mw * 2, 0], [mw, mw * .42], STONE); for (const q of [-1, 1]) { const A = [q * (mw + .3), H + .10], B = [0, pt + .14], O = (p, dy, zz) => [p[0], p[1] + dy, zz]; const [l, rr] = q < 0 ? [A, B] : [B, A]; b.quad(O(l, 0, z + .5), O(rr, 0, z + .5), O(rr, .34, z + .5), O(l, .34, z + .5), STONE); b.quad(O(l, .34, z + .5), O(rr, .34, z + .5), O(rr, .34, -3.2), O(l, .34, -3.2), SLATE); }
    // pilasters over the full height
    for (let i = 0; i <= s.cols; i++) { const x = -W + w * i / s.cols, on = Math.abs(x) < mw + .05, zz = on ? f : 0; b.box(clamp(x - .24, -W, W), clamp(x + .24, -W, W), s.g0 + .22, H - ph, zz, zz + .15, STONE, 'ktb'); }
    for (const [x0, x1] of [[-W, -mw], [mw, W]]) { b.box(x0, x1, H + .95, H + 1.08, -.1, .22, STONE); const n = Math.round((x1 - x0) / .85); for (let i = 0; i <= n; i++) { const x = x0 + (x1 - x0) * i / n; b.box(x - .1, x + .1, H + .1, H + .95, 0, .16, STONE, 'tbk'); } }
    const i4 = 3.1, u = (p) => [p[0] + p[2], (p[1] - H) * 1.4]; b.quad([-W, H, 0], [W, H, 0], [W - i4, ridge, -i4], [-W + i4, ridge, -i4], SLATE, u); b.quad([W, H, 0], [W, H, -D], [W - i4, ridge, -D + i4], [W - i4, ridge, -i4], SLATE, u); b.quad([W, H, -D], [-W, H, -D], [-W + i4, ridge, -D + i4], [W - i4, ridge, -D + i4], SLATE, u); b.quad([-W, H, -D], [-W, H, 0], [-W + i4, ridge, -i4], [-W + i4, ridge, -D + i4], SLATE, u); b.quad([-W + i4, ridge, -i4], [W - i4, ridge, -i4], [W - i4, ridge, -D + i4], [-W + i4, ridge, -D + i4], METAL, u);
    if (h.n >= 900) dome(b, 0, ridge - .3, -D / 2, clamp(w * .105, 2.1, 3.9));
  }
  // chimneys
  const nc = s.g === 5 ? 4 : w > 7 ? 2 : 1; for (let i = 0; i < nc; i++) { const x = s.g === 5 ? -W + w * (.14 + .72 * i / 3) : (i ? -1 : r(23) < .5 ? 1 : -1) * (W - .55), z = s.g === 5 ? -D + 2.2 : -D * (.35 + .4 * r(24 + i)), y = s.g === 5 ? H + 2 : s.g === 4 ? H + .8 : H + .3, t = ridge + .75 + .5 * r(26 + i); b.box(x - .33, x + .33, y, t, z - .55, z + .55, SIDE, 'b'); b.box(x - .40, x + .40, t, t + .11, z - .62, z + .62, STONE); for (const q of [-.28, .28]) b.box(x - .1, x + .1, t + .11, t + .48, z + q - .1, z + q + .1, WOOD, 'b'); }
  // the way in: a stoop with steps to the side, or one worn step; shops have a wooden front with a cornice
  const cw = w / s.cols, dx = -W + (s.door + .5) * cw, f0 = s.g === 5 ? .7 : 0;
  if (s.stoop > .5) { const pw = Math.min(cw, 1.9) / 2, y = s.stoop, dir = dx < 0 ? 1 : -1; b.box(dx - pw, dx + pw, 0, y, 0, 1.25, STEP, 'kb'); const n = 5; for (let i = 0; i < n; i++) { const a = dx + dir * (pw + i * .3), c = dx + dir * (pw + (i + 1) * .3); b.box(Math.min(a, c), Math.max(a, c), 0, y * (n - i - .0) / (n + 1), .12, 1.25, STEP, 'kb'); } for (const [x0, x1, y0, y1] of [[dx - pw, dx + pw, y, y]]) b.box(x0, x1, y0 + .9, y1 + .95, 1.18, 1.22, METAL); for (const x of [dx - pw + .02, dx, dx + pw - .05]) b.box(x, x + .035, y, y + .92, 1.18, 1.22, METAL, 'tb'); b.box(dx - dir * pw - .02, dx - dir * pw + .02, y + .9, y + .95, 0, 1.2, METAL); }
  else if (s.g === 5) for (let i = 0; i < 4; i++) b.box(dx - cw * .8 - (3 - i) * .32, dx + cw * .8 + (3 - i) * .32, 0, .2 * (i + 1) * .9, f0, f0 + .5 + (3 - i) * .34, STEP, 'kb'); else b.box(dx - .75, dx + .75, 0, s.stoop, 0, .42, STEP, 'kb');
  if (s.shop) { b.box(-W + .06, W - .06, s.g0 - .62, s.g0 - .1, 0, .20, WOOD, 'k'); b.box(-W + .02, W - .02, s.g0 - .1, s.g0 + .06, 0, .36, STONE, 'k'); for (const x of [-W + .06, W - .28]) b.box(x, x + .22, 0, s.g0 - .62, 0, .14, WOOD, 'ktb'); }
}
function dome(b, x, y, z, R) {
  const n = 12, ring = (r, yy) => Array.from({ length: n }, (_, i) => { const a = (i + .5) / n * Math.PI * 2; return [x + Math.sin(a) * r, yy, z + Math.cos(a) * r]; }), P = [[R * 1.05, y - .5, STONE], [R * 1.05, y + R * 1.05, STONE], [R * 1.22, y + R * 1.1, STONE], [R * 1.22, y + R * 1.25, STONE]]; for (let i = 0; i <= 6; i++) { const a = i / 6 * 1.36; P.push([R * 1.08 * Math.cos(a), y + R * 1.25 + R * 1.15 * Math.sin(a), METAL]); } const t = P.at(-1)[1]; P.push([.5, t, STONE], [.5, t + 1.5, STONE], [.68, t + 1.55, METAL], [.08, t + 2.7, METAL], [.05, t + 4, METAL]);
  for (let i = 1; i < P.length; i++) { const A = ring(P[i - 1][0], P[i - 1][1]), B = ring(P[i][0], P[i][1]); for (let k = 0; k < n; k++) { const j = (k + 1) % n; b.quad(A[k], A[j], B[j], B[k], P[i][2], (p) => [p[0] + p[2], p[1]]); } }
}

// ---------- all houses, in pieces that can be skipped when they are out of sight
// extra(add) adds things that are no seller, made of the same brick and stone (the gate, the tower, the bridges): add(thing, draw).
export function buildHouses(P, extra = null) {
  const things = []; extra?.((h, draw) => things.push([h, draw])); const n = P.houses.length + things.length, W = 8, wide = 512 / W, data = new Float32Array(512 * Math.ceil(n / wide) * 4), styles = [], groups = new Map();
  for (const h of P.houses) {
    const s = style(h); styles.push(s); const o = ((h.i % wide) * W + Math.floor(h.i / wide) * 512) * 4, lit = h.pay ? .24 + .42 * h.pay / h.n : 0;
    data.set([h.w, h.h, s.cols, h.floors, ...s.tint, s.g === 5 ? 2 : s.plaster ? 1 : 0, ...s.paint, s.g === 5 ? 3 : s.ware ? 2 : s.shop ? 1 : 0, lit, h.cat, h.q, h.seed, s.sash, s.door, s.g0, s.stoop, s.g, h.pay ? 1 : 0, h.d, h.canal ? 1 : 0], o);
    const a = Math.floor((Math.atan2(h.z, h.x) + Math.PI) / (Math.PI / 12)), r = Math.floor(Math.hypot(h.x, h.z) / 62), k = a + ':' + r; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(h);
  }
  const bufs = []; things.forEach(([h, draw], k) => { h.i = P.houses.length + k; const o = ((h.i % wide) * W + Math.floor(h.i / wide) * 512) * 4; data.set([h.w, 0, 1, 1, ...h.tint, 0, ...h.paint, 0, h.lit, -9, -9, hash(k * 3.3 + 5), 0, 0, 0, 0, 9, 1, 0, 0], o); const b = new Buf(); b.h = h; draw(b); bufs.push(b); });
  const t = new THREE.DataTexture(data, 512, Math.ceil(n / wide), THREE.RGBAFormat, THREE.FloatType); t.needsUpdate = true; const geos = []; let tris = 0;
  for (const list of groups.values()) { const b = new Buf(); for (const h of list) house(b, h, styles[h.i]); tris += b.n / 3; geos.push({ g: b.geometry(), list }); } for (const b of bufs) { tris += b.n / 3; geos.push({ g: b.geometry(), list: null }); }
  return { data: t, styles, geos, tris };
}

// ---------- the look, on top of three's standard light
export const HOUSE_VERTEX = {
  common: `#include <common>
    attribute vec2 aU,aK;uniform highp sampler2D tH;varying vec2 vF;varying vec3 vWp,vWn;flat varying vec4 h0,h1,h2,h3,h4;flat varying vec3 hK;`,
  begin: `#include <begin_vertex>
    {int i_=int(aK.x+.5);ivec2 q_=ivec2((i_%64)*8,i_/64);h0=texelFetch(tH,q_,0);h1=texelFetch(tH,q_+ivec2(1,0),0);h2=texelFetch(tH,q_+ivec2(2,0),0);h3=texelFetch(tH,q_+ivec2(3,0),0);h4=texelFetch(tH,q_+ivec2(4,0),0);vec4 h5=texelFetch(tH,q_+ivec2(5,0),0);hK=vec3(aK.y,aK.x,h5.x);vF=aU*.01;vWp=transformed;vWn=normal.xyz;}` };
export const HOUSE_FRAGMENT = {
  common: `#include <common>
    uniform sampler2D tCob,tBrick,tBrickN,tPlas,tPlasN,tTile,tTileN,tSlate,tSlateN;uniform samplerCube tSky;uniform float uSel,uHov,uCat,uNet,uDark,uNight;varying vec2 vF;varying vec3 vWp,vWn;flat varying vec4 h0,h1,h2,h3,h4;flat varying vec3 hK;
    vec3 em_,nT_;float rg_,sp_;
    float h1_(float n){return fract(sin(n*127.1+11.7)*43758.5453);}float h2_(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
    float vn_(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h2_(i),h2_(i+vec2(1,0)),f.x),mix(h2_(i+vec2(0,1)),h2_(i+vec2(1,1)),f.x),f.y);}
    float box_(vec2 p,vec2 a,vec2 b,vec2 e){vec2 q=smoothstep(a-e,a+e,p)*(1.-smoothstep(b-e,b+e,p));return q.x*q.y;}
    vec3 scan_(sampler2D t,vec2 u,vec3 tint,float k){vec3 c=texture2D(t,u).rgb,m=textureLod(t,vec2(.5),10.).rgb;vec3 q=c/max(m,vec3(.02));q=mix(vec3(dot(q,vec3(.34,.40,.26))),q,.45);return tint*mix(vec3(1.),q,k);}
    // the room behind a window: a box with a floor, beams, a back wall with things on it and a warm lamp
    vec3 room_(vec2 p,vec3 d,vec4 r,float s,float on,float shop){float D=shop>.5?4.6:3.4;vec3 iv=1./(abs(d)+1e-4);float tx=((d.x>0.?r.z-p.x:p.x-r.x))*iv.x,ty=((d.y>0.?r.w-p.y:p.y-r.y))*iv.y,tz=D*iv.z,t=min(tx,min(ty,tz));vec3 h=vec3(p,0.)+d*t;vec2 c=(h.xy-r.xy)/(r.zw-r.xy);
      vec3 wall=mix(vec3(.54,.40,.25),mix(vec3(.40,.37,.27),vec3(.46,.25,.17),step(.5,h1_(s+4.))),step(.55,h1_(s+3.)))*(.6+.6*h1_(s+6.));vec3 k;
      if(tz<=min(tx,ty)){k=wall;vec2 g=c*vec2(4.,3.)+s;float b=h2_(floor(g));vec2 q=fract(g);float pic=step(.62,b)*step(.18,q.x)*step(q.x,.82)*step(.2,q.y)*step(q.y,.8)*step(.34,c.y);k=mix(k,vec3(.55,.36,.16)*(b*1.6-.5),pic);float cab=step(c.y,.42)*step(.35,h1_(floor(c.x*3.)+s));k=mix(k,vec3(.17,.09,.045)*(.7+.6*step(.5,fract(c.x*9.))),cab*(1.-shop));
        if(shop>.5){vec2 m=h.xy-r.xy;vec2 sh=vec2(m.x/1.25,m.y/.42);float up=step(.55,m.y)*step(m.y,2.35)*step(.10,fract(sh.x));vec2 it=vec2(m.x/mix(.10,.24,h1_(floor(sh.y)+floor(sh.x)*7.+s)),sh.y);float id=h2_(floor(it)+s),hi=.35+.5*id,b2=step(fract(it.y),hi)*step(.12,fract(it.x))*step(.10,fract(it.y));vec3 g=mix(mix(vec3(.50,.16,.08),vec3(.62,.46,.18),step(.33,id)),mix(vec3(.12,.24,.20),vec3(.55,.50,.42),step(.8,id)),step(.6,id));k=mix(k,mix(vec3(.10,.055,.03),g,b2),up);k=mix(k,vec3(.26,.15,.08),step(m.y,.55));}}
      else if(ty<=tx)k=d.y>0.?mix(vec3(.70,.62,.48),vec3(.24,.15,.08),step(.72,fract(h.z*1.7))):vec3(.26,.15,.075);else k=wall*.8;
      vec3 L=vec3(mix(r.x,r.z,.35+.3*h1_(s+7.)),r.w-.75,1.5);float a=distance(h,L);k*=(.16+2.3/(1.+a*a*1.5));vec3 o=vec3(p,0.)-L;float bb=dot(o,d),cc=dot(o,o)-.035;float ds=bb*bb-cc;if(ds>0.&&-bb<t)k=vec3(5.,3.6,1.9);
      return k*mix(vec3(1.,.68,.38),vec3(1.,.82,.60),h1_(s+9.))*on;}
    // a front: which floor, which window, and what is there
    vec3 front_(inout vec3 wall,vec3 V){
      vec2 p=vF,e=max(fwidth(vF)*.7,vec2(.002));float w=h0.x,H=h0.y,n=h0.z,nf=h0.w,gk=h2.w,g0=h4.z,st=h4.w,cw=w/n,i=clamp(floor(p.x/cw),0.,n-1.),x0=i*cw,lod=max(e.x,e.y);vec3 paint=h2.rgb,white=vec3(.60,.57,.50),glass=vec3(-1.);
      float f=0.,y0=0.,fh=g0;float top=gk>2.5?H-1.0:H-.15;if(p.y>g0){float m=nf-1.,q=.88,a=(top-g0)*(1.-q)/(1.-pow(q,m)),t=clamp(1.-(p.y-g0)*(1.-q)/a,1e-4,1.);f=clamp(floor(log(t)/log(q)),0.,m-1.);y0=g0+a*(1.-pow(q,f))/(1.-q);fh=a*pow(q,f);f+=1.;}
      bool attic=p.y>H-.02;float seed=h3.w*917.+f*13.1;float ww=min(1.28,cw*.62),wh=fh*.66,sill=y0+fh*.19;if(f<.5){wh=fh*.62;sill=y0+st+.45;}
      if(attic){if(hK.z>3.5)return glass;f=nf+1.;seed=h3.w*917.+f*13.1;cw=w;x0=0.;i=0.;ww=gk>1.5?1.35:1.05;y0=H;fh=2.2;sill=H+.15;wh=1.65;}
      float cx=x0+cw*.5;vec2 a=vec2(cx-ww*.5,sill),b=vec2(cx+ww*.5,sill+wh);bool door=false,shop=false;float room=seed+i*3.7;
      if(f<.5&&!attic){if(gk>.5&&gk<1.5){shop=true;a=vec2(.34,.55);b=vec2(w-.34,g0-.68);}
        if(i==h4.y&&!shop){door=true;float dw=gk>2.5?1.7:1.12;a=vec2(cx-dw*.5,gk>2.5?.72:st);b=vec2(cx+dw*.5,min(a.y+(gk>2.5?3.1:2.75),g0-.15));}}
      if(gk>1.5&&gk<2.5&&!attic&&f>.5){float mid=floor(n*.5);if(i==mid&&n>2.5||(n<2.5&&i==0.)){ww=1.35;a=vec2(cx-.675,y0+.12);b=vec2(cx+.675,y0+fh*.86);door=false;wh=9.;}}
      vec3 dt=vec3(dot(-V,normalize(cross(vec3(0,1,0),vWn))),-V.y,max(dot(V,vWn),.05));      // the ray, seen from the front
      // arches of brick over the openings, stone sills
      float arch=box_(p,vec2(a.x-.16,b.y+.07),vec2(b.x+.16,b.y+.31),e)*(1.-float(shop))*(h1.w<.5?1.:0.);wall=mix(wall,wall*1.45*(.80+.35*step(.5,fract((p.x-cx)/.115+(p.y-b.y)*(p.x-cx)*1.1))),arch*.6*smoothstep(.12,.02,lod));
      if(h1.w>.5&&!shop){float fr=box_(p,a-vec2(.2,.0),b+vec2(.2,.24),e);wall=mix(wall,vec3(.50,.46,.38),fr*.8);}
      float sl=box_(p,vec2(a.x-.13,a.y-.11),vec2(b.x+.13,a.y),e)*(1.-float(door||shop));wall=mix(wall,vec3(.40,.38,.33),sl);nT_.y-=sl*.25;wall*=1.-.42*box_(p,vec2(a.x-.1,a.y-.19-.12*0.),vec2(b.x+.1,a.y-.10),e*1.5)*(1.-float(shop));
      if(gk>1.5&&gk<2.5&&(attic||wh>8.)){      // the doors of a warehouse, one above the other, painted
        float q=box_(p,a-.09,b+vec2(.09,.13),e);wall=mix(wall,vec3(.42,.39,.33),q);float d=box_(p,a,b,e);float pl=abs(fract((p.x-a.x)/.155)-.5);vec3 k=paint*(.8+.35*h1_(floor((p.x-a.x)/.155)+seed))*(1.-.6*smoothstep(.44,.5,pl)*smoothstep(.08,.01,lod));k*=1.-.7*smoothstep(.03,.0,abs(p.x-cx));vec2 z=vec2(abs(p.x-cx)-.33,mod(p.y-a.y,1.05)-.32);k=mix(k,vec3(.03),box_(z,vec2(-.32,-.03),vec2(.32,.03),e));wall=mix(wall,k,d);rg_=mix(rg_,.55,d);nT_*=1.-d;return glass;}
      // open shutters beside the windows of a warehouse
      if(gk>1.5&&gk<2.5&&!door&&!attic){float s=box_(vec2(abs(p.x-cx),p.y),vec2(ww*.5+.05,a.y),vec2(ww*.5+.05+min(.42,cw*.5-ww*.5-.08),b.y),e);wall=mix(wall,paint*(.75+.5*step(.12,fract(p.y/.6))),s);}
      float fw=shop?.0:.095;float O=box_(p,a-fw*.0,b,e);if(O<.004)return glass;
      if(door){      // a panelled door with a light above it
        float ty=b.y-(b.y-a.y)*.20;float fr=1.-box_(p,a+.085,b-.085,e);vec3 k=paint;vec2 u=(p-a)/(vec2(b.x,ty)-a);vec2 g=abs(fract(u*vec2(gk>2.5?4.:2.,3.))-.5);k*=1.-.45*smoothstep(.40,.44,max(g.x,g.y))*smoothstep(.06,.01,lod);k*=.9+.2*vn_(p*vec2(40.,3.));k=mix(k,vec3(.62,.43,.14),box_(p,vec2(b.x-.24,a.y+1.0),vec2(b.x-.19,a.y+1.10),e));
        float hl=box_(p,vec2(a.x+.085,ty+.05),b-.085,e);k=mix(k,white,fr);k=mix(k,white,box_(p,vec2(a.x,ty-.05),vec2(b.x,ty+.05),e));wall=mix(wall,k,O*(1.-hl));rg_=mix(rg_,.32,O);nT_*=1.-O;if(hl>.5){em_+=hl*(h3.x>0.?vec3(1.9,1.15,.52):vec3(0.));wall=vec3(.02);}
        return glass;}
      // the frame: painted wood, then the sashes, then glass set back a little
      vec2 ia=a+fw,ib=b-fw;vec2 sh=dt.xy/dt.z*.09;vec2 pg=p+sh;float in_=box_(p,ia,ib,e),gl=box_(pg,ia,ib,e)*in_;vec3 fc=shop?paint:(h1_(h3.w*31.)<.82?white:paint*1.2+.02);
      vec2 u=(pg-ia)/(ib-ia),s=vec2(3.,4.);float bw=.026;if(shop){s=vec2(max(2.,floor((w-.68)/1.15)),1.);bw=.045;}else if(h4.x>2.5)s=vec2(3.,3.);else if(h4.x>1.5)s=vec2(1.,1.);else if(h4.x>.5)s=vec2(2.,2.);else if(ww<1.)s=vec2(3.,4.);
      vec2 cell=(ib-ia)/s,gq=abs(fract(u*s)-.5)*cell,be=max(e,vec2(.004));float bars=max(smoothstep(cell.x*.5-bw*.5-be.x,cell.x*.5-bw*.5+be.x,gq.x),smoothstep(cell.y*.5-bw*.5-be.y,cell.y*.5-bw*.5+be.y,gq.y));if(s.x*s.y<1.5)bars=0.;float ym=shop?ib.y-(ib.y-ia.y)*.24:mix(ia.y,ib.y,h4.x>1.5?.62:.5);bars=max(bars,box_(pg,vec2(ia.x,ym-.035),vec2(ib.x,ym+.035),e));bars=max(bars,1.-box_(pg,ia+.045,ib-.045,e));bars*=mix(1.,.55,smoothstep(.02,.10,lod));
      if(shop){float dx0=h4.y>.5?ib.x-1.05:ia.x,dd=box_(pg,vec2(dx0,0.),vec2(dx0+1.05,ym),e);bars=max(bars,dd*max(1.-box_(pg,vec2(dx0+.10,.9),vec2(dx0+.95,ym-.10),e),0.));}
      vec3 fr=fc*(.86+.2*vn_(p*vec2(9.,30.)));fr*=mix(1.,.62,in_*(1.-gl));fr*=mix(1.,.80,gl*bars*float(!shop));wall=mix(wall,fr,O*(1.-gl*(1.-bars)));rg_=mix(rg_,.42,O);nT_*=1.-O;
      float g=gl*(1.-bars);if(g<.01)return glass;
      // curtains and plants, the room, and the sky in old uneven glass
      float on=step(h1_(room),h3.x)*(.55+.75*h1_(room+1.));if(shop)on=h3.x>0.?1.15:0.;vec4 R=shop?vec4(0.,.12,w,g0-.4):vec4(x0,y0+.05,x0+cw,y0+fh);if(attic)R=vec4(cx-1.4,H,cx+1.4,H+2.2);vec3 k=room_(pg,dt,R,floor(room*7.),on,float(shop));if(on<=0.)k=vec3(.006,.008,.010);
      float cv=h1_(room+2.);if(!shop&&cv>.35){float cu=1.-smoothstep(.10,.24,min(u.x,1.-u.x)+.05*sin(u.y*5.+room));vec3 cc=mix(vec3(.58,.46,.31),vec3(.34,.10,.07),step(.85,cv));float fo=.65+.35*sin(u.x*60.+sin(u.y*3.)*2.);k=mix(k,cc*fo*(.05+on*.62),cu);}if(!shop&&cv<.16&&on>0.){k=mix(k,vec3(.62,.43,.23)*(.45+.55*u.y)*on,.85);}
      if(!shop&&h1_(room+5.)<.35){float pl=smoothstep(.02,-.02,u.y-.13-.12*vn_(vec2(u.x*9.+room,1.)));k=mix(k,vec3(.012,.020,.008)*(.4+on),pl*smoothstep(.12,.03,lod));}
      vec2 pn=floor(u*s);vec3 N=normalize(vWn+vec3(h2_(pn+room)-.5,(h2_(pn+room+3.)-.5)*.8,h2_(pn+room+5.)-.5)*.045+.012*vec3(vn_(pg*5.+room)-.5,vn_(pg*5.+room+7.)-.5,0.));vec3 rf=reflect(-V,N);float F=.045+.955*pow(1.-max(dot(V,N),0.),5.);vec3 sky=min(textureLod(tSky,vec3(rf.x,abs(rf.y)+.02,rf.z),1.).rgb,vec3(6.));float up=smoothstep(-.1,.35,rf.y+.12*sin(vWp.x*.13+vWp.z*.11));sky=mix(vec3(.05,.04,.035),sky,up);
      em_+=g*(k*(1.-F)*1.55+sky*F*1.25);wall=mix(wall,vec3(.004),g);rg_=mix(rg_,1.,g);sp_*=1.-g;return glass;}`,
  map: `em_=vec3(0.);nT_=vec3(0.,0.,1.);rg_=.88;sp_=1.;
    {float K=hK.x;vec3 V=normalize(cameraPosition-vWp),c;vec2 u=vF;float big=vn_(vWp.xz*.31+vWp.y*.27),fine=vn_(vec2(vF.x*1.7,vF.y*.45)+h3.w*40.);vec3 tint=h1.rgb;
    if(K<1.5){vec2 q=u+vec2(h3.w*7.,0.);if(h1.w<.5){c=scan_(tBrick,q/1.75,tint,.95);nT_=texture2D(tBrickN,q/1.75).xyz*2.-1.;nT_.xy*=1.15;}else{c=scan_(tPlas,q/3.4,tint,.16);nT_=texture2D(tPlasN,q/3.4).xyz*2.-1.;nT_.xy*=.10;c*=.92+.16*vn_(q*vec2(6.,1.1));if(h1.w>1.5){vec2 bl=vec2(u.x/1.05+.5*step(.5,fract(u.y/.92)),u.y/.46);vec2 g=abs(fract(bl)-.5);c*=.88+.2*h2_(floor(bl)+h3.w*9.);c*=1.-.38*max(smoothstep(.475,.5,g.x),smoothstep(.46,.5,g.y))*step(u.y,h4.z);}}
      // soot, damp near the ground and streaks from the rain
      c*=mix(.62,1.12,big)*mix(.72,1.05,fine);c*=mix(.55,1.,smoothstep(0.,1.6,u.y));c=mix(c,c*vec3(.72,.80,.66),smoothstep(1.2,.1,u.y)*.5);
      if(K<.5){front_(c,V);}else if(h2_(floor(vec2(u.x/2.6,u.y/3.1))+h3.w*51.)>.80&&u.y<h0.y-.6&&u.y>3.2){vec2 g=(fract(vec2(u.x/2.6,u.y/3.1))-.5)*vec2(2.6,3.1),e=max(fwidth(vF),vec2(.004));float fr=box_(g,vec2(-.42,-.65),vec2(.42,.65),e),gl=box_(g,vec2(-.33,-.56),vec2(.33,.56),e)*(1.-box_(abs(g),vec2(-1.),vec2(.02,2.),e))*(1.-box_(abs(g),vec2(-1.),vec2(2.,.02),e));c=mix(c,vec3(.55,.52,.46),fr);c=mix(c,vec3(.01),gl);em_+=gl*vec3(1.2,.72,.33)*step(h2_(floor(vec2(u.x/2.6,u.y/3.1))+.7+h3.w),h3.x*.7);}
    }else if(K<2.5){c=scan_(tTile,vec2(u.x,u.y)/1.5,mix(vec3(.225,.095,.055),vec3(.135,.075,.055),h1_(h3.w*77.)),.92);nT_=texture2D(tTileN,u/1.5).xyz*2.-1.;c*=mix(.55,1.15,big);c=mix(c,vec3(.075,.085,.035),smoothstep(.62,.85,vn_(vWp.xz*1.3+vWp.y))*.55);rg_=.8;}
    else if(K<3.5){c=scan_(tPlas,u/2.9,h1.w>1.5?h1.rgb*1.06:vec3(.50,.46,.385),.18);nT_=vec3(0.,0.,1.);c*=mix(.62,1.1,big)*mix(.8,1.05,vn_(u*3.));rg_=.75;}
    else if(K<4.5){c=h2.rgb*(.8+.3*vn_(u*vec2(4.,30.)));rg_=.42;}
    else if(K<5.5){c=scan_(tPlas,u/1.6,vec3(.15,.155,.16),.3)*(.85+.3*vn_(u*9.));rg_=.62;}
    else if(K<6.5){vec2 e=max(fwidth(vF),vec2(.004));float g=box_(u,vec2(.13,.13),vec2(1.11,1.42),e)*(1.-box_(vec2(abs(u.x-.62),u.y),vec2(-1.,0.),vec2(.025,9.),e))*(1.-box_(u,vec2(0.,.88),vec2(9.,.93),e));c=mix(vec3(.56,.53,.46),vec3(.005),g);vec3 rf=reflect(-V,vWn);float F=.05+.95*pow(1.-max(dot(V,vWn),0.),5.);em_+=g*(step(h1_(h3.w*313.),h3.x)*vec3(1.35,.80,.36)*(.6+.4*u.y)+min(textureLod(tSky,vec3(rf.x,abs(rf.y),rf.z),1.).rgb,vec3(5.))*F);rg_=mix(.45,1.,g);sp_=1.-g;}
    else if(K<7.5){c=scan_(tSlate,u/1.9,mix(vec3(.085,.09,.10),vec3(.12,.115,.115),h1_(h3.w*71.)),.92);nT_=texture2D(tSlateN,u/1.9).xyz*2.-1.;c*=mix(.6,1.15,big);rg_=.62;}
    else if(K<8.5){c=h1.w>1.5?mix(vec3(.10,.26,.20),vec3(.17,.31,.25),vn_(u*2.)):vec3(.016,.017,.018);rg_=.5;}
    else if(K<9.5){c=scan_(tCob,vWp.xz/2.1,vec3(.165,.135,.112),.9)*(.8+.35*big);rg_=.85;}
    else if(K<10.5){c=vec3(.02);em_=vec3(2.6,1.45,.58)*(.75+.35*vn_(vWp.xy*3.));}
    else if(K<11.5){c=vec3(.03,.06,.075);em_=vec3(.05,.10,.12);rg_=.5;}
    else if(K<12.5){c=vec3(.85,.52,.14);em_=c*.55;rg_=.35;}
    else{c=mix(vec3(.10,.27,.21),vec3(.18,.33,.26),vn_(vWp.xy*1.3+vWp.z))*(.75+.4*fine);rg_=.6;}
    diffuseColor.rgb=max(c,vec3(0.));}`,
  // which house is chosen, which are switched off by a filter, which can't be paid
  mark: `{float cl=1.-step(.0001,h3.x);float L=dot(diffuseColor.rgb,vec3(.3,.6,.1));diffuseColor.rgb=mix(diffuseColor.rgb,vec3(L)*vec3(.55,.60,.68),cl*.72);float me=1.-step(.5,abs(hK.y-uSel)),ho=1.-step(.5,abs(hK.y-uHov));
    float off=max(max(uCat<-.5?0.:step(.5,abs(h3.y-uCat)),uNet<-.5?0.:step(.5,abs(h3.z-uNet))),uDark*(1.-cl))*(1.-me)*step(-5.,h3.y);diffuseColor.rgb*=1.-.80*off;em_*=1.-.90*off;em_+=diffuseColor.rgb*vec3(.5,2.2,1.6)*(ho*.35+me*.10)+diffuseColor.rgb*vec3(.55,1.9,1.35)*step(-.5,max(uCat,uNet))*(1.-off)*step(-5.,h3.y)*smoothstep(-.4,1.,vWn.y+.7)*.55+vec3(2.6,.16,.10)*cl*uDark*.55*smoothstep(-.2,1.,vWn.y+.6);}` };
