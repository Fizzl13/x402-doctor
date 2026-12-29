// The Trust Index for the Doctor, read from the small files the daily scan precomputes (lib/trust-views.js) instead
// of loading the whole index: one key bucket per lookup (at most 32 kept, each checked again after 30 minutes), the
// summary, atlas, path templates and seller totals as they were built, a network view or a few pages of the price
// check's word index only when asked for. Same API and answers as lib/trust-index.js, a fraction of the memory. Until
// the scan has published the views (views/meta.json 404), it uses the full index, as before.

'use strict';

const zlib = require('node:zlib');
const { createTrustIndex, lookupIn, submittedLookup, submittedKeysOf, wordsOf, TTL_MS } = require('./trust-index');
const { bucketOf, fileOfNetwork } = require('./trust-views');
const { keyOf } = require('./bazaar-index');
const { siteOf } = require('./site');

const BASE = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/trust-data/';
const MAX_BUCKETS = 32;
// A network view larger than this (Base: ~22 MB on 25 Oct 2026, in parts) is not kept after answering.
const KEEP_NETWORK_CHARS = 2_000_000;
const MAX_SIMILAR_FILES = 64;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAP_RETRY_MS = 20_000;

function createTrustReader({ base = process.env.TRUST_DATA_URL || BASE, fetchImpl = fetch, createFull = () => createTrustIndex({ fetchImpl }), maxBuckets = MAX_BUCKETS } = {}) {
  let state = { at: 0, meta: null };
  let loading = null;
  let metaEtag = null;
  let full = null; // the full index, only while the views are not published
  let scan = null; // what belongs to one scan: { atlasGz, townGz, templates, sellers, submitted }
  let townFailed = false; // the map of the city could not be fetched (not: isn't there): asked again at the next refresh
  const buckets = new Map(); // bucket -> { at, etag, resources }, least recently used first
  const fetching = new Map(); // bucket -> pending fetch
  const networks = new Map(); // key -> view (small ones)
  const similarCache = new Map(); // path -> parsed file (word buckets, entry pages, meta)

  const get = (path, headers = {}) => fetchImpl(base + path, { headers, signal: AbortSignal.timeout(30000) });
  const getJson = async (path) => {
    const res = await get(path);
    if (!res.ok) throw new Error(`${path} HTTP ${res.status}`);
    return res.json();
  };
  const stale = () => Date.now() - state.at > TTL_MS;

  const townText = async () => {
    try {
      const res = await get('views/town.json');
      const text = res.ok ? await res.text() : null;
      townFailed = !res.ok && res.status !== 404;
      return text;
    } catch { townFailed = true; return null; }
  };
  let mapAt = 0;
  const mapAgain = async () => {
    if (!scan || !townFailed) return;
    mapAt = Date.now();
    const text = await townText();
    if (text) scan.townGz = zlib.gzipSync(text);
  };

  function refresh() {
    if (!loading) {
      loading = (async () => {
        // Without the scan's files (a failed download) the meta is asked again in full, so they are too.
        const res = await get('views/meta.json', metaEtag && state.meta && scan ? { 'if-none-match': metaEtag } : {});
        if (res.status === 304) { await mapAgain(); state.at = Date.now(); return; }
        if (res.status === 404) {
          if (!full) full = createFull();
          state = { at: Date.now(), meta: null };
          await full.refresh();
          return;
        }
        if (!res.ok) throw new Error(`trust views HTTP ${res.status}`);
        const meta = await res.json();
        metaEtag = res.headers?.get?.('etag') || null;
        if (meta.updated !== state.meta?.updated || !scan) {
          // A new scan: everything cached belongs to the old one.
          buckets.clear();
          networks.clear();
          similarCache.clear();
          sellerFiles.clear();
          const [atlasText, mapText, templates, sellers, submitted] = await Promise.all([
            get('views/atlas.json').then((a) => (a.ok ? a.text() : null)).catch(() => null),
            townText(),
            getJson('views/templates.json').then((t) => new Map(Object.entries(t))).catch(() => null),
            getJson('views/sellers.json').catch(() => null),
            getJson('submitted.json').then((j) => (j && j.resources ? j : null)).catch(() => null),
          ]);
          // The atlas is kept gzipped (5.3 MB of JSON on 9 Nov 2026, growing ~0.9 MB a week; ~0.4 MB gzipped): it is
          // only parsed when the server rebuilds its own gzipped atlas, once per scan or Bazaar read.
          scan = atlasText && templates && sellers ? { atlasGz: zlib.gzipSync(atlasText), townGz: mapText ? zlib.gzipSync(mapText) : null, templates, sellers, submitted } : null;
          if (!scan) metaEtag = null;
        } else await mapAgain();
        full = null;
        state = { at: Date.now(), meta };
      })()
        .catch((err) => console.error('[trust-reader] refresh failed:', err.message))
        .finally(() => {
          loading = null;
        });
    }
    return loading;
  }

  // Loaded (views or the full index) and fresh, waiting up to waitMs for a first load.
  async function ready(waitMs) {
    if ((!state.meta && !full) || stale()) {
      const pending = refresh();
      if (!state.meta && !full && waitMs > 0) await Promise.race([pending, sleep(waitMs)]);
    }
    return Boolean(full || (state.meta && scan));
  }

  function bucketFor(key) {
    const b = bucketOf(key);
    const have = buckets.get(b);
    if (have && Date.now() - have.at < TTL_MS) {
      buckets.delete(b);
      buckets.set(b, have);
      return Promise.resolve(have);
    }
    if (!fetching.has(b)) {
      fetching.set(b, (async () => {
        const res = await get(`keys/${b}.json`, have?.etag ? { 'if-none-match': have.etag } : {});
        let entry;
        if (res.status === 304 && have) entry = { ...have, at: Date.now() };
        else if (res.ok) entry = { at: Date.now(), etag: res.headers?.get?.('etag') || null, resources: (await res.json()).resources || {} };
        else throw new Error(`trust bucket ${b} HTTP ${res.status}`);
        buckets.delete(b);
        buckets.set(b, entry);
        while (buckets.size > maxBuckets) buckets.delete(buckets.keys().next().value);
        return entry;
      })().finally(() => fetching.delete(b)));
    }
    return fetching.get(b);
  }
  // A bucket within a time limit; null when it doesn't come (the record is then unknown, as while an index loads).
  const bucketWithin = (key, ms) => Promise.race([bucketFor(key).catch(() => null), sleep(ms).then(() => null)]);

  async function lookup(targetUrl, { waitMs = 0 } = {}) {
    const ok = await ready(waitMs);
    if (full) return full.lookup(targetUrl, { waitMs });
    if (!ok) return null;
    let key;
    try { key = keyOf(targetUrl); } catch { return null; }
    const b = await bucketWithin(key, Math.max(waitMs, 5000));
    // The bucket holds the exact key if it is listed; a path template comes from templates.json.
    const index = { resources: b ? b.resources : {}, days: state.meta.days, updated: state.meta.updated };
    return lookupIn(index, scan.templates, targetUrl) ?? submittedLookup(scan.submitted, targetUrl);
  }

  async function seller(targetUrl, { waitMs = 0 } = {}) {
    const ok = await ready(waitMs);
    if (full) return full.seller(targetUrl, { waitMs });
    if (!ok) return null;
    const origin = new URL(targetUrl).origin;
    return scan.sellers[origin] ?? { origin, resources: 0 };
  }

  // One seller's endpoints (the atlas card), from views/seller-endpoints/<bucket>.json; a few buckets are kept per
  // scan. { unavailable: true } when the scan has not published those files yet.
  const sellerFiles = new Map();
  async function sellerEndpoints(site, { waitMs = 0 } = {}) {
    const ok = await ready(waitMs);
    if (full) return full.sellerEndpoints(site);
    if (!ok) return null;
    const want = String(site || '').toLowerCase();
    const path = `views/seller-endpoints/${bucketOf(want)}.json`;
    if (!sellerFiles.has(path)) {
      sellerFiles.set(path, get(path).then(async (res) => (res.ok ? res.json() : res.status === 404 ? { unavailable: true } : Promise.reject(new Error(`${path} HTTP ${res.status}`)))));
      while (sellerFiles.size > 16) sellerFiles.delete(sellerFiles.keys().next().value);
    }
    let file;
    try { file = await sellerFiles.get(path); } catch (err) { sellerFiles.delete(path); throw err; }
    if (file.unavailable) return { unavailable: true };
    return file[want] || { site: want, updated: state.meta.updated, total: 0, endpoints: [], truncated: false };
  }

  function summary() {
    if (full) return full.summary();
    if (stale()) refresh();
    return state.meta && scan ? state.meta.summary : null;
  }

  const updated = () => (full ? full.updated() : state.meta?.updated ?? null);

  // Built fresh per call, like the full index's atlas(): the server adds its own fields to it.
  function atlas() {
    if (full) return full.atlas();
    if (stale()) refresh();
    return scan ? JSON.parse(zlib.gunzipSync(scan.atlasGz).toString('utf8')) : null;
  }

  // Trust City (lib/trust-town.js), gzipped as it is sent: { key, gz }, or null before the first scan that wrote it.
  const townPending = () => !full && (!state.meta || townFailed); // still to come, or a download that failed
  function town() {
    if (townFailed && !loading && Date.now() - mapAt > MAP_RETRY_MS) mapAgain().catch(() => {}); // not at the next refresh, half an hour later
    if (!full && stale()) refresh();
    return !full && scan?.townGz ? { key: state.meta.updated, gz: scan.townGz } : null;
  }

  function emptyNetwork(network) {
    return { network, updated: state.meta.updated, days: state.meta.days, endpoints: 0, payable_now: 0, own_client_now: 0, services: 0, categories: [], sellers: [], resources: [] };
  }

  // A network view's parts after its head (lib/trust-views.js), 0 when it is one file.
  const partsOfNetwork = (network) => state.meta?.network_parts?.[network] || 0;
  const networkFile = (network, i = null) => `views/networks/${fileOfNetwork(network)}${i === null ? '' : `.part${i}`}.json`;

  async function byNetwork(network, { waitMs = 0 } = {}) {
    const ok = await ready(waitMs);
    if (full) return full.byNetwork(network, { waitMs });
    if (!ok) return null;
    if (!(state.meta.networks || []).includes(network)) return emptyNetwork(network);
    if (networks.has(network)) return networks.get(network);
    const res = await get(networkFile(network));
    if (!res.ok) return null;
    const text = await res.text();
    const view = JSON.parse(text);
    const parts = partsOfNetwork(network);
    if (parts) {
      view.resources = [];
      for (let i = 0; i < parts; i++) {
        const part = await get(networkFile(network, i));
        if (!part.ok) return null;
        for (const row of await part.json()) view.resources.push(row);
      }
    } else if (text.length < KEEP_NETWORK_CHARS) networks.set(network, view);
    return view;
  }

  // The file of a network view, for passing straight to a client without parsing it (GET /api/trust/network). Null
  // when the views aren't there (then byNetwork() answers); { empty } for a key without endpoints; { stream } (text
  // pieces) for a view in parts: its head, then each part's resources, one part in memory at a time.
  async function openNetwork(network) {
    const ok = await ready(8000);
    if (full || !ok) return null;
    if (!(state.meta.networks || []).includes(network)) return { empty: emptyNetwork(network) };
    const res = await get(networkFile(network));
    if (!res.ok) return null;
    const parts = partsOfNetwork(network);
    if (!parts) return { res };
    return { stream: joined(await res.text(), network, parts) };
  }
  async function* joined(headText, network, parts) {
    const head = headText.trim();
    yield `${head.slice(0, -1)}${head.length > 2 ? ',' : ''}"resources":[`;
    let first = true;
    for (let i = 0; i < parts; i++) {
      const res = await get(networkFile(network, i));
      if (!res.ok) throw new Error(`${networkFile(network, i)} HTTP ${res.status}`);
      const rows = (await res.text()).trim().slice(1, -1);
      if (!rows) continue;
      yield first ? rows : `,${rows}`;
      first = false;
    }
    yield ']}';
  }

  async function similarFile(path) {
    if (similarCache.has(path)) return similarCache.get(path);
    const data = await getJson(path);
    similarCache.set(path, data);
    while (similarCache.size > MAX_SIMILAR_FILES) similarCache.delete(similarCache.keys().next().value);
    return data;
  }

  // The same ranking as lib/trust-index.js similarIn(), from the word files: scores in the order the words and their
  // hits come, a stable sort, at most perSite per seller; then only the pages of the entries it returns.
  async function similar(targetUrl, description, { limit = 24, perSite = 2, waitMs = 0 } = {}) {
    const ok = await ready(waitMs);
    if (full) return full.similar(targetUrl, description, { limit, perSite, waitMs });
    if (!ok) return [];
    const words = wordsOf(description);
    if (words.size === 0) return [];
    try {
      const meta = await similarFile('views/similar/meta.json');
      const files = new Map();
      await Promise.all([...new Set([...words].map(bucketOf))].map(async (b) => files.set(b, await similarFile(`views/similar/words/${b}.json`))));
      let ownSite = null;
      try { ownSite = siteOf(new URL(targetUrl).hostname); } catch {}
      const scores = new Map();
      const info = new Map();
      for (const w of words) {
        const hits = files.get(bucketOf(w))?.[w];
        if (!hits || hits.length > meta.n / 4) continue; // too common to tell services apart
        const idf = Math.log(meta.n / hits.length);
        for (const [i, count, site] of hits) {
          scores.set(i, (scores.get(i) || 0) + idf);
          info.set(i, [count, meta.sites[site]]);
        }
      }
      const ranked = [...scores.entries()]
        .map(([i, sc]) => ({ i, s: sc / Math.sqrt(info.get(i)[0]), site: info.get(i)[1] }))
        .filter((r) => r.site !== ownSite)
        .sort((a, b) => b.s - a.s);
      const picked = [];
      const perSeller = new Map();
      for (const r of ranked) {
        const n = perSeller.get(r.site) || 0;
        if (n >= perSite) continue;
        perSeller.set(r.site, n + 1);
        picked.push(r.i);
        if (picked.length >= limit) break;
      }
      const pages = new Map();
      await Promise.all([...new Set(picked.map((i) => Math.floor(i / meta.page)))].map(async (p) => pages.set(p, await similarFile(`views/similar/entries/${p}.json`))));
      return picked.map((i) => {
        const [url, host, desc, price] = pages.get(Math.floor(i / meta.page))[i % meta.page];
        return { url, host, description: desc, price_usd: price };
      });
    } catch {
      return [];
    }
  }

  const submittedKeys = (host) => (full ? full.submittedKeys(host) : submittedKeysOf(scan?.submitted, host));

  return { lookup, submittedKeys, seller, sellerEndpoints, refresh, summary, byNetwork, openNetwork, similar, atlas, town, townPending, updated, kept: () => buckets.size };
}

module.exports = { createTrustReader };
