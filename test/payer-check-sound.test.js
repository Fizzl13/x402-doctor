// The payer check's sound (public/payer-check-sound.js), run in a fake browser: silent until turned on, the choice
// remembered, a saved "on" waits for a gesture that really starts audio, pings only while a check runs, audio suspended
// when off or hidden. And public/payer-check.js really calls it: scan on submit, verdict on success, scan(false) on error.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'payer-check-sound.js'), 'utf8');
const PAGE = fs.readFileSync(path.join(__dirname, '..', 'public', 'payer-check.js'), 'utf8');
const flush = () => new Promise((r) => setImmediate(r));

function fakeBrowser({ saved = null, audio = true, gestureRuns = true, ctorThrows = false, userActivation, startsRunning = false, resumeRejects = false, webkitOnly = false } = {}) {
  const log = { contexts: 0, oscillators: [], resumed: 0, suspended: 0 };
  const param = () => ({ value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {}, setTargetAtTime(v) { this.value = v; } });
  // connect() returns undefined, like old WebKit: chaining would throw.
  const node = (extra = {}) => ({ connect() { return undefined; }, ...extra });
  let ctxRef = null;
  class FakeAudioContext {
    constructor() {
      if (ctorThrows) throw new Error('no audio device');
      // Chromium: a context created inside a user gesture starts out running.
      log.contexts += 1; this.state = startsRunning ? 'running' : 'suspended'; this.currentTime = 0; this.destination = node(); ctxRef = this;
    }
    createDynamicsCompressor() { return node({ threshold: param(), ratio: param() }); }
    createGain() { return node({ gain: param() }); }
    createBiquadFilter() { return node({ type: '', frequency: param(), Q: param() }); }
    createOscillator() { const o = node({ type: 'sine', frequency: param(), start() {}, stop() {} }); log.oscillators.push(o); return o; }
    resume() { log.resumed += 1; if (resumeRejects) return Promise.reject(new Error('not allowed')); if (gestureRuns) this.state = 'running'; return Promise.resolve(); }
    suspend() { log.suspended += 1; this.state = 'suspended'; return Promise.resolve(); }
  }
  const storage = new Map(saved == null ? [] : [['payer-check-sound', saved]]);
  const winListeners = new Map();
  const docListeners = {};
  const btnListeners = {};
  const btnChild = { tag: 'span' }; // the ♪ and the on/off part inside the button
  const btn = { hidden: true, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { btnListeners[t] = f; }, contains(t) { return t === this || t === btnChild; } };
  const document = {
    readyState: 'complete', hidden: false,
    getElementById: (id) => (id === 'sound' ? btn : null),
    addEventListener: (t, f) => { docListeners[t] = f; },
  };
  const window = {
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, v) },
    // Like a browser: removing needs the same function and the same capture flag as adding.
    addEventListener: (t, f, capture) => winListeners.set(t, { f, capture: !!capture }),
    removeEventListener: (t, f, capture) => { const l = winListeners.get(t); if (l && l.f === f && l.capture === !!capture) winListeners.delete(t); },
    navigator: userActivation ? { userActivation } : {},
  };
  if (audio && webkitOnly) window.webkitAudioContext = FakeAudioContext;
  else if (audio) window.AudioContext = FakeAudioContext;
  const intervals = new Map();
  let nextId = 1;
  const timeouts = new Map();
  vm.runInNewContext(SRC, {
    window, document, Promise,
    setInterval: (f) => { const id = nextId++; intervals.set(id, f); return id; },
    clearInterval: (id) => intervals.delete(id),
    setTimeout: (f) => { const id = nextId++; timeouts.set(id, f); return id; },
    clearTimeout: (id) => timeouts.delete(id),
  });
  return {
    sound: window.PayerSound, btn, btnChild, storage, log, winListeners, intervals,
    click: async () => { btnListeners.click(); await flush(); },
    // One real click on the button: the page's capture listener sees it first, then the button's own handler.
    clickButtonAsPage: async (target = btn) => { const l = winListeners.get('click'); if (l) l.f({ type: 'click', target }); btnListeners.click(); await flush(); },
    fire: async (type, target = {}) => { const l = winListeners.get(type); if (l) l.f({ type, target }); await flush(); },
    runTimeouts: async () => { const fs = [...timeouts.values()]; timeouts.clear(); fs.forEach((f) => f()); await flush(); },
    tick: () => [...intervals.values()].forEach((f) => f()),
    setRunning: (on) => { gestureRuns = on; },
    ctx: () => ctxRef,
    hide: (hidden) => { document.hidden = hidden; docListeners.visibilitychange(); },
  };
}

test('silent until turned on: no audio context, scans and verdicts make no sound, no timers', () => {
  const b = fakeBrowser();
  assert.equal(b.btn.hidden, false);
  assert.equal(b.btn.attrs['aria-pressed'], 'false');
  b.sound.scan(true);
  b.sound.verdict('go');
  assert.equal(b.log.contexts, 0);
  assert.equal(b.log.oscillators.length, 0);
  assert.equal(b.intervals.size, 0);
});

test('a click turns it on (pad once, choice saved), each verdict plays notes; off fades and then suspends the audio', async () => {
  const b = fakeBrowser();
  await b.click();
  assert.equal(b.btn.attrs['aria-pressed'], 'true');
  assert.equal(b.storage.get('payer-check-sound'), 'on');
  assert.equal(b.sound.playing, true);
  assert.equal(b.log.oscillators.length, 4, 'the idle pad: three tones and a slow LFO');
  for (const v of ['go', 'caution', 'no_go']) {
    const before = b.log.oscillators.length;
    b.sound.verdict(v);
    assert.ok(b.log.oscillators.length > before, `${v} plays`);
  }
  const before = b.log.oscillators.length;
  b.sound.verdict('something_else');
  assert.equal(b.log.oscillators.length, before, 'an unknown verdict is silent');
  await b.click();
  assert.equal(b.btn.attrs['aria-pressed'], 'false');
  assert.equal(b.storage.get('payer-check-sound'), 'off');
  await b.runTimeouts();
  assert.equal(b.ctx().state, 'suspended', 'turned off: the audio graph is suspended, not just muted');
  b.sound.verdict('go');
  assert.equal(b.log.oscillators.length, before, 'off: silent again');
  await b.click();
  assert.equal(b.sound.playing, true, 'on again: resumed');
  const padOscs = b.log.oscillators.length;
  await b.sound.set(true);
  assert.equal(b.log.oscillators.length, padOscs, 'on → off → on → on: the pad is not built twice');
});

test('pings: only while a check runs; a verdict, scan(false) and a hidden tab stop them; showing the tab again resumes them', async () => {
  const b = fakeBrowser();
  await b.click();
  const base = b.log.oscillators.length;
  b.sound.scan(true);
  assert.equal(b.intervals.size, 1, 'a repeating ping');
  assert.ok(b.log.oscillators.length > base, 'the first ping right away');
  const afterFirst = b.log.oscillators.length;
  b.tick();
  assert.ok(b.log.oscillators.length > afterFirst, 'and again on the interval');
  b.sound.verdict('go');
  assert.equal(b.intervals.size, 0, 'the verdict stops the pings');

  b.sound.scan(true);
  b.sound.scan(false);
  assert.equal(b.intervals.size, 0, 'an error (scan false) stops them');

  b.sound.scan(true);
  const resumedBefore = b.log.resumed;
  b.hide(true);
  assert.equal(b.intervals.size, 0, 'a hidden tab stops them');
  assert.equal(b.ctx().state, 'suspended');
  b.hide(false);
  await flush();
  assert.equal(b.intervals.size, 1, 'back while the check still runs: pings again');
  assert.ok(b.log.resumed > resumedBefore, 'and the audio resumed');
});

test('turning sound on during a running check starts the pings', async () => {
  const b = fakeBrowser();
  b.sound.scan(true);
  assert.equal(b.intervals.size, 0);
  await b.click();
  assert.equal(b.intervals.size, 1);
});

test('started by a page click, a later button click turns it off (not on again)', async () => {
  const b = fakeBrowser({ saved: 'on' });
  await b.fire('click');
  assert.equal(b.sound.playing, true);
  b.ctx().state = 'interrupted'; // e.g. iOS took the audio away for a moment
  await b.click();
  assert.equal(b.btn.attrs['aria-pressed'], 'false');
});

test('no pings start while the tab is hidden, even if a resume resolves late', async () => {
  const b = fakeBrowser();
  await b.click();
  b.sound.scan(true);
  b.hide(true);
  b.sound.scan(true);
  assert.equal(b.intervals.size, 0);
});

test('saved "on": shown as on, audio waits for a gesture; a key press or a click on the page starts it, once', async () => {
  const b = fakeBrowser({ saved: 'on' });
  assert.equal(b.btn.attrs['aria-pressed'], 'true');
  assert.equal(b.log.contexts, 0, 'no audio before a gesture');
  await b.fire('keydown');
  assert.equal(b.sound.playing, true, 'a key press starts it');
  assert.equal(b.winListeners.size, 0, 'the one-time listeners are removed once audio runs');

  const c = fakeBrowser({ saved: 'on' });
  await c.fire('click');
  assert.equal(c.sound.playing, true, 'a click anywhere starts it');

});

test('a key press that is no user activation (e.g. Escape) is ignored and the page keeps waiting', async () => {
  const b = fakeBrowser({ saved: 'on', userActivation: { isActive: false } });
  await b.fire('keydown');
  assert.equal(b.log.contexts, 0);
  assert.ok(b.winListeners.has('keydown'));
});

test('saved "on" but the browser keeps audio suspended: listeners stay, and the button click starts it instead of turning it off', async () => {
  const b = fakeBrowser({ saved: 'on', gestureRuns: false });
  await b.fire('touchend');
  assert.equal(b.sound.playing, false, 'the browser did not let it run');
  assert.ok(b.winListeners.size > 0, 'so the page keeps waiting for a gesture that counts');
  b.setRunning(true);
  await b.click();
  assert.equal(b.sound.playing, true, 'the button click starts it');
  assert.equal(b.btn.attrs['aria-pressed'], 'true', 'and does not turn it off');
  assert.equal(b.winListeners.size, 0);
});

test('saved "on": a click on the button itself is left to the button (one click, sound on, not on-then-off)', async () => {
  for (const where of ['button', 'its ♪ or on/off part']) {
    // startsRunning: Chromium runs a context made inside the gesture at once, which is what made this bite.
    const b = fakeBrowser({ saved: 'on', startsRunning: true });
    await b.clickButtonAsPage(where === 'button' ? b.btn : b.btnChild);
    assert.equal(b.sound.playing, true, `a click on the ${where}`);
    assert.equal(b.btn.attrs['aria-pressed'], 'true');
    assert.equal(b.storage.get('payer-check-sound'), 'on');
  }
});

test('off then on again within the fade: the pending suspend is cancelled, audio keeps running', async () => {
  const b = fakeBrowser();
  await b.click();
  await b.click(); // off: a suspend is scheduled after the fade
  await b.click(); // on again before it fires
  await b.runTimeouts();
  assert.equal(b.ctx().state, 'running');
  assert.equal(b.sound.playing, true);
});

test('turning off during a check stops the pings; a resume that rejects leaves it not playing, without throwing', async () => {
  const b = fakeBrowser();
  await b.click();
  b.sound.scan(true);
  assert.equal(b.intervals.size, 1);
  await b.click();
  assert.equal(b.intervals.size, 0);
  const r = fakeBrowser({ resumeRejects: true });
  await r.click();
  assert.equal(r.sound.playing, false);
  assert.equal(await r.sound.set(true), false);
});

test('while the browser keeps audio suspended, no notes are scheduled (they would pile up into one burst later)', async () => {
  const b = fakeBrowser({ saved: 'on', gestureRuns: false });
  await b.fire('touchend');
  const n = b.log.oscillators.length;
  b.sound.scan(true);
  b.sound.verdict('go');
  assert.equal(b.log.oscillators.length, n);
});

test('older Safari: webkitAudioContext only works too', async () => {
  const b = fakeBrowser({ webkitOnly: true });
  assert.equal(b.btn.hidden, false);
  await b.click();
  assert.equal(b.sound.playing, true);
});

test('the browser never lets audio run: the second button click still turns it off, and the page stops trying', async () => {
  const b = fakeBrowser({ saved: 'on', gestureRuns: false });
  await b.click();
  assert.equal(b.sound.playing, false);
  await b.click();
  assert.equal(b.btn.attrs['aria-pressed'], 'false', 'off on the second click');
  assert.equal(b.storage.get('payer-check-sound'), 'off');
  const contexts = b.log.resumed;
  await b.fire('click');
  assert.equal(b.storage.get('payer-check-sound'), 'off', 'a later page click does not turn it back on');
  assert.equal(b.log.resumed, contexts);
  assert.equal(b.winListeners.size, 0, 'and the listeners are gone');
});

test('no Web Audio: no button; an AudioContext that throws turns the choice back off', async () => {
  const none = fakeBrowser({ audio: false });
  assert.equal(none.btn.hidden, true);
  assert.equal(none.sound.available, false);
  const broken = fakeBrowser({ ctorThrows: true });
  await broken.click();
  assert.equal(broken.sound.playing, false);
  assert.equal(broken.btn.attrs['aria-pressed'], 'false');
  assert.equal(broken.storage.get('payer-check-sound'), 'off');
});

// ---------- payer-check.js calls the sound ----------
function fakePage({ answer, status = 200, noSound = false }) {
  const calls = [];
  const el = () => ({ hidden: false, disabled: false, className: '', textContent: '', innerHTML: '', value: '', listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } });
  const els = {};
  const window = { matchMedia: () => ({ matches: true }) };
  if (!noSound) window.PayerSound = { scan: (on) => calls.push(['scan', on]), verdict: (v) => calls.push(['verdict', v]) };
  const document = { readyState: 'complete', getElementById: (id) => (els[id] ||= el()), addEventListener() {} };
  const fetch = async (_url, opts) => {
    if (!opts || opts.method !== 'POST') return { ok: true, json: async () => ({ free_left: 3, free_per_day: 3 }) };
    return { ok: status === 200, status, json: async () => answer };
  };
  const timers = [];
  vm.runInNewContext(PAGE, { window, document, fetch, console: { warn() {} }, setTimeout: (f) => { timers.push(f); return timers.length; }, clearTimeout() {} });
  return { calls, els, timers };
}

test('payer-check.js: a check pings, then plays the verdict; a failed check stops the pings; the example plays too', async () => {
  const W = '0x3A5dB87d8fCF46ccA13bd7155982A32e2e24b2b0';
  const ok = fakePage({ answer: { address: W, verdict: 'no_go', reasons: ['payer_sanctioned'], sanctions_screen: 'done', free_left: 2 } });
  ok.els.address.value = W;
  ok.els.form.listeners.submit({ preventDefault() {} });
  await flush(); await flush();
  assert.deepEqual(ok.calls, [['scan', true], ['verdict', 'no_go']]);

  const bad = fakePage({ answer: { error: 'chain_unavailable' }, status: 503 });
  bad.els.address.value = W;
  bad.els.form.listeners.submit({ preventDefault() {} });
  await flush(); await flush();
  assert.deepEqual(bad.calls, [['scan', true], ['scan', false]]);

  const demo = fakePage({ answer: {} });
  demo.els.demo.listeners.click();
  demo.timers.forEach((f) => f());
  assert.deepEqual(demo.calls, [['scan', true], ['verdict', 'caution']]);
});

test('payer-check.js says it when the sanctions list is old, and when there is no current one', async () => {
  const W = '0x3A5dB87d8fCF46ccA13bd7155982A32e2e24b2b0';
  const shown = async (more) => {
    const p = fakePage({ answer: { address: W, verdict: 'caution', reasons: [], free_left: 2, ...more } });
    p.els.address.value = W;
    p.els.form.listeners.submit({ preventDefault() {} });
    await flush(); await flush();
    return p.els.result.innerHTML;
  };
  const old = { stale: true, checked_at: '2026-12-20T08:00:00.000Z' };
  assert.match(await shown({ sanctions_screen: 'done', sanctions_list: old }), /screened \(OFAC SDN, an old list: 2026-12-20\)/);
  assert.doesNotMatch(await shown({ sanctions_screen: 'done' }), /old list/);
  const none = await shown({ reasons: ['sanctions_unavailable'], sanctions_screen: 'unavailable', sanctions_list: old });
  assert.match(none, /There is no current sanctions list here right now, so nothing was screened/);
  assert.match(none, /list unavailable/);
});

test('payer-check.js works without the sound script (it falls back to a silent stub)', async () => {
  const W = '0x3A5dB87d8fCF46ccA13bd7155982A32e2e24b2b0';
  const p = fakePage({ answer: { address: W, verdict: 'go', reasons: [], sanctions_screen: 'done', free_left: 2 }, noSound: true });
  p.els.address.value = W;
  p.els.form.listeners.submit({ preventDefault() {} });
  await flush(); await flush();
  assert.equal(p.els.result.hidden, false, 'the answer is shown');
  assert.equal(p.els.status.className, 'status', 'no error');
});
