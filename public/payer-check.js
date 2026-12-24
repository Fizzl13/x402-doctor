// Payer check (public/payer-check.html): a 3D swarm of wallets that reacts to the answer of POST /api/payer-check.
// Every wallet is a bubble. Idle: they drift in loose flocks, each around an unseen operator, over a dark mirror of
// water. A check pulls one flock to the centre and sends rings over the water; the answer puts the funder in the middle
// as a glass orb, the checked wallet and its siblings around it, and lets USDC flow out along the ties.
// go: the flock lets go; caution: it closes in around the funder; no go: a red pulse. Plain three.js r128, no build.
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const form = $('form');
  const input = $('address');
  const goBtn = $('go');
  const demoBtn = $('demo');
  const statusEl = $('status');
  const resultEl = $('result');
  const leftEl = $('left');
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Sound (public/payer-check-sound.js, loaded first): silent unless the visitor turned it on.
  const sound = window.PayerSound || { scan() {}, verdict() {} };

  const COLORS = { idle: 0x8fd9cb, go: 0x61f5c3, caution: 0xf7b65c, no_go: 0xff7261, scan: 0x61f5c3 };
  const short = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || '');
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- the answer, in words ----------
  const REASONS = {
    payer_sanctioned: ['no_go', 'This wallet is on the OFAC sanctions list (SDN).'],
    funder_sanctioned: ['no_go', 'The wallet that funded it is on the OFAC sanctions list (SDN).'],
    funder_shared: ['caution', (r) => `${r.cluster ? r.cluster.same_funder_asked : 'Several'} wallets checked here were funded by this same wallet: one operator, many wallets.`],
    small_funding_from_busy_wallet: ['caution', (r) => `It got just ${r.funder.funding.amount} USDC from a wallet that has sent ${fmt(r.funder.sent_txs)} transactions: how wallet factories hand out fresh wallets.`],
    funder_very_busy: ['caution', (r) => `The funder has sent ${fmt(r.funder.sent_txs)} transactions: an exchange hot wallet or a large wallet factory. The chain alone can't tell which.`],
    wallet_new: ['caution', 'It got its USDC less than a day ago.'],
    sanctions_unavailable: ['caution', 'There is no current sanctions list here right now, so nothing was screened.'],
    funder_is_contract: ['go', 'Funded by a contract (a bridge, relayer or app). Many honest wallets share one, so it says little about an operator.'],
    funder_is_mint: ['go', "The USDC was minted into it: bridged in, for example with Circle's CCTP."],
    funding_unknown: ['go', (r) => r.note || 'Nothing to follow.'],
  };
  const HEADLINE = {
    go: 'No sign of one operator behind many wallets.',
    caution: 'Looks like one of several wallets from one source.',
    no_go: 'Sanctions hit: do not take this money.',
  };
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const fmt = (n) => (typeof n === 'number' ? n.toLocaleString('en') : '?');

  function render(r, { demo = false } = {}) {
    const items = (r.reasons || []).map((code) => {
      const [tone, text] = has(REASONS, code) ? REASONS[code] : ['go', code];
      const t = typeof text === 'function' ? text(r) : text;
      const dot = tone === 'no_go' ? 'var(--nogo)' : tone === 'caution' ? 'var(--caution)' : 'var(--go)';
      return `<li style="--dot:${dot}">${esc(t)}</li>`;
    });
    if (!items.length) items.push(`<li style="--dot:var(--go)">${esc(r.funder && r.funder.kind === 'eoa' ? 'Funded by an ordinary wallet with no factory pattern.' : 'Nothing stood out.')}</li>`);
    const scan = 'https://basescan.org';
    const funder = r.funder
      ? (r.funder.address ? `<a href="${scan}/address/${esc(r.funder.address)}" target="_blank" rel="noopener">${esc(short(r.funder.address))}</a> · ${esc(r.funder.kind === 'eoa' ? 'ordinary wallet' : r.funder.kind)}${typeof r.funder.sent_txs === 'number' ? ` · ${fmt(r.funder.sent_txs)} tx` : ''}` : 'minted in (no sender)')
      : '—';
    const facts = [
      ['Wallet', demo ? esc(short(r.address)) : `<a href="${scan}/address/${esc(r.address)}" target="_blank" rel="noopener">${esc(short(r.address))}</a>`],
      ['Funder', demo ? esc(funder.replace(/<[^>]+>/g, '')) : funder],
      ...(r.funder && r.funder.funding ? [['Funding', `${esc(r.funder.funding.amount)} USDC · ${esc(new Date(r.funder.funding.time).toISOString().slice(0, 10))}${!demo && r.funder.funding.tx ? ` · <a href="${scan}/tx/${esc(r.funder.funding.tx)}" target="_blank" rel="noopener">tx</a>` : ''}`]] : []),
      ...(r.cluster ? [['Same funder', `${esc(r.cluster.same_funder_asked)} wallet${r.cluster.same_funder_asked === 1 ? '' : 's'} checked here`]] : []),
      ['Sanctions', r.sanctions_screen === 'done' ? `screened (OFAC SDN${r.sanctions_list ? `, an old list: ${esc(String(r.sanctions_list.checked_at).slice(0, 10))}` : ''})` : r.sanctions_screen === 'off' ? 'not screened here' : 'list unavailable'],
    ];
    resultEl.innerHTML = `<div class="result">
      <div class="verdict"><span class="pill ${esc(r.verdict)}">${esc(r.verdict === 'no_go' ? 'no go' : r.verdict)}</span><p>${esc(r.verdict !== 'no_go' && (r.reasons || []).includes('funding_unknown') ? 'Nothing to follow: no USDC funding found.' : has(HEADLINE, r.verdict) ? HEADLINE[r.verdict] : '')}</p></div>
      <ul class="why">${items.join('')}</ul>
      <dl class="facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
      ${demo ? '<p class="demo-note">An illustration with made-up addresses, shaped like a real cluster x402 Doctor found among its own payers on 19 Dec 2026: one wallet with ~500 transactions funded four fresh wallets that each paid once.</p>' : ''}
    </div>`;
    resultEl.hidden = false;
  }

  const DEMO = {
    address: '0x5eed00000000000000000000000000000000a11c',
    network: 'eip155:8453',
    verdict: 'caution',
    reasons: ['funder_shared', 'small_funding_from_busy_wallet'],
    funder: { address: '0xfac7000000000000000000000000000000000001', kind: 'eoa', sent_txs: 498, funding: { amount: '0.136325', asset: 'USDC', time: '2026-09-21T15:24:47.000Z' } },
    wallet: { funded: '2026-09-21T15:24:47.000Z', age_days: 88 },
    cluster: { same_funder_asked: 4 },
    sanctions_screen: 'done',
  };

  // ---------- talking to x402 Doctor ----------
  let busy = false;
  let demoTimer = null;
  let perDayKnown = null;
  const showLeft = (n, perDay) => {
    if (typeof n !== 'number') return;
    if (typeof perDay === 'number') perDayKnown = perDay;
    leftEl.textContent = perDayKnown === 0 ? 'Free checks are off here; use the API below'
      : n <= 0 ? 'No free checks left today' : `${n} free check${n === 1 ? '' : 's'} left today${perDayKnown ? ` (of ${perDayKnown})` : ''}`;
  };
  // The real allowance, so the page never promises a number the server doesn't give.
  fetch('/api/payer-check', { headers: { accept: 'application/json' } }).then((r) => (r.ok ? r.json() : null)).then((b) => { if (b) showLeft(b.free_left, b.free_per_day); }).catch(() => {});
  async function check(address) {
    if (busy) return;
    busy = true;
    clearTimeout(demoTimer);
    goBtn.disabled = demoBtn.disabled = true;
    statusEl.className = 'status';
    statusEl.textContent = 'Following the USDC back in time… (this reads ~30 past balances, a few seconds)';
    resultEl.hidden = true;
    scene && scene.scan(true);
    sound.scan(true);
    try {
      const res = await fetch('/api/payer-check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address, network: 'base' }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 429) showLeft(0);
        const msg = res.status === 429 ? body.message || 'No free checks left today.'
          : res.status === 400 ? body.error || 'That is not a wallet address on Base.'
          : res.status === 503 && body.error === 'busy' ? body.message || 'Too many free checks are running right now. Try again in a few seconds.'
          : 'The chain did not answer in time. Try again in a minute (this one did not count).';
        throw new Error(msg);
      }
      statusEl.textContent = '';
      showLeft(body.free_left);
      render(body);
      scene && scene.show(body);
      sound.verdict(body.verdict);
    } catch (err) {
      statusEl.className = 'status err';
      statusEl.textContent = err.message;
      scene && scene.scan(false);
      sound.scan(false);
    } finally {
      busy = false;
      goBtn.disabled = demoBtn.disabled = false;
    }
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const a = input.value.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) {
      statusEl.className = 'status err';
      statusEl.textContent = 'Paste a full 0x… address (42 characters).';
      return;
    }
    check(a);
  });
  demoBtn.addEventListener('click', () => {
    statusEl.className = 'status';
    statusEl.textContent = '';
    scene && scene.scan(true);
    sound.scan(true);
    clearTimeout(demoTimer);
    demoTimer = setTimeout(() => { render(DEMO, { demo: true }); scene && scene.show(DEMO); sound.verdict(DEMO.verdict); }, reduced ? 0 : 1400);
  });

  // ---------- the swarm ----------
  let scene = null;
  function start() {
    try { scene = createScene(); } catch (err) { console.warn('[payer-check] no 3D:', err); $('nogl').hidden = false; }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();

  function createScene() {
    const THREE = window.THREE;
    if (!THREE) throw new Error('three.js missing');
    const canvas = $('swarm');
    const labels = $('labels');
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
    let sharp = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(sharp);
    renderer.setClearColor(0x020708, 1);
    const world = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(52, 1, 0.1, 600);
    const FAR = 92; // how far the camera stands while nothing is asked
    const NEAR = window.innerWidth <= 720 ? 46 : 64; // and once there is a funder to look at
    camera.position.set(34, 21, 74).setLength(FAR);
    // The page scrolls on under the mouse; zooming takes Ctrl or Cmd (a pinch on a trackpad sends Ctrl by itself).
    canvas.addEventListener('wheel', (e) => { if (!e.ctrlKey && !e.metaKey) e.stopImmediatePropagation(); }, { capture: true, passive: true });
    let controls = null;
    if (window.fingerTurn) window.fingerTurn(canvas, () => controls);
    controls = new THREE.OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.enablePan = false;
    controls.touches.TWO = THREE.TOUCH.DOLLY_ROTATE; // two fingers zoom, and tilt; one finger is finger-turn.js
    controls.minDistance = 28;
    controls.maxDistance = 150;
    controls.maxPolarAngle = 1.72; // stays above the water
    controls.autoRotate = !reduced;
    controls.autoRotateSpeed = 0.35;
    controls.target.set(0, 0, 0);
    // The camera moves in for an answer and back out again, until the visitor takes over.
    let dolly = null;
    controls.addEventListener('start', () => { dolly = null; });

    const FLOOR = -26;
    const shared = { uScale: { value: 400 }, uT: { value: 0 } };
    const light = { blending: THREE.AdditiveBlending, premultipliedAlpha: true, transparent: true, depthWrite: false };

    // The night behind it all: a soft light low on the horizon, with a little noise so the dark shows no bands.
    {
      const m = new THREE.ShaderMaterial({
        depthTest: false, depthWrite: false,
        vertexShader: 'varying vec2 v; void main() { v = position.xy; gl_Position = vec4(position.xy, 1., 1.); }',
        fragmentShader: `varying vec2 v;
          float h(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
          void main() {
            vec2 p = (v + vec2(-.25, .12)) * vec2(.8, 1.5), q = (v + vec2(.7, -.75)) * vec2(1.1, 1.6);
            float a = exp(-dot(p, p) * 1.7), b = exp(-dot(q, q) * 2.4);
            vec3 c = vec3(.0078, .0275, .0314) + vec3(.012, .115, .098) * a + vec3(.004, .035, .042) * b;
            gl_FragColor = vec4(c + (h(gl_FragCoord.xy) - .5) / 170., 1.);
          }`,
      });
      const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), m);
      quad.frustumCulled = false;
      quad.renderOrder = -10;
      world.add(quad);
    }

    // Bubbles: one point each. Large enough on screen it has a rim, a shine and a glow; small it is a dot of light.
    const BUBBLE_FRAG = `varying vec3 vC; varying float vPx; varying float vFade;
      void main() {
        vec2 p = (gl_PointCoord * 2. - 1.) * vec2(1., -1.);
        float d0 = length(p);
        if (d0 > 1.) discard;
        float d = d0 / .74;
        vec2 q = p / .74;
        float px = 2. / (vPx * .74);
        float k = smoothstep(7., 17., vPx);
        float inside = (1. - smoothstep(1. - px, 1. + px, d));
        float glow = pow(1. - d0, 2.2);
        float rim = pow(min(d, 1.), 5.) * inside;
        float shine = 1. - smoothstep(.02, .34, length((q - vec2(-.36, .42)) * vec2(1., 1.25)));
        float back = 1. - smoothstep(0., .34, length(q - vec2(.4, -.46)));
        vec3 spot = vC * glow * 1.15 + vec3(1.) * pow(1. - d0, 7.) * .45;
        vec3 bub = vC * (rim * .82 + inside * .09 + glow * .2 + back * .24) + vec3(1.) * shine * .72;
        gl_FragColor = vec4(mix(spot, bub, k) * vFade, 0.);
      }`;
    const bubbleMat = ({ mirror = 0, alpha = 1, rise = 0 } = {}) => new THREE.ShaderMaterial({
      ...light,
      uniforms: { ...shared, uMirror: { value: mirror }, uA: { value: alpha } },
      vertexShader: `attribute float aSize; attribute vec3 aColor;
        uniform float uScale, uT, uMirror, uA; varying vec3 vC; varying float vPx; varying float vFade;
        void main() {
          vec3 q = position;
          ${rise ? 'q.y = mod(q.y + uT * (.5 + aSize * 2.6), 74.); float life = smoothstep(0., 9., q.y) * (1. - smoothstep(46., 74., q.y)); q.y += -26.; q.x += sin(uT * .5 + position.z) * .8;' : 'float life = 1.;'}
          if (uMirror > .5) { life *= (1. - smoothstep(4., 44., q.y + 26.)) * step(-26., q.y); q.y = -52. - q.y; }
          vec4 mv = modelViewMatrix * vec4(q, 1.);
          float z = max(1., -mv.z);
          float s = aSize * uScale / z;
          vPx = max(s, 2.);
          gl_PointSize = min(vPx, 180.);
          float f = z * .0082;
          vFade = exp(-f * f) * smoothstep(6., 20., z) * life * uA * min(1., s / 2. + .25);
          vC = aColor;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: BUBBLE_FRAG,
    });
    function bubbles(n, mat) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
      g.setAttribute('aColor', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
      g.setAttribute('aSize', new THREE.BufferAttribute(new Float32Array(n), 1));
      const m = new THREE.Points(g, mat);
      m.frustumCulled = false;
      return m;
    }
    const paint = (pts, color, size) => {
      const c = pts.geometry.attributes.aColor.array;
      const z = pts.geometry.attributes.aSize.array;
      for (let i = 0; i < z.length; i++) { c.set([color.r, color.g, color.b], i * 3); z[i] = typeof size === 'function' ? size(i) : size; }
      return pts;
    };

    // Glass: a bright edge where it turns away from you, two lamps in it, and light the colour of the answer inside.
    const glassMat = (color, { fill = 0.1, edge = 1.1 } = {}) => new THREE.ShaderMaterial({
      ...light,
      uniforms: { uC: { value: new THREE.Color(color) }, uFill: { value: fill }, uEdge: { value: edge } },
      vertexShader: 'varying vec3 vN; varying vec3 vV; void main() { vec4 mv = modelViewMatrix * vec4(position, 1.); vN = normalMatrix * normal; vV = -mv.xyz; gl_Position = projectionMatrix * mv; }',
      fragmentShader: `uniform vec3 uC; uniform float uFill, uEdge; varying vec3 vN; varying vec3 vV;
        void main() {
          vec3 n = normalize(vN), v = normalize(vV);
          float t = clamp(dot(n, v), 0., 1.);
          float f = pow(1. - t, 2.6);
          vec3 r = reflect(-v, n);
          float a = pow(max(dot(r, normalize(vec3(-.55, .75, .55))), 0.), 46.);
          float b = pow(max(dot(r, normalize(vec3(.6, -.5, .5))), 0.), 12.);
          vec3 c = uC * (f * uEdge + uFill + b * .3) + vec3(1.) * (a * .95 + pow(f, 3.) * .3);
          gl_FragColor = vec4(c, 0.);
        }`,
    });

    // The water: rings of light on a dark mirror. A check sends waves over it, an answer lights it from above.
    const water = new THREE.ShaderMaterial({
      ...light, side: THREE.DoubleSide, extensions: { derivatives: true },
      uniforms: { ...shared, uC: { value: new THREE.Color(COLORS.scan) }, uWave: { value: 0.16 }, uSpeed: { value: 9 }, uGlow: { value: 0 } },
      vertexShader: 'varying vec2 v; void main() { v = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
      fragmentShader: `uniform vec3 uC; uniform float uT, uWave, uSpeed, uGlow; varying vec2 v;
        void main() {
          float r = length(v);
          float bend = r + sin(v.x * .09 + uT * .5) * .7 + cos(v.y * .11 - uT * .4) * .7;
          float g = bend / 10.;
          float line = 1. - min(abs(fract(g - .5) - .5) / (fwidth(g) * 1.2), 1.);
          float far = exp(-r * r / 4600.);
          float w = mod(bend - uT * uSpeed, 46.) - 23.;
          float wave = exp(-w * w / 7.) * uWave * exp(-r * r / 2600.);
          vec3 c = vec3(.38, .96, .76) * line * .085 * far + uC * (wave + uGlow * exp(-r * r / 340.));
          gl_FragColor = vec4(c, 0.);
        }`,
    });
    const floor = new THREE.Mesh(new THREE.CircleGeometry(150, 96), water);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = FLOOR;
    world.add(floor);

    // Fizz: tiny bubbles that keep rising out of the water.
    {
      const n = 420;
      const fizz = paint(bubbles(n, bubbleMat({ alpha: 0.5, rise: 1 })), new THREE.Color(0x9fe9d6), () => 0.25 + Math.random() * Math.random() * 0.75);
      const p = fizz.geometry.attributes.position.array;
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2;
        const r = Math.sqrt(Math.random()) * 88;
        p.set([Math.cos(a) * r, Math.random() * 74, Math.sin(a) * r], i * 3);
      }
      world.add(fizz);
    }

    // ---- the swarm: wallets around unseen operators ----
    const small = window.innerWidth < 720;
    const N = small ? 700 : 1500;
    const K = 8; // operators (flocks)
    const centers = [];
    for (let k = 0; k < K; k++) {
      const a = (k / K) * Math.PI * 2;
      centers.push({ home: new THREE.Vector3(Math.cos(a) * 46, (Math.random() - 0.5) * 18, Math.sin(a) * 46), p: new THREE.Vector3(), phase: Math.random() * 10, spread: 7 + Math.random() * 6 });
      centers[k].p.copy(centers[k].home);
    }
    const swarm = bubbles(N, bubbleMat());
    const sg = swarm.geometry;
    const pos = sg.attributes.position.array;
    const col = sg.attributes.aColor.array;
    const vel = new Float32Array(N * 3);
    const flock = new Uint8Array(N);
    const base = new THREE.Color(COLORS.idle);
    for (let i = 0; i < N; i++) {
      const k = i % K;
      flock[i] = k;
      const c = centers[k].p;
      pos[i * 3] = c.x + (Math.random() - 0.5) * 20;
      pos[i * 3 + 1] = c.y + (Math.random() - 0.5) * 20;
      pos[i * 3 + 2] = c.z + (Math.random() - 0.5) * 20;
      const tint = base.clone().offsetHSL((Math.random() - 0.5) * 0.09, 0.05, (Math.random() - 0.5) * 0.16);
      col.set([tint.r, tint.g, tint.b], i * 3);
      sg.attributes.aSize.array[i] = (small ? 1.25 : 1) * (0.8 + Math.pow(Math.random(), 3) * 2.6);
    }
    world.add(swarm);
    // The same bubbles once more, upside down under the surface: their reflection.
    const mirrored = new THREE.Points(sg, bubbleMat({ mirror: 1, alpha: 0.24 }));
    mirrored.frustumCulled = false;
    world.add(mirrored);

    // Faint ties from each operator to some of its wallets: bright at the operator, gone at the wallet.
    const TIES = 18;
    const tiePos = new Float32Array(K * TIES * 6);
    const tieCol = new Float32Array(K * TIES * 6);
    for (let i = 0; i < K * TIES; i++) tieCol.set([base.r, base.g, base.b, base.r * 0.1, base.g * 0.1, base.b * 0.1], i * 6);
    const tieGeo = new THREE.BufferGeometry();
    tieGeo.setAttribute('position', new THREE.BufferAttribute(tiePos, 3));
    tieGeo.setAttribute('color', new THREE.BufferAttribute(tieCol, 3));
    const tieMat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.2, blending: THREE.AdditiveBlending, depthWrite: false });
    const tieLines = new THREE.LineSegments(tieGeo, tieMat);
    tieLines.frustumCulled = false;
    world.add(tieLines);

    // ---- the focus: funder, wallet, siblings, flows ----
    const focus = new THREE.Group();
    world.add(focus);
    const orb = new THREE.SphereGeometry(1, 48, 32);
    let funder = null; // { group, core, cage }
    const orbiters = []; // { mesh, r, speed, phase, tilt }
    const flows = []; // { o, beads, line, n, t0 }
    let sparks = null;
    let pulse = null;
    let scanner = null;
    let tags = [];
    let mode = 'idle'; // idle | scan | result
    let verdict = 'idle';
    let focusK = 0;
    let modeAt = 0;

    function clearFocus() {
      // Only the shapes are thrown away: three.js drops a shader with its last material, and the next check would build all of them again.
      focus.traverse((o) => { if (o.geometry && o.geometry !== orb) o.geometry.dispose(); });
      while (focus.children.length) focus.remove(focus.children[0]);
      orbiters.length = 0;
      flows.length = 0;
      funder = sparks = pulse = scanner = null;
      tags.forEach((t) => t.el.remove());
      tags = [];
    }

    // A label on an object: under it (side 1) or above it (side -1), as far off as the object is large.
    function tag(text, color, obj, { cls = '', side = -1, r = 1 } = {}) {
      const el = document.createElement('div');
      el.className = `tag ${cls}`;
      el.textContent = text;
      el.style.color = color;
      labels.appendChild(el);
      tags.push({ el, obj, side, r });
      requestAnimationFrame(() => el.classList.add('on'));
    }

    const move = (to) => { if (reduced) camera.position.setLength(to); else dolly = to; }; // reduced motion: there at once

    function scan(on) {
      if (!on) {
        if (mode === 'scan') { mode = 'idle'; clearFocus(); move(FAR); setWater('idle'); retint(null); }
        return;
      }
      clearFocus();
      mode = 'scan';
      modeAt = performance.now();
      verdict = 'idle';
      focusK = Math.floor(Math.random() * K);
      setWater('scan');
      retint(null); // the colours of the last answer go
      if (!reduced) move(NEAR + 10);
      const ring = (r, opacity) => {
        const m = new THREE.Mesh(new THREE.TorusGeometry(r, 0.09, 8, 160), new THREE.MeshBasicMaterial({ color: COLORS.scan, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false }));
        m.rotation.x = Math.PI / 2;
        focus.add(m);
        return m;
      };
      // Two rings that turn, and a glass shell that breathes around the flock.
      const shell = new THREE.Mesh(orb, glassMat(COLORS.scan, { fill: 0.01, edge: 0.4 }));
      focus.add(shell);
      scanner = { a: ring(12.5, 0.85), b: ring(16, 0.35), shell };
    }

    // How the water moves: slow waves at rest, a sonar while checking, the colour of the answer after it.
    function setWater(what) {
      const w = water.uniforms;
      const c = what === 'idle' || what === 'scan' ? COLORS.scan : COLORS[what] || COLORS.go;
      w.uC.value.set(c);
      w.uWave.value = what === 'idle' ? 0.16 : what === 'scan' ? 0.62 : what === 'no_go' ? 0.6 : 0.3;
      w.uGlow.value = what === 'idle' ? 0 : what === 'scan' ? 0.12 : 0.3;
    }

    function show(r) {
      clearFocus();
      mode = 'result';
      modeAt = performance.now();
      verdict = r.verdict || 'go';
      setWater(verdict);
      move(NEAR);
      const color = new THREE.Color(COLORS[verdict] || COLORS.go);
      const css = `#${color.getHexString()}`;
      const kind = r.funder ? r.funder.kind : null;

      // The funder at the centre: a glass orb in a cage (ordinary wallet), a glass block (contract), a ring (mint).
      if (kind) {
        const group = new THREE.Group();
        const geo = kind === 'contract' ? new THREE.BoxGeometry(7, 7, 7) : kind === 'mint' ? new THREE.TorusGeometry(4.4, 1.1, 24, 90) : new THREE.SphereGeometry(4.6, 64, 40);
        group.add(new THREE.Mesh(geo, glassMat(color, { fill: 0.12, edge: 1.25 })));
        const line = (g, opacity) => new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false }));
        const cage = kind === 'contract' ? line(new THREE.EdgesGeometry(geo), 0.9) : kind === 'mint' ? null : line(new THREE.WireframeGeometry(new THREE.IcosahedronGeometry(6.2, 1)), 0.2);
        if (cage) group.add(cage);
        // Its money: a light in the middle.
        const core = paint(bubbles(2, bubbleMat()), color, (i) => (i ? 34 : 11));
        core.geometry.attributes.aColor.array.set([1, 1, 1], 0);
        core.geometry.attributes.aColor.array.set([color.r * 0.55, color.g * 0.55, color.b * 0.55], 3);
        core.material.fragmentShader = 'varying vec3 vC; varying float vPx; varying float vFade; void main() { float d = length(gl_PointCoord * 2. - 1.); if (d > 1.) discard; gl_FragColor = vec4(vC * pow(1. - d, 2.6) * vFade, 0.); }';
        focus.add(core);
        focus.add(group);
        funder = { group, cage: kind === 'contract' ? null : cage, core }; // the edges of the block stay on the block
        const label = kind === 'mint' ? 'USDC minted in' : `funder ${short(r.funder.address)}${typeof r.funder.sent_txs === 'number' ? ` · ${fmt(r.funder.sent_txs)} tx` : ''}`;
        tag(label, css, group, { cls: 'funder', r: 6 });

        // A very busy funder sprays sparks: one for every so many transactions it sent (log scale).
        const sent = typeof r.funder.sent_txs === 'number' ? r.funder.sent_txs : 0;
        const nSparks = Math.min(700, Math.round(Math.log10(sent + 1) * 140));
        if (nSparks > 0) {
          const sv = new Float32Array(nSparks * 4); // dir xyz + life
          for (let i = 0; i < nSparks; i++) {
            const v = new THREE.Vector3(Math.random() - 0.5, (Math.random() - 0.5) * 0.6, Math.random() - 0.5).normalize();
            sv.set([v.x, v.y, v.z, Math.random()], i * 4);
          }
          sparks = paint(bubbles(nSparks, bubbleMat({ alpha: 0.6 })), color, () => 0.3 + Math.random() * 0.5);
          sparks.userData.v = sv;
          focus.add(sparks);
        }
      }

      // The checked wallet on its orbit, and its siblings: the other wallets asked about with the same funder.
      const siblings = r.cluster ? Math.max(0, Math.min(40, (r.cluster.same_funder_asked || 1) - 1)) : 0;
      const white = new THREE.Color(0xffffff);
      const addOrbiter = (isMain, i) => {
        const size = isMain ? 2.3 : 1.45;
        const m = new THREE.Mesh(orb, glassMat(isMain ? 0xe9fff8 : color, { fill: isMain ? 0.3 : 0.2, edge: 1.3 }));
        m.scale.setScalar(size);
        focus.add(m);
        const o = { mesh: m, size, r: isMain ? 15 : 19 + (i % 4) * 3.5, speed: (isMain ? 0.16 : 0.12 + Math.random() * 0.1) * (reduced ? 0.15 : 1), phase: isMain ? 0.6 : (i / Math.max(1, siblings)) * Math.PI * 2 + 1.7, tilt: (Math.random() - 0.5) * 0.7 };
        orbiters.push(o);
        if (kind) addFlow(o, isMain ? white : color, isMain ? 14 : 7);
        return o;
      };
      const main = addOrbiter(true, 0);
      tag(`this wallet ${short(r.address)}`, '#ffffff', main.mesh, { r: 2.4 });
      for (let i = 0; i < siblings; i++) addOrbiter(false, i);
      // The siblings' tag sits under the funder, so it never covers the checked wallet's.
      const others = r.cluster ? Math.max(0, (r.cluster.same_funder_asked || 1) - 1) : 0;
      if (siblings && funder) tag(`+${fmt(others)} other wallet${others === 1 ? '' : 's'} from the same funder${others > siblings ? ` (${siblings} shown)` : ''}`, css, funder.group, { side: 1, r: 6 });

      // No go: a red shock ring.
      if (verdict === 'no_go') {
        pulse = new THREE.Mesh(new THREE.RingGeometry(1, 1.03, 160), new THREE.MeshBasicMaterial({ color: COLORS.no_go, transparent: true, opacity: 0.9, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false }));
        pulse.rotation.x = -Math.PI / 2;
        focus.add(pulse);
      }
      // Tint the swarm toward the verdict (the focused flock most).
      retint(color);
    }

    // USDC flowing from the funder to an orbiter: beads of light along a slight arc.
    const BENDS = 20;
    const arc = (to, u, out, j) => { out[j] = to.x * u; out[j + 1] = to.y * u + Math.sin(u * Math.PI) * 2.4; out[j + 2] = to.z * u; };
    function addFlow(o, color, n) {
      const beads = paint(bubbles(n, bubbleMat({ alpha: 0.95 })), color, 1.25);
      const g = new THREE.BufferGeometry();
      const c = new Float32Array((BENDS + 1) * 3);
      for (let i = 0; i <= BENDS; i++) { const k = 1 - (i / BENDS) * 0.75; c.set([color.r * k, color.g * k, color.b * k], i * 3); }
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array((BENDS + 1) * 3), 3));
      g.setAttribute('color', new THREE.BufferAttribute(c, 3));
      const line = new THREE.Line(g, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.4, blending: THREE.AdditiveBlending, depthWrite: false }));
      line.frustumCulled = false;
      focus.add(beads);
      focus.add(line);
      flows.push({ o, beads, line, n, t0: Math.random() });
    }

    const tintTarget = new Float32Array(col);
    const natural = new Float32Array(col);
    function retint(color) {
      for (let i = 0; i < N; i++) {
        const mix = !color ? 0 : flock[i] === focusK ? 0.85 : verdict === 'go' ? 0.15 : 0.35;
        const c = base.clone().fromArray(natural, i * 3);
        if (mix) c.lerp(color, mix);
        tintTarget.set([c.r, c.g, c.b], i * 3);
      }
    }

    // Pointer: the swarm shies away from it.
    const pointer = new THREE.Vector2(9, 9);
    const ray = new THREE.Raycaster();
    const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
    const hit = new THREE.Vector3();
    let pointerActive = false;
    canvas.addEventListener('pointermove', (e) => {
      const r = canvas.getBoundingClientRect();
      pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      pointerActive = true;
    });
    canvas.addEventListener('pointerleave', () => { pointerActive = false; });
    // A lost drawing context shows as a white box: hide it until the browser gives it back.
    // (The labels fade by opacity: the loop below sets each one's own visibility, which would win from the parent's.)
    for (const [ev, gone] of [['webglcontextlost', true], ['webglcontextrestored', false]]) canvas.addEventListener(ev, () => { canvas.style.visibility = gone ? 'hidden' : ''; labels.style.opacity = gone ? '0' : ''; });

    // On wide screens the panel covers the left part: shift the picture so its middle sits in the free space.
    let viewShift = 0;
    let sizeW = 0, sizeH = 0;
    const narrow = window.matchMedia('(max-width: 1000px)'); // the same breakpoint as the CSS
    function resize() {
      const w = canvas.clientWidth || window.innerWidth;
      const h = canvas.clientHeight || window.innerHeight;
      sizeW = canvas.clientWidth; sizeH = canvas.clientHeight;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      const panel = document.querySelector('.panel');
      const covered = !narrow.matches && panel ? panel.getBoundingClientRect().right : 0;
      viewShift = covered ? -Math.round(covered / 2) : 0;
      if (viewShift) camera.setViewOffset(w, h, viewShift, 0, w, h); else camera.clearViewOffset();
      // A narrow screen shows a narrow slice of the swarm: a wider lens there, so the flocks stay in the picture.
      camera.fov = narrow.matches ? Math.min(74, 2 * Math.atan(Math.tan(26 * Math.PI / 180) * Math.max(1, 1.45 / camera.aspect)) * 180 / Math.PI) : 52;
      camera.updateProjectionMatrix();
      shared.uScale.value = (h * renderer.getPixelRatio()) / 2 / Math.tan((camera.fov * Math.PI) / 360);
    }
    window.addEventListener('resize', resize);
    resize();
    // The stage grows with a long answer: follow it, and draw at once so the picture doesn't blink.
    if ('ResizeObserver' in window) new ResizeObserver(() => {
      if (canvas.clientWidth === sizeW && canvas.clientHeight === sizeH) return;
      resize();
      renderer.render(world, camera);
    }).observe(canvas);

    // Keep the work off when the page is not looked at.
    let visible = true;
    if ('IntersectionObserver' in window) new IntersectionObserver((e) => { visible = e[e.length - 1].isIntersecting; }).observe(canvas);

    const tmp = new THREE.Vector3();
    const toCenter = new THREE.Vector3();
    const UP = new THREE.Vector3(0, 1, 0);
    const bob = new THREE.Vector3();
    let last = performance.now();
    let mt = 0; // motion time: runs slower with reduced motion
    let slow = 16; // how long a frame takes, averaged
    function frame(now) {
      requestAnimationFrame(frame);
      if (!visible || document.hidden) { last = now; return; }
      const took = now - last;
      const dt = Math.min(0.05, took / 1000) * (reduced ? 0.25 : 1);
      // Too much for this machine: fewer pixels, once.
      if (took < 400) slow += (Math.min(took, 80) - slow) * 0.03; // one hitch is not a slow machine, nor is a phone that saves power at 30 a second (33 ms)
      if (slow > 40 && sharp > 1) { sharp = 1; renderer.setPixelRatio(1); resize(); }
      last = now;
      mt += dt;
      shared.uT.value = mt;
      const t = now / 1000;
      const since = (now - modeAt) / 1000;

      // Operators drift; the focused one comes to the middle while scanning or showing.
      for (let k = 0; k < K; k++) {
        const c = centers[k];
        const focused = mode !== 'idle' && k === focusK;
        const goal = focused ? toCenter.set(0, 0, 0) : tmp.copy(c.home).applyAxisAngle(UP, t * 0.03).add(bob.set(0, Math.sin(t * 0.4 + c.phase) * 3, 0));
        c.p.lerp(goal, focused ? 0.04 : 0.02);
      }
      if (pointerActive) {
        ray.setFromCamera(pointer, camera);
        plane.normal.copy(camera.getWorldDirection(tmp)).negate();
        ray.ray.intersectPlane(plane, hit);
      }

      // Wallets: pulled to their operator, a little noise, pushed from the pointer. The focused flock reacts to the verdict.
      const p = pos;
      for (let i = 0; i < N; i++) {
        const j = i * 3;
        const k = flock[i];
        const c = centers[k].p;
        const focused = mode !== 'idle' && k === focusK;
        let pull = 0.6;
        let spread = centers[k].spread;
        if (focused && mode === 'scan') { pull = 1.6; spread = 9; }
        if (focused && mode === 'result') {
          if (verdict === 'caution') { pull = 2.4; spread = 13; }
          else if (verdict === 'no_go') { pull = 0.2 + Math.max(0, 2 - since) * 3; spread = 30; }
          else { pull = 0.15; spread = 40; }
        }
        const dx = c.x - p[j], dy = c.y - p[j + 1], dz = c.z - p[j + 2];
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) + 0.001;
        const want = d > spread ? pull : -pull * 0.4;
        vel[j] += (dx / d) * want * dt + Math.sin(t * 0.9 + i * 1.7) * 0.6 * dt;
        vel[j + 1] += (dy / d) * want * dt + Math.cos(t * 0.7 + i * 2.3) * 0.5 * dt;
        vel[j + 2] += (dz / d) * want * dt + Math.sin(t * 0.8 + i * 0.9) * 0.6 * dt;
        // Swirl around the operator's vertical axis: a flock, not a cloud.
        vel[j] += (-dz / d) * 0.5 * dt;
        vel[j + 2] += (dx / d) * 0.5 * dt;
        if (pointerActive) {
          const px = p[j] - hit.x, py = p[j + 1] - hit.y, pz = p[j + 2] - hit.z;
          const pd2 = px * px + py * py + pz * pz;
          if (pd2 < 220) { const f = (220 - pd2) / 220 * 9 * dt; const pd = Math.sqrt(pd2) + 0.01; vel[j] += (px / pd) * f; vel[j + 1] += (py / pd) * f; vel[j + 2] += (pz / pd) * f; }
        }
        // No go: a blast outward from the middle at the start.
        if (focused && mode === 'result' && verdict === 'no_go' && since < 0.6) { vel[j] -= (dx / d) * 14 * dt; vel[j + 1] -= (dy / d) * 14 * dt; vel[j + 2] -= (dz / d) * 14 * dt; }
        // Bubbles float on the water, never through it.
        if (p[j + 1] < FLOOR + 1.5) vel[j + 1] += (FLOOR + 1.5 - p[j + 1]) * 3 * dt;
        vel[j] *= 0.965; vel[j + 1] *= 0.965; vel[j + 2] *= 0.965;
        p[j] += vel[j] * dt * 6; p[j + 1] += vel[j + 1] * dt * 6; p[j + 2] += vel[j + 2] * dt * 6;
      }
      sg.attributes.position.needsUpdate = true;
      // Colours ease toward the verdict tint.
      for (let i = 0; i < N * 3; i++) col[i] += (tintTarget[i] - col[i]) * 0.04;
      sg.attributes.aColor.needsUpdate = true;

      // Ties: each operator to its first wallets.
      let w = 0;
      for (let k = 0; k < K; k++) {
        const c = centers[k].p;
        for (let n = 0; n < TIES; n++) {
          const i = k + n * K;
          tiePos[w++] = c.x; tiePos[w++] = c.y; tiePos[w++] = c.z;
          tiePos[w++] = p[i * 3]; tiePos[w++] = p[i * 3 + 1]; tiePos[w++] = p[i * 3 + 2];
        }
      }
      tieGeo.attributes.position.needsUpdate = true;
      tieMat.opacity = mode === 'result' ? 0.1 : 0.2;

      if (scanner) {
        const breathe = 1 + Math.sin(mt * 4) * 0.05;
        scanner.a.rotation.set(Math.PI / 2 + Math.sin(mt * 1.1) * 0.35, Math.cos(mt * 0.9) * 0.3, 0);
        scanner.b.rotation.set(Math.PI / 2 + Math.sin(mt * 1.3 + 2) * 0.7, Math.cos(mt * 1.2) * 0.6, 0);
        scanner.a.scale.setScalar(breathe);
        scanner.shell.scale.setScalar(Math.min(1, since * 1.6) * 10.5 * (2 - breathe));
      }
      // Focus objects.
      if (funder) {
        const s = Math.min(1, since * 1.8);
        funder.group.scale.setScalar(Math.max(0.001, s * (reduced ? 1 : 1 + Math.sin(t * 2.4) * 0.03)));
        funder.group.rotation.y += dt * 0.4;
        if (funder.cage) funder.cage.rotation.x += dt * 0.12;
        funder.core.material.uniforms.uA.value = s * (reduced ? 0.8 : 0.8 + Math.sin(t * 2.4) * 0.16);
      }
      for (const o of orbiters) {
        const a = o.phase + t * o.speed;
        const grow = Math.min(1, since * 1.2);
        o.mesh.position.set(Math.cos(a) * o.r * grow, Math.sin(a * 1.3) * o.r * 0.25 + o.tilt * o.r * Math.sin(a), Math.sin(a) * o.r * grow);
      }
      for (const f of flows) {
        const to = f.o.mesh.position;
        const arr = f.beads.geometry.attributes.position.array;
        for (let i = 0; i < f.n; i++) arc(to, (f.t0 + i / f.n + mt * 0.35) % 1, arr, i * 3);
        f.beads.geometry.attributes.position.needsUpdate = true;
        const lp = f.line.geometry.attributes.position.array;
        for (let i = 0; i <= BENDS; i++) arc(to, i / BENDS, lp, i * 3);
        f.line.geometry.attributes.position.needsUpdate = true;
      }
      if (sparks) {
        const sp = sparks.geometry.attributes.position.array;
        const sv = sparks.userData.v;
        for (let i = 0; i < sv.length / 4; i++) {
          sv[i * 4 + 3] = (sv[i * 4 + 3] + dt * 0.35) % 1;
          const r = 5 + sv[i * 4 + 3] * 33;
          sp[i * 3] = sv[i * 4] * r; sp[i * 3 + 1] = sv[i * 4 + 1] * r; sp[i * 3 + 2] = sv[i * 4 + 2] * r;
        }
        sparks.geometry.attributes.position.needsUpdate = true;
      }
      if (pulse) {
        // A thin shockwave every 2.5 s; with reduced motion only once.
        const s = reduced ? Math.min(67, 2 + since * 26) : 2 + ((since * 26) % 65);
        pulse.scale.setScalar(s);
        pulse.material.opacity = Math.max(0, 0.85 - s / 70);
      }

      if (dolly) {
        const len = camera.position.length();
        camera.position.setLength(len + (dolly - len) * Math.min(1, dt * 1.7));
        if (Math.abs(dolly - len) < 0.4) dolly = null;
      }
      controls.update();
      renderer.render(world, camera);

      // Labels follow their objects on screen.
      const wr = canvas.clientWidth;
      const hr = canvas.clientHeight;
      const placed = [];
      for (const tg of tags) {
        tg.obj.getWorldPosition(tmp);
        const away = Math.max(1, tmp.distanceTo(camera.position));
        tmp.project(camera);
        const behind = tmp.z > 1;
        // Keep the tag on screen: clamp its centre so the whole pill stays inside the canvas.
        const w2 = (tg.el.offsetWidth || 120) / 2;
        const h = tg.el.offsetHeight || 22;
        const x = Math.min(wr - w2 - 6, Math.max(w2 + 6, ((tmp.x + 1) / 2) * wr));
        const off = 8 + (tg.r / away / Math.tan((camera.fov * Math.PI) / 360)) * (hr / 2);
        let top = ((1 - tmp.y) / 2) * hr + (tg.side < 0 ? -off - h : off);
        // Tags never cover each other: move one down past any tag it would overlap.
        for (let pass = 0; pass < 3; pass++) {
          for (const q of placed) if (Math.abs(q.x - x) < q.w2 + w2 + 4 && top < q.top + q.h + 4 && top + h + 4 > q.top) top = q.top + q.h + 6;
        }
        top = Math.min(top, hr - h - 4); // never pushed off the bottom
        if (!behind) placed.push({ x, w2, top, h });
        tg.el.style.transform = `translate(${x - w2}px, ${top}px)`;
        tg.el.style.visibility = behind ? 'hidden' : 'visible';
      }
    }
    requestAnimationFrame(frame);
    return { scan, show };
  }
})();
