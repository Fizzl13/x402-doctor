// In-memory index of the CDP Bazaar (Coinbase's x402 discovery catalog), used
// as a seller reputation signal by the pre-payment check, and by the diagnosis
// to see under which origin a route is listed (listings). Loaded lazily on
// first use and refreshed at most every 6 hours; a lookup never waits for a
// refresh longer than the caller allows, and "unknown" is a valid answer.

const { siteOf } = require('./site');

const DISCOVERY_URL = 'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources';
const PAGE_SIZE = 500;
const MAX_PAGES = 160; // up to 80,000 routes (the Bazaar listed about 42,600 in Oct 2026)
const TTL_MS = 6 * 60 * 60 * 1000;
// A route counts as still paid while its last settled payment (quality.lastCalledAt) is at most this old.
const ACTIVE_MS = 3 * 24 * 60 * 60 * 1000;
// The largest routes by 30-day calls, kept for the weekly market digest (lib/market-digest.js).
const TOP_ROUTES = 30;

// Listings are keyed by origin + path (no query), so /signal/BTC-USDT and
// /signal/ETH-USDT both count for the origin, and a query never matters.
const keyOf = (url) => {
  const u = new URL(url);
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
};

// "/signal/:pair" and "/signal/{pair}" match any one segment ("/signal/BTC-USDT").
const segments = (path) => path.replace(/\/+$/, '').split('/');
const isParam = (segment) => /^:\w+$|^\{[^}]*\}$/.test(segment);
function pathMatches(listed, actual) {
  const a = segments(listed);
  const b = segments(actual);
  return a.length === b.length && a.every((seg, i) => seg === b[i] || isParam(seg) || isParam(b[i]));
}

function createBazaarIndex({ url = process.env.CDP_DISCOVERY_URL || DISCOVERY_URL, fetchImpl = fetch } = {}) {
  let state = { at: 0, resources: null, origins: null, sites: null, byPayTo: null, calls30: null, active30: null, payers30: null, top: null };
  let loading = null;

  async function load() {
    // Memory (Doctor runs in 512 MB): each origin is kept once (one string for its thousands of routes), and a route is
    // its path in a Set under that origin, shared with its byPayTo entry. A Set of "origin+path" keys plus separate
    // origin and path strings per entry took ~55 MB for 80,000 routes (heap snapshot, 4 Dec 2026).
    const resources = new Map(); // origin -> Set of paths (no trailing slash, no query)
    const origins = new Set();
    const interned = new Map();
    const intern = (s) => { const hit = interned.get(s); if (hit !== undefined) return hit; interned.set(s, s); return s; };
    const sites = new Map(); // seller site (siteOf) -> listed routes
    const byPayTo = new Map(); // payTo (lowercase) -> [{ origin, path, last }]
    const calls30 = new Map(); // seller site -> settled calls the Bazaar counted over 30 days (quality.l30DaysTotalCalls)
    const active30 = new Map(); // seller site -> the same, for its routes with a settled payment in the last 3 days
    const payers30 = new Map(); // seller site -> unique payers per route over 30 days (quality.l30DaysUniquePayers), summed
    const routes = []; // every route with calls, trimmed to the largest TOP_ROUTES after the load
    const now = Date.now();
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await fetchImpl(`${url}?type=http&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`CDP discovery HTTP ${res.status}`);
      const items = (await res.json()).items || [];
      for (const item of items) {
        try {
          const u = new URL(item.resource);
          const origin = intern(u.origin);
          const path = u.pathname.replace(/\/+$/, '');
          let paths = resources.get(origin);
          if (!paths) resources.set(origin, (paths = new Set()));
          paths.add(path);
          origins.add(origin);
          const site = siteOf(u.hostname.toLowerCase());
          sites.set(site, (sites.get(site) || 0) + 1);
          // The last settled payment the Bazaar counted (quality.lastCalledAt): it drops a route after 30 days without one.
          const last = Date.parse(item.quality?.lastCalledAt || '') || null;
          const calls = Number(item.quality?.l30DaysTotalCalls);
          if (calls > 0) {
            calls30.set(site, (calls30.get(site) || 0) + calls);
            if (last && now - last <= ACTIVE_MS) active30.set(site, (active30.get(site) || 0) + calls);
            const payers = Number(item.quality?.l30DaysUniquePayers);
            if (payers > 0) payers30.set(site, (payers30.get(site) || 0) + payers);
            routes.push({ route: origin + path, site, calls, payers: payers > 0 ? payers : null, last: last ? new Date(last).toISOString() : null });
            if (routes.length > 1000) routes.splice(0, routes.length, ...routes.sort((x, y) => y.calls - x.calls).slice(0, TOP_ROUTES)); // bounded memory
          }
          for (const payTo of new Set((item.accepts || []).map((a) => String(a?.payTo || '').toLowerCase()).filter(Boolean))) {
            if (!byPayTo.has(payTo)) byPayTo.set(payTo, []);
            byPayTo.get(payTo).push({ origin, path, last });
          }
        } catch {
          // skip malformed entries
        }
      }
      if (items.length < PAGE_SIZE) break;
    }
    const top = routes.sort((a, b) => b.calls - a.calls).slice(0, TOP_ROUTES);
    state = { at: Date.now(), resources, origins, sites, byPayTo, calls30, active30, payers30, top };
  }

  function refresh() {
    if (!loading) {
      loading = load()
        .catch((err) => console.error('[bazaar-index] refresh failed:', err.message))
        .finally(() => {
          loading = null;
        });
    }
    return loading;
  }

  // { resource: bool, origin: bool } or null when the index is not available
  // within waitMs.
  async function lookup(targetUrl, { waitMs = 0 } = {}) {
    if (!state.resources || Date.now() - state.at > TTL_MS) {
      const pending = refresh();
      if (!state.resources && waitMs > 0) await Promise.race([pending, new Promise((r) => setTimeout(r, waitMs))]);
    }
    if (!state.resources) return null;
    const u = new URL(targetUrl);
    return { resource: state.resources.get(u.origin)?.has(u.pathname.replace(/\/+$/, '')) === true, origin: state.origins.has(u.origin) };
  }

  // Whether the Bazaar lists any route of a seller's site: { site, listed, routes, at }, or null when the index is not
  // available within waitMs. The site is siteOf the host (subdomains count as the site; on shared hosting the full host
  // name is the site), so api.seller.ai and seller.ai are one seller, and foo.vercel.app is not bar.vercel.app.
  async function siteListing(host, { waitMs = 0 } = {}) {
    if (!state.sites || Date.now() - state.at > TTL_MS) {
      const pending = refresh();
      if (!state.sites && waitMs > 0) await Promise.race([pending, new Promise((r) => setTimeout(r, waitMs))]);
    }
    if (!state.sites) return null;
    const site = siteOf(String(host || '').toLowerCase().replace(/^www\./, ''));
    const routes = state.sites.get(site) || 0;
    return { site, listed: routes > 0, routes, at: state.at };
  }

  // Where the Bazaar lists this route, among the listings paid to the same
  // wallet: { here, elsewhere: [origin] } (plus last_settled, the latest settled
  // payment it counted under this origin, when known), or null when the index is
  // not available within waitMs. After a domain move the route is often listed
  // only under the old host, because the Bazaar keeps the URL the payer used.
  async function listings(targetUrl, payTos, { waitMs = 0 } = {}) {
    if (!state.byPayTo || Date.now() - state.at > TTL_MS) {
      const pending = refresh();
      if (!state.byPayTo && waitMs > 0) await Promise.race([pending, new Promise((r) => setTimeout(r, waitMs))]);
    }
    if (!state.byPayTo) return null;
    const target = new URL(targetUrl);
    let here = false;
    let last = null;
    const elsewhere = new Set();
    for (const payTo of new Set((payTos || []).map((p) => String(p).toLowerCase()))) {
      for (const entry of state.byPayTo.get(payTo) || []) {
        if (!pathMatches(entry.path, target.pathname)) continue;
        if (entry.origin === target.origin) {
          here = true;
          if (entry.last && (!last || entry.last > last)) last = entry.last;
        } else elsewhere.add(entry.origin);
      }
    }
    return { here, elsewhere: [...elsewhere].sort(), ...(last ? { last_settled: new Date(last).toISOString() } : {}) };
  }

  // Settled calls per seller site over the last 30 days, as the Bazaar counts them (Map), plus when it was read;
  // null while the index loads (a refresh starts when it is missing or stale). active: the same calls, counted only
  // for routes still paid (a settled payment in the last 3 days), so a campaign that ended shows as such; payers:
  // the routes' unique payers summed (a wallet that paid two routes counts twice); top: the largest routes by calls
  // ({ route, site, calls, payers, last }), for the weekly market digest.
  function siteCalls() {
    if (!state.calls30 || Date.now() - state.at > TTL_MS) refresh();
    return state.calls30 ? { at: state.at, calls: state.calls30, active: state.active30, payers: state.payers30, top: state.top } : null;
  }

  let routeCount = null; // per load
  const size = () => {
    if (!state.resources) return 0;
    if (routeCount?.of !== state.resources) routeCount = { of: state.resources, n: [...state.resources.values()].reduce((n, set) => n + set.size, 0) };
    return routeCount.n;
  };
  return { lookup, listings, siteListing, refresh, siteCalls, size };
}

module.exports = { createBazaarIndex, keyOf, pathMatches };
