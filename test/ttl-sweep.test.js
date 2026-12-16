'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { sweeper, track, cacheSizes } = require('../lib/ttl-sweep');

test('sweeper deletes only expired entries, at most once per interval', () => {
  let t = 1_000_000;
  const map = new Map([['old', { at: t - 11 * 60e3 }], ['fresh', { at: t - 60e3 }], ['bad', null]]);
  const sweep = sweeper(map, 10 * 60e3, { now: () => t });
  assert.equal(sweep(), 2);
  assert.deepEqual([...map.keys()], ['fresh']);
  map.set('old2', { at: t - 20 * 60e3 });
  assert.equal(sweep(), 0, 'no second sweep within the interval');
  assert.ok(map.has('old2'));
  t += 61e3;
  assert.equal(sweep(), 1);
  assert.deepEqual([...map.keys()], ['fresh']);
});

test('an entry exactly at its TTL counts as expired, as the readers treat it', () => {
  const t = 5_000_000;
  const map = new Map([['edge', { at: t - 600e3 }]]);
  sweeper(map, 600e3, { now: () => t })();
  assert.equal(map.size, 0);
});

test('cacheSizes reports the tracked maps', () => {
  const m = track('test_cache', new Map([['a', { at: 0 }]]));
  assert.equal(cacheSizes().test_cache, 1);
  m.clear();
  assert.equal(cacheSizes().test_cache, 0);
});
