// x402 Trust City: the Trust Index as a city at night on an island, drawn in the browser with three.js. One tower per seller
// (the site behind its x402 endpoints), as tall as its number of endpoints on a log scale, its floors stacked by today's
// verdicts (go, caution, don't pay, unreachable): the windows, the lines round the steps and the light on the taller towers
// have the verdict's colour, and a red beacon stands on every seller with an endpoint not to pay. Streets, traffic, parks,
// lamps, water, moon and the shape of a tower are scenery and say nothing about a seller.
// Data: /api/trust/atlas (the same map as atlas.fizzl.eu). Built with textContent where text comes from sellers.
// ?quality=high or ?quality=low in the address fixes the sharpness; without it a slow device gets a less sharp picture.
(() => {
  const $ = (id) => document.getElementById(id);
  const stage = $("stage"), canvas = $("city"), msg = $("msg"); const intro = document.querySelector(".intro");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const fmt = (n) => Number(n).toLocaleString("en-GB");
  const KIDX = { g: 0, c: 1, n: 2, x: 3 };
  const KCOL = ["#19c08f", "#ffb627", "#ff3b30", "#5d6f6b"];

  function webgl() {
    try { const c = document.createElement("canvas"); return !!(c.getContext("webgl2") || c.getContext("webgl")); } catch { return false; }
  }
  function fail(text) { msg.hidden = false; msg.textContent = text; }

  addEventListener("DOMContentLoaded", () => {
    if (!window.THREE || !webgl()) return fail("This page needs WebGL. The same data is on the Trust Index page.");
    fetch("/api/trust/atlas").then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))))
      .then(build).catch(() => fail("The city could not be built right now. Try again in a minute."));
  });

  function build(DATA) {
    const THREE = window.THREE;
    const days = DATA.days, D = days.length, d = D - 1, sellers = DATA.sellers;
    const S = sellers.length;
    const sc = new Uint32Array(S * 4);
    for (const [si, h] of DATA.endpoints) { const k = KIDX[(h || "")[d]]; if (k !== undefined) sc[si * 4 + k]++; }
    for (const [si, perDay] of DATA.seller_days || []) sc.set(perDay[d], si * 4);
    const total = (i) => sc[i * 4] + sc[i * 4 + 1] + sc[i * 4 + 2] + sc[i * 4 + 3];
    const order = [...Array(S).keys()].filter((i) => total(i) > 0).sort((a, b) => total(b) - total(a) || (sellers[a][0] < sellers[b][0] ? -1 : 1));
    const N = order.length;
    const dayName = new Date(days[d] + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

    let endpoints = 0, nogo = 0, nogoSellers = 0;
    for (const i of order) { endpoints += total(i); nogo += sc[i * 4 + 2]; if (sc[i * 4 + 2]) nogoSellers++; }
    const stats = $("stats");
    stats.replaceChildren();
    const add = (t, cls) => { const b = document.createElement("b"); b.textContent = t; if (cls) b.className = cls; stats.append(b); };
    add(fmt(N)); stats.append(" sellers · "); add(fmt(endpoints)); stats.append(" paid endpoints · ");
    add(fmt(nogo), "red"); stats.append(" a careful agent won't pay · scan of " + dayName);

    // ---------------------------------------------------------------- the plan of the city: blocks of 4 × 4 lots with streets
    // between them, on an island. The biggest sellers stand in the middle and take four lots each, some blocks are parks.
    const height = (t) => 0.12 + 2 * Math.pow(Math.log10(t + 1), 1.62);
    const seeded = (s) => () => ((s = (s * 16807) % 2147483647) / 2147483647);
    const rnd = seeded(402);
    const PITCH = 5.1, BIG = 5.6; // one block and its street; from this height a tower gets four lots
    const hs = order.map((si) => height(total(si)));
    const big = hs.filter((h) => h > BIG).length, need = (N - big + big * 4) / 16;
    const far2 = (x, z) => { const q = Math.atan2(z, x); return Math.hypot(x, z) * (1 + 0.06 * Math.sin(3 * q + 1) + 0.045 * Math.sin(5 * q + 2.2)); };
    const blocks = [];
    for (let i = -24; i <= 24; i++) for (let j = -24; j <= 24; j++) blocks.push([i * PITCH, j * PITCH, far2(i * PITCH, j * PITCH)]);
    blocks.sort((p, q) => p[2] - q[2] || p[0] - q[0] || p[1] - q[1]);
    const parks = [], used = [];
    for (const blk of blocks) {
      if (used.length >= need + 1) break;
      if (used.length > 36 && rnd() < 0.055) parks.push(blk); else used.push(blk);
    }
    const quads = [];
    for (const [x, z] of used) for (const qx of [-1, 1]) for (const qz of [-1, 1]) quads.push([x + qx, z + qz, far2(x + qx, z + qz)]);
    quads.sort((p, q) => p[2] - q[2] || p[0] - q[0] || p[1] - q[1]);
    const lots = [];
    for (const [x, z] of quads.slice(big)) for (const qx of [-0.5, 0.5]) for (const qz of [-0.5, 0.5]) lots.push([x + qx, z + qz, far2(x + qx, z + qz)]);
    lots.sort((p, q) => p[2] - q[2] || p[0] - q[0] || p[1] - q[1]);
    const cells = order.map((_, n) => (n < big ? quads[n] : lots[n - big]));
    const empty = lots.slice(N - big);
    // The coast: round every block, a little smoother than the blocks are.
    const TURN = 120, coastR = new Float32Array(TURN);
    const ring = (arr, wide, f) => arr.map((_, i) => { let v = 0; for (let k = -wide; k <= wide; k++) { const q = arr[(i + k + TURN) % TURN]; v = f === Math.max ? Math.max(v, q) : v + q / (2 * wide + 1); } return v; });
    for (const [x, z] of [...used, ...parks]) for (const cx of [-2.4, 0, 2.4]) for (const cz of [-2.4, 0, 2.4]) {
      const i = Math.floor(((Math.atan2(z + cz, x + cx) / (2 * Math.PI)) + 1) * TURN) % TURN;
      coastR[i] = Math.max(coastR[i], Math.hypot(x + cx, z + cz));
    }
    const coastRing = ring(ring(coastR, 2, Math.max), 3, null).map((v) => v + 1.1);
    const coast = (q) => { const f = ((q / (2 * Math.PI)) + 2) * TURN - 0.5, i = Math.floor(f), t = f - i; return coastRing[((i % TURN) + TURN) % TURN] * (1 - t) + coastRing[(((i + 1) % TURN) + TURN) % TURN] * t; };
    const R = coastRing.reduce((s, v) => s + v, 0) / TURN, WATER = -0.42;

    // ---------------------------------------------------------------- renderer, scene, camera
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: "high-performance" });
    const gl = renderer.getContext();
    renderer.setClearColor(0x000000, 0);
    renderer.info.autoReset = true;
    const scene = new THREE.Scene(), city = new THREE.Group(); // city: everything the water mirrors
    scene.add(city);
    const camera = new THREE.PerspectiveCamera(38, 1, 0.12, R * 16);
    const camAng = Math.atan2(0.46, -0.36), portrait = stage.clientWidth < stage.clientHeight * 1.15, away = R * (portrait ? 1.62 : 1.56);
    camera.position.set(Math.cos(camAng) * away, R * (portrait ? 0.4 : 0.27), Math.sin(camAng) * away);
    let controls = null;
    if (window.fingerTurn) window.fingerTurn(stage, () => controls, () => { controls.autoRotate = false; });
    controls = new THREE.OrbitControls(camera, stage); // the box round the canvas: a pinch may start on a label
    controls.touches.TWO = THREE.TOUCH.DOLLY_ROTATE; // two fingers zoom and tilt; one finger is finger-turn.js
    controls.target.set(0, portrait ? 4 : 5, 0);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 3;
    controls.maxDistance = R * 3;
    controls.maxPolarAngle = Math.PI * 0.485;
    controls.autoRotate = !reduced;
    controls.autoRotateSpeed = 0.3;
    controls.update();
    const stopAuto = () => { controls.autoRotate = false; };
    let down = null; // where the pointer went down; null once a second finger joins, then lifting one is no tap
    stage.addEventListener("pointerdown", (ev) => { stopAuto(); down = ev.isPrimary ? [ev.clientX, ev.clientY] : null; }, true);
    stage.addEventListener("wheel", stopAuto, { passive: true, capture: true });
    const dragged = (ev) => !down || Math.hypot(ev.clientX - down[0], ev.clientY - down[1]) > 6;
    const onLabel = (el, open) => el.addEventListener("click", (ev) => { if (!ev.detail || !dragged(ev)) open(); }); // detail 0: the keyboard

    // ---------------------------------------------------------------- light and air, the same for every material
    const lin = (hex) => new THREE.Color(hex).convertSRGBToLinear();
    const time = { value: 0 }, eye = { value: new THREE.Vector3() };
    const dirAt = (q, up) => new THREE.Vector3(Math.cos(q), up, Math.sin(q)).normalize();
    const AIR = {
      uTime: time, uEye: eye, uHaze: { value: 0.0042 * (48 / R) },
      uMoon: { value: dirAt(camAng + Math.PI + 0.25, 0.135) }, uDusk: { value: dirAt(camAng + Math.PI - 0.5, 0) },
    };
    const AIR_GLSL = `
      uniform float uTime; uniform vec3 uEye; uniform float uHaze; uniform vec3 uMoon; uniform vec3 uDusk;
      float hash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
      vec3 airColor(vec3 d) {
        float u = max(d.y, 0.0);
        vec3 c = mix(vec3(0.0042, 0.0135, 0.0205), vec3(0.0005, 0.0017, 0.0046), smoothstep(0.0, 0.75, pow(u, 0.6)));
        c += vec3(0.004, 0.018, 0.017) * exp(-u * 12.0);                                   // the city lights up its own haze
        float s = max(0.5 + 0.5 * dot(normalize(d.xz + vec2(1e-5)), uDusk.xz), 0.0);    // never a hair below 0: pow() of that is undefined
        c += vec3(0.060, 0.019, 0.012) * pow(s, 14.0) * exp(-u * 13.0);                      // the last of the evening light
        float m = max(dot(d, uMoon), 0.0);
        c += vec3(0.036, 0.048, 0.062) * (pow(m, 90.0) * 0.3 + pow(m, 1800.0) * 1.2);         // the moon behind thin cloud
        return c;
      }
      float hazeAt(vec3 p) { float d = distance(p, uEye); return 1.0 - exp(-d * uHaze * (0.3 + 0.7 * exp(-max(p.y, 0.0) * 0.14))); }
      vec3 inAir(vec3 c, vec3 p) { vec3 v = normalize(p - uEye); return mix(c, airColor(normalize(vec3(v.x, 0.02, v.z))), hazeAt(p)); }
      vec3 nightLight(vec3 alb, vec3 n, float y, float open) {
        vec3 sky = mix(vec3(0.008, 0.013, 0.018), vec3(0.024, 0.043, 0.058), 0.5 + 0.5 * n.y) * open;
        vec3 moon = vec3(0.11, 0.15, 0.20) * max(dot(n, uMoon), 0.0) * open;
        vec3 street = vec3(1.0, 0.70, 0.42) * 0.20 * exp(-max(y, 0.0) * 1.9) * (1.0 - 0.8 * max(n.y, 0.0));
        return alb * (sky + moon + street);
      }`;
    const air = (extra) => ({ ...AIR, ...(extra || {}) });

    // ---------------------------------------------------------------- towers: instanced pieces, one per verdict and per step
    const SHAPES = ["box", "cut", "round"];
    const pieces = { box: [], cut: [], round: [] }; // [x, z, y0, y1, w, d, kind, seller]
    const bands = [];   // lines of light round a step: [shape, x, z, y, w, d, kind]
    const solids = { box: [], cyl: [], ball: [] }; // plain things: [x, y, z, w, h, d, colour, glow, turn]
    const beacons = [], tips = [];
    const top = new Map(); // seller -> [x, z, height]
    const look = new Map(); // seller -> [facade 0-1, seed, openness height, foot]
    const solid = (shape, x, y, z, w, h, d, colour, glow, turn) => solids[shape].push([x, y, z, w, h, d, colour, glow || 0, turn || 0]);
    // How high the neighbours stand: the lower floors between them get less sky.
    const near = new Map(), key = (x, z) => Math.round(x / 2) + "," + Math.round(z / 2);
    cells.forEach(([x, z], n) => { const k = key(x, z), v = near.get(k) || [0, 0]; near.set(k, [v[0] + hs[n], v[1] + 1]); });
    const around = (x, z) => { let s = 0, c = 0; for (const dx of [-2, 0, 2]) for (const dz of [-2, 0, 2]) { const v = near.get(key(x + dx, z + dz)); if (v) { s += v[0]; c += v[1]; } } return c ? s / c : 0; };
    order.forEach((si, n) => {
      const [x, z] = cells[n], t = total(si), h = hs[n], wide = n < big, r1 = rnd(), r2 = rnd(), r3 = rnd(), r4 = rnd();
      const shape = h > 1.6 ? (r1 < 0.6 ? "box" : r1 < 0.86 ? "cut" : "round") : "box";
      let w = wide ? 1.22 + 0.3 * r2 + (h > 9 ? 0.16 : 0) : h > 1.6 ? 0.66 + 0.18 * r2 : 0.56 + 0.3 * r2;
      let dd = shape === "round" ? w : wide ? 1.22 + 0.3 * r3 : h > 1.6 ? 0.66 + 0.18 * r3 : 0.56 + 0.3 * r3;
      // Where the tower steps back: [up to this height, share of its foot].
      const style = r4;
      let steps = [[h, 1]];
      if (h > 6) steps = style < 0.45 ? [[h * 0.5, 1], [h * 0.76, 0.82], [h * 0.92, 0.6], [h, 0.36]] : style < 0.75 ? [[h * 0.09, 1.08], [h * 0.94, 0.86], [h, 0.66]] : [[h * 0.66, 1], [h, 0.76]];
      else if (h > 3) steps = style < 0.4 ? [[h * 0.62, 1], [h * 0.87, 0.78], [h, 0.52]] : style < 0.75 ? [[h * 0.14, 1.06], [h, 0.82]] : [[h * 0.93, 1], [h, 0.7]];
      else if (h > 1.6) steps = style < 0.5 ? [[h * 0.78, 1], [h, 0.7]] : [[h * 0.2, 1.05], [h, 0.84]];
      const stepAt = (y) => steps.find((q) => y < q[0] - 1e-6) || steps[steps.length - 1];
      let y = 0, topKind = 3;
      for (let k = 0; k < 4; k++) {
        const c = sc[si * 4 + k];
        if (!c) continue;
        const end = y + (h * c) / t;
        // Floors of one verdict that cross a step are drawn in pieces.
        for (let q = y; q < end - 1e-6;) {
          const st = stepAt(q), b = Math.min(end, st[0]);
          pieces[shape].push([x, z, q, b, w * st[1], dd * st[1], k, si]);
          if (h > 2.6 && Math.abs(b - st[0]) < 1e-6) bands.push([shape, x, z, b, w * st[1], dd * st[1], k]);
          q = b > q ? b : end;
        }
        y = end; topKind = k;
      }
      top.set(si, [x, z, h]);
      look.set(si, [r2 * 0.5 + r3 * 0.5, Math.floor(rnd() * 997), Math.min(around(x, z), h * 0.95), h]);
      const last = steps[steps.length - 1][1], tw = w * last, td = dd * last;
      // Roofs: plant rooms, water tanks on the middle ones, masts on the tall ones.
      if (h > 0.3 && h < 6) {
        const c = 1 + Math.floor(rnd() * 2.4);
        for (let i = 0; i < c; i++) { const a = 0.1 + rnd() * 0.16, b = 0.1 + rnd() * 0.16; solid("box", x + (rnd() - 0.5) * (tw - a) * 0.8, h, z + (rnd() - 0.5) * (td - b) * 0.8, a, 0.04 + rnd() * 0.08, b, rnd() < 0.5 ? "#59646a" : "#474f52"); }
        if (h > 0.6 && rnd() < 0.22) { const a = x + (rnd() - 0.5) * tw * 0.5, b = z + (rnd() - 0.5) * td * 0.5; solid("cyl", a, h + 0.05, b, 0.13, 0.15, 0.13, "#6b5a4a"); solid("cyl", a, h + 0.2, b, 0.08, 0.03, 0.08, "#3f3a35"); }
      }
      if (sc[si * 4 + 2]) beacons.push([x, h + (h > 6 ? 0.1 : 0.13), z, 0.8 + Math.min(1, sc[si * 4 + 2] / t) + (h > 3 ? 0.5 : 0)]);
      if (h > 5 && topKind !== 3) { const mh = (0.7 + rnd() * 1.1) * (1 + h / 14); solid("cyl", x, h, z, 0.05, mh * 0.6, 0.05, "#8b979b"); solid("cyl", x, h + mh * 0.6, z, 0.025, mh * 0.4, 0.025, "#8b979b"); tips.push([x, h + mh, z, 0.8]); }
    });

    // Unit shapes standing on y = 0. aSide: along which axis a wall runs (0: x, 1: z, 2: round the whole) and how many of
    // that length it is, so every wall gets a whole number of windows. No floor: nobody sees it.
    function unit(shape) {
      const pos = [], nor = [], wall = [], idx = [];
      const quad = (p, q, np, nq, axis, len, u0, u1, face) => {
        const i = pos.length / 3;
        pos.push(p[0], 0, p[1], q[0], 0, q[1], q[0], 1, q[1], p[0], 1, p[1]);
        nor.push(np[0], 0, np[1], nq[0], 0, nq[1], nq[0], 0, nq[1], np[0], 0, np[1]);
        for (const u of [u0, u1, u1, u0]) wall.push(u, axis, len, face);
        idx.push(i, i + 2, i + 1, i, i + 3, i + 2);
      };
      let rim;
      if (shape === "round") {
        const S = 20;
        rim = [...Array(S).keys()].map((i) => { const q = (i / S) * 2 * Math.PI; return [Math.cos(q) / 2, Math.sin(q) / 2]; });
        rim.forEach((p, i) => { const q = rim[(i + 1) % S]; quad(p, q, [p[0] * 2, p[1] * 2], [q[0] * 2, q[1] * 2], 2, Math.PI, i / S, (i + 1) / S, 0); });
      } else {
        const c = shape === "cut" ? 0.16 : 0;
        rim = c ? [[0.5, -0.5 + c], [0.5, 0.5 - c], [0.5 - c, 0.5], [-0.5 + c, 0.5], [-0.5, 0.5 - c], [-0.5, -0.5 + c], [-0.5 + c, -0.5], [0.5 - c, -0.5]] : [[0.5, -0.5], [0.5, 0.5], [-0.5, 0.5], [-0.5, -0.5]];
        rim.forEach((p, i) => {
          const q = rim[(i + 1) % rim.length], dx = q[0] - p[0], dz = q[1] - p[1], l = Math.hypot(dx, dz), nn = [dz / l, -dx / l];
          quad(p, q, nn, nn, Math.abs(dx) < 1e-6 ? 1 : Math.abs(dz) < 1e-6 ? 0 : 2, l, 0, 1, i);
        });
      }
      const i0 = pos.length / 3;
      rim.forEach((p) => { pos.push(p[0], 1, p[1]); nor.push(0, 1, 0); wall.push(0, 0, 0, 9); });
      for (let i = 1; i < rim.length - 1; i++) idx.push(i0, i0 + i + 1, i0 + i);
      const g = new THREE.InstancedBufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
      g.setAttribute("aWall", new THREE.Float32BufferAttribute(wall, 4));
      g.setIndex(idx);
      return g;
    }

    const KLIN = KCOL.map(lin);
    const towerMat = new THREE.ShaderMaterial({
      uniforms: air({ uHi: { value: -1 } }),
      vertexShader: `
        attribute vec4 aWall; attribute vec3 aCol; attribute vec4 aKind; attribute vec4 aLook;
        uniform float uHi;
        varying vec3 vP; varying vec3 vN; varying vec3 vCol; varying vec4 vKind; varying vec4 vLook; varying vec2 vWin; varying vec3 vTop; varying float vHi;
        void main() {
          vec3 s = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
          vec4 p = instanceMatrix * vec4(position, 1.0);                                   // in the city: also right in the mirror
          vP = p.xyz; vN = normal; vCol = aCol; vKind = aKind; vLook = aLook;
          float len = aWall.y < 0.5 ? s.x : aWall.y < 1.5 ? s.z : 0.5 * (s.x + s.z);
          vWin = vec2(aWall.x * max(2.0, floor(len * aWall.z * 12.0 + 0.5)), aWall.w);
          vTop = vec3((0.5 - abs(position.xz)) * s.xz, 0.0);
          vHi = abs(aKind.w - uHi) < 0.5 ? 1.0 : 0.0;
          gl_Position = projectionMatrix * viewMatrix * modelMatrix * p;
        }`,
      fragmentShader: AIR_GLSL + `
        varying vec3 vP; varying vec3 vN; varying vec3 vCol; varying vec4 vKind; varying vec4 vLook; varying vec2 vWin; varying vec3 vTop; varying float vHi;
        void main() {
          vec3 n = normalize(vN), v = normalize(uEye - vP);
          float y = vP.y, kind = floor(vKind.z + 0.5), seed = floor(vLook.y + 0.5) * 0.37, face = floor(vWin.y + 0.5), // rounded: a hair of difference would give every pixel its own window
             wall = step(abs(n.y), 0.5);
          float open = mix(0.30, 1.0, smoothstep(0.0, vLook.z + 0.05, y));
          vec3 stone = mix(vec3(0.24, 0.27, 0.30), vec3(0.34, 0.31, 0.27), fract(seed * 3.7)) * (0.6 + 0.7 * fract(seed * 1.9));
          vec3 col;
          if (wall > 0.5) {
            vec2 g = vec2(vWin.x, y * 9.0), id = floor(g), f = fract(g), w = fwidth(g) * 0.75 + 1e-4;
            // Three kinds of facade: glass with thin posts, long ribbons, separate windows.
            float t = vLook.x; vec4 e = t < 0.42 ? vec4(0.06, 0.94, 0.10, 0.86) : t < 0.62 ? vec4(-1.0, 2.0, 0.30, 0.84) : vec4(0.20, 0.80, 0.24, 0.80);
            float glass = smoothstep(e.x - w.x, e.x + w.x, f.x) * (1.0 - smoothstep(e.y - w.x, e.y + w.x, f.x)) * smoothstep(e.z - w.y, e.z + w.y, f.y) * (1.0 - smoothstep(e.w - w.y, e.w + w.y, f.y));
            vec3 room = vec3(t < 0.62 ? floor(id.x / 3.0) : id.x, id.y, seed + face * 7.3);
            float r = hash(room), r2 = hash(room + 11.7), r3 = hash(vec3(id.y, seed, 5.1));
            float share = vKind.x + (r3 > 0.86 ? 0.45 : 0.0);
            float lobby = step(id.y, 0.5) * step(kind, 2.5);
            float lit = max(step(1.0 - share, r), lobby * step(0.25, r2));
            vec3 lamp = mix(mix(vec3(0.95, 1.0, 0.93), vec3(1.0, 0.80, 0.56), step(0.7, r2)), vCol * 2.1, vKind.y * (0.55 + 0.6 * r2));
            // A look into the room: along the line of sight to its back wall, side walls, floor or ceiling.
            vec3 ray = -v, go = vec3(dot(ray, vec3(-n.z, 0.0, n.x)) * 12.0, ray.y * 9.0, max(-dot(ray, n), 0.02) * 9.0);
            vec3 hit = vec3((go.x > 0.0 ? 1.0 - f.x : -f.x) / (abs(go.x) < 1e-3 ? (go.x > 0.0 ? 1e-3 : -1e-3) : go.x), (go.y > 0.0 ? 1.0 - f.y : -f.y) / (abs(go.y) < 1e-3 ? (go.y > 0.0 ? 1e-3 : -1e-3) : go.y), 1.1 / go.z);
            float deep = min(hit.z, min(hit.x, hit.y)); vec3 spot = vec3(f, 0.0) + go * deep;
            float shade = deep == hit.z ? 0.74 - 0.42 * step(spot.y, 0.22 + 0.3 * hash(vec3(floor(spot.x * 4.0), id))) : deep == hit.y ? (go.y > 0.0 ? 1.0 + 1.3 * step(abs(spot.x - 0.5), 0.2) : 0.30) : 0.56;
            float blind = step(0.62, hash(room + 3.3)); shade = mix(shade * (1.15 - 0.4 * spot.z), 0.95, blind * step(1.0 - 0.75 * hash(vec3(id, seed)), f.y));
            vec3 inside = lamp * mix(shade * 1.25, 0.8, smoothstep(0.10, 0.35, w.y)) * (0.4 + 1.0 * r2) * 1.3;
            // Far away the windows are smaller than a pixel: groups of rooms first, then the average.
            float d1 = smoothstep(0.45, 1.1, max(w.x, w.y) * 1.33), d2 = smoothstep(0.45, 1.2, max(w.x / 4.0, w.y / 3.0) * 1.33);
            float area = t < 0.42 ? 0.67 : t < 0.62 ? 0.54 : 0.34;
            float some = mix(0.35 + 1.3 * hash(vec3(floor(id.x / 4.0), floor(id.y / 3.0), seed)), 1.0, d2);
            vec3 mean = mix(vec3(0.95, 0.95, 0.85), vCol * 2.1, vKind.y * 0.95) * 0.36 * share * area * some * (0.62 + 0.7 * step(0.7, abs(n.x)));
            // Joints between the panels, and the wall under a window a little darker than the posts.
            float joint = 1.0 - 0.45 * (1.0 - smoothstep(0.0, 0.05 + w.y, f.y)) * (1.0 - d1) - 0.12 * step(f.y, 0.24) * (1.0 - d1);
            col = nightLight(stone * joint * (0.92 + 0.16 * hash(vec3(id, seed + face))), n, y, open);
            vec3 mirror = airColor(reflect(-v, n)) * (0.25 + 0.75 * pow(max(1.0 - max(dot(n, v), 0.0), 0.0), 3.0)) * open;
            col = mix(col, mirror * 0.9 + 0.002, glass * (1.0 - lit) * (1.0 - d1) + d1 * area * 0.7);
            col = mix(mix(col, inside, glass * lit), col + mean, d1);
            // Tall towers are lit from the top down in the colour of their verdict.
            col += vCol * exp(-(vLook.w - y) * 1.1) * 0.10 * smoothstep(2.4, 4.0, vLook.w) * step(kind, 2.5) * (1.0 - 0.5 * glass);
            col += vCol * vKind.y * 0.02 * step(0.5, kind) * step(kind, 2.5);
          } else {
            float edge = min(vTop.x, vTop.y), par = 1.0 - smoothstep(0.018, 0.034, edge);
            float grain = hash(vec3(floor(vP.xz * 26.0), seed));
            col = nightLight(stone * (0.42 + 0.16 * grain) * (1.0 + 0.9 * par), n, y + 1.0, open);
            col += vCol * (0.010 + 0.05 * par) * step(0.5, kind) * step(kind, 2.5);
          }
          col = mix(col, col * 1.9 + vec3(0.05, 0.12, 0.10), vHi);
          gl_FragColor = vec4(inAir(col, vP), 1.0);
        }`,
    });
    towerMat.extensions = { derivatives: true };
    // Per verdict: share of lit windows, how much of the light has the verdict's colour.
    const KPAR = [[0.30, 0.74], [0.50, 1.0], [0.62, 1.0], [0.36, 1.0]];
    const m = new THREE.Matrix4(), turnM = new THREE.Matrix4(), towers = [];
    for (const shape of SHAPES) {
      const list = pieces[shape];
      if (!list.length) continue;
      const g = unit(shape), mesh = new THREE.InstancedMesh(g, towerMat, list.length), L = list.length;
      const aCol = new Float32Array(L * 3), aKind = new Float32Array(L * 4), aLook = new Float32Array(L * 4), who = new Int32Array(L);
      list.forEach(([x, z, y0, y1, w, dd, k, si], i) => {
        m.makeScale(w, y1 - y0, dd); m.setPosition(x, y0, z); mesh.setMatrixAt(i, m);
        aCol.set([KLIN[k].r, KLIN[k].g, KLIN[k].b], i * 3); aKind.set([KPAR[k][0], KPAR[k][1], k, si], i * 4); aLook.set(look.get(si), i * 4);
        who[i] = si;
      });
      g.setAttribute("aCol", new THREE.InstancedBufferAttribute(aCol, 3));
      g.setAttribute("aKind", new THREE.InstancedBufferAttribute(aKind, 4));
      g.setAttribute("aLook", new THREE.InstancedBufferAttribute(aLook, 4));
      mesh.userData.who = who; mesh.frustumCulled = false;
      towers.push(mesh); city.add(mesh);
    }

    // Lines of light round the steps of the taller towers: the walls of a thin slice of the same shape.
    const lineMat = new THREE.ShaderMaterial({
      uniforms: air(),
      vertexShader: "attribute vec3 aCol; varying vec3 vP; varying vec3 vCol; void main() { vec4 p = instanceMatrix * vec4(position, 1.0); vP = p.xyz; vCol = aCol; gl_Position = projectionMatrix * viewMatrix * modelMatrix * p; }",
      fragmentShader: AIR_GLSL + "varying vec3 vP; varying vec3 vCol; void main() { gl_FragColor = vec4(inAir(vCol, vP), 1.0); }",
    });
    for (const shape of SHAPES) {
      const list = bands.filter((q) => q[0] === shape && q[6] !== 3);
      if (!list.length) continue;
      const g = unit(shape), mesh = new THREE.InstancedMesh(g, lineMat, list.length), aCol = new Float32Array(list.length * 3);
      g.setIndex(Array.from(g.index.array).slice(0, (shape === "round" ? 20 : shape === "cut" ? 8 : 4) * 6)); // walls only: a lit roof reads as a white tile
      list.forEach(([, x, z, y, w, dd, k], i) => {
        m.makeScale(w + 0.012, 0.017, dd + 0.012); m.setPosition(x, y - 0.02, z); mesh.setMatrixAt(i, m);
        const s = k ? 3.4 : 2.2; aCol.set([KLIN[k].r * s, KLIN[k].g * s, KLIN[k].b * s], i * 3);
      });
      g.setAttribute("aCol", new THREE.InstancedBufferAttribute(aCol, 3));
      mesh.frustumCulled = false; city.add(mesh);
    }

    // ---------------------------------------------------------------- the Fizzl Agent Wallet gate, on the bridge into the city
    // A gate where an agent enters the city to buy. Its arcs of light run only to sellers whose endpoints are all go
    // in today's scan: a careful agent pays there after a check, and never to a red tower however close it stands.
    // Drawn from today's verdicts only: no payments, no customers.
    const gateAng = camAng + 2.42, GS = 1.8, dirX = Math.cos(gateAng), dirZ = Math.sin(gateAng), shore = coast(gateAng);
    const GATE_R = shore + 7, gx = dirX * GATE_R, gz = dirZ * GATE_R, turn = -gateAng; // the bridge runs along its own x
    const onBridge = (along, across) => [dirX * along - dirZ * across, dirZ * along + dirX * across];
    const span = (along, across, y, l, h, w, colour, glow) => { const [x, z] = onBridge(along, across); solid("box", x, y, z, l, h, w, colour, glow, turn); };
    const END = shore + 78, lamps = [], strings = [];
    span((shore - 1.2 + END) / 2, 0, -0.06, END - shore + 1.2, 0.09, 1.5, "#39444a");
    for (const s of [-1, 1]) span((shore - 1.2 + END) / 2, s * 0.74, 0.03, END - shore + 1.2, 0.05, 0.04, "#6c7a80");
    const PIERS = [GATE_R, GATE_R + 26, GATE_R + 52];
    PIERS.forEach((p, i) => {
      const H = 3.2 * GS, mint = i ? 0 : 1.7, c = i ? "#46545a" : "#1d3f38";
      for (const s of [-1, 1]) {
        span(p, s * 1.0, WATER - 0.1, 0.34, H + 0.5, 0.26, c);
        if (mint) for (const e of [-1, 1]) span(p + e * 0.18, s * 0.86, 0.1, 0.03, H - 0.3, 0.05, "#61f5c3", mint);
      }
      span(p, 0, H - 0.1, 0.4, 0.42, 2.3, c); span(p, 0, H * 0.62, 0.28, 0.16, 1.8, c);
      if (mint) for (const e of [-1, 1]) span(p + e * 0.21, 0, H - 0.16, 0.03, 0.06, 2.0, "#61f5c3", mint);
      tips.push([...((q) => [q[0], H + 0.5, q[1]])(onBridge(p, 0)), i ? 0.8 : 0.01]);
    });
    // Two cables, hanging from pier to pier, with a string of small lights.
    const hang = (along) => {
      const H = 3.2 * GS + 0.2, ends = [shore - 0.6, ...PIERS, END];
      for (let i = 0; i < ends.length - 1; i++) if (along <= ends[i + 1] + 1e-6) {
        const t = (along - ends[i]) / (ends[i + 1] - ends[i]), y0 = i === 0 ? 0.2 : H, y1 = i === ends.length - 2 ? 0.2 : H;
        return y0 + (y1 - y0) * t - (y0 === y1 ? H * 0.82 : H * 0.42) * 4 * t * (1 - t) * (y0 === y1 ? 1 : 0.55);
      }
      return 0.2;
    };
    for (const s of [-1, 1]) {
      const line = [];
      for (let q = shore - 0.6; q <= END; q += 0.8) {
        const [x, z] = onBridge(q, s * 0.8), y = Math.max(0.16, hang(q)); line.push(new THREE.Vector3(x, y, z));
        if (y > 0.4) { solid("box", x, 0.03, z, 0.012, y - 0.03, 0.012, "#5a686e"); strings.push([x, y, z, 1]); }
        if (Math.round(q / 0.8) % 3 === 0) lamps.push([onBridge(q, s * 0.7)[0], 0.3, onBridge(q, s * 0.7)[1], 1]);
      }
      city.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(line), new THREE.LineBasicMaterial({ color: 0x2a3a3c })));
    }
    // What a pointer hits: one invisible box round the gate.
    const gate = new THREE.Mesh(new THREE.BoxGeometry(0.9, 3.6 * GS, 2.7), new THREE.MeshBasicMaterial());
    gate.visible = false; gate.position.set(gx, 1.8 * GS, gz); gate.rotation.y = turn; city.add(gate);
    const gateTop = new THREE.Vector3(gx, 3.35 * GS, gz);

    // ---------------------------------------------------------------- parks, trees, street lamps
    const GREEN = ["#2c5a3c", "#35683f", "#264d3a", "#41704a"];
    const tree = (x, z, s) => { solid("cyl", x, 0.02, z, 0.025, 0.1 * s, 0.025, "#4a3d30"); solid("ball", x, 0.07 * s, z, 0.2 * s, 0.24 * s, 0.2 * s, GREEN[Math.floor(rnd() * 4)]); };
    for (const [x, z] of parks) {
      solid("box", x, 0, z, 4.05, 0.022, 4.05, "#2e4d33");
      solid("box", x, 0.0, z, 4.05, 0.026, 0.22, "#8a8273"); solid("box", x, 0.0, z, 0.22, 0.026, 4.05, "#8a8273");
      for (let i = 0; i < 34; i++) { const a = (rnd() - 0.5) * 3.8, b = (rnd() - 0.5) * 3.8; if (Math.abs(a) > 0.2 && Math.abs(b) > 0.2) tree(x + a, z + b, 0.8 + rnd() * 0.9); }
      for (const a of [-1.2, 1.2]) { lamps.push([x + a, 0.24, z + 0.16, 0.9]); lamps.push([x + 0.16, 0.24, z + a, 0.9]); }
    }
    for (const [x, z] of empty) for (let i = 0; i < 4; i++) tree(x + (rnd() - 0.5) * 0.8, z + (rnd() - 0.5) * 0.8, 0.8 + rnd() * 0.7);
    for (const [x, z] of used) for (const a of [-1.9, -0.64, 0.64, 1.9]) for (const s of [-1, 1]) { lamps.push([x + a, 0.22, z + s * 2.12, 0.8]); lamps.push([x + s * 2.12, 0.22, z + a, 0.8]); }
    const built = new Set([...used, ...parks].map(([x, z]) => Math.round(x / PITCH) + "," + Math.round(z / PITCH)));
    for (let i = 0; i < 2600; i++) { // the lawns between the last streets and the water
      const q = rnd() * 2 * Math.PI, r = R * (0.72 + 0.4 * rnd()), x = Math.cos(q) * r, z = Math.sin(q) * r, bx = Math.round(x / PITCH), bz = Math.round(z / PITCH);
      if (r < coast(q) - 1 && !built.has(bx + "," + bz) && Math.max(Math.abs(x - bx * PITCH), Math.abs(z - bz * PITCH)) < 2) tree(x, z, 0.9 + rnd());
    }
    const quay = Math.round(2 * Math.PI * R / 1.1);
    for (let i = 0; i < quay; i++) { const q = (i / quay) * 2 * Math.PI, r = coast(q); lamps.push([Math.cos(q) * (r - 0.12), 0.18, Math.sin(q) * (r - 0.12), 1]); if (i % 2) tree(Math.cos(q) * (r - 0.75), Math.sin(q) * (r - 0.75), 0.9 + rnd() * 0.5); }

    // The plain things together: boxes, cylinders and tree tops in one material.
    const solidMat = new THREE.ShaderMaterial({
      uniforms: air(),
      vertexShader: `
        attribute vec4 aTint; varying vec3 vP; varying vec3 vN; varying vec4 vTint;
        void main() { vec4 p = instanceMatrix * vec4(position, 1.0); vP = p.xyz; vN = normalize(mat3(instanceMatrix) * normal); vTint = aTint; gl_Position = projectionMatrix * viewMatrix * modelMatrix * p; }`,
      fragmentShader: AIR_GLSL + `
        varying vec3 vP; varying vec3 vN; varying vec4 vTint;
        void main() { vec3 c = vTint.w > 0.0 ? vTint.rgb * vTint.w : nightLight(vTint.rgb, normalize(vN), vP.y, 0.85); gl_FragColor = vec4(inAir(c, vP), 1.0); }`,
    });
    const GEO = { box: new THREE.BoxGeometry(1, 1, 1), cyl: new THREE.CylinderGeometry(0.5, 0.5, 1, 10), ball: new THREE.IcosahedronGeometry(0.5, 1) };
    for (const s of Object.keys(solids)) {
      const list = solids[s], g = GEO[s], mesh = new THREE.InstancedMesh(g, solidMat, Math.max(1, list.length)), tint = new Float32Array(Math.max(1, list.length) * 4), seen = {};
      g.translate(0, 0.5, 0);
      list.forEach(([x, y, z, w, h, dd, colour, glow, q], i) => {
        m.makeScale(w, h, dd); if (q) m.premultiply(turnM.makeRotationY(q)); m.setPosition(x, y, z); mesh.setMatrixAt(i, m);
        const c = seen[colour] || (seen[colour] = lin(colour)); tint.set([c.r, c.g, c.b, glow], i * 4);
      });
      g.setAttribute("aTint", new THREE.InstancedBufferAttribute(tint, 4));
      mesh.count = list.length; mesh.frustumCulled = false; city.add(mesh);
    }

    // ---------------------------------------------------------------- points of light: beacons, masts, street lamps, traffic
    const POINT_FS = AIR_GLSL + `
      uniform vec3 color; varying vec4 vA; varying vec3 vP;
      void main() {
        float d = length(gl_PointCoord - 0.5) * 2.0, a = ((1.0 - smoothstep(0.0, 0.4, d)) * 1.6 + pow(max(0.0, 1.0 - d), 2.5) * 0.5) * vA.w * (1.0 - hazeAt(vP));
        gl_FragColor = vec4(vA.rgb * color * a, 0.0);
      }`;
    const glows = [];
    function points(list, hex, size, least, pulse) {
      const g = new THREE.BufferGeometry(), L = list.length, pos = new Float32Array(L * 3), par = new Float32Array(L * 2);
      list.forEach((p, i) => { pos.set([p[0], p[1], p[2]], i * 3); par.set([p[3] === undefined ? 1 : p[3], rnd() * 6.283], i * 2); });
      g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      g.setAttribute("aPar", new THREE.BufferAttribute(par, 2));
      const mat = new THREE.ShaderMaterial({
        uniforms: air({ color: { value: lin(hex) }, uScale: { value: 1 } }),
        vertexShader: `
          attribute vec2 aPar; uniform float uTime; uniform float uScale; varying vec4 vA; varying vec3 vP;
          void main() {
            vP = position; vec4 mv = modelViewMatrix * vec4(position, 1.0); float aPhase = aPar.y;
            float want = aPar.x * ${size.toFixed(3)} * uScale / -mv.z, got = max(want, ${least.toFixed(2)});
            vA = vec4(vec3(1.0), (${reduced ? "1.0" : pulse}) * min(1.0, want * want / (got * got) + 0.12));
            gl_PointSize = got; gl_Position = projectionMatrix * mv;
          }`,
        fragmentShader: POINT_FS, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, premultipliedAlpha: true,
      });
      const p = new THREE.Points(g, mat);
      p.frustumCulled = false; city.add(p); glows.push(mat);
      return mat;
    }
    points(beacons, "#ff3a2c", 0.62, 2.2, "1.5 + 1.3 * sin(uTime * 2.2 + aPhase)");
    points(tips, "#ffffff", 0.24, 1.6, "1.8 * step(0.5, fract(uTime * 0.5 + aPhase))");
    points(lamps, "#ffcf96", 0.34, 1.3, "1.15");
    points(strings, "#9dffe0", 0.16, 1.2, "0.9");
    points([[gx, 3.35 * GS, gz, 1]], "#61f5c3", 3.2, 6, "0.8 + 0.25 * sin(uTime * 1.6)");

    // Cars: a dark body with two lamps in front and two behind, on the right side of every street and on the bridge.
    const roads = [];
    for (let k = -24; k < 24; k++) {
      const c = (k + 0.5) * PITCH;
      for (const axis of [0, 1]) {
        // The part of this street on the island.
        let a = 0, b = 0;
        const has = (x, z) => built.has(Math.round(x / PITCH) + "," + Math.round(z / PITCH));
        const on = (s) => { const x = axis ? c : s, z = axis ? s : c, o = PITCH / 2; return axis ? has(x - o, z) || has(x + o, z) : has(x, z - o) || has(x, z + o); };
        if (!on(0)) continue;
        while (on(a - 0.5)) a -= 0.5;
        while (on(b + 0.5)) b += 0.5;
        if (b - a > 6) roads.push(axis ? [c, a, 0, 1, b - a] : [a, c, 1, 0, b - a]);
      }
    }
    const [b0x, b0z] = onBridge(shore - 1, 0);
    const CARS = Math.min(1000, roads.length * 26), carA = new Float32Array(CARS * 4), carB = new Float32Array(CARS * 4);
    for (let i = 0; i < CARS; i++) {
      const bridge = i < 44, road = bridge ? [b0x, b0z, dirX, dirZ, END - shore] : roads[Math.floor(rnd() * roads.length)], way = rnd() < 0.5 ? 1 : -1, [x, z, ux, uz, len] = road;
      const lane = (bridge ? 0.3 : 0.17 + 0.17 * Math.floor(rnd() * 2)) * way;
      carA.set([x - uz * lane, z + ux * lane, ux, uz], i * 4); carB.set([len, way, 0.5 + rnd() * 0.7, rnd() * len], i * 4);
    }
    const CAR_GLSL = `
      attribute vec4 aRoad; attribute vec4 aCar; uniform float uTime;
      vec4 carAt() { float s = mod(aCar.w + uTime * aCar.z * aCar.y, aCar.x); return vec4(aRoad.xy + aRoad.zw * s, s, smoothstep(0.0, 1.0, s) * smoothstep(0.0, 1.0, aCar.x - s)); }`;
    const carGeo = new THREE.InstancedBufferGeometry(), carBox = new THREE.BoxGeometry(0.17, 0.05, 0.075);
    carBox.translate(0, 0.035, 0);
    carGeo.setAttribute("position", carBox.attributes.position); carGeo.setAttribute("normal", carBox.attributes.normal); carGeo.setIndex(carBox.index);
    carGeo.setAttribute("aRoad", new THREE.InstancedBufferAttribute(carA, 4)); carGeo.setAttribute("aCar", new THREE.InstancedBufferAttribute(carB, 4));
    carGeo.instanceCount = CARS;
    const cars = new THREE.Mesh(carGeo, new THREE.ShaderMaterial({
      uniforms: air(),
      vertexShader: CAR_GLSL + `varying vec3 vP; varying vec3 vN; varying float vC; void main() {
        vC = fract(aCar.w * 7.7); vec4 c = carAt(); vec2 u = aRoad.zw; vec3 q = position * step(0.02, c.w);
        vP = vec3(c.x + u.x * q.x - u.y * q.z, q.y, c.y + u.y * q.x + u.x * q.z); vN = vec3(u.x * normal.x - u.y * normal.z, normal.y, u.y * normal.x + u.x * normal.z);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(vP, 1.0); }`,
      fragmentShader: AIR_GLSL + "varying vec3 vP; varying vec3 vN; varying float vC; void main() { gl_FragColor = vec4(inAir(nightLight(mix(vec3(0.10, 0.12, 0.15), vec3(0.62, 0.62, 0.60), step(0.55, vC) * vC), normalize(vN), vP.y, 1.0), vP), 1.0); }",
    }));
    cars.frustumCulled = false; city.add(cars);
    const carLight = new THREE.BufferGeometry(), la = new Float32Array(CARS * 8), lb = new Float32Array(CARS * 8), le = new Float32Array(CARS * 6);
    for (let i = 0; i < CARS * 2; i++) { la.set(carA.subarray((i >> 1) * 4, (i >> 1) * 4 + 4), i * 4); lb.set(carB.subarray((i >> 1) * 4, (i >> 1) * 4 + 4), i * 4); le[i * 3] = i & 1 ? 1 : -1; }
    carLight.setAttribute("position", new THREE.BufferAttribute(le, 3)); carLight.setAttribute("aRoad", new THREE.BufferAttribute(la, 4)); carLight.setAttribute("aCar", new THREE.BufferAttribute(lb, 4));
    const carLightMat = new THREE.ShaderMaterial({
      uniforms: air({ color: { value: new THREE.Color(1, 1, 1) }, uScale: { value: 1 } }),
      vertexShader: CAR_GLSL + `
        uniform vec3 uEye; uniform float uScale; varying vec4 vA; varying vec3 vP;
        void main() {
          vec4 c = carAt(); float front = position.x, way = aCar.y * front; vec2 u = aRoad.zw * way;
          vP = vec3(c.x + u.x * 0.09, 0.05, c.y + u.y * 0.09);
          vec4 mv = modelViewMatrix * vec4(vP, 1.0);
          float seen = smoothstep(-0.1, 0.5, dot(normalize(uEye - vP), vec3(u.x, 0.0, u.y)));    // lamps shine one way
          float want = (front > 0.0 ? 0.19 : 0.14) * uScale / -mv.z, got = max(want, 1.5);
          vA = vec4(front > 0.0 ? vec3(1.0, 0.94, 0.82) * 1.9 : vec3(1.0, 0.07, 0.04) * 1.5, seen * c.w * min(1.0, want * want / (got * got) + 0.25));
          gl_PointSize = got; gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: POINT_FS, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, premultipliedAlpha: true,
    });
    const carLights = new THREE.Points(carLight, carLightMat);
    carLights.frustumCulled = false; city.add(carLights); glows.push(carLightMat);

    // ---------------------------------------------------------------- the arcs from the gate, and the light over a chosen tower
    const allGo = order.filter((si) => sc[si * 4] > 0 && !sc[si * 4 + 1] && !sc[si * 4 + 2] && !sc[si * 4 + 3]);
    const ARCS = Math.min(28, allGo.length), arcCurves = [];
    const addMat = (vs, fs, extra) => new THREE.ShaderMaterial({ uniforms: air(extra), vertexShader: vs, fragmentShader: AIR_GLSL + fs, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, premultipliedAlpha: true, side: THREE.DoubleSide });
    const arcMat = addMat("attribute float aT; varying float vT; varying vec3 vP; void main() { vT = aT; vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
      `varying float vT; varying vec3 vP; void main() { gl_FragColor = vec4(vec3(0.10, 0.80, 0.52) * (0.16 + 0.5 * pow(abs(vT - 0.5) * 2.0, 3.0)) * (1.0 - hazeAt(vP)), 0.0); }`);
    for (const si of allGo.slice(0, ARCS)) {
      const [x, z, h] = top.get(si), end = new THREE.Vector3(x, h + 0.05, z), mid = gateTop.clone().lerp(end, 0.5);
      mid.y = Math.max(gateTop.y, end.y) + 1.5 + gateTop.distanceTo(end) * 0.17;
      const curve = new THREE.QuadraticBezierCurve3(gateTop, mid, end), g = new THREE.BufferGeometry().setFromPoints(curve.getPoints(48));
      g.setAttribute("aT", new THREE.Float32BufferAttribute([...Array(49).keys()].map((i) => i / 48), 1));
      arcCurves.push(curve); city.add(new THREE.Line(g, arcMat));
    }
    // A spark runs along each arc, from the gate to the tower.
    const sparkStart = arcCurves.map(() => rnd()), sparkAt = arcCurves.map(() => [gx, gateTop.y, gz, 1]), sp = new THREE.Vector3();
    let sparks = null;
    if (ARCS) { points(sparkAt, "#a8ffe2", 0.55, 2.4, "1.6"); sparks = city.children[city.children.length - 1].geometry.attributes.position; }
    function moveSparks(t) {
      if (!sparks) return;
      arcCurves.forEach((c, i) => { c.getPoint((t * 0.16 + sparkStart[i]) % 1, sp); sparks.setXYZ(i, sp.x, sp.y, sp.z); });
      sparks.needsUpdate = true;
    }
    moveSparks(0.35);
    const beamGeo = new THREE.CylinderGeometry(0.5, 0.5, 1, 28, 1, true); beamGeo.translate(0, 0.5, 0);
    const beam = new THREE.Mesh(beamGeo, addMat("varying float vH; varying vec3 vP; varying vec3 vQ; void main() { vH = position.y; vP = (modelMatrix * vec4(position, 1.0)).xyz; vQ = normalMatrix * normal; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
      "varying float vH; varying vec3 vP; varying vec3 vQ; void main() { float e = pow(abs(normalize(vQ).z), 1.5); gl_FragColor = vec4(vec3(0.12, 0.75, 0.52) * e * pow(max(1.0 - vH, 0.0), 1.8) * 0.5, 0.0); }"));
    beam.visible = false; scene.add(beam);
    const light = (si) => { const q = si >= 0 && top.get(si); beam.visible = !!q; if (q) { beam.position.set(q[0], q[2], q[1]); beam.scale.set(1.1, 9 + q[2] * 0.4, 1.1); } };

    // ---------------------------------------------------------------- the island: pavements, streets with lines and crossings, the quay
    const shoreRing = [...Array(240).keys()].map((i) => { const q = (i / 240) * 2 * Math.PI, r = coast(q); return [Math.cos(q) * r, Math.sin(q) * r, Math.cos(q), Math.sin(q)]; });
    const gp = [0, 0, 0], gn = [0, 1, 0], gi = [];
    shoreRing.forEach(([x, z]) => { gp.push(x, 0, z); gn.push(0, 1, 0); });
    shoreRing.forEach((_, i) => gi.push(0, 1 + ((i + 1) % 240), 1 + i));
    shoreRing.forEach(([x, z, nx, nz]) => { gp.push(x, 0, z, x, WATER - 0.3, z); gn.push(nx, 0, nz, nx, 0, nz); });
    shoreRing.forEach((_, i) => { const a = 241 + i * 2, b = 241 + ((i + 1) % 240) * 2; gi.push(a, b, a + 1, b, b + 1, a + 1); });
    const islandGeo = new THREE.BufferGeometry();
    islandGeo.setAttribute("position", new THREE.Float32BufferAttribute(gp, 3)); islandGeo.setAttribute("normal", new THREE.Float32BufferAttribute(gn, 3)); islandGeo.setIndex(gi);
    // What stands where: 0 nothing (a lawn by the water), 0.5 a park, 1 buildings.
    const planData = new Uint8Array(64 * 64 * 4);
    const mark = (list, v) => list.forEach(([x, z]) => { planData[(Math.round(z / PITCH) + 32) * 256 + (Math.round(x / PITCH) + 32) * 4] = v; });
    mark(parks, 128); mark(used, 255);
    const plan = new THREE.DataTexture(planData, 64, 64, THREE.RGBAFormat);
    plan.needsUpdate = true;
    const island = new THREE.Mesh(islandGeo, new THREE.ShaderMaterial({
      uniforms: air({ uPitch: { value: PITCH }, tPlan: { value: plan } }),
      vertexShader: "varying vec3 vP; varying vec3 vN; void main() { vP = position; vN = normal; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
      fragmentShader: AIR_GLSL + `
        uniform float uPitch; uniform sampler2D tPlan; varying vec3 vP; varying vec3 vN;
        float stands(vec2 id) { return texture2D(tPlan, (id + 32.5) / 64.0).r; }
        float strip(float d, float w) { float a = fwidth(d) + 1e-4; return (1.0 - smoothstep(w, w + a, d)) * min(1.0, w * 2.0 / a); }
        // One street along the first axis: its lines, and the zebra before the crossing.
        float lines(vec2 q, vec2 r) {
          float c = abs(q.y - uPitch * 0.5), a = abs(q.x);
          float dash = smoothstep(0.45, 0.5, abs(fract(r.x * 1.6) - 0.5) * 2.0);
          float mid = strip(c, 0.008) * 0.8 + strip(abs(c - 0.24), 0.005) * dash * 0.6;
          float zebra = strip(abs(a - 1.98), 0.075) * step(c, 0.4) * smoothstep(0.3, 0.6, abs(fract(c * 9.0) - 0.5) * 2.0);
          return a < 1.9 ? mid : zebra;
        }
        float lampRow(vec2 q) { float u = abs(mod(q.x + 0.64, 1.267) - 0.6335), w = q.y - 2.12; return exp(-(u * u * 5.0 + w * w * 9.0)); }
        void main() {
          vec3 n = normalize(vN), col;
          if (n.y < 0.5) { float s = 0.8 + 0.2 * step(0.12, fract(vP.y * 9.0)); col = nightLight(vec3(0.30, 0.29, 0.27) * s, n, vP.y + 0.5, 0.8); }
          else {
            vec2 at = mod(vP.xz + uPitch * 0.5, uPitch) - uPitch * 0.5, q = abs(at), id = floor(vP.xz / uPitch + 0.5), side = sign(at); // from the middle of a block
            float here = stands(id), beside = max(here, max(q.x > 2.17 ? stands(id + vec2(side.x, 0.0)) : 0.0, max(q.y > 2.17 ? stands(id + vec2(0.0, side.y)) : 0.0, min(q.x, q.y) > 2.17 ? stands(id + side) : 0.0)));
            float town = step(0.25, max(q.x, q.y) > 2.17 ? beside : here);
            float block = step(max(q.x, q.y), 2.17), rough = hash(vec3(floor(vP.xz * 40.0), 3.0)), far = smoothstep(0.02, 0.12, fwidth(vP.x) + fwidth(vP.z));
            vec3 road = vec3(0.040, 0.043, 0.047) * (0.85 + 0.3 * mix(rough, 0.5, far)), stone = vec3(0.13, 0.13, 0.125) * (0.85 + 0.3 * mix(rough, 0.5, far));
            float kerb = strip(abs(max(q.x, q.y) - 2.17), 0.012);
            vec3 alb = mix(road, stone, block) + 0.10 * kerb;
            if (block < 0.5) alb += vec3(0.55, 0.56, 0.52) * (q.y > 2.17 && q.x < 2.17 ? lines(q, vP.xz) : q.x > 2.17 && q.y < 2.17 ? lines(q.yx, vP.zx) : 0.0);
            alb = mix(vec3(0.030, 0.062, 0.036) * (0.7 + 0.6 * mix(rough, 0.5, far)), alb, town);
            float pool = (lampRow(q) + lampRow(q.yx)) * town;
            col = nightLight(alb, n, 0.9, 0.6) + alb * vec3(1.0, 0.72, 0.42) * (0.025 + 0.42 * pool);
            // Wet asphalt gives some of the sky and the lamps back.
            vec3 v = normalize(vP - uEye); float graze = pow(max(1.0 - abs(v.y), 0.0), 4.0);
            col += town * (1.0 - block) * (airColor(vec3(v.x, abs(v.y), v.z)) * 0.6 + vec3(1.0, 0.72, 0.42) * 0.03 * pool) * graze;
          }
          gl_FragColor = vec4(inAir(col, vP), 1.0);
        }`,
    }));
    island.material.extensions = { derivatives: true };
    city.add(island);

    // ---------------------------------------------------------------- the night sky: haze over the horizon, hills across the water, clouds, stars, moon
    const sky = new THREE.Mesh(new THREE.SphereGeometry(R * 9, 48, 32), new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, depthTest: false, uniforms: air(),
      vertexShader: "varying vec3 vD; void main() { vD = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
      fragmentShader: AIR_GLSL + `
        varying vec3 vD;
        float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f); vec3 o = vec3(0.0, 1.0, 9.1);
          return mix(mix(hash(vec3(i, 9.1)), hash(vec3(i + o.yx, 9.1)), f.x), mix(hash(vec3(i + o.xy, 9.1)), hash(vec3(i + o.yy, 9.1)), f.x), f.y); }
        float fbm(vec2 p) { return noise(p) * 0.5 + noise(p * 2.1 + 7.0) * 0.27 + noise(p * 4.3 + 3.0) * 0.15 + noise(p * 8.7) * 0.08; }
        void main() {
          vec3 d = normalize(vD), c = airColor(d);
          float up = max(d.y, 0.0);
          vec3 g = d * 260.0, id = floor(g); float r = hash(id);
          float star = step(0.988, r) * (1.0 - smoothstep(0.0, 0.4, length(fract(g) - 0.5))) * smoothstep(0.06, 0.35, up);
          float cloud = smoothstep(0.42, 0.85, fbm(d.xz / (up + 0.16) * 1.1 + vec2(uTime * 0.004, 0.0))) * smoothstep(0.015, 0.16, up);
          c += vec3(0.75, 0.88, 1.0) * star * (0.5 + 0.3 * sin(uTime * (0.5 + r) + r * 400.0)) * (1.0 - cloud);
          float m = dot(d, uMoon), disc = smoothstep(0.99978, 0.99984, m);
          c += vec3(0.95, 0.93, 0.86) * disc * (0.75 + 0.5 * noise(d.xy * 160.0)) * (1.0 - 0.65 * cloud);
          c = mix(c, vec3(0.006, 0.013, 0.017) + vec3(0.012, 0.021, 0.021) * exp(-up * 7.0) + vec3(0.045, 0.055, 0.060) * pow(max(m, 0.0), 60.0), cloud * 0.6);
          float a = atan(d.z, d.x), hill = 0.006 + 0.020 * noise(vec2(a * 5.0 + 20.0, 1.0)) + 0.007 * noise(vec2(a * 17.0 + 60.0, 4.0));
          float land = 1.0 - smoothstep(hill - 0.0007, hill + 0.0007, d.y);
          vec3 hills = mix(airColor(normalize(vec3(d.x, 0.02, d.z))), vec3(0.0010, 0.0030, 0.0045), 0.6);
          vec2 h2 = vec2(floor(a * 900.0), floor(d.y * 900.0));
          hills += vec3(1.0, 0.78, 0.5) * step(0.985, hash(vec3(h2, 2.0))) * step(d.y, hill * 0.4) * 0.35 * step(0.0, d.y);
          gl_FragColor = vec4(mix(c, hills, land), 1.0);
        }`,
    }));
    sky.renderOrder = -10; sky.frustumCulled = false; scene.add(sky);

    // ---------------------------------------------------------------- the water: it mirrors the city (drawn upside down first), broken up by ripples
    const gl2 = renderer.capabilities.isWebGL2, linear = { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, format: THREE.RGBAFormat };
    // Bright lights need more than 8 bits a colour; check that this device can really draw to such a picture.
    function works(Target, o) {
      const t = new Target(4, 4, o); renderer.setRenderTarget(t);
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      renderer.setRenderTarget(null); t.dispose(); return ok;
    }
    if (gl2) { renderer.extensions.get("EXT_color_buffer_float"); renderer.extensions.get("EXT_color_buffer_half_float"); renderer.extensions.get("OES_texture_float_linear"); }
    const half = gl2 && works(THREE.WebGLRenderTarget, { ...linear, type: THREE.HalfFloatType });
    const store = { ...linear, type: half ? THREE.HalfFloatType : THREE.UnsignedByteType };
    const deep = { ...store, stencilBuffer: true }; // with a stencil r128 takes 24 bits of depth instead of 16
    const smooth = gl2 && THREE.WebGLMultisampleRenderTarget && works(THREE.WebGLMultisampleRenderTarget, deep);
    const mirrorT = new THREE.WebGLRenderTarget(4, 4, deep);
    const water = new THREE.Mesh(new THREE.CircleGeometry(R * 12, 96), new THREE.ShaderMaterial({
      uniforms: air({ tMirror: { value: mirrorT.texture }, uSize: { value: new THREE.Vector2(1, 1) } }),
      vertexShader: "varying vec3 vP; void main() { vec4 p = modelMatrix * vec4(position, 1.0); vP = p.xyz; gl_Position = projectionMatrix * viewMatrix * p; }",
      fragmentShader: AIR_GLSL + `
        uniform sampler2D tMirror; uniform vec2 uSize; varying vec3 vP;
        float wave(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash(vec3(i, 1.0)), hash(vec3(i + vec2(1.0, 0.0), 1.0)), f.x), mix(hash(vec3(i + vec2(0.0, 1.0), 1.0)), hash(vec3(i + vec2(1.0, 1.0), 1.0)), f.x), f.y) - 0.5; }
        void main() {
          vec3 v = vP - uEye; float dist = length(v); v /= dist;
          vec2 p = vP.xz; float t = uTime;
          vec2 slope = vec2(wave(p * 1.3 + vec2(t * 0.35, t * 0.12)) + 0.6 * wave(p * 3.1 - vec2(t * 0.5, t * 0.3)), wave(p * 1.3 + vec2(40.0 - t * 0.2, t * 0.3)) + 0.6 * wave(p * 3.1 + vec2(9.0 + t * 0.4, -t * 0.45)));
          float calm = 1.0 / (1.0 + dist * 0.012);
          vec2 uv = gl_FragCoord.xy / uSize;
          // Ripples pull every light into a tall streak.
          vec4 m = vec4(0.0); float sum = 0.0;
          for (int i = -3; i <= 3; i++) {
            float k = float(i), w = 1.0 - abs(k) * 0.22;
            vec2 q = uv + vec2(slope.x * 0.010, slope.y * 0.030 + k * 0.0085) * calm * 1.4;
            m += texture2D(tMirror, clamp(q, 0.001, 0.999)) * w; sum += w;
          }
          m /= sum;
          vec3 n = normalize(vec3(slope.x * 0.10 * calm, 1.0, slope.y * 0.10 * calm)), r = reflect(v, n); r.y = abs(r.y);
          vec3 seen = m.rgb + (1.0 - clamp(m.a, 0.0, 1.0)) * airColor(r);
          float fres = 0.16 + 0.84 * pow(max(1.0 - max(-dot(v, n), 0.0), 0.0), 3.0);
          vec3 col = mix(vec3(0.0020, 0.0070, 0.0090), seen * 0.92, fres);
          col += vec3(0.9, 0.9, 0.8) * pow(max(dot(r, uMoon), 0.0), 700.0) * 0.8;
          gl_FragColor = vec4(inAir(col, vP), 1.0);
        }`,
    }));
    water.rotation.x = -Math.PI / 2; water.position.y = WATER; scene.add(water);

    // ---------------------------------------------------------------- the last step: bright lights glow a little, then film-like tones
    const target = smooth ? new THREE.WebGLMultisampleRenderTarget(4, 4, deep) : new THREE.WebGLRenderTarget(4, 4, deep);
    if (smooth) target.samples = 4;
    const LEVELS = 4, glowT = [...Array(LEVELS).keys()].map(() => new THREE.WebGLRenderTarget(4, 4, { ...store, depthBuffer: false })), upT = glowT.slice(1).map(() => new THREE.WebGLRenderTarget(4, 4, { ...store, depthBuffer: false }));
    const flatCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), flat = new THREE.Scene(), sheet = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    sheet.frustumCulled = false; flat.add(sheet);
    const pass = (fs, uniforms) => new THREE.ShaderMaterial({ uniforms, depthTest: false, depthWrite: false, vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }", fragmentShader: "varying vec2 vUv; uniform sampler2D tA; uniform sampler2D tB; uniform vec2 uPx; uniform float uK;" + fs });
    const downMat = pass("void main() { vec3 c = texture2D(tA, vUv).rgb * 4.0 + texture2D(tA, vUv + uPx).rgb + texture2D(tA, vUv - uPx).rgb + texture2D(tA, vUv + vec2(uPx.x, -uPx.y)).rgb + texture2D(tA, vUv + vec2(-uPx.x, uPx.y)).rgb; c /= 8.0; float l = max(c.r, max(c.g, c.b)); gl_FragColor = vec4(min(c, vec3(8.0)) * (uK > 0.0 ? smoothstep(uK * 0.5, uK * 2.0, l) : 1.0), 1.0); }",
      { tA: { value: null }, uPx: { value: new THREE.Vector2() }, uK: { value: 0 } });
    const upMat = pass("void main() { vec3 c = vec3(0.0); for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) c += texture2D(tA, vUv + vec2(float(i), float(j)) * uPx).rgb * (i == 0 ? 2.0 : 1.0) * (j == 0 ? 2.0 : 1.0); gl_FragColor = vec4(c / 16.0 + texture2D(tB, vUv).rgb, 1.0); }",
      { tA: { value: null }, tB: { value: null }, uPx: { value: new THREE.Vector2() } });
    const endMat = pass(`
      vec3 film(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
      void main() {
        vec3 c = texture2D(tA, vUv).rgb + texture2D(tB, vUv).rgb * uK;
        c = pow(film(c * 1.15), vec3(1.0 / 2.2));
        vec2 q = vUv - 0.5; c *= 1.0 - dot(q, q) * 0.45;
        c += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0; // keeps the dark sky free of steps
        gl_FragColor = vec4(c, 1.0);
      }`, { tA: { value: null }, tB: { value: null }, uK: { value: 0.12 } });
    const draw = (mat, to) => { sheet.material = mat; renderer.setRenderTarget(to); renderer.render(flat, flatCam); };
    const dots = (k) => glows.forEach((g) => { g.uniforms.uScale.value = sizes[0] * k; });
    function paint() {
      // 1. The city upside down, as the water sees it.
      eye.value.copy(camera.position); eye.value.y = 2 * WATER - camera.position.y;
      city.scale.y = -1; city.position.y = 2 * WATER; island.visible = sky.visible = water.visible = false;
      const b = beam.visible; beam.visible = false;
      dots(0.5); renderer.setRenderTarget(mirrorT); renderer.clear(); renderer.render(scene, camera);
      // 2. The picture itself.
      city.scale.y = 1; city.position.y = 0; city.updateMatrixWorld(); island.visible = sky.visible = water.visible = true; beam.visible = b;
      eye.value.copy(camera.position);
      dots(1); renderer.setRenderTarget(target); renderer.clear(); renderer.render(scene, camera);
      // 3. The glow: smaller and smaller, and back up.
      let from = target;
      glowT.forEach((t, i) => { downMat.uniforms.tA.value = from.texture; downMat.uniforms.uPx.value.set(1 / from.width, 1 / from.height); downMat.uniforms.uK.value = i ? 0 : 0.55; draw(downMat, t); from = t; });
      for (let i = LEVELS - 2; i >= 0; i--) { upMat.uniforms.tA.value = from.texture; upMat.uniforms.tB.value = glowT[i].texture; upMat.uniforms.uPx.value.set(1 / from.width, 1 / from.height); draw(upMat, upT[i]); from = upT[i]; }
      endMat.uniforms.tA.value = target.texture; endMat.uniforms.tB.value = from.texture;
      draw(endMat, null);
    }

    // ---------------------------------------------------------------- labels for the tallest towers and fizzl.eu
    const labelsEl = $("labels");
    labelsEl.addEventListener("focusin", stopAuto); // a label reached with the keyboard stays where it is
    const labels = [];
    const HOME = sellers.findIndex((s) => s[0] === "fizzl.eu");
    const named = order.slice(0, 4);
    if (HOME >= 0 && top.has(HOME) && !named.includes(HOME)) named.push(HOME);
    for (const si of named) {
      const [x, z, h] = top.get(si);
      const el = Object.assign(document.createElement("button"), { type: "button", className: "label" + (si === HOME ? " home" : ""), textContent: sellers[si][0] });
      onLabel(el, () => select(si, true));
      labelsEl.appendChild(el);
      labels[si === HOME ? "unshift" : "push"]({ el, p: new THREE.Vector3(x, h + 0.55, z) });
    }
    {
      const el = Object.assign(document.createElement("button"), { type: "button", className: "label gate", textContent: "Fizzl Agent Wallet" });
      onLabel(el, () => openGate(true));
      labelsEl.appendChild(el);
      labels.unshift({ el, p: new THREE.Vector3(gx, 3.9 * GS, gz) });
    }

    // ---------------------------------------------------------------- picking, card, search
    const ray = new THREE.Raycaster(), mouse = new THREE.Vector2(), tip = $("tip");
    let hoverSeller = -1, selected = -1;
    function pick(ev) {
      const r = canvas.getBoundingClientRect();
      mouse.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(mouse, camera);
      const door = ray.intersectObject(gate, false)[0], hit = ray.intersectObjects(towers, false)[0];
      if (door && !(hit && hit.distance < door.distance)) return GATE;
      return hit && hit.instanceId !== undefined ? hit.object.userData.who[hit.instanceId] : -1;
    }
    const GATE = -2;
    const counts = (si) => [0, 1, 2, 3].map((k) => sc[si * 4 + k]);
    // The hover text beside the mouse, all of it inside the picture.
    const showTip = (ev, words) => {
      tip.textContent = words;
      tip.hidden = false;
      const r = stage.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
      tip.style.left = "0px"; // its real width, not what is left of the picture
      tip.style.left = Math.max(8, Math.min(x + 14, r.width - tip.offsetWidth - 8)) + "px";
      tip.style.top = (y + 14 + tip.offsetHeight > r.height - 8 ? Math.max(8, y - tip.offsetHeight - 10) : y + 14) + "px";
    };
    canvas.addEventListener("pointermove", (ev) => {
      if (ev.pointerType !== "mouse") return;
      const si = pick(ev);
      hoverSeller = si < 0 ? -1 : si;
      towerMat.uniforms.uHi.value = selected >= 0 ? selected : hoverSeller;
      if (si === GATE) {
        canvas.style.cursor = "pointer";
        showTip(ev, `Fizzl Agent Wallet · its arcs go only to the ${fmt(allGo.length)} sellers that are all go today`);
        return;
      }
      if (si < 0) { tip.hidden = true; canvas.style.cursor = ""; return; }
      canvas.style.cursor = "pointer";
      const [g, c, n, no] = counts(si);
      showTip(ev, `${sellers[si][0]} · ${fmt(total(si))} endpoint${total(si) === 1 ? "" : "s"} · ${fmt(g)} go, ${fmt(c)} caution, ${fmt(n)} don't pay${no ? `, ${fmt(no)} unreachable` : ""}`);
    });
    canvas.addEventListener("pointerleave", () => { tip.hidden = true; if (selected < 0) towerMat.uniforms.uHi.value = -1; });
    canvas.addEventListener("pointerup", (ev) => {
      if (!ev.isPrimary || dragged(ev)) return;
      const si = pick(ev);
      if (si === GATE) openGate(false); else if (si >= 0) select(si, false); else closeCard();
    });

    const card = $("card");
    let fly = null;
    function select(si, flyTo) {
      selected = si;
      towerMat.uniforms.uHi.value = si; light(si);
      const [g, c, n, u] = counts(si);
      $("cHost").textContent = sellers[si][0];
      const cat = DATA.categories[sellers[si][1]];
      $("cMeta").textContent = `${cat ? cat.name : "Other"} · ${fmt(total(si))} endpoint${total(si) === 1 ? "" : "s"} · ${dayName}`;
      $("cGo").textContent = fmt(g); $("cCa").textContent = fmt(c); $("cNo").textContent = fmt(n); $("cUn").textContent = fmt(u);
      $("cEps").replaceChildren(); $("cNote").textContent = ""; $("cEpsBtn").hidden = false;
      countsEl.hidden = false; $("cGate").hidden = true;
      card.hidden = false;
      controls.autoRotate = false;
      if (flyTo) {
        const [x, z, h] = top.get(si);
        const to = new THREE.Vector3(x, Math.min(h * 0.6, 6), z);
        const dir = camera.position.clone().sub(controls.target).normalize();
        dir.y = Math.max(dir.y, 0.5); dir.normalize(); // from above, so few neighbours stand in front of it
        const dist = Math.max(7, h * 1.9 + 4.5);
        fly = { t: 0, fromT: controls.target.clone(), toT: to, fromP: camera.position.clone(), toP: to.clone().add(dir.multiplyScalar(dist)) };
      }
    }
    const countsEl = card.querySelector(".counts");
    function openGate(flyTo) {
      selected = -1;
      towerMat.uniforms.uHi.value = -1; light(-1);
      $("cHost").textContent = "Fizzl Agent Wallet";
      $("cMeta").textContent = `The way in for an agent that buys · ${dayName}`;
      countsEl.hidden = true; $("cEpsBtn").hidden = true; $("cEps").replaceChildren(); $("cNote").textContent = "";
      $("cGateCount").textContent = fmt(allGo.length);
      $("cGate").hidden = false;
      card.hidden = false;
      controls.autoRotate = false;
      if (flyTo) {
        const to = new THREE.Vector3(gx * 0.7, 3, gz * 0.7);
        const dir = camera.position.clone().sub(controls.target).normalize();
        fly = { t: 0, fromT: controls.target.clone(), toT: to, fromP: camera.position.clone(), toP: to.clone().add(dir.multiplyScalar(R * 0.62)) };
      }
    }
    function closeCard() { card.hidden = true; selected = -1; light(-1); towerMat.uniforms.uHi.value = hoverSeller; }
    $("cardClose").addEventListener("click", closeCard);
    $("cEpsBtn").addEventListener("click", async () => {
      const si = selected; if (si < 0) return;
      $("cEpsBtn").hidden = true; $("cNote").textContent = "Loading the endpoints…";
      let data = null;
      try { const r = await fetch(`/api/trust/seller?host=${encodeURIComponent(sellers[si][0])}`); data = r.ok ? await r.json() : null; } catch { data = null; }
      if (selected !== si) return;
      if (!data || !Array.isArray(data.endpoints)) { $("cNote").textContent = "The endpoints could not be loaded right now."; $("cEpsBtn").hidden = false; return; }
      const SHOW = 30;
      $("cEps").replaceChildren(...data.endpoints.slice(0, SHOW).map((e) => {
        const li = document.createElement("li");
        const dot = Object.assign(document.createElement("i"), { className: `v-${e.verdict}`, title: e.verdict });
        const a = Object.assign(document.createElement("a"), { href: `/?url=${encodeURIComponent(e.url)}`, target: "_blank", rel: "noopener", textContent: String(e.url).replace(/^https?:\/\//, "") });
        li.append(dot, a);
        return li;
      }));
      $("cNote").textContent = (data.endpoints.length > SHOW ? `And ${fmt(data.endpoints.length - SHOW)} more. ` : "") + "Each link opens x402 Doctor's free check of that endpoint, never the endpoint itself.";
    });
    $("find").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const q = $("q").value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
      if (!q) return;
      const si = order.find((i) => sellers[i][0] === q) ?? order.find((i) => sellers[i][0].endsWith("." + q) || q.endsWith("." + sellers[i][0])) ?? order.find((i) => sellers[i][0].includes(q));
      if (si === undefined) { $("stats").dataset.miss = q; msgFlash(`No seller "${q}" in today's scan. x402 Doctor can still check any endpoint.`); return; }
      select(si, true);
    });
    let flashTimer = 0;
    function msgFlash(text) { msg.hidden = false; msg.textContent = text; msg.style.pointerEvents = "none"; clearTimeout(flashTimer); flashTimer = setTimeout(() => { msg.hidden = true; }, 3200); }

    // ---------------------------------------------------------------- size, run only while visible
    // Sharpness: up to 2 dots a pixel. A device that can't keep up gets a step less, down to a floor of 0.6.
    const asked = new URLSearchParams(location.search).get("quality"), STEPS = [1, 0.75, 0.56, 0.42];
    let step = asked === "low" ? 2 : 0;
    const sizes = [];
    const sharpness = (s) => { const full = Math.min(devicePixelRatio || 1, 2); return Math.max(Math.min(full, 0.6), full * STEPS[s]); };
    function resize() {
      const w = stage.clientWidth, h = stage.clientHeight;
      if (!w || !h) return;
      renderer.setPixelRatio(sharpness(step));
      renderer.setSize(w, h, false);
      camera.aspect = w / h; camera.updateProjectionMatrix();
      const W = canvas.width, H = canvas.height, part = (t, d) => t.setSize(Math.max(2, Math.round(W / d)), Math.max(2, Math.round(H / d)));
      part(target, 1); part(mirrorT, 2); glowT.forEach((t, i) => part(t, 2 << i)); upT.forEach((t, i) => part(t, 2 << i));
      water.material.uniforms.uSize.value.set(W, H);
      sizes[0] = H / (2 * Math.tan((camera.fov * Math.PI) / 360));
    }
    resize();
    addEventListener("resize", resize);
    let visible = true;
    new IntersectionObserver(([e]) => { visible = e.isIntersecting; }).observe(stage);
    const clock = new THREE.Clock();
    let slow = 0.02, shown = 0, idle = true; // idle: the time since the last picture says nothing about the device
    document.addEventListener("visibilitychange", () => { idle = true; });
    const v = new THREE.Vector3();
    function frame() {
      requestAnimationFrame(frame);
      if (!visible || document.hidden) { clock.getDelta(); idle = true; return; }
      const raw = clock.getDelta(), dt = Math.min(raw, 0.1);
      if (!reduced) { time.value += dt; if (ARCS) moveSparks(time.value); }
      if (fly) {
        fly.t = Math.min(1, fly.t + dt / 1.4);
        const e = fly.t < 0.5 ? 2 * fly.t * fly.t : 1 - Math.pow(-2 * fly.t + 2, 2) / 2;
        controls.target.lerpVectors(fly.fromT, fly.toT, e);
        camera.position.lerpVectors(fly.fromP, fly.toP, e);
        if (fly.t >= 1) fly = null;
      }
      controls.update();
      sky.position.copy(camera.position);
      // Under 25 pictures a second for a while: a step less sharp. Before the picture is drawn, because a new size wipes it.
      if (!asked && !idle && step < STEPS.length - 1) {
        slow = slow * 0.95 + Math.min(raw, 0.1) * 0.05;
        shown += Math.max(1, raw / 0.04);
        if (shown > 50 && slow > 0.04) {
          const now = sharpness(step);
          do step++; while (step < STEPS.length - 1 && sharpness(step) === now);
          if (sharpness(step) !== now) resize();
          slow = 0.02; shown = 0;
        }
      }
      idle = false;
      paint();
      const w = stage.clientWidth, h = stage.clientHeight;
      // Labels nearest the camera first; one that would overlap a label already placed stays hidden.
      const placed = [];
      // The box with the name and the numbers lies over the city on wide screens: no label half under it.
      const at = stage.getBoundingClientRect(), box = intro && intro.getBoundingClientRect();
      for (const l of labels) {
        v.copy(l.p).project(camera);
        if (!l.el.hidden) { l.w = l.el.offsetWidth; l.h = l.el.offsetHeight; } // a hidden label has no width: it would jump, and blink at the edge
        const half = (l.w || 120) / 2 + 4, x = Math.min(w - half, Math.max(half, ((v.x + 1) / 2) * w)), y = ((1 - v.y) / 2) * h;
        let on = v.z < 1 && Math.abs(v.x) < 1.05 && Math.abs(v.y) < 1.05 && y > 20; // a label hangs above its point: not half off the top
        if (on && box && at.left + x - half < box.right && at.left + x + half > box.left && at.top + y - (l.h || 30) < box.bottom && at.top + y > box.top) on = false;
        if (on) for (const [px, py, ph] of placed) if (Math.abs(px - x) < Math.max(150, half + ph) && Math.abs(py - y) < (l.h || 30) + 2) { on = false; break; }
        l.el.hidden = !on;
        if (on) { placed.push([x, y, half]); l.el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -100%)`; }
      }
    }
    msg.hidden = true;
    frame();
  }
})();
