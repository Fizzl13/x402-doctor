// The boats of Trust City from close by: open sloops with a rope fender all round, some under a canvas cover, saloon boats with a varnished
// cabin, an ark, an old barge people live on, and the canal boats with a glass roof that go round. Only shapes and colours: city.js puts them
// in the water. In every boat x runs from bow (-) to stern (+), y = 0 is the water, z is across. They say nothing about a seller.
import * as THREE from '../vendor/three-town.js?v=1';
import { hash } from './plan.js?v=2';
const V3 = THREE.Vector3, clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x)), TAU = Math.PI * 2;
const TEAK = [.30, .165, .075], MAHOGANY = [.20, .062, .026], DARK = [.022, .024, .026], CREAM = [.58, .53, .43], WHITE = [.62, .61, .57], ROPE = [.40, .33, .22], BRASS = [.42, .28, .09], IRON = [.045, .048, .05], GLOW = [1.9, 1.05, .42], PANE = [1.20, .64, .26], LEAF = [.030, .062, .018], CLOTH = [.42, .37, .29];

const paint = (g, c) => { g.userData.c = c; return g; };
const box = (w, h, d, x, y, z, c, rz = 0) => paint(new THREE.BoxGeometry(w, h, d).rotateZ(rz).translate(x, y, z), c);
const rod = (a, b, r, c, n = 6) => { const A = new V3(...a), B = new V3(...b), d = B.clone().sub(A), g = new THREE.CylinderGeometry(r, r, d.length(), n); g.applyMatrix4(new THREE.Matrix4().compose(A.add(B).multiplyScalar(.5), new THREE.Quaternion().setFromUnitVectors(new V3(0, 1, 0), d.normalize()), new V3(1, 1, 1))); return paint(g, c); };
const ball = (r, x, y, z, c, sy = 1, n = 10) => paint(new THREE.SphereGeometry(r, n, 7).scale(1, sy, 1).translate(x, y, z), c);
// A skin over rows of points, smooth. `out` turns it inside out.
function skin(rows, c, out = false) {
  const n = rows.length, m = rows[0].length, g = new THREE.BufferGeometry(), I = []; g.setAttribute('position', new THREE.Float32BufferAttribute(rows.flat(2), 3));
  for (let i = 0; i < n - 1; i++) for (let j = 0; j < m - 1; j++) { const a = i * m + j, b = a + 1, d = a + m, e = d + 1; I.push(...(out ? [a, d, b, b, d, e] : [a, b, d, b, e, d])); }
  g.setIndex(I); g.computeVertexNormals(); return paint(g, c);
}
// A tube along points.
function tube(P, r, c, n = 7) {
  const rows = P.map((p, i) => { const t = new V3(...(P[i + 1] || p)).sub(new V3(...(P[i - 1] || p))).normalize(), s = new V3(0, 1, 0).cross(t); if (s.lengthSq() < 1e-6) s.set(0, 0, 1); s.normalize(); const u = t.clone().cross(s); return Array.from({ length: n + 1 }, (_, k) => { const a = k / n * TAU; return [p[0] + (s.x * Math.cos(a) + u.x * Math.sin(a)) * r, p[1] + (s.y * Math.cos(a) + u.y * Math.sin(a)) * r, p[2] + (s.z * Math.cos(a) + u.z * Math.sin(a)) * r]; }); }); return skin(rows, c);
}
// The lines of a hull: how wide and how high the side is at t (0 = bow, 1 = stern).
function lines({ L, W, H, bow = .42, tuck = .16, sheer = .38, stern = .12, flat = 2.2, draft = .42 }) {
  const wide = (t) => W / 2 * (t < bow ? Math.pow(Math.sin(t / bow * Math.PI / 2), .78) : 1 - tuck * Math.pow((t - bow) / (1 - bow), 2.4)), high = (t) => H * (1 + sheer * Math.pow(1 - Math.min(1, t / .75), 2.2) + stern * Math.pow(Math.max(0, (t - .6) / .4), 2)), x = (t, y) => -L / 2 + L * t + (t < .14 ? (1 - t / .14) * (H * 1.3 - y) * .34 : 0);
  // u: -1 = one gunwale, 0 = keel, 1 = the other
  const at = (t, u, inset = 0, floor = -9) => { const s = Math.sign(u) || 1, k = Math.abs(u), h = high(t), y = Math.max(floor, -draft + (h + draft) * Math.pow(k, 1.9)), kk = clamp((y + draft) / (h + draft)), w = Math.max(.012, wide(t) - inset) * Math.pow(1 - Math.pow(1 - kk, flat), .62) * (.90 + .10 * kk); return [x(t, y), y, w * s]; };
  const rows = (n, m, inset, floor, t0 = 0, t1 = 1) => Array.from({ length: n + 1 }, (_, i) => { const t = t0 + (t1 - t0) * i / n; return Array.from({ length: 2 * m + 1 }, (_, j) => at(t, (j - m) / m, inset, floor)); }); const side = (t, y) => { const h = high(t), kk = clamp((y + draft) / (h + draft)); return wide(t) * Math.pow(1 - Math.pow(1 - kk, flat), .62) * (.90 + .10 * kk); }; // half the width at height y
  return { L, W, H, wide, high, at, rows, x, side };
}
const shell = (l, c, n = 26, m = 9) => { const r = l.rows(n, m), e = r.at(-1); return [skin(r, c, true), skin([e.map((p) => [p[0], p[1], 0]), e], c)]; }; // the side, and the flat stern
const rim = (l, r, c, dy = 0, t0 = 0) => [1, -1].map((s) => tube(Array.from({ length: 27 }, (_, i) => { const p = l.at(t0 + (1 - t0) * i / 26, s); return [p[0], p[1] + dy, p[2] + s * r * .4]; }), r, c));
// A flat deck between t0 and t1 at a height below the gunwale.
const deck = (l, t0, t1, down, c, inset = .05, n = 12) => { const g = Array.from({ length: n + 1 }, (_, i) => { const t = t0 + (t1 - t0) * i / n, y = l.high(t) - down, w = Math.max(.01, l.side(t, y) - inset), X = l.x(t, y); return [[X, y, -w], [X, y, 0], [X, y, w]]; }); return skin(g, c); };
// A flag pole; the flag itself is one shape for all boats (banner), because it carries a picture and waves.
const pole = (x, y, z, s = 1) => [rod([x, y - .75, z], [x, y + .26 * s, z], .017, TEAK), ball(.032, x, y + .28 * s, z, BRASS, 1, 7)];
const banner = (x, y, z, s = 1) => { const w = .80 * s, h = .50 * s, G = [0, Math.PI].map((a) => new THREE.PlaneGeometry(w, h, 12, 2).rotateY(a)), P = [], U = [], N = [], K = []; for (const g of G) { const f = g.toNonIndexed(), p = f.attributes.position; for (let i = 0; i < p.count; i++) { K.push((p.getX(i) + w / 2) / w); P.push(p.getX(i) + w / 2 + x + .02, p.getY(i) - h / 2 + y + .24 * s, z); } U.push(...f.attributes.uv.array); N.push(...f.attributes.normal.array); } const o = new THREE.BufferGeometry(); for (const [k, v, n] of [['position', P, 3], ['uv', U, 2], ['normal', N, 3], ['aW', K, 1]]) o.setAttribute(k, new THREE.Float32BufferAttribute(v, n)); return o; };
// What is on it: the word fizzl with its three bubbles, drawn as in the logo.
export function drawFlag(c, W, H) {
  c.fillStyle = '#041110'; c.fillRect(0, 0, W, H); c.strokeStyle = '#61f5c3'; c.lineWidth = H * .05; c.strokeRect(0, 0, W, H); const k = W / 470; c.setTransform(k, 0, 0, k, W / 2 - 254 * k, H / 2 - 268 * k); c.lineWidth = 27; c.lineCap = c.lineJoin = 'round'; c.strokeStyle = '#f4f8f7';
  for (const d of ['M107 344V238C107 214 122 201 146 201M84 260H137', 'M178 273V344', 'M217 267H276L217 344H276', 'M308 267H367L308 344H367', 'M398 195V318C398 334 408 344 425 344']) c.stroke(new Path2D(d)); c.fillStyle = '#61f5c3'; for (const [x, y, r] of [[178, 225, 15], [202, 197, 9], [222, 177, 6]]) { c.beginPath(); c.arc(x, y, r, 0, TAU); c.fill(); } c.setTransform(1, 0, 0, 1, 0, 0);
}
const cleat = (x, y, z) => [box(.20, .03, .035, x, y + .06, z, BRASS), box(.05, .06, .03, x, y + .03, z, BRASS)];
const plant = (x, y, z, s = 1, tub = [.16, .065, .038]) => [paint(new THREE.CylinderGeometry(.17 * s, .13 * s, .26 * s, 9).translate(x, y + .13 * s, z), tub), ball(.24 * s, x, y + .42 * s, z, LEAF, 1.05, 8), ball(.17 * s, x + .13 * s, y + .52 * s, z + .06 * s, [.045, .080, .024], 1, 7), ball(.05 * s, x - .08 * s, y + .62 * s, z + .12 * s, [.45, .06, .10], 1, 6), ball(.05 * s, x + .15 * s, y + .60 * s, z - .13 * s, [.50, .30, .05], 1, 6)];

// ---------- an open sloop of seven metres
const SLOOP = lines({ L: 6.9, W: 2.3, H: .72 }), SALOON = lines({ L: 8.4, W: 2.7, H: .82, bow: .36, tuck: .30, sheer: .30, stern: .16 });
function sloop({ hull, cover = null, seat = CREAM }) {
  const l = SLOOP, o = [...shell(l, hull), ...rim(l, .075, ROPE, -.03)];
  if (cover) { // under canvas: a ridge along the middle, tight over the edge, a hem below it
    const rows = Array.from({ length: 25 }, (_, i) => { const t = .02 + .97 * i / 24, h = l.high(t), w = l.wide(t) + .035, up = .34 * Math.sin(clamp(t * 1.25) * Math.PI * .62) * (1 + .05 * Math.sin(t * 29)); return [-1, -1, -.8, -.5, -.2, 0, .2, .5, .8, 1, 1].map((u, j) => [l.x(t, h), j === 0 || j === 10 ? h - .17 + .015 * Math.sin(t * 60) : h + .05 + up * (1 - Math.abs(u)) * (1 - .10 * Math.abs(Math.sin(u * 5))), w * u]); }); o.push(skin(rows, cover));
    o.push(...cleat(-3.05, l.high(.04) + .03, 0)); return o;
  }
  o.push(skin(l.rows(24, 7, .07, .13, .05, .985), [hull[0] * .25 + .26, hull[1] * .25 + .235, hull[2] * .25 + .19])); // the inside
  o.push(deck(l, .0, .20, .05, TEAK, .06), box(.05, .42, 1.42, l.x(.20, 0), .57, 0, TEAK)); // the little deck in front
  o.push(deck(l, .2, .985, l.H - .15, TEAK, .10)); // the floor
  for (const s of [1, -1]) { const b = Array.from({ length: 13 }, (_, i) => { const t = .30 + .66 * i / 12, w = l.wide(t) - .09; return [l.x(t, 0), w]; }); for (const [y0, y1, d, c] of [[.42, .47, .46, TEAK], [.47, .57, .43, seat]]) { const r = b.map(([x, w]) => [[x, y0, s * (w - d)], [x, y1, s * (w - d)], [x, y1, s * w], [x, y0, s * w]]); o.push(skin(r, c, s < 0)); } }
  o.push(box(.52, .32, 1.36, 3.0, .31, 0, TEAK), box(.50, .11, 1.60, 3.0, .52, 0, seat), box(.92, .44, .72, .75, .37, 0, TEAK), box(.94, .10, .74, .75, .63, 0, seat)); // stern bench, engine box
  o.push(rod([2.25, .15, .42], [2.17, .86, .42], .05, TEAK, 8), paint(new THREE.TorusGeometry(.20, .018, 6, 20).rotateY(Math.PI / 2 - .35).translate(2.11, .92, .42), MAHOGANY), rod([2.11, .74, .42], [2.11, 1.10, .42], .012, BRASS), rod([2.11, .92, .24], [2.11, .92, .60], .012, BRASS)); // the wheel
  o.push(...pole(3.28, 1.45, 0), ...cleat(-2.75, l.high(.08) - .02, 0), ball(.06, -3.18, l.high(.03) + .10, 0, GLOW), box(.34, .10, .26, 1.55, .62, -.72, [.36, .07, .06]), box(.30, .26, .24, -.7, .29, .1, [.10, .15, .17])); return o;
}

// ---------- a saloon boat: a dark hull, a varnished cabin with lit windows, an open cockpit
function saloon({ hull, cabin = MAHOGANY }) {
  const l = SALOON, o = [...shell(l, hull), ...rim(l, .05, MAHOGANY), skin(l.rows(14, 6, .07, .16, .56, .985), CREAM), deck(l, 0, .575, .06, TEAK, .05, 16), deck(l, .575, .985, l.H - .18, TEAK, .10)];
  const X0 = -2.35, X1 = .65, n = 14, side = (x) => Math.min(l.wide((x + 4.2) / 8.4) - .32, .98) * (x < X0 + .7 ? .70 + .30 * Math.sin((x - X0) / .7 * Math.PI / 2) : 1), xs = Array.from({ length: n + 1 }, (_, i) => X0 + (X1 - X0) * i / n), top = 1.66, low = .70;
  for (const s of [1, -1]) { o.push(skin(xs.map((x) => [[x, low, s * side(x)], [x, top, s * (side(x) - .06)]]), cabin, s > 0)); for (let k = 0; k < 4; k++) { const a = X0 + .62 + k * .62, m = a + .23, z = side(m) - .025; o.push(box(.50, .44, .02, m, 1.24, s * (z + .006), BRASS), box(.44, .38, .02, m, 1.24, s * (z + .018), GLOW), box(.02, .38, .02, m, 1.24, s * (z + .03), cabin)); } }
  for (const [x, w] of [[X0, side(X0)], [X1, side(X1)]]) o.push(box(.05, top - low, 2 * w - .04, x, (top + low) / 2, 0, cabin)); for (const s of [1, -1]) o.push(box(.02, .36, .40, X0 - .03, 1.26, s * .30, GLOW)); o.push(box(.03, .92, .54, X1 + .03, 1.14, 0, [.12, .036, .016]), box(.02, .30, .36, X1 + .05, 1.38, 0, GLOW));
  o.push(skin(Array.from({ length: 13 }, (_, i) => { const x = X0 - .16 + (X1 + 1.25 - X0 + .16) * i / 12, w = side(Math.min(X1, Math.max(X0, x))) + .09; return Array.from({ length: 11 }, (_, j) => { const u = j / 5 - 1; return [x, top + .02 + .15 * (1 - u * u), w * u]; }); }), WHITE), skin(Array.from({ length: 13 }, (_, i) => { const x = X0 - .16 + (X1 + 1.25 - X0 + .16) * i / 12, w = side(Math.min(X1, Math.max(X0, x))) + .09; return [[x, top - .03, -w], [x, top + .03, -w], [x, top + .03, w], [x, top - .03, w]]; }), MAHOGANY)); // the roof reaches over the cockpit
  for (const s of [1, -1]) o.push(rod([X1 + 1.12, .72, s * .95], [X1 + 1.12, top + .02, s * .90], .025, BRASS, 8), box(1.9, .10, .42, 2.65, .60, s * .62, CREAM), box(1.9, .42, .32, 2.65, .38, s * .56, TEAK)); o.push(box(.42, .10, 1.2, 3.62, .60, 0, CREAM), box(.40, .42, 1.2, 3.62, .38, 0, TEAK));
  o.push(paint(new THREE.TorusGeometry(.22, .02, 6, 22).rotateY(Math.PI / 2).translate(X1 + .22, 1.12, -.45), TEAK), rod([X1 + .05, 1.12, -.45], [X1 + .22, 1.12, -.45], .02, BRASS), rod([-1.5, 1.8, 0], [-1.5, 2.75, 0], .028, TEAK, 8), ball(.055, -1.5, 2.80, 0, GLOW), rod([-1.5, 2.7, 0], [-4.0, 1.2, 0], .006, IRON, 4), box(.5, .09, .30, -.4, 1.86, 0, [.40, .20, .05]), ball(.07, X1 + 1.0, top - .10, 0, GLOW));
  for (let i = 0; i < 6; i++) { const t = .045 + i * .05; for (const s of [1, -1]) o.push(rod([l.x(t, 1), l.high(t), s * (l.wide(t) - .06)], [l.x(t, 1), l.high(t) + .42, s * (l.wide(t) - .06)], .012, BRASS, 5)); } for (const s of [1, -1]) o.push(tube(Array.from({ length: 6 }, (_, i) => { const t = .045 + i * .05; return [l.x(t, 1), l.high(t) + .42, s * (l.wide(t) - .06)]; }), .014, BRASS, 5));
  o.push(...pole(4.05, 1.62, 0, 1.2), ...cleat(-3.3, l.high(.1) - .05, 0)); return o;
}

// ---------- an ark: a house of planks on a concrete box, with a terrace
function ark({ wall, trim = WHITE }) {
  const o = [box(17, 1.25, 4.4, 0, .22, 0, [.115, .115, .11]), box(17.08, .10, 4.48, 0, .82, 0, [.05, .052, .054]), box(3.5, .05, 4.1, 6.65, .90, 0, TEAK), box(1.2, .05, 4.1, -7.8, .90, 0, TEAK)], X0 = -7.1, X1 = 4.8, xc = (X0 + X1) / 2, w = X1 - X0;
  o.push(box(w, 2.15, 3.72, xc, 1.95, 0, wall), box(w + .5, .14, 4.2, xc, 3.08, 0, [.055, .058, .06]), box(w + .56, .05, 4.26, xc, 3.17, 0, trim)); // body, eaves, edge
  for (const s of [1, -1]) { const z = s * 1.875; for (const x of [-5.9, -3.7, -1.5, .7, 2.9]) { const door = x === .7, h = door ? 1.92 : 1.12, y = door ? 1.86 : 2.12, ww = door ? .96 : 1.52; o.push(box(ww + .18, h + .18, .05, x, y, z, trim), box(ww, h, .05, x, y, z + s * .012, door ? [.030, .075, .070] : PANE)); if (door) o.push(box(.5, .62, .05, x, 2.36, z + s * .022, GLOW), ball(.035, x + .36, 1.85, z + s * .06, BRASS, 1, 6)); else { o.push(box(.05, h, .05, x, y, z + s * .03, trim), box(ww, .045, .05, x, y + .20, z + s * .03, trim), box(ww + .3, .06, .20, x, y - h / 2 - .10, z + s * .08, trim)); for (const q of [-1, 1]) o.push(box(.22, h, .02, x + q * (ww / 2 - .11), y, z + s * .034, CLOTH)); if (hashy(x * s) < .6) for (let k = 0; k < 5; k++) o.push(ball(.12, x - .6 + k * .3, y - h / 2 + .06, z + s * .12, k % 2 ? LEAF : [.05, .085, .025], 1, 7), ball(.035, x - .5 + k * .27, y - h / 2 + .17, z + s * .19, [[.48, .05, .07], [.52, .40, .42], [.50, .26, .04]][k % 3], 1, 5)); } } }
  o.push(box(.05, 1.95, 2.4, X1 + .012, 1.86, 0, trim), box(.05, 1.80, 1.08, X1 + .03, 1.84, .58, PANE), box(.05, 1.80, 1.08, X1 + .03, 1.84, -.58, PANE), box(1.6, .22, 1.1, -3, 3.30, .3, trim), box(1.45, .03, .95, -3, 3.42, .3, [.10, .16, .20]), rod([1.6, 3.1, -1], [1.6, 4.0, -1], .09, IRON, 10), paint(new THREE.CylinderGeometry(.17, .17, .05, 12).translate(1.6, 4.06, -1), IRON)); // glass doors, a skylight, the stove pipe
  for (let k = 0; k < 3; k++) o.push(box(1.5, .05, .95, 3.4 - k * 1.62 - (k ? 0 : 0), 3.42, .9, [.018, .026, .055], .0)); // solar panels
  for (const z of [-2.05, 2.05]) { for (let k = 0; k < 4; k++) o.push(rod([5.0 + k * 1.1, .92, z], [5.0 + k * 1.1, 1.85, z], .022, IRON, 5)); for (const y of [1.38, 1.85]) o.push(rod([5.0, y, z], [8.3, y, z], .016, IRON, 5)); } for (const y of [1.38, 1.85]) o.push(rod([8.3, y, -2.05], [8.3, y, 2.05], .016, IRON, 5));
  o.push(...pole(8.3, 2.5, 2.05, 1.4), ...plant(7.8, .92, -1.55, 1.25), ...plant(7.7, .92, 1.5, 1.0, [.10, .12, .13]), ...plant(-7.9, .92, 1.3, 1.2), paint(new THREE.CylinderGeometry(.48, .48, .04, 18).translate(6.5, 1.62, .1), TEAK), rod([6.5, .92, .1], [6.5, 1.6, .1], .035, IRON), ball(.06, 6.5, 1.72, .1, GLOW)); for (const [x, z, a] of [[5.75, .1, -1], [7.25, .2, 1]]) o.push(box(.44, .05, .44, x, 1.36, z, TEAK), box(.05, .50, .44, x + a * .21, 1.62, z, TEAK), ...[[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => rod([x + i * .18, .92, z + j * .18], [x + i * .18, 1.35, z + j * .18], .018, TEAK, 5)));
  return o;
}
const hashy = (n) => { const s = Math.sin(n * 91.7 + 4.1) * 43758.5; return s - Math.floor(s); };

// ---------- an old barge people live on: a long black hull, a low cabin with portholes, a wheelhouse at the stern
function barge({ hull = DARK, cabin = [.045, .10, .075] }) {
  const l = lines({ L: 17, W: 4.3, H: .95, bow: .13, tuck: .22, sheer: .46, stern: .30, flat: 4, draft: .5 }), o = [...shell(l, hull, 40), ...rim(l, .075, [.36, .33, .27]), deck(l, 0, .995, .10, [.10, .085, .07], .05, 30)];
  const X0 = -5.4, X1 = 3.4, y0 = .8, top = 1.98, W = 1.62; o.push(box(X1 - X0, top - y0, 2 * W, (X0 + X1) / 2, (top + y0) / 2, 0, cabin));
  o.push(skin(Array.from({ length: 11 }, (_, i) => Array.from({ length: 11 }, (_, j) => { const u = j / 5 - 1; return [X0 - .12 + (X1 - X0 + .24) * i / 10, top + .02 + .20 * (1 - u * u), (W + .10) * u]; })), [.30, .285, .245]), ...[1, -1].map((s) => box(X1 - X0 + .24, .08, .05, (X0 + X1) / 2, top + .0, s * (W + .09), [.36, .33, .27]))); // the round roof
  for (const s of [1, -1]) for (let k = 0; k < 6; k++) { const x = X0 + .85 + k * 1.42, z = s * (W + .005); if (k % 3 === 2) o.push(box(.98, .66, .04, x, 1.45, z, [.36, .33, .27]), box(.86, .54, .04, x, 1.45, z + s * .012, GLOW), box(.04, .54, .04, x, 1.45, z + s * .026, [.36, .33, .27])); else o.push(paint(new THREE.TorusGeometry(.23, .035, 7, 22).translate(x, 1.45, z + s * .015), BRASS), paint(new THREE.CylinderGeometry(.22, .22, .03, 22).rotateX(Math.PI / 2).translate(x, 1.45, z + s * .005), GLOW)); }
  const wx = 4.75; o.push(box(1.9, .95, 2.3, wx, 1.32, 0, MAHOGANY), box(1.82, .80, 2.22, wx, 2.16, 0, [.95, .48, .18]), box(2.15, .09, 2.55, wx, 2.62, 0, [.30, .285, .245])); for (const i of [-1, 0, 1]) for (const s of [1, -1]) { o.push(box(.075, .84, .075, wx + i * .90, 2.17, s * 1.11, MAHOGANY)); if (i) o.push(box(.075, .84, .075, wx + i * .90, 2.17, s * .38, MAHOGANY)); }
  o.push(rod([X0 - .5, .95, 0], [X0 - .5, 2.15, 0], .06, TEAK, 8), rod([X0 - .5, 2.05, 0], [wx - .7, 2.78, 0], .075, [.34, .20, .09], 9), rod([X0 - .5, 2.05, 0], [-7.9, l.high(.03) + .1, 0], .012, IRON, 4), box(.9, .35, .6, -6.9, 1.33, 0, IRON), paint(new THREE.CylinderGeometry(.16, .16, .7, 12).rotateX(Math.PI / 2).translate(-6.9, 1.62, 0), IRON)); // the mast lies down, the winch
  for (const [x, z] of [[-4.6, .9], [-2.4, -.9], [.3, .95], [2.4, -.7]]) o.push(...plant(x, top + .14, z, .95, [.11, .10, .09])); o.push(box(1.1, .16, .7, -.9, top + .28, 0, [.36, .33, .27]), box(1.0, .03, .6, -.9, top + .37, 0, [.10, .16, .20]), rod([1.3, top + .1, .5], [1.3, 2.95, .5], .08, IRON, 10), paint(new THREE.CylinderGeometry(.15, .15, .04, 12).translate(1.3, 3.0, .5), IRON));
  for (const s of [1, -1]) for (const [a, b] of [[.01, .055], [.955, .995]]) o.push(box(.6, .16, .03, l.x((a + b) / 2, .8), l.high(a) - .30, s * (l.wide((a + b) / 2) + .015), [.0, .0, .0])); // name boards
  o.push(...pole(8.05, 2.05, 0, 1.5), rod([7.6, .9, 0], [8.35, 1.35, 0], .05, [.36, .33, .27], 8)); return o;
}

// ---------- the canal boat with the glass roof; `glass` is a second shape, see-through
function tour() {
  const l = lines({ L: 16, W: 3.6, H: .80, bow: .22, tuck: .12, sheer: .26, stern: .06, flat: 3.4 }), o = [...shell(l, [.030, .072, .098], 36), ...rim(l, .06, WHITE, 0), ...rim(l, .035, [.42, .06, .05], -.22), deck(l, 0, .17, .05, TEAK, .06), deck(l, .915, .995, .05, TEAK, .06), deck(l, .17, .915, l.H - .12, [.10, .055, .035], .10, 24)], X0 = -5.35, X1 = 6.55, n = 9;
  const arch = (x, y0 = .82, r = 1) => { const t = clamp((x - X0) / 1.5), w = (1.50 - .28 * (1 - Math.sin(t * Math.PI / 2))) * r, h = (.92 - .34 * (1 - Math.sin(t * Math.PI / 2))) * r; return Array.from({ length: 15 }, (_, j) => { const u = j / 7 - 1, a = Math.pow(Math.abs(u), 2.6); return [x + (1 - t) * (1 - a) * -.0, y0 + h * Math.pow(Math.max(0, 1 - a), .62), w * u]; }); };
  for (let i = 0; i <= n; i++) o.push(tube(arch(X0 + (X1 - X0) * i / n, .82, 1.008), .028, WHITE, 5)); for (const j of [2, 5, 7, 9, 12]) o.push(tube(Array.from({ length: 19 }, (_, i) => arch(X0 + (X1 - X0) * i / 18, .82, 1.006)[j]), j === 7 ? .05 : .022, WHITE, 5)); for (const s of [1, -1]) o.push(box(X1 - X0, .07, .07, (X0 + X1) / 2, .84, s * 1.5, WHITE));
  const coats = [[.30, .05, .05], [.05, .09, .18], [.32, .26, .16], [.06, .11, .07], [.22, .20, .20], [.35, .18, .05]], man = (x, z, k, y = .62) => [paint(new THREE.CylinderGeometry(.15, .19, .52, 8).translate(x, y + .26, z), coats[k % 6]), ball(.105, x, y + .66, z, [[.45, .27, .18], [.22, .115, .070], [.52, .34, .25]][k % 3], 1.15, 8), ball(.112, x + .02, y + .70, z, [[.05, .03, .02], [.20, .12, .05], [.02, .02, .02]][(k + 1) % 3], 1.0, 8)];
  for (let i = 0; i < 10; i++) { const x = -4.0 + i * 1.02; for (const s of [1, -1]) { o.push(box(.46, .09, .92, x, .60, s * .86, [.24, .035, .032]), box(.08, .52, .92, x + .25, .82, s * .86, [.24, .035, .032]), box(.42, .44, .06, x, .36, s * .45, TEAK)); for (const z of [.62, 1.08]) { const k = i * 7 + (s > 0 ? 3 : 0) + (z > 1 ? 1 : 0); if (hashy(k * 1.7) < .62) o.push(...man(x - .02, s * z, k)); } } }
  for (let i = 0; i < 6; i++) o.push(ball(.05, -3.9 + i * 2, 1.60, 0, GLOW, 1, 7)); o.push(...man(-5.0, -.5, 4, .55), paint(new THREE.TorusGeometry(.2, .02, 6, 18).rotateY(Math.PI / 2 - .3).translate(-5.35, 1.0, -.5), TEAK), box(.5, .5, 1.6, -5.62, .55, 0, WHITE)); // the skipper
  o.push(...pole(7.75, 1.6, 0, 1.4), ball(.06, -7.3, l.high(.04) + .16, 0, GLOW), ...cleat(-6.9, l.high(.07) - .04, 0));
  return { solid: o, glass: [skin(Array.from({ length: 25 }, (_, i) => arch(X0 + (X1 - X0) * i / 24)), [.55, .75, .80]), ...[[X0, false], [X1, true]].map(([x, b]) => { const a = arch(x); return skin([a, a.map((p) => [p[0] + (b ? 0 : -.0), .82, p[2]])], [.55, .75, .80], !b); })] };
}

// Ropes and fenders between a boat and the quay, which lies on the +z side; `up` is how high the quay is over the water. `turn`: the boat lies with
// its bow to the other side (+x), so its ropes start where that side of the hull is.
function rig(L, W, up, { plank = false, high = .72, l = null, turn = false } = {}) {
  const o = [], q = W / 2 + .95, T = (t) => (turn ? 1 - t : t), door = turn ? -.7 : .7; for (const s of [1, -1]) { const x = s * L * .38, a = l ? [x, l.high(T(.5 + s * .38)) + .06, l.wide(T(.5 + s * .38)) - .05] : [x, high, W * .42], e = [x + s * .85, up + .035, W / 2 + .47]; /* a slack rope to the edge of the quay, and over it to a ring */ o.push(tube([...Array.from({ length: 9 }, (_, i) => { const t = i / 8; return [a[0] + (e[0] - a[0]) * t, a[1] + (e[1] - a[1]) * t - .16 * Math.sin(t * Math.PI), a[2] + (e[2] - a[2]) * t]; }), [x + s * 1.1, up + .035, q]], .02, ROPE, 5), paint(new THREE.TorusGeometry(.11, .02, 5, 14).rotateX(Math.PI / 2).translate(x + s * 1.1, up + .03, q), IRON)); }
  for (const x of L > 12 ? [-5, -1.5, 2, 5.5] : [-L * .22, L * .05, L * .30]) for (const s of [1, -1]) { const t = T(x / L + .5), z = s * ((l ? l.side(t, .5) : W / 2) + .09); o.push(paint(new THREE.CylinderGeometry(.085, .085, .36, 10).translate(x, .36, z), WHITE), ball(.085, x, .18, z, [.04, .07, .17], .7, 9), ball(.085, x, .54, z, [.04, .07, .17], .7, 9), rod([x, .57, z], [x, l ? l.high(t) + .05 : high, s * ((l ? l.wide(t) : W / 2) - .01)], .009, ROPE, 4)); }
  if (plank) { const a = [door, .95, W / 2 - .1], b = [door, up + .06, W / 2 + 1.15], g = new THREE.BoxGeometry(.78, .055, Math.hypot(b[1] - a[1], b[2] - a[2])); g.rotateX(-Math.atan2(b[1] - a[1], b[2] - a[2])).translate(door, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2); o.push(paint(g, TEAK)); for (const x of [door - .37, door + .37]) o.push(rod([x, a[1] + .85, a[2]], [x, b[1] + .85, b[2]], .016, IRON, 5), rod([x, a[1], a[2]], [x, a[1] + .85, a[2]], .016, IRON, 5), rod([x, b[1], b[2]], [x, b[1] + .85, b[2]], .016, IRON, 5)); } return o;
}

// Where the boats lie along the quays: { kind, x, z, y (the turn of the boat), quay (the turn of its ropes), turn }. None under a bridge.
export const SIZE = [[7, 2.3], [8.4, 2.7], [17, 4.4]]; // length and width of a kind
export function berths(P) {
  const out = []; let k = 0;
  const free = (r, a, [L, W]) => { const c = Math.cos(a), s = Math.sin(a); return !P.bridges.some((b) => { const x = c * r - b.x, z = s * r - b.z; if (Math.hypot(x, z) > b.len / 2 + L) return false; for (let i = 0; i < L + 1; i++) for (const w of [-W / 2, 0, W / 2]) { const l = Math.min(i, L) - L / 2, X = x - s * l + c * w, Z = z + c * l + s * w; if (Math.abs(X * b.dx + Z * b.dz) < b.len / 2 + .3 && Math.abs(-X * b.dz + Z * b.dx) < b.w / 2 + .8) return true; } return false; }); };
  const row = (r, a0, a1, off, s) => { let a = a0; while (a < a1) { const t = hash(++k * 2.1), kind = t < .46 ? 0 : t < .78 ? 1 : 2, [l, w] = SIZE[kind], R = r + s * (off + w / 2); a += (l / 2 + 1) / R; if (a + l / 2 / R > a1) break; if (hash(k * 3.7) < .55 && free(R, a, SIZE[kind])) { const back = !(hash(k) < .5), q = s > 0; out.push({ kind, x: Math.cos(a) * R, z: Math.sin(a) * R, y: -a + Math.PI / 2 + (back ? Math.PI : 0), quay: -a + Math.PI / 2 + (q ? Math.PI : 0), turn: back !== q, k }); } a += (l / 2 + 1 + 9 * hash(k + .5)) / R; } };
  row(P.core, 0, TAU, .5, 1); for (const q of P.quarters) { const e = q.full ? 0 : .02; row(q.ri, q.a0 + e, q.a1 - e, .5, -1); row(q.ro, q.a0 + e, q.a1 - e, .5, 1); }
  return out;
}
// The rounds of the canal boats: over the middle of their canal, through the middle arch, on one canal all the same way and spread out.
export function rounds(P) {
  const mid = [P.core, ...P.rings.map((g) => g.ro)].slice(0, 4).map((r, i) => (r + (P.rings[i]?.ri ?? r + 23)) / 2), per = [1, 3, 3];
  return per.flatMap((n, c) => (mid[c] ? Array.from({ length: n }, (_, i) => ({ r: mid[c], a: hash(c + 7) * TAU + i * TAU / n, d: c % 2 ? 1 : -1 })) : []));
}

// The whole fleet. Per kind (0 sloops, 1 saloon boats, 2 houseboats) the versions you can meet, and its ropes.
export function fleet(up) {
  return {
    boats: [
      [sloop({ hull: [.022, .040, .085] }), sloop({ hull: [.40, .37, .30], seat: [.30, .10, .07] }), sloop({ hull: [.035, .075, .055], cover: [.055, .075, .085] }), sloop({ hull: [.30, .045, .035], cover: [.17, .16, .14] })],
      [saloon({ hull: [.020, .050, .042] }), saloon({ hull: [.40, .385, .34] })],
      [ark({ wall: [.085, .115, .125] }), ark({ wall: [.24, .115, .055], trim: [.50, .48, .42] }), barge({}), barge({ hull: [.030, .045, .085], cabin: [.34, .31, .25] })],
    ],
    rigs: [false, true].map((turn) => [rig(6.9, 2.3, up, { l: SLOOP, turn }), rig(8.4, 2.7, up, { l: SALOON, turn }), rig(17, 4.4, up, { plank: true, high: .95, turn })]), // [bow to the left of the quay, to the right][kind]
    tour: tour(), flags: [[0, [0, 1], banner(3.28, 1.45, 0)], [1, [0, 1], banner(4.05, 1.62, 0, 1.2)], [2, [0, 1], banner(8.3, 2.5, 2.05, 1.4)], [2, [2, 3], banner(8.05, 2.05, 0, 1.5)]], tourFlag: banner(7.75, 1.6, 0, 1.4), // kind, versions, shape
  };
}
