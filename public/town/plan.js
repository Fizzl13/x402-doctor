// The ground plan of Trust City: rings of land with canals between them, every network its own quarter, every seller a
// building. Pure arithmetic (no three.js), so the tests can check it. Units are metres, the centre is at 0,0.
//
//   plan(town) -> { houses, quarters, rings, bridges, streets, parks, core, gate, R }
//
// The rules a visitor can rely on:
//   - water runs only between networks (and around the square in the middle), never through one
//   - the size of a building follows from how many endpoints the seller has there, nothing else (size())
//   - the biggest sellers of a network stand along its canals
export const TAU = Math.PI * 2;
// The arches under a bridge: how many, how far apart, and how wide each is open to both sides of its middle, at the water.
export const arches = (br) => { const na = br.long ? 9 : br.side ? 1 : 3, span = br.len / na; return { na, span, half: span / 2 - (br.side ? 1.7 : 1) }; };
export const hash = (n) => { const s = Math.sin(n * 127.1 + 11.7) * 43758.5453; return s - Math.floor(s); };
export const QUAY = 8.4, STREET = 9.2, CANAL = 23, SIDE = 15, CORE = 36, DEPTH = 10;

// ---------- how big: a small house for one endpoint, a palace for a thousand
const SIZES = [[0, 4.1, 7.0], [1, 4.6, 8.0], [2, 5.1, 9.2], [4, 6.4, 11.6], [6, 8.3, 14.4], [8, 12.4, 16.6], [10, 20, 19.5], [13.5, 34, 27]]; // log2(endpoints), width, height to the eaves
export function size(n) {
  const l = Math.log2(Math.max(1, n)); let i = 1; while (i < SIZES.length - 1 && SIZES[i][0] < l) i++;
  const [a, b] = [SIZES[i - 1], SIZES[i]], t = Math.min(1, (l - a[0]) / (b[0] - a[0])), w = a[1] + (b[1] - a[1]) * t, h = a[2] + (b[2] - a[2]) * t;
  return { w, h, d: w > 15 ? 13 : DEPTH, floors: w > 15 ? Math.round(h / 4.9) : Math.max(2, Math.round(h / 3.25)), cols: w > 15 ? Math.round(w / 2.75) : Math.max(2, Math.round(w / 2.05)) };
}

// ---------- one quarter: blocks of houses around gardens. Every block is a closed ring of fronts: two long rows and two short ends.
// A segment is a stretch of street front: { R, f, a0, a1 } along a circle (f 1 looks outward, -1 inward) or { a, f, r0, r1 } along a radius.
function blocks(ri, a0, a1, np, court, full) {
  const out = []; const deep = DEPTH * 2 + court;
  for (let p = 0; p < np; p++) {
    const r0 = ri + QUAY + p * (deep + STREET), r1 = r0 + deep, rm = (r0 + r1) / 2;
    const edge = full ? 0 : (SIDE / 2 + QUAY) / r0, from = a0 + edge, to = a1 - edge, n = Math.max(1, Math.round((to - from) * rm / 104));
    for (let c = 0; c < n; c++) {
      const step = (to - from) / n, half = STREET / 2 / r0, b0 = from + c * step + (c || full ? half : 0), b1 = from + (c + 1) * step - (c < n - 1 || full ? half : 0), ends = (b1 - b0) * r0 > 30;
      const e0 = ends ? DEPTH / r0 : 0, canalIn = p === 0, canalOut = p === np - 1;
      const B = { p, r0, r1, a0: b0, a1: b1, court, segs: [] };
      if ((b1 - b0 - 2 * e0) * r0 > 4) B.segs.push({ R: r0, f: -1, a0: b0 + e0, a1: b1 - e0, len: (b1 - b0 - 2 * e0) * r0, canal: canalIn });
      const e1 = ends ? DEPTH / r1 : 0; B.segs.push({ R: r1, f: 1, a0: b0 + e1, a1: b1 - e1, len: (b1 - b0 - 2 * e1) * r1, canal: canalOut });
      if (ends) { B.segs.push({ a: b0, f: -1, r0, r1, len: deep, canal: !full && c === 0 }); B.segs.push({ a: b1, f: 1, r0, r1, len: deep, canal: !full && c === n - 1 }); }
      out.push(B);
    }
  }
  return out;
}

// Houses into the fronts: the widest first and along the water, the rest mixed. Returns null when they don't fit.
function fill(list, bl, seed) {
  const segs = bl.flatMap((b, i) => b.segs.map((s) => ({ ...s, b: i, got: [], used: 0 }))), cap = segs.reduce((n, s) => n + s.len, 0);
  if (list.reduce((n, h) => n + h.w, 0) > cap * 1.06) return null;
  const big = list.filter((h) => h.w >= 11.5), rest = list.filter((h) => h.w < 11.5), rnd = (k) => hash(seed * 3.1 + k);
  const water = segs.filter((s) => s.canal), other = segs.filter((s) => !s.canal);
  for (const h of big) {
    const fits = (g) => g.filter((s) => s.len - s.used >= h.w - .5 && s.used < s.len * .62).sort((a, b) => a.used / a.len - b.used / b.len || rnd(a.b * 7 + a.f) - rnd(b.b * 7 + b.f)), s = fits(water)[0] || fits(other)[0] || segs.filter((q) => q.len * 1.08 >= q.used + h.w).sort((a, b) => a.used / a.len - b.used / b.len)[0];
    if (!s) return null; s.got.push(h); s.used += h.w;
  }
  // the others: the water side takes the larger ones more often
  const order = rest.map((h, i) => [h, h.w * (.55 + rnd(i + 50))]).sort((a, b) => b[1] - a[1]).map((q) => q[0]); let near = order, k = 0;
  for (const s of [...water, ...other]) {
    while (near.length) {
      const room = s.len * 1.03 - s.used; if (room < 3.6) break; let i = Math.floor(rnd(++k + 900) * Math.min(near.length, 14)); if (near[i].w > room) { let best = -1; for (let j = 0; j < near.length; j++) if (near[j].w <= room && (best < 0 || near[j].w > near[best].w)) { best = j; if (near[j].w > room - .35) break; } if (best < 0) break; i = best; }
      s.used += near[i].w; s.got.push(near[i]); near.splice(i, 1);
    }
  }
  // what is left goes where a little squeezing makes room
  for (const h of [...near]) { const s = segs.filter((q) => q.len * 1.12 >= q.used + h.w).sort((a, b) => (b.len - b.used) - (a.len - a.used))[0]; if (!s) return null; s.got.push(h); s.used += h.w; }
  return segs;
}

function place(segs, bl, q, seed, houses) {
  let g = 0; const parks = [];
  for (const s of segs) {
    if (!s.got.length) { parks.push(s); continue; } g++;
    for (let i = s.got.length - 1; i > 0; i--) { const z = Math.floor(hash(seed + g * 5.3 + i) * (i + 1)); [s.got[i], s.got[z]] = [s.got[z], s.got[i]]; }
    const slack = s.len - s.used, st = Math.max(.88, Math.min(1.14, s.len / s.used)), span = s.used * st; let at = (s.len - span) / 2; void slack;
    for (const h of s.got) {
      const w = h.w * st, mid = at + w / 2; at += w; let x, z, nx, nz;
      if (s.R) { const a = s.a0 + mid / s.R; nx = Math.cos(a) * s.f; nz = Math.sin(a) * s.f; x = Math.cos(a) * s.R; z = Math.sin(a) * s.R; } else { const r = s.r0 + mid; nx = -Math.sin(s.a) * s.f; nz = Math.cos(s.a) * s.f; x = Math.cos(s.a) * r; z = Math.sin(s.a) * r; }
      houses.push({ i: houses.length, q, site: h.site, cat: h.cat, n: h.n, pay: h.pay, why: h.why, net: h.net, x, z, nx, nz, w, h: h.h, d: h.d, floors: h.floors, cols: h.cols, canal: s.canal, seed: hash(h.site * 1.31 + q * 17.7) });
    }
  }
  return parks;
}

export function plan(town) {
  const houses = [], quarters = [], parks = [], rings = [], Q = town.quarters.map((q, i) => ({ i, id: q.id, name: q.name, list: q.houses.map(([site, cat, n, pay, why, net]) => ({ site, cat, n, pay, why: why ?? null, net: net || null, ...size(n) })) }));
  const sorted = [...Q].sort((a, b) => b.list.length - a.list.length), base = sorted[0], second = sorted[1], others = sorted.slice(2);
  // a network that is a ring of its own
  const ring = (q, ri) => {
    for (let np = 1; np < 14; np++) { const at = (c) => { const bl = blocks(ri, 0, TAU, np, c, true), s = fill(q.list, bl, q.i + 1); return s && { bl, s, c }; }; if (!at(13)) continue; let lo = 5, hi = 13, best = at(13); if (at(lo)) best = at(lo); else for (let i = 0; i < 9; i++) { const m = (lo + hi) / 2, t = at(m); if (t) { best = t; hi = m; } else lo = m; } const ro = ri + QUAY * 2 + np * (DEPTH * 2 + best.c) + (np - 1) * STREET; parks.push(...place(best.s, best.bl, q.i, q.i * 31 + 7, houses)); quarters.push({ q: q.i, id: q.id, name: q.name, ri, ro, a0: 0, a1: TAU, full: true, np, blocks: best.bl }); rings.push({ ri, ro }); return ro; }
    throw new Error('no ring fits');
  };
  let r = CORE + CANAL; if (second) r = ring(second, r) + CANAL; r = ring(base, r) + CANAL;
  // the others share rings: their angle follows from what they need
  const share = (list, np, mid, room) => {
    if (!list.length) return; const court = 8, ro = r + QUAY * 2 + np * (DEPTH * 2 + court) + (np - 1) * STREET, got = [];
    for (const q of list) { let lo = (SIDE + QUAY * 2 + 9) / r, hi = TAU; const at = (th) => { const bl = blocks(r, 0, th, np, court, false), s = fill(q.list, bl, q.i + 1); return s && { bl, s }; }; for (let i = 0; i < 16; i++) { const m = (lo + hi) / 2; at(m) ? hi = m : lo = m; } got.push([q, hi]); }
    const sum = got.reduce((n, g) => n + g[1], 0), free = TAU - sum; if (free < room) return got; const gap = Math.min(free - room, room ? 0 : 0) / got.length; let a = mid - (sum + gap * got.length) / 2;
    const w = []; got.forEach((g, i) => (i % 2 ? w.push(g) : w.unshift(g)));      // the largest in the middle
    for (const [q, th] of w) { const bl = blocks(r, a, a + th, np, court, false), s = fill(q.list, bl, q.i + 1); parks.push(...place(s, bl, q.i, q.i * 31 + 7, houses)); quarters.push({ q: q.i, id: q.id, name: q.name, ri: r, ro, a0: a, a1: a + th, full: false, np, blocks: bl }); a += th + gap; }
    rings.push({ ri: r, ro, open: true }); r = ro + CANAL; return null;
  };
  const GATE = -Math.PI / 2, back = GATE + Math.PI, wide = others.filter((q) => q.list.length >= 60), narrow = others.filter((q) => q.list.length < 60);
  // As narrow as they fit in one ring; too many for one ring get a second one outside it.
  const around = (list, nps, room) => { for (const np of nps) if (!share(list, np, back, room)) return; if (list.length < 2) throw new Error('a quarter does not fit'); const half = list.length >> 1; around(list.slice(0, half), nps, room); around(list.slice(half), nps, room); };
  around(wide, [2, 3, 4, 5, 6], .55);
  const gateRing = rings.at(-1) && rings.at(-1).open ? rings.at(-1) : { ri: r, ro: r + 45 };
  around(narrow, [1, 2, 3], .8);
  const R = r - CANAL;
  const P = { houses, quarters, parks, rings, core: CORE, R, vault: islet(quarters, rings), gate: { a: GATE, r: (gateRing.ri + gateRing.ro) / 2, ri: gateRing.ri, ro: gateRing.ro, half: 30 / gateRing.ri } };
  // what stands in the way besides houses: the tower on the square and the two round towers of the gate
  const g = P.gate, gr = g.ri + 21, at = (u) => ({ x: Math.cos(g.a) * gr + Math.sin(g.a) * u, z: Math.sin(g.a) * gr - Math.cos(g.a) * u, r: 4.4 }); P.anchor = anchorAt(g.a); P.solid = [{ x: 0, z: 0, half: 5.1 }, at(-7.4), at(7.4), { ...P.anchor, r: 3.6 }]; if (P.vault) P.solid.push({ x: P.vault.x, z: P.vault.z, r: 5.6 });
  P.land = land(P); P.bridges = bridges(P); P.grid = grid(P); return P;
}

// ---------- the anchor
// On the square, beside the way in from the gate: the city is drawn from the day's records, and those are anchored on chain.
function anchorAt(gate) { const a = gate + .62, r = 18.5; return { a, x: Math.cos(a) * r, z: Math.sin(a) * r }; }

// ---------- the islet of the vault
// The Agent Vault (/vault) stands on X Layer, so it stands on an islet of its own off that quarter, behind a bridge. Only where the open
// water is: when another ring lies outside the quarter there is no room, and no islet.
function islet(quarters, rings) {
  const q = quarters.find((x) => x.id === 'eip155:196' && !x.full); if (!q || rings.some((g) => g.ri > q.ro)) return null;
  const a = (q.a0 + q.a1) / 2, ri = q.ro + 13, ro = ri + 21, r = (ri + ro) / 2 + 1.5; return { a, ri, ro, half: (11 + SIDE / 2) / ri, x: Math.cos(a) * r, z: Math.sin(a) * r, from: q.ro };
}

// ---------- land and water
// Every piece of land is a slice of a ring: { ri, ro, a0, a1, full }. A side that looks at another network ends half a canal earlier.
function land(P) {
  const L = [{ ri: 0, ro: P.core, a0: 0, a1: TAU, full: true, q: -1 }]; for (const q of P.quarters) L.push({ ri: q.ri, ro: q.ro, a0: q.a0, a1: q.a1, full: q.full, q: q.q });
  const g = P.gate; L.push({ ri: g.ri, ro: g.ro, a0: g.a - g.half, a1: g.a + g.half, full: false, q: -2 }); const v = P.vault; if (v) L.push({ ri: v.ri, ro: v.ro, a0: v.a - v.half, a1: v.a + v.half, full: false, q: -3 }); return L;
}
const turn = (a) => ((a % TAU) + TAU) % TAU;
// How far inside this piece of land a point is (negative: outside).
export function inside(l, x, z) { const r = Math.hypot(x, z), d = Math.min(l.ri ? r - l.ri : 1e9, l.ro - r); if (l.full) return d; const w = l.a1 - l.a0, t = turn(Math.atan2(z, x) - l.a0), e = t <= w ? Math.min(t, w - t) * r : -Math.min(t - w, TAU - t) * r; return Math.min(d, e - SIDE / 2); }
export const landAt = (P, x, z, m = 0) => P.land.find((l) => inside(l, x, z) >= m) || null;

function bridges(P) {
  const B = []; const both = (a, r0, r1, half) => { for (const k of [-1, 0, 1]) { const da = (k * half) / r0; for (const [r, e] of [[r0 - 1, 0], [r1 + 1, 0]]) { void e; if (!landAt(P, Math.cos(a + da) * r, Math.sin(a + da) * r, .4)) return false; } } return true; };
  // over the round canals: one about every 120 metres, where there is land on both sides
  const radii = [P.core, ...P.rings.map((g) => g.ro)], next = P.rings.map((g) => g.ri); for (let i = 0; i < next.length; i++) { const r0 = radii[i], r1 = next[i], n = Math.max(4, Math.round(TAU * r1 / 122)); for (let k = 0; k < n; k++) { const a = P.gate.a + (k + (i % 2 && i !== 2 ? .5 : 0)) / n * TAU; if (both(a, r0, r1, 5)) B.push({ a, r0, r1, w: 7.6, x: Math.cos(a) * (r0 + r1) / 2, z: Math.sin(a) * (r0 + r1) / 2, dx: Math.cos(a), dz: Math.sin(a), len: r1 - r0 }); } }
  // over the straight canals between two networks: along both quays
  const open = P.quarters.filter((q) => !q.full); for (const q of open) for (const o of open) if (q !== o && q.ri === o.ri && Math.abs(q.a1 - o.a0) < 1e-6) for (const r of [q.ri + 4.2, q.ro - 4.2]) { const a = q.a1; B.push({ side: true, a, w: 6.4, x: Math.cos(a) * r, z: Math.sin(a) * r, dx: -Math.sin(a), dz: Math.cos(a), len: SIDE }); }
  const v = P.vault; if (v) B.push({ side: true, a: v.a, w: 5, x: Math.cos(v.a) * (v.from + v.ri) / 2, z: Math.sin(v.a) * (v.from + v.ri) / 2, dx: Math.cos(v.a), dz: Math.sin(v.a), len: v.ri - v.from });
  const g = P.gate, a = g.a; B.push({ long: true, a, r0: g.ro, r1: g.ro + 120, w: 9, x: Math.cos(a) * (g.ro + 60), z: Math.sin(a) * (g.ro + 60), dx: Math.cos(a), dz: Math.sin(a), len: 120 }); return B;
}

// ---------- where you can walk
const CELL = 24;
function grid(P) { const G = new Map(), put = (x, z, h) => { const k = Math.floor(x / CELL) + ',' + Math.floor(z / CELL); if (!G.has(k)) G.set(k, []); G.get(k).push(h); }; for (const h of P.houses) { const seen = new Set(); for (const u of [-1, -.5, 0, .5, 1]) for (const v of [0, .5, 1]) { const x = h.x + h.nz * u * h.w / 2 - h.nx * h.d * v, z = h.z - h.nx * u * h.w / 2 - h.nz * h.d * v, k = Math.floor(x / CELL) + ',' + Math.floor(z / CELL); if (!seen.has(k)) { seen.add(k); put(x, z, h); } } } return G; }
export function near(P, x, z, reach = 1) { const o = [], seen = new Set(), i = Math.floor(x / CELL), j = Math.floor(z / CELL); for (let a = -reach; a <= reach; a++) for (let b = -reach; b <= reach; b++) for (const h of P.grid.get((i + a) + ',' + (j + b)) || []) if (!seen.has(h.i)) { seen.add(h.i); o.push(h); } return o; }
export function onBridge(P, x, z, m = .5) { for (const b of P.bridges) { const u = (x - b.x) * b.dx + (z - b.z) * b.dz, v = -(x - b.x) * b.dz + (z - b.z) * b.dx; if (Math.abs(u) <= b.len / 2 + .8 && Math.abs(v) <= b.w / 2 - m) return { b, u, v }; } return null; }
export function free(P, x, z, m = .5) {
  if (!landAt(P, x, z, m) && !onBridge(P, x, z, m)) return false;
  for (const s of P.solid) if (s.half ? Math.max(Math.abs(x - s.x), Math.abs(z - s.z)) < s.half + m : Math.hypot(x - s.x, z - s.z) < s.r + m) return false;
  for (const h of near(P, x, z)) { const dx = x - h.x, dz = z - h.z, u = Math.abs(dx * h.nz - dz * h.nx), v = -(dx * h.nx + dz * h.nz); if (u < h.w / 2 + m && v > -m - .15 && v < h.d + m) return false; }
  return true;
}
// The height of the ground: bridges are humped.
export const RISE = 1.35;
export function groundY(P, x, z) { const o = onBridge(P, x, z, 0); if (!o) return 0; const t = Math.min(1, Math.abs(o.u) / (o.b.len / 2)); return (o.b.long ? 1.6 : RISE) * (1 - t * t); }
// Can you walk away from here? The gardens inside a block of houses are free ground too, but closed all round. From a point the ground is
// followed until a bridge, or until there is no more of it; what was found is kept, so the next point nearby costs nothing.
const STEP = .7;
export function open(P, x, z) {
  const K = (P.open ??= new Map()), key = (i, j) => i * 65536 + j, i0 = Math.floor(x / STEP), j0 = Math.floor(z / STEP); let todo = [];
  for (const [i, j] of [[i0, j0], [i0 + 1, j0], [i0, j0 + 1], [i0 + 1, j0 + 1]]) if (free(P, i * STEP, j * STEP, .5)) todo.push([i, j]);
  if (!todo.length) return false; const seen = new Map(todo.map((c) => [key(...c), 1])); let out = false;
  while (todo.length && !out) { const next = []; for (const [i, j] of todo) { const was = K.get(key(i, j)); if (was || (was === undefined && onBridge(P, i * STEP, j * STEP, .5))) { out = true; break; } if (was === false) continue; for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const k = key(i + a, j + b); if (!seen.has(k) && free(P, (i + a) * STEP, (j + b) * STEP, .5)) { seen.set(k, 1); next.push([i + a, j + b]); } } } todo = next; }
  for (const k of seen.keys()) K.set(k, out); return out;
}
// Where the little figure may be put down: on a street, a quay, a square or a bridge. Not on a roof, not in the water, not in a closed garden. A point that is just
// off (a kerb, a tree of a quay) moves up to 1.5 m. -> { x, z, yaw }, looking where the view is free, or null.
// (vx, vz): the way the map looked, so you don't end up facing back.
export function putDown(P, x, z, vx = 0, vz = -1) {
  const ok = (a, b) => free(P, a, b, .5) && open(P, a, b); let at = ok(x, z) ? [x, z] : null; for (let r = .5; !at && r <= 1.5; r += .5) for (let k = 0; !at && k < 12; k++) { const a = k / 12 * TAU, p = [x + Math.cos(a) * r, z + Math.sin(a) * r]; if (ok(...p)) at = p; } if (!at) return null; [x, z] = at;
  // The way with the longest free view, and of two that are as good the one the map looked along. Water doesn't stand in the way, a house does.
  let best = -1, yaw = 0; for (let k = 0; k < 24; k++) { const a = k / 24 * TAU, dx = -Math.sin(a), dz = -Math.cos(a); let d = 1; while (d < 40 && !indoors(P, x + dx * d, z + dz * d)) d++; const s = d * (1 + .4 * (dx * vx + dz * vz)); if (s > best) { best = s; yaw = a; } }
  return { x, z, yaw };
}
const indoors = (P, x, z) => near(P, x, z).some((h) => { const dx = x - h.x, dz = z - h.z, v = -(dx * h.nx + dz * h.nz); return Math.abs(dx * h.nz - dz * h.nx) < h.w / 2 + .4 && v > -.4 && v < h.d + .4; });
