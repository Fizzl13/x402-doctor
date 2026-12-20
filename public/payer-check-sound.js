// Sound for the payer check (public/payer-check.html). Off until the visitor turns it on with the Sound button:
// browsers only allow audio after a click, and nobody should be startled. Everything is synthesised with the Web Audio
// API, so there are no sound files. Idle: a low, slow pad. A check: a soft sonar ping while the USDC is followed back.
// The answer: go = a rising chord, caution = two hesitant notes, no go = a low pulse with the red flash.
// The choice is remembered in localStorage; audio pauses while the tab is hidden.
(function () {
  'use strict';

  const AC = window.AudioContext || window.webkitAudioContext;
  const KEY = 'payer-check-sound';
  const store = {
    get() { try { return window.localStorage.getItem(KEY) === 'on'; } catch { return false; } },
    set(on) { try { window.localStorage.setItem(KEY, on ? 'on' : 'off'); } catch { /* private mode: fine */ } },
  };

  let ctx = null;
  let master = null;
  let pad = null;
  let pingTimer = null;
  let enabled = false;
  let wanted = store.get(); // the visitor's choice; audio itself starts only after a gesture

  function build() {
    if (ctx || !AC) return ctx;
    ctx = new AC();
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18;
    comp.ratio.value = 4;
    master = ctx.createGain();
    master.gain.value = 0;
    master.connect(comp).connect(ctx.destination);
    return ctx;
  }

  // The idle pad: two detuned triangles (A2, E3) through a low-pass whose cutoff breathes slowly.
  function startPad() {
    if (pad || !ctx) return;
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
    lfo.connect(lfoGain).connect(lp.frequency);
    const oscs = [110, 110.6, 164.8].map((f) => {
      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.value = f;
      o.connect(lp);
      return o;
    });
    lp.connect(out).connect(master);
    const t = ctx.currentTime;
    lfo.start(t);
    oscs.forEach((o) => o.start(t));
    pad = { out, stop() { const now = ctx.currentTime; out.gain.setTargetAtTime(0, now, 0.4); [lfo, ...oscs].forEach((o) => o.stop(now + 2)); } };
  }

  // One soft note with an attack/decay envelope.
  function note(freq, { at = 0, dur = 0.5, type = 'sine', gain = 0.18, cutoff = 4000 } = {}) {
    if (!ctx || !enabled) return;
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
    o.connect(lp).connect(g).connect(master);
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  function stopPings() {
    clearInterval(pingTimer);
    pingTimer = null;
  }

  const api = {
    available: !!AC,
    get on() { return wanted; },
    get playing() { return enabled; },
    // Turn sound on or off (call from a click: that is the gesture browsers require).
    set(on) {
      wanted = !!on;
      store.set(wanted);
      if (!wanted) {
        enabled = false;
        stopPings();
        if (ctx && master) master.gain.setTargetAtTime(0, ctx.currentTime, 0.15);
        return;
      }
      if (!build()) return;
      enabled = true;
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      master.gain.setTargetAtTime(0.6, ctx.currentTime, 0.3);
      startPad();
    },
    // A check is running: a sonar ping every 0.7 s until the answer (or an error) arrives.
    scan(on) {
      stopPings();
      if (!on || !enabled) return;
      const ping = () => { note(880, { dur: 0.35, gain: 0.07 }); note(1320, { at: 0.06, dur: 0.25, gain: 0.03 }); };
      ping();
      pingTimer = setInterval(ping, 700);
    },
    // The answer, in the colours of the swarm.
    verdict(v) {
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

  // Pause while the tab is hidden, resume when it comes back.
  document.addEventListener('visibilitychange', () => {
    if (!ctx) return;
    if (document.hidden) { stopPings(); ctx.suspend().catch(() => {}); } else if (enabled) ctx.resume().catch(() => {});
  });

  // The button. A visitor who turned sound on last time gets it back on their first click or key press on the page.
  function wire() {
    const btn = document.getElementById('sound');
    if (!btn) return;
    if (!AC) { btn.hidden = true; return; }
    const show = () => {
      btn.setAttribute('aria-pressed', wanted ? 'true' : 'false');
      btn.textContent = wanted ? '♪ Sound on' : '♪ Sound off';
    };
    btn.hidden = false;
    show();
    // Saved as on but not yet playing (no gesture yet): the first click starts it rather than turning it off.
    btn.addEventListener('click', () => { api.set(wanted && !enabled ? true : !wanted); show(); });
    if (wanted) {
      const resume = (e) => {
        if (e && e.target === btn) return; // the button handles its own click
        window.removeEventListener('pointerdown', resume, true);
        window.removeEventListener('keydown', resume, true);
        if (wanted && !enabled) api.set(true);
      };
      window.addEventListener('pointerdown', resume, true);
      window.addEventListener('keydown', resume, true);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();
})();
