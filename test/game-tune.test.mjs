import test from 'node:test';
import assert from 'node:assert/strict';
import { Tune } from '../public/game/tune.js';

// what a device draws at a given sharpness; returns the sharpness after n moments and how often it changed
const play = (device, n, t = new Tune()) => { let k = t.k, changes = 0; for (let i = 0; i < n; i++) { const v = t.see(device(k)); if (v) { k = v; changes++; } } return { k, changes, t }; };

test('a phone that draws at most 30 frames keeps its sharp picture', () => {
  const { k, changes } = play(() => 30, 400);
  assert.equal(k, 1);
  assert.equal(changes, 2); // one trial down, and back
});

test('a device that gets faster by it is drawn less sharp, but never below 0.6', () => {
  const slow = play((k) => 18 / (k * k), 400); // 18 frames at full sharpness, more when smaller
  assert.ok(slow.k < 1 && slow.k >= .6, String(slow.k));
  assert.ok(18 / (slow.k * slow.k) >= 38 || slow.k < .62);
  const hopeless = play((k) => 5 / (k * k), 400);
  assert.ok(hopeless.k >= .6);
});

test('a fast device is left alone, and one slow moment is no reason', () => {
  assert.equal(play(() => 60, 200).changes, 0);
  let i = 0;
  assert.equal(play(() => (i++ % 4 === 3 ? 60 : 20), 200).changes, 0);
});

test('another quality starts the trial again', () => {
  const { t } = play(() => 30, 50);
  assert.equal(t.done, true);
  t.reset();
  assert.equal(t.done, false);
  assert.equal(t.k, 1);
});
