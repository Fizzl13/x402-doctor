// public/finger-turn.js, run with a fake element: one finger sideways turns the view and never reaches OrbitControls (which
// would block scrolling the page), two fingers do reach it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const PUBLIC = path.join(__dirname, '..', 'public');

function setUp() {
  const on = {};
  const zone = { clientWidth: 400, addEventListener: (type, fn, opts) => { on[type] = { fn, opts }; } };
  const controls = { object: { position: { x: 0, y: 5, z: 10 } }, target: { x: 0, y: 0, z: 0 } };
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(PUBLIC, 'finger-turn.js'), 'utf8'), { window });
  let started = 0;
  window.fingerTurn(zone, () => controls, () => { started++; });
  const send = (type, ...xs) => {
    let stopped = false;
    on[type].fn({ touches: xs.map((clientX) => ({ clientX })), stopImmediatePropagation: () => { stopped = true; } });
    return stopped;
  };
  return { on, send, controls, started: () => started };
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

test('two fingers go to OrbitControls; the finger that stays turns on from where it is, without a jump', () => {
  const { send, controls } = setUp();
  assert.equal(send('touchstart', 100, 300), false);
  assert.equal(send('touchmove', 50, 350), false);
  assert.deepEqual({ ...controls.object.position }, { x: 0, y: 5, z: 10 });
  send('touchend', 350);
  send('touchmove', 350);
  assert.deepEqual({ ...controls.object.position }, { x: 0, y: 5, z: 10 });
  // After a cancelled touch (the browser took it to scroll) a new move doesn't turn on from the old place.
  send('touchcancel');
  send('touchmove', 10);
  assert.deepEqual({ ...controls.object.position }, { x: 0, y: 5, z: 10 });
});

test('Trust City and the payer check load it before their own script and leave up and down to the page', () => {
  for (const [page, script] of [['trust-city', 'stage'], ['payer-check', 'canvas']]) {
    const html = fs.readFileSync(path.join(PUBLIC, `${page}.html`), 'utf8');
    assert.ok(html.indexOf('/finger-turn.js') > 0 && html.indexOf('/finger-turn.js') < html.indexOf(`/${page}.js`), page);
    assert.ok(!/touch-action: none/.test(html), page);
    const js = fs.readFileSync(path.join(PUBLIC, `${page}.js`), 'utf8');
    assert.ok(js.indexOf(`window.fingerTurn(${script},`) < js.indexOf('new THREE.OrbitControls('), page);
    assert.ok(js.includes(`window.fingerTurn(${script},`), page);
  }
});
