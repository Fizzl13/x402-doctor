// Sound for the payer check (public/payer-check.html). Off until the visitor turns it on with the Sound button:
// browsers only allow audio after a click, and nobody should be startled. Everything is synthesised with the Web Audio
// API, so there are no sound files. Idle: a low, slow pad. A check: a soft sonar ping while the USDC is followed back.
// The answer: go = a rising chord, caution = two hesitant notes, no go = a low pulse with the red flash.
// The choice is remembered in localStorage. Audio is suspended while the tab is hidden and once sound is turned off.
// (On an iPhone with the ring switch on silent, Web Audio stays silent: that is the phone's choice.)
(function () {
  'use strict';

  const AC = window.AudioContext || window.webkitAudioContext;
  const KEY = 'payer-check-sound';
  const store = {
    get() { try { return window.localStorage.getItem(KEY) === 'on'; } catch (e) { return false; } },
    set(on) { try { window.localStorage.setItem(KEY, on ? 'on' : 'off'); } catch (e) { /* private mode: fine */ } },
  };

  let ctx = null;
  let master = null;
  let padStarted = false;
  let pingTimer = null;
  let scanning = false; // a check is running (known even while sound is off, so turning it on mid-check pings)
  let enabled = false; // sound turned on and the audio graph built
  let wanted = store.get(); // the visitor's choice; audio itself starts only after a gesture
  let suspendTimer = null;

  // connect() without chaining: old WebKit returns undefined from it. resume()/suspend() may not return a promise there.
  const later = (fn) => { try { return Promise.resolve(fn && fn.call(ctx)); } catch (e) { return Promise.reject(e); } };
  const wire = (...nodes) => { for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]); };

  function build() {
    if (ctx) return true;
    if (!AC) return false;
    try {
      ctx = new AC();
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -18;
      comp.ratio.value = 4;
      master = ctx.createGain();
      master.gain.value = 0;
      wire(master, comp, ctx.destination);
      return true;
    } catch (err) {
      ctx = null;
      return false;
    }
  }

  // The idle pad: two detuned triangles (A2) and E3 through a low-pass whose cutoff breathes slowly. Built once.
  function startPad() {
    if (padStarted || !ctx) return;
    padStarted = true;
    const out = ctx.createGain();
    out.gain.value = 0.05;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 420;
    lp.Q.value = 0.7;
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    lfo.frequency.value = 0.07;
    lfoGain.gain.value = 180;
    wire(lfo, lfoGain, lp.frequency);
    const oscs = [110, 110.6, 164.8].map((f) => {
      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.value = f;
      o.connect(lp);
      return o;
    });
    wire(lp, out, master);
    const t = ctx.currentTime;
    lfo.start(t);
    oscs.forEach((o) => o.start(t));
  }

  // One soft note with an attack/decay envelope.
  function note(freq, { at = 0, dur = 0.5, type = 'sine', gain = 0.18, cutoff = 4000 } = {}) {
    // Only while audio really runs: a suspended context has a frozen clock, and notes would pile up into one burst.
    if (!ctx || !enabled || ctx.state !== 'running') return;
    const t = ctx.currentTime + at;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    const lp = ctx.createBiquadFilter();
    o.type = type;
    o.frequency.value = freq;
    lp.type = 'lowpass';
    lp.frequency.value = cutoff;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    wire(o, lp, g, master);
    o.onended = () => { o.disconnect(); lp.disconnect(); g.disconnect(); };
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  function stopPings() {
    if (pingTimer != null) clearInterval(pingTimer);
    pingTimer = null;
  }
  function startPings() {
    stopPings();
    if (!enabled || !scanning || document.hidden) return;
    const ping = () => { note(880, { dur: 0.35, gain: 0.07 }); note(1320, { at: 0.06, dur: 0.25, gain: 0.03 }); };
    ping();
    pingTimer = setInterval(ping, 700);
  }

  const api = {
    available: !!AC,
    get on() { return wanted; },
    // Really audible: turned on and the browser let the audio run.
    get playing() { return enabled && !!ctx && ctx.state === 'running'; },
    // Turn sound on or off (call from a click or key press: that is the gesture browsers require).
    set(on) {
      wanted = !!on;
      store.set(wanted);
      clearTimeout(suspendTimer);
      if (!wanted) {
        enabled = false;
        stopPings();
        if (ctx && master) {
          master.gain.setTargetAtTime(0, ctx.currentTime, 0.15);
          // After the fade, stop the audio graph altogether: no CPU or battery for silence.
          suspendTimer = setTimeout(() => { if (!enabled && ctx) later(ctx.suspend).catch(() => {}); }, 600);
        }
        return Promise.resolve(false);
      }
      if (!build()) {
        wanted = false;
        store.set(false);
        return Promise.resolve(false);
      }
      enabled = true;
      master.gain.setTargetAtTime(0.6, ctx.currentTime, 0.3);
      startPad();
      // Always resume: a suspend() from the off-fade may still be pending even while the state reads 'running'.
      return later(ctx.resume).then(() => { startPings(); return api.playing; }, () => false);
    },
    // A check is running: a sonar ping every 0.7 s until the answer (or an error) arrives.
    scan(on) {
      scanning = !!on;
      if (scanning) startPings(); else stopPings();
    },
    // The answer, in the colours of the swarm.
    verdict(v) {
      scanning = false;
      stopPings();
      if (!enabled) return;
      if (v === 'go') {
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => note(f, { at: i * 0.09, dur: 1.2, type: 'triangle', gain: 0.12 }));
      } else if (v === 'caution') {
        note(440, { dur: 0.45, type: 'square', gain: 0.07, cutoff: 1400 });
        note(415.3, { at: 0.38, dur: 0.7, type: 'square', gain: 0.07, cutoff: 1400 });
      } else if (v === 'no_go') {
        [0, 0.42, 0.84].forEach((at) => { note(70, { at, dur: 0.38, gain: 0.32 }); note(140, { at, dur: 0.3, gain: 0.08, cutoff: 600 }); });
      }
    },
  };
  window.PayerSound = api;

  // Suspend while the tab is hidden; on return, resume (and pick the pings up again if a check is still running).
  document.addEventListener('visibilitychange', () => {
    if (!ctx) return;
    if (document.hidden) {
      stopPings();
      later(ctx.suspend).catch(() => {});
    } else if (enabled) {
      later(ctx.resume).then(startPings, () => {});
    }
  });

  // The button: a fixed label, the state in aria-pressed (and the look). A visitor who turned sound on last time gets it
  // back on their first click, tap or key press on the page; the listeners stay until the audio really runs.
  function wireButton() {
    const btn = document.getElementById('sound');
    if (!btn) return;
    if (!AC) { btn.hidden = true; return; }
    const show = () => btn.setAttribute('aria-pressed', wanted ? 'true' : 'false');
    btn.hidden = false;
    show();
    let tried = false; // set once the button had its one 'start' chance, or audio has run
    btn.addEventListener('click', () => {
      // Saved as on but not audible yet (no gesture so far): the first click starts it rather than turning it off.
      // If the browser still keeps audio off after that, the next click turns it off as usual.
      const start = wanted && !api.playing && !tried;
      tried = true;
      const p = api.set(start ? true : !wanted);
      show();
      p.then((playing) => { if (playing) dropResume(); show(); });
    });
    const EVENTS = ['click', 'keydown', 'touchend'];
    const resume = (e) => {
      if (e && e.target && typeof btn.contains === 'function' && btn.contains(e.target)) return; // the button (or its ♪ / on-off parts) handles its own click
      if (!wanted) { dropResume(); return; }
      if (e && e.type === 'keydown' && window.navigator.userActivation && !window.navigator.userActivation.isActive) return;
      api.set(true).then((playing) => { if (playing) { tried = true; dropResume(); } });
    };
    const dropResume = () => EVENTS.forEach((t) => window.removeEventListener(t, resume, true));
    if (wanted) EVENTS.forEach((t) => window.addEventListener(t, resume, true));
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireButton); else wireButton();
})();
