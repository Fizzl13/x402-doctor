// The payer check's sound (public/payer-check-sound.js), run in a fake browser: silent until turned on, the choice
// remembered, a saved "on" waits for a gesture, and each verdict plays its own notes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'payer-check-sound.js'), 'utf8');

function fakeBrowser({ saved = null, audio = true } = {}) {
  const log = { contexts: 0, oscillators: [], resumed: 0, suspended: 0 };
  const param = () => ({ value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {}, setTargetAtTime(v) { this.value = v; } });
  const node = (extra = {}) => ({ connect(n) { return n; }, ...extra });
  class FakeAudioContext {
    constructor() { log.contexts += 1; this.state = 'suspended'; this.currentTime = 0; this.destination = node(); }
    createDynamicsCompressor() { return node({ threshold: param(), ratio: param() }); }
    createGain() { return node({ gain: param() }); }
    createBiquadFilter() { return node({ type: '', frequency: param(), Q: param() }); }
    createOscillator() { const o = node({ type: 'sine', frequency: param(), start() {}, stop() {} }); log.oscillators.push(o); return o; }
    resume() { log.resumed += 1; this.state = 'running'; return Promise.resolve(); }
    suspend() { log.suspended += 1; return Promise.resolve(); }
  }
  const storage = new Map(saved == null ? [] : [['payer-check-sound', saved]]);
  const listeners = {};
  const btnListeners = {};
  const btn = { hidden: true, textContent: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { btnListeners[t] = f; } };
  const document = {
    readyState: 'complete', hidden: false,
    getElementById: (id) => (id === 'sound' ? btn : null),
    addEventListener: (t, f) => { listeners[`doc:${t}`] = f; },
  };
  const window = {
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, v) },
    addEventListener: (t, f) => { listeners[`win:${t}`] = f; },
    removeEventListener: (t) => { delete listeners[`win:${t}`]; },
  };
  if (audio) window.AudioContext = FakeAudioContext;
  const timers = [];
  vm.runInNewContext(SRC, { window, document, setInterval: (f) => { timers.push(f); return timers.length; }, clearInterval: () => {}, Promise });
  return { sound: window.PayerSound, btn, click: () => btnListeners.click(), listeners, storage, log, document };
}

test('silent until turned on: no audio context, scans and verdicts make no sound', () => {
  const b = fakeBrowser();
  assert.equal(b.btn.hidden, false);
  assert.equal(b.btn.attrs['aria-pressed'], 'false');
  b.sound.scan(true);
  b.sound.verdict('go');
  assert.equal(b.log.contexts, 0);
  assert.equal(b.log.oscillators.length, 0);
});

test('a click turns it on (pad starts, choice saved), each verdict plays notes, a second click turns it off', () => {
  const b = fakeBrowser();
  b.click();
  assert.equal(b.btn.attrs['aria-pressed'], 'true');
  assert.equal(b.storage.get('payer-check-sound'), 'on');
  assert.equal(b.log.contexts, 1);
  assert.equal(b.log.resumed, 1);
  const pad = b.log.oscillators.length;
  assert.ok(pad >= 3, 'the idle pad');
  for (const v of ['go', 'caution', 'no_go']) {
    const before = b.log.oscillators.length;
    b.sound.verdict(v);
    assert.ok(b.log.oscillators.length > before, `${v} plays`);
  }
  const before = b.log.oscillators.length;
  b.sound.verdict('something_else');
  assert.equal(b.log.oscillators.length, before, 'an unknown verdict is silent');
  b.click();
  assert.equal(b.btn.attrs['aria-pressed'], 'false');
  assert.equal(b.storage.get('payer-check-sound'), 'off');
  b.sound.verdict('go');
  assert.equal(b.log.oscillators.length, before, 'off: silent again');
});

test('saved "on": shown as on, but audio waits for the first gesture; that first click on the button starts it', () => {
  const b = fakeBrowser({ saved: 'on' });
  assert.equal(b.btn.attrs['aria-pressed'], 'true');
  assert.equal(b.log.contexts, 0, 'no audio before a gesture');
  b.click();
  assert.equal(b.log.contexts, 1);
  assert.equal(b.sound.playing, true, 'the first click starts it rather than turning it off');
  assert.equal(b.btn.attrs['aria-pressed'], 'true');
});

test('saved "on": any first pointer press on the page starts it', () => {
  const b = fakeBrowser({ saved: 'on' });
  b.listeners['win:pointerdown']({ target: {} });
  assert.equal(b.sound.playing, true);
  assert.equal(b.listeners['win:pointerdown'], undefined, 'the one-time listener is removed');
});

test('a hidden tab suspends audio; no Web Audio means no button', () => {
  const b = fakeBrowser();
  b.click();
  b.document.hidden = true;
  b.listeners['doc:visibilitychange']();
  assert.equal(b.log.suspended, 1);
  const none = fakeBrowser({ audio: false });
  assert.equal(none.btn.hidden, true);
  assert.equal(none.sound.available, false);
});
