// The hosting regions sellers declare (lib/hosting-region.js), as the daily scan publishes them on the trust-data
// branch (regions.json): for Fizzl Buy's region=eu. Cached for an hour; an unreadable file counts as nothing declared,
// so region=eu then finds nothing rather than something unchecked.
'use strict';

const REGIONS_URL = process.env.TRUST_REGIONS_URL || 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/trust-data/regions.json';

function createRegions({ url = REGIONS_URL, fetch: fetchImpl = globalThis.fetch, ttlMs = 60 * 60 * 1000, now = () => Date.now() } = {}) {
  let cached = null;
  let at = 0;
  let loading = null;
  async function load() {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) return cached || {};
      const j = await res.json();
      return j && typeof j.hosts === 'object' ? j.hosts : (cached || {});
    } catch {
      return cached || {};
    }
  }
  return {
    async get() {
      if (cached && now() - at < ttlMs) return cached;
      if (!loading) loading = load().then((hosts) => { cached = hosts; at = now(); loading = null; return hosts; });
      return loading;
    },
  };
}

module.exports = { createRegions, REGIONS_URL };
