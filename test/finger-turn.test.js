// public/finger-turn.js, run with a fake element: one finger sideways turns the view and never reaches OrbitControls (which
// would block scrolling the page), two fingers do reach it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const PUBLIC = path.join(__dirname, '..', 'public');

function setUp(autoRotate = true) {
  const on = {};
  const zone = { clientWidth: 400, contains: (t) => t === 'zone', addEventListener: (type, fn, opts) => { on[type] = { fn, opts }; } };
  const controls = { autoRotate, object: { position: { x: 0, y: 5, z: 10 } }, target: { x: 0, y: 0, z: 0 } };
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(PUBLIC, 'finger-turn.js'), 'utf8'), { window });
  let started = 0;
  window.fingerTurn(zone, () => controls, () => { started++; });
  let y = 0;
  const at = (v) => { y = v; };
  const send = (type, ...xs) => {
    let stopped = false;
    on[type].fn({ touches: xs.map((t) => (typeof t === 'number' ? { clientX: t, clientY: y, target: 'zone' } : t)), stopImmediatePropagation: () => { stopped = true; } });
    return stopped;
  };
  return { on, send, at, controls, started: () => started };
}

test('one finger: a swipe over the whole width is half a turn, at the same distance and height, and OrbitControls never sees it', () => {
  const { on, send, controls, started } = setUp();
  assert.equal(send('touchstart', 400), true);
  assert.equal(started(), 1);
  for (let x = 380; x >= 0; x -= 20) assert.equal(send('touchmove', x), true);
  const p = controls.object.position;
  assert.ok(Math.abs(p.x) < 1e-9 && Math.abs(p.z + 10) < 1e-9 && p.y === 5, JSON.stringify(p));
  // Passive, so the browser may scroll the page; capture, so it comes before OrbitControls' listeners on the canvas.
  for (const type of ['touchstart', 'touchmove']) assert.ok(on[type].opts.passive && on[type].opts.capture, type);
});

test('a swipe to the left over half the width turns the camera a quarter to the right, and nothing turns by itself meanwhile', () => {
  const { send, controls } = setUp();
  send('touchstart', 400);
  assert.equal(controls.autoRotate, false);
  for (let x = 380; x >= 200; x -= 20) send('touchmove', x);
  const p = controls.object.position;
  assert.ok(Math.abs(p.x - 10) < 1e-9 && Math.abs(p.z) < 1e-9, JSON.stringify(p));
  send('touchend');
  assert.equal(controls.autoRotate, true);
});

test('a finger that goes up or down scrolls the page: the view keeps still, also when the finger drifts sideways', () => {
  const { send, at, controls } = setUp();
  at(300); send('touchstart', 100);
  at(285); send('touchmove', 104);
  at(200); send('touchmove', 180);
  assert.deepEqual({ ...controls.object.position }, { x: 0, y: 5, z: 10 });
  send('touchend');
  send('touchstart', 100); send('touchmove', 140); // the next swipe turns again
  assert.notEqual(controls.object.position.x, 0);
});

test('turning by itself waits while a finger is on the view, comes back afterwards, and stays off where it was off', () => {
  const { send, controls } = setUp();
  send('touchstart', 100); send('touchcancel'); // the browser took the touch to scroll
  assert.equal(controls.autoRotate, true);
  send('touchstart', 100); send('touchstart', 100, 200); send('touchend', 200);
  assert.equal(controls.autoRotate, false, 'one of two fingers is still down');
  send('touchend');
  assert.equal(controls.autoRotate, true);
  send('touchstart', 100, 200); send('touchend', 200); // both fingers at once: OrbitControls had them, now one is left
  assert.equal(controls.autoRotate, false);
  send('touchend', { clientX: 5, clientY: 500, target: 'elsewhere' }); // a finger on the text below doesn't keep it off
  assert.equal(controls.autoRotate, true);
  const off = setUp(false);
  off.send('touchstart', 100); off.send('touchend');
  assert.equal(off.controls.autoRotate, false);
});

test('two fingers go to OrbitControls; the finger that stays turns on from where it is, without a jump', () => {
  const { send, controls } = setUp();
  assert.equal(send('touchstart', 100, 300), false);
  assert.equal(send('touchmove', 50, 350), false);
  assert.deepEqual({ ...controls.object.position }, { x: 0, y: 5, z: 10 });
  send('touchend', 350);
  send('touchmove', 350);
  assert.deepEqual({ ...controls.object.position }, { x: 0, y: 5, z: 10 });
  send('touchmove', 345); // no second wait for a direction
  assert.notEqual(controls.object.position.x, 0);
  Object.assign(controls.object.position, { x: 0, y: 5, z: 10 });
  // After a cancelled touch (the browser took it to scroll) a new move doesn't turn on from the old place.
  send('touchcancel');
  send('touchmove', 10);
  assert.deepEqual({ ...controls.object.position }, { x: 0, y: 5, z: 10 });
});

test('the city of towers and the payer check load it before their own script and leave up and down to the page', () => {
  for (const [page, script] of [['trust-city', 'stage'], ['payer-check', 'canvas']]) {
    const html = fs.readFileSync(path.join(PUBLIC, `${page}.html`), 'utf8');
    assert.ok(html.indexOf('/finger-turn.js') > 0 && html.indexOf('/finger-turn.js') < html.indexOf(`/${page}.js`), page);
    assert.ok(!/touch-action: none/.test(html), page);
    for (const rule of page === 'trust-city' ? [/\.view \{[^}]*touch-action: pan-y/, /#city \{[^}]*touch-action: pan-y/] : [/#swarm \{[^}]*touch-action: pan-y/]) assert.match(html, rule);
    const js = fs.readFileSync(path.join(PUBLIC, `${page}.js`), 'utf8');
    assert.ok(js.indexOf(`window.fingerTurn(${script},`) < js.indexOf('new THREE.OrbitControls('), page);
    assert.ok(js.includes(`window.fingerTurn(${script},`), page);
    assert.ok(js.includes(`new THREE.OrbitControls(camera, ${script})`) && js.includes('controls.touches.TWO = THREE.TOUCH.DOLLY_ROTATE'), page);
    assert.match(html, /\(pointer: coarse\) \{ \.(help|legend) \.wide \{ display: none; \}/, page);
  }
});
