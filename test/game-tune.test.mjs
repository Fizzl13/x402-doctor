import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Tune } from '../public/game/tune.js';

// what a device draws at a given sharpness; returns the sharpness after n moments and how often it changed
const play = (device, n = 400, t = new Tune()) => { let k = t.k, changes = 0; for (let i = 0; i < n; i++) { const v = t.see(device(k)); if (v) { k = v; changes++; } } return { k, changes, t, fps: device(k) }; };
// a graphics chip that needs `ms` at full sharpness, on a screen that takes a frame 60 times a second or a part of that
const screen = (ms) => (k) => 60 / Math.ceil((ms * k * k) / (1000 / 60) - 1e-9);

test('a phone that draws at most 30 frames keeps its sharp picture', () => {
  const { k, changes, t } = play(() => 30);
  assert.equal(k, 1);
  assert.equal(t.done, true);
  assert.ok(changes <= 5, `${changes} changes`); // one trial down to 0.6, and back
});

test('a slow start does not fool the trial', () => {
  for (const start of [[1], [1.5, 20], [10, 25]]) { let i = 0; assert.equal(play(() => start[i++] ?? 30).k, 1, String(start)); }
});

test('a device that gets faster by it is drawn less sharp, but never below 0.6', () => {
  const slow = play((k) => 18 / (k * k)); // 18 frames at full sharpness, more when smaller
  assert.ok(slow.k < 1 && slow.k >= 0.6, String(slow.k));
  assert.ok(slow.fps >= 38 || slow.k === 0.6);
  const hopeless = play((k) => 3 / (k * k)); // 3 frames a second: every bit helps
  assert.ok(hopeless.k >= 0.6 && hopeless.k < 0.62, String(hopeless.k));
});

test('a screen that only takes 60, 30 or 20 frames: several small steps count as one trial', () => {
  for (const ms of [24, 28, 33, 36, 42]) assert.equal(play(screen(ms)).fps, 60, `${ms} ms`);
  for (const ms of [48, 65]) assert.equal(play(screen(ms)).fps, 30, `${ms} ms`);
});

test('the game counts real time, so a very slow device is not measured as 10 frames', () => {
  const js = readFileSync(new URL('../public/game/game.js', import.meta.url), 'utf8');
  assert.match(js, /fps\.t \+= real/);
  assert.match(js, /dt = Math\.min\(\.1, real\)/);
});

test('no comment to the end of a line stands before code that belongs to that line', () => {
  for (const f of ['game', 'world', 'tune']) {
    const js = readFileSync(new URL(`../public/game/${f}.js`, import.meta.url), 'utf8');
    for (const line of js.split('\n')) assert.doesNotMatch(line, /[;{})] \/\/ .*(?:\b(?:const|let|return) \w+ ?=|\bthis\.\w+ ?[=(].*;)/, `${f}: ${line.slice(0, 120)}`);
  }
});

test('a fast device is left alone, and one slow moment is no reason', () => {
  assert.equal(play(() => 60, 200).changes, 0);
  let i = 0;
  assert.equal(play(() => (i++ % 4 === 3 ? 60 : 20), 200).changes, 0);
});

test('another quality starts the trial again', () => {
  const { t } = play(() => 30);
  assert.equal(t.done, true);
  t.reset();
  assert.equal(t.done, false);
  assert.equal(t.k, 1);
});
