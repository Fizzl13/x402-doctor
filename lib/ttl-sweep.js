'use strict';

// Short-lived caches here keep { at, ... } per key and are read only within their TTL, but they used to drop old
// entries only once full (2,000-5,000 keys), so expired answers sat in memory for hours: the Doctor's rss climbed
// ~5 MB an hour between deploys (Render metrics, 9-10 Dec 2026: 340 -> 420 MB in 16 h). sweeper(map, ttlMs) returns
// a function to call before each insert; at most once a minute it deletes the entries older than the TTL.
function sweeper(map, ttlMs, { everyMs = 60 * 1000, now = () => Date.now() } = {}) {
  let last = 0;
  return function sweep() {
    const t = now();
    if (t - last < everyMs) return 0;
    last = t;
    let removed = 0;
    for (const [key, entry] of map) {
      if (!entry || !(t - entry.at < ttlMs)) { map.delete(key); removed++; }
    }
    return removed;
  };
}

// Entry counts of the registered caches, for /api/health.
const registry = new Map();
function track(name, map) { registry.set(name, map); return map; }
function cacheSizes() { return Object.fromEntries([...registry].map(([name, map]) => [name, map.size])); }

module.exports = { sweeper, track, cacheSizes };
