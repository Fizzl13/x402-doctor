// Payer check (public/payer-check.html): a 3D swarm of wallets that reacts to the answer of POST /api/payer-check.
// Idle: wallets drift in loose flocks, each around an unseen operator. A check pulls one flock to the centre, puts the
// funder in the middle, the checked wallet and its siblings on orbits, and USDC sparks flowing out along the ties.
// go: the flock lets go; caution: it closes in around the funder; no go: a red pulse. Plain three.js r1xx, no build.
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

  const COLORS = { idle: 0x7fd8ff, go: 0x2fe0a6, caution: 0xffb627, no_go: 0xff4d4d, scan: 0x61f5c3 };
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
    sanctions_unavailable: ['caution', "The sanctions list couldn't be loaded just now, so nothing was screened."],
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
      ['Sanctions', r.sanctions_screen === 'done' ? 'screened (OFAC SDN)' : r.sanctions_screen === 'off' ? 'not screened here' : 'list unavailable'],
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
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x03070d, 1);
    const world = new THREE.Scene();
    world.fog = new THREE.FogExp2(0x03070d, 0.0085);
    const camera = new THREE.PerspectiveCamera(52, 1, 0.1, 600);
    camera.position.set(34, 22, 74);
    let controls = null;
    if (window.fingerTurn) window.fingerTurn(canvas, () => controls);
    controls = new THREE.OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.enablePan = false;
    controls.touches.TWO = THREE.TOUCH.DOLLY_ROTATE; // two fingers zoom, and tilt; one finger is finger-turn.js
    controls.minDistance = 28;
    controls.maxDistance = 150;
    controls.autoRotate = !reduced;
    controls.autoRotateSpeed = 0.35;
    controls.target.set(0, 0, 0);

    // A soft round sprite for every glowing point, drawn once.
    const dot = (() => {
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const g = c.getContext('2d');
      const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      grad.addColorStop(0, 'rgba(255,255,255,1)');
      grad.addColorStop(0.25, 'rgba(255,255,255,.85)');
      grad.addColorStop(0.6, 'rgba(255,255,255,.18)');
      grad.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = grad;
      g.fillRect(0, 0, 64, 64);
      const t = new THREE.CanvasTexture(c);
      return t;
    })();

    // Far stars.
    {
      const n = 900;
      const pos = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        const r = 220 + Math.random() * 160;
        const th = Math.random() * Math.PI * 2;
        const ph = Math.acos(2 * Math.random() - 1);
        pos.set([r * Math.sin(ph) * Math.cos(th), r * Math.cos(ph) * 0.6, r * Math.sin(ph) * Math.sin(th)], i * 3);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      world.add(new THREE.Points(g, new THREE.PointsMaterial({ size: 1.4, map: dot, transparent: true, opacity: 0.5, depthWrite: false, color: 0x9fd8ff, fog: false })));
    }
    // A faint floor of rings: the ledger the money moves on.
    const floor = new THREE.PolarGridHelper(120, 12, 10, 96, 0x1d4a5c, 0x0e2533);
    floor.position.y = -26;
    floor.material.transparent = true;
    floor.material.opacity = 0.35;
    world.add(floor);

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
    const pos = new Float32Array(N * 3);
    const col = new Float32Array(N * 3);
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
      const tint = base.clone().offsetHSL((Math.random() - 0.5) * 0.06, 0, (Math.random() - 0.5) * 0.15);
      col.set([tint.r, tint.g, tint.b], i * 3);
    }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    sg.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const swarmMat = new THREE.PointsMaterial({ size: small ? 1.9 : 1.6, map: dot, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
    world.add(new THREE.Points(sg, swarmMat));

    // Faint ties from each operator to some of its wallets.
    const TIES = 14;
    const tiePos = new Float32Array(K * TIES * 6);
    const tieGeo = new THREE.BufferGeometry();
    tieGeo.setAttribute('position', new THREE.BufferAttribute(tiePos, 3));
    const tieMat = new THREE.LineBasicMaterial({ color: COLORS.idle, transparent: true, opacity: 0.08, blending: THREE.AdditiveBlending, depthWrite: false });
    world.add(new THREE.LineSegments(tieGeo, tieMat));

    // ---- the focus: funder, wallet, siblings, flows ----
    const focus = new THREE.Group();
    world.add(focus);
    const glow = (color, size) => {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: dot, color, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
      s.scale.set(size, size, size);
      return s;
    };
    let funderMesh = null;
    let funderGlow = null;
    const orbiters = []; // { mesh, glow, r, speed, phase, tilt, tag }
    const flows = []; // { from: Vector3 getter, to: getter, points, t }
    let sparks = null;
    let pulse = null;
    let scanner = null;
    let tags = [];
    let mode = 'idle'; // idle | scan | result
    let verdict = 'idle';
    let focusK = 0;
    let modeAt = 0;

    function clearFocus() {
      while (focus.children.length) focus.remove(focus.children[0]);
      orbiters.length = 0;
      flows.length = 0;
      funderMesh = funderGlow = sparks = pulse = null;
      tags.forEach((t) => t.el.remove());
      tags = [];
    }

    function tag(text, color, cls = '', dy = -14) {
      const el = document.createElement('div');
      el.className = `tag ${cls}`;
      el.textContent = text;
      el.style.color = color;
      labels.appendChild(el);
      const t = { el, obj: null, dy };
      tags.push(t);
      requestAnimationFrame(() => el.classList.add('on'));
      return t;
    }

    function scan(on) {
      if (!on) {
        if (mode === 'scan') { mode = 'idle'; clearFocus(); }
        return;
      }
      clearFocus();
      mode = 'scan';
      modeAt = performance.now();
      verdict = 'idle';
      focusK = Math.floor(Math.random() * K);
      scanner = new THREE.Mesh(new THREE.TorusGeometry(10, 0.12, 8, 120), new THREE.MeshBasicMaterial({ color: COLORS.scan, transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending, depthWrite: false }));
      scanner.rotation.x = Math.PI / 2;
      focus.add(scanner);
      const s2 = scanner.clone();
      s2.scale.setScalar(1.6);
      s2.material = scanner.material.clone();
      s2.material.opacity = 0.35;
      focus.add(s2);
      scanner.userData.twin = s2;
    }

    function show(r) {
      clearFocus();
      mode = 'result';
      modeAt = performance.now();
      verdict = r.verdict || 'go';
      const color = new THREE.Color(COLORS[verdict] || COLORS.go);
      const kind = r.funder ? r.funder.kind : null;

      // The funder at the centre: a wire icosahedron (ordinary wallet), a cube (contract), a ring (mint).
      if (kind) {
        const geo = kind === 'contract' ? new THREE.BoxGeometry(5, 5, 5) : kind === 'mint' ? new THREE.TorusGeometry(3.4, 0.5, 12, 60) : new THREE.IcosahedronGeometry(3.6, 1);
        funderMesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, wireframe: kind !== 'mint', transparent: true, opacity: 0.95 }));
        focus.add(funderMesh);
        const core = new THREE.Mesh(new THREE.SphereGeometry(1.5, 24, 16), new THREE.MeshBasicMaterial({ color: 0xffffff }));
        funderMesh.add(core);
        funderGlow = glow(color, 22);
        focus.add(funderGlow);
        const label = kind === 'mint' ? 'USDC minted in' : `funder ${short(r.funder.address)}${typeof r.funder.sent_txs === 'number' ? ` · ${fmt(r.funder.sent_txs)} tx` : ''}`;
        tag(label, `#${color.getHexString()}`, 'funder', -30).obj = funderMesh;

        // A very busy funder sprays sparks: one for every so many transactions it sent (log scale).
        const sent = typeof r.funder.sent_txs === 'number' ? r.funder.sent_txs : 0;
        const nSparks = Math.min(700, Math.round(Math.log10(sent + 1) * 140));
        if (nSparks > 0) {
          const sp = new Float32Array(nSparks * 3);
          const sv = new Float32Array(nSparks * 4); // dir xyz + life
          for (let i = 0; i < nSparks; i++) {
            const v = new THREE.Vector3(Math.random() - 0.5, (Math.random() - 0.5) * 0.6, Math.random() - 0.5).normalize();
            sv.set([v.x, v.y, v.z, Math.random()], i * 4);
          }
          const g = new THREE.BufferGeometry();
          g.setAttribute('position', new THREE.BufferAttribute(sp, 3));
          sparks = new THREE.Points(g, new THREE.PointsMaterial({ size: 0.9, map: dot, color, transparent: true, opacity: 0.55, depthWrite: false, blending: THREE.AdditiveBlending }));
          sparks.userData.v = sv;
          focus.add(sparks);
        }
      }

      // The checked wallet on its orbit, and its siblings: the other wallets asked about with the same funder.
      const siblings = r.cluster ? Math.max(0, Math.min(40, (r.cluster.same_funder_asked || 1) - 1)) : 0;
      const addOrbiter = (isMain, i) => {
        const radius = isMain ? 15 : 19 + (i % 4) * 3.5;
        const m = new THREE.Mesh(new THREE.SphereGeometry(isMain ? 1.25 : 0.75, 20, 14), new THREE.MeshBasicMaterial({ color: isMain ? 0xffffff : color }));
        const g = glow(isMain ? 0xffffff : color, isMain ? 9 : 5);
        focus.add(m);
        focus.add(g);
        const o = { mesh: m, glow: g, r: radius, speed: (isMain ? 0.16 : 0.12 + Math.random() * 0.1) * (reduced ? 0.15 : 1), phase: isMain ? 0.6 : (i / Math.max(1, siblings)) * Math.PI * 2 + 1.7, tilt: (Math.random() - 0.5) * 0.7 };
        orbiters.push(o);
        if (kind) addFlow(o, isMain ? 0xffffff : color, isMain ? 14 : 6);
        return o;
      };
      const main = addOrbiter(true, 0);
      tag(`this wallet ${short(r.address)}`, '#ffffff').obj = main.mesh;
      for (let i = 0; i < siblings; i++) addOrbiter(false, i);
      // The siblings' tag sits under the funder, so it never covers the checked wallet's.
      const others = r.cluster ? Math.max(0, (r.cluster.same_funder_asked || 1) - 1) : 0;
      if (siblings) tag(`+${fmt(others)} other wallet${others === 1 ? '' : 's'} from the same funder${others > siblings ? ` (${siblings} shown)` : ''}`, `#${color.getHexString()}`, '', 34).obj = funderMesh;

      // No go: a red shock ring.
      if (verdict === 'no_go') {
        pulse = new THREE.Mesh(new THREE.RingGeometry(1, 1.025, 160), new THREE.MeshBasicMaterial({ color: COLORS.no_go, transparent: true, opacity: 0.9, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false }));
        pulse.rotation.x = -Math.PI / 2;
        focus.add(pulse);
      }
      // Tint the swarm toward the verdict (the focused flock most).
      retint(color);
    }

    // USDC sparks flowing from the funder to an orbiter.
    function addFlow(o, color, n) {
      const p = new Float32Array(n * 3);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(p, 3));
      const pts = new THREE.Points(g, new THREE.PointsMaterial({ size: 1.1, map: dot, color, transparent: true, opacity: 0.9, depthWrite: false, blending: THREE.AdditiveBlending }));
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.22, blending: THREE.AdditiveBlending, depthWrite: false }));
      focus.add(pts);
      focus.add(line);
      flows.push({ o, pts, line, n, t0: Math.random() });
    }

    const tintTarget = new Float32Array(N * 3);
    function retint(color) {
      for (let i = 0; i < N; i++) {
        const mix = flock[i] === focusK ? 0.85 : verdict === 'go' ? 0.15 : 0.35;
        const c = base.clone().lerp(color, mix);
        tintTarget.set([c.r, c.g, c.b], i * 3);
      }
    }
    for (let i = 0; i < N * 3; i++) tintTarget[i] = col[i];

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

    // On wide screens the panel covers the left part: shift the picture so its middle sits in the free space.
    let viewShift = 0;
    const narrow = window.matchMedia('(max-width: 720px)'); // the same breakpoint as the CSS
    function resize() {
      const w = canvas.clientWidth || window.innerWidth;
      const h = canvas.clientHeight || window.innerHeight;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      const panel = document.querySelector('.panel');
      const covered = !narrow.matches && panel ? panel.getBoundingClientRect().right : 0;
      viewShift = covered ? -Math.round(covered / 2) : 0;
      if (viewShift) camera.setViewOffset(w, h, viewShift, 0, w, h); else camera.clearViewOffset();
      // A narrow screen shows a narrow slice of the swarm: a wider lens there, so the flocks stay in the picture.
      camera.fov = narrow.matches ? Math.min(74, 2 * Math.atan(Math.tan(26 * Math.PI / 180) * Math.max(1, 1.45 / camera.aspect)) * 180 / Math.PI) : 52;
      camera.updateProjectionMatrix();
    }
    window.addEventListener('resize', resize);
    resize();

    // Keep the work off when the page is not looked at.
    let visible = true;
    if ('IntersectionObserver' in window) new IntersectionObserver((e) => { visible = e[0].isIntersecting; }).observe(canvas);

    const tmp = new THREE.Vector3();
    const toCenter = new THREE.Vector3();
    const UP = new THREE.Vector3(0, 1, 0);
    const bob = new THREE.Vector3();
    let last = performance.now();
    let mt = 0; // motion time: runs slower with reduced motion
    function frame(now) {
      requestAnimationFrame(frame);
      if (!visible || document.hidden) { last = now; return; }
      const dt = Math.min(0.05, (now - last) / 1000) * (reduced ? 0.25 : 1);
      last = now;
      mt += dt;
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
      const p = sg.attributes.position.array;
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
        vel[j] *= 0.965; vel[j + 1] *= 0.965; vel[j + 2] *= 0.965;
        p[j] += vel[j] * dt * 6; p[j + 1] += vel[j + 1] * dt * 6; p[j + 2] += vel[j + 2] * dt * 6;
      }
      sg.attributes.position.needsUpdate = true;
      // Colours ease toward the verdict tint.
      const cc = sg.attributes.color.array;
      for (let i = 0; i < N * 3; i++) cc[i] += (tintTarget[i] - cc[i]) * 0.04;
      sg.attributes.color.needsUpdate = true;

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
      tieMat.opacity = mode === 'result' ? 0.04 : 0.08;

      // Scanner rings.
      if (scanner) {
        scanner.rotation.z += dt * 2.2;
        scanner.scale.setScalar(1 + Math.sin(t * 4) * 0.08);
        const s2 = scanner.userData.twin;
        if (s2) { s2.rotation.x = Math.PI / 2 + Math.sin(t * 1.3) * 0.4; s2.rotation.z -= dt * 1.4; }
      }
      // Focus objects.
      if (funderMesh) {
        funderMesh.rotation.y += dt * 0.6;
        funderMesh.rotation.x += dt * 0.25;
        const s = Math.min(1, since * 1.8);
        funderMesh.scale.setScalar(s * (reduced ? 1 : 1 + Math.sin(t * 2.4) * 0.04));
        if (funderGlow) funderGlow.material.opacity = reduced ? 0.35 : 0.35 + Math.sin(t * 2.4) * 0.12;
      }
      for (const o of orbiters) {
        const a = o.phase + t * o.speed;
        const grow = Math.min(1, since * 1.2);
        o.mesh.position.set(Math.cos(a) * o.r * grow, Math.sin(a * 1.3) * o.r * 0.25 + o.tilt * o.r * Math.sin(a), Math.sin(a) * o.r * grow);
        o.glow.position.copy(o.mesh.position);
      }
      for (const f of flows) {
        const to = f.o.mesh.position;
        const arr = f.pts.geometry.attributes.position.array;
        for (let i = 0; i < f.n; i++) {
          const u = (f.t0 + i / f.n + mt * 0.35) % 1;
          // A slight arc so the flow reads as movement, not a stick.
          arr[i * 3] = to.x * u;
          arr[i * 3 + 1] = to.y * u + Math.sin(u * Math.PI) * 2.2;
          arr[i * 3 + 2] = to.z * u;
        }
        f.pts.geometry.attributes.position.needsUpdate = true;
        const lp = f.line.geometry.attributes.position.array;
        lp[3] = to.x; lp[4] = to.y; lp[5] = to.z;
        f.line.geometry.attributes.position.needsUpdate = true;
      }
      if (sparks) {
        const sp = sparks.geometry.attributes.position.array;
        const sv = sparks.userData.v;
        for (let i = 0; i < sv.length / 4; i++) {
          sv[i * 4 + 3] = (sv[i * 4 + 3] + dt * 0.35) % 1;
          const r = 4 + sv[i * 4 + 3] * 34;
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

      controls.update();
      renderer.render(world, camera);

      // Labels follow their objects on screen.
      const wr = canvas.clientWidth;
      const hr = canvas.clientHeight;
      const placed = [];
      for (const tg of tags) {
        if (!tg.obj) continue;
        tg.obj.getWorldPosition(tmp);
        tmp.project(camera);
        const behind = tmp.z > 1;
        // Keep the tag on screen: clamp its centre so the whole pill stays inside the canvas.
        const w2 = (tg.el.offsetWidth || 120) / 2;
        const h = tg.el.offsetHeight || 22;
        const x = Math.min(wr - w2 - 6, Math.max(w2 + 6, ((tmp.x + 1) / 2) * wr));
        let top = ((1 - tmp.y) / 2) * hr + tg.dy - (tg.dy < 0 ? h : 0);
        // Tags never cover each other: move one down past any tag it would overlap.
        for (let pass = 0; pass < 3; pass++) {
          for (const p of placed) if (Math.abs(p.x - x) < p.w2 + w2 + 4 && top < p.top + p.h + 4 && top + h + 4 > p.top) top = p.top + p.h + 6;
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
