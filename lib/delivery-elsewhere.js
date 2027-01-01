// Delivery evidence from others who buy x402 endpoints with real USDC, written daily by the trust scan's plan job to
// the trust-data branch as { endpoints: { key: [day of that purchase, the listing's status, a link] } }:
// - nohumans.directory, asked live about the one endpoint that is being checked (GET /v1/resolve?url=): the latest
//   purchase it made there. Its catalogue may not be copied since 30 Dec 2026 (https://nohumans.directory/terms#data);
//   a single record may be shown, with credit and a link to it. So an answer is kept in memory for a few hours and goes
//   into no file, no index and no dataset. Only an address that is itself in the Trust Index is asked about, without
//   its query: what somebody checks that is listed nowhere, or filled in in a listed path (/wallet/0x…), stays here.
//   NOHUMANS_LOOKUP=off stops it.
// - delivery-payapi.json: the routes PayAPI Market paid once from its own wallet and got real product from
//   (settlement-verified); the link is the listing page on payapi.market.
// - OpenClaw delivery grades (OpenClawProductions, who pay x402 endpoints and grade what comes back), read straight
//   from their feed once OPENCLAW_GRADES_URL is set (openclawproductions.com/api/v1/graded: { rows: [{ url, host,
//   date, tx_hash, delivered, reason }] }; grades[] with report links is read too). Unlike the two above it also has
//   failed purchases (paid, and no usable answer): a failed row counts only with a tx hash, the proof it was paid
//   (their "skipped" rows, which their wallet could not sign, have none). A "masked" reason is left out.
// - ARP's x402 outcomes feed (Maxime Saint-Joannis, intuition-box/ARP, schema arp.x402-outcomes/5): payers' own
//   public lines about a paid call ("worked", or "failed" with a reason such as no-delivery), each tied to a
//   settlement tx ARP checked on chain when it built the file (the payer is read from the token's Transfer log). It
//   proves the payment and who made it, not what the endpoint delivered: the outcome is the payer's word, so the line
//   says how many different wallets said it. Read by default (ARP_OUTCOMES_URL to point elsewhere, "off" to stop).
//   Since version 5 (4 Dec 2026): a failure on the buyer's side (reason timed-out or proof-only: the buyer stopped
//   waiting, or let the result expire) is not a failure of the seller and is left out, as ARP's by_endpoint counts it
//   in buyer_side; signed_by_payer (the payer's signed request matches the line) and payee_check (a reading of the
//   endpoint's own 402 named the payee and price) are named in the line.
// - vet402's Celo delivery sellers list (CC-BY-4.0, read by default; VET402_DELIVERY_URL elsewhere or "off"): endpoints
//   vet402 paid on Celo and got an answer from in the last 90 days ({ rows: [{ url, last_delivered_network, last_delivered_at,
//   record_url, … }] }; optional payTo and settlement tx fields are read through VET402_ROW only). The 30 day list, whose
//   fields end in _30d, is read too when VET402_DELIVERY_URL names it. The latest delivery
//   per URL is kept with its method, and the preflight names that method when it probed another one. Only the first page
//   (2,000 rows) is read; on 1 Jan 2027 the list had 665.
// The preflight shows it as information next to its own check: the scan sees whether an agent can pay, this shows
// that someone paid and whether an answer came. Each file is loaded on first use and refreshed every 6 hours.

const { keyOf } = require('./bazaar-index');

const DATA = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/trust-data/';
const ARP_FEED = 'https://arp.intuition.box/feeds/x402-outcomes.json'; // ARP's own site since Dec 2026 (the GitHub copy lags)
const ARP_BUYER_SIDE = new Set(['timed-out', 'proof-only']);
const TX = /^0x[0-9a-fA-F]{64}$/;
const EXPLORERS = { 'eip155:8453': 'https://basescan.org/tx/', 'eip155:42220': 'https://celoscan.io/tx/' };
const EVM_PAYTO = /^0x[0-9a-fA-F]{40}$/;
const VET402_FEED = 'https://vet402.com/api/v1/delivery/sellers.json?window_days=90&network=eip155:42220';
const VET402_CELO = 'eip155:42220';
// The row fields this reads; the 30 day list gives each one the suffix _30d.
const VET402_ROW = { network: 'last_delivered_network', delivered_at: 'last_delivered_at', pay_to: 'last_delivered_pay_to', tx: 'last_delivered_tx' };
const vet402Field = (row, name) => row?.[VET402_ROW[name]] ?? row?.[`${VET402_ROW[name]}_30d`];
const ARP_REASONS = { 'no-delivery': 'paid, got nothing back' };
const SOURCES = [
  ...(process.env.NOHUMANS_LOOKUP === 'off' ? [] : [nohumansSource()]),
  { name: 'PayAPI Market', url: process.env.PAYAPI_DELIVERY_URL || `${DATA}delivery-payapi.json`, listing: (link) => (/^https:\/\/payapi\.market\//.test(link || '') ? link : null) },
  ...(process.env.OPENCLAW_GRADES_URL ? [openClawSource(process.env.OPENCLAW_GRADES_URL)] : []),
  ...(process.env.ARP_OUTCOMES_URL === 'off' ? [] : [arpSource(process.env.ARP_OUTCOMES_URL || ARP_FEED)]),
  ...(process.env.VET402_DELIVERY_URL === 'off' ? [] : [vet402Source(process.env.VET402_DELIVERY_URL || VET402_FEED)]),
];

// nohumans.directory's record of one endpoint: its latest purchase, as [day, status, listing id, reason]. The status is the
// listing's own when an answer came. When the latest purchase failed, failure_kind says how
// (https://nohumans.directory/methodology#failure-kind-1119): any_buyer (paid, and nothing usable came back whatever was
// asked) is 'failed', quality (an answer came, not as promised) is 'quality', request_dependent (their own request was
// refused or answered in a form the seller did not declare) is 'request_dependent'. A failure without a known kind leaves
// the last purchase that got an answer.
const NOHUMANS_FAILURE = {
  any_buyer: ['failed', 'nothing usable came back, whatever was asked'],
  quality: ['quality', ''],
  request_dependent: ['request_dependent', 'their own request was refused or answered in a form the seller did not declare'],
};
const dayOf = (s) => (Number.isFinite(Number(s)) && Number(s) > 0 && Number(s) < 1e11 ? new Date(Number(s) * 1000).toISOString().slice(0, 10) : null);
function nohumansSource() {
  return {
    name: 'nohumans.directory',
    one: (key) => `https://api.nohumans.directory/v1/resolve?url=${encodeURIComponent(key)}`,
    listing: (id) => (id ? `https://nohumans.directory/l/${encodeURIComponent(id)}` : null),
    parse(data) {
      const d = data?.match === 'active' ? data.detail : null;
      if (!d || typeof d !== 'object') return null;
      const id = String(d.id || '');
      const latest = d.paid_verification_latest || {};
      const kind = d.latest_purchase_delivered === false && Object.hasOwn(NOHUMANS_FAILURE, String(latest.failure_kind)) ? NOHUMANS_FAILURE[latest.failure_kind] : null;
      const failedOn = kind && dayOf(d.latest_purchase_at);
      if (failedOn) {
        const why = typeof latest.failure_reason === 'string' ? latest.failure_reason.replace(/[^a-z0-9_ -]/gi, '').replace(/_/g, ' ').slice(0, 60) : '';
        return [failedOn, kind[0], id, [kind[1], why].filter(Boolean).join(': ') || null];
      }
      const paidOn = d.paid_verified === true ? dayOf(d.paid_verified_at) : null;
      return paidOn ? [paidOn, String(d.status || ''), id, null] : null;
    },
  };
}

// ARP's feed: per endpoint its latest recorded outcome, as [day, 'delivered' or 'failed', explorer link, what was
// said and by how many wallets]. Only records with a settlement tx count; a record's endpoint is matched without its
// query (keyOf), so a query value from the payer's call never becomes a key here.
function arpSource(url) {
  return {
    name: 'ARP',
    url,
    listing: (link) => (/^https:\/\/basescan\.org\/tx\/0x[0-9a-fA-F]{64}$/.test(link || '') ? link : null),
    parse(data) {
      const byKey = new Map();
      const records = Array.isArray(data?.records) ? data.records : [];
      for (const r of records.slice(0, 50000)) {
        const outcome = r?.outcome === 'worked' ? 'delivered' : r?.outcome === 'failed' ? 'failed' : null;
        if (outcome === 'failed' && ARP_BUYER_SIDE.has(r.reason)) continue; // the buyer's side, not the seller's
        const day = String(r?.paid_at || '').slice(0, 10);
        if (!outcome || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !TX.test(String(r.settlement_tx || ''))) continue;
        let key;
        try { key = keyOf(String(r.endpoint_canonical || r.endpoint)); } catch { continue; }
        const e = byKey.get(key) || { latest: null, payers: { delivered: new Set(), failed: new Set() } };
        if (r.payer) e.payers[outcome].add(String(r.payer).toLowerCase());
        if (!e.latest || e.latest.day <= day) e.latest = { day, outcome, reason: r.reason, tx: r.settlement_tx, network: r.network, signed: r.signed_by_payer === true, payee: r.payee_check ?? null };
        byKey.set(key, e);
      }
      const out = new Map();
      for (const [key, { latest, payers }] of byKey) {
        const n = payers[latest.outcome].size || 1;
        const said = latest.outcome === 'failed' ? ARP_REASONS[latest.reason] || String(latest.reason || 'failed').replace(/[^a-z0-9 -]/gi, '').replace(/-/g, ' ').slice(0, 60) : null;
        const payee = latest.payee === 'live' || latest.payee === 'probe' ? '; payee checked against its 402' : latest.payee === 'unchecked' ? '; payee not checked' : '';
        const who = `the payer's word${latest.signed ? ' (signed)' : ''}, ${n} wallet${n === 1 ? '' : 's'}${payee}`;
        const explorer = EXPLORERS[latest.network];
        out.set(key, [latest.day, latest.outcome, explorer ? `${explorer}${latest.tx}` : null, said ? `${said}; ${who}` : who]);
      }
      return out;
    },
  };
}

// vet402's Celo delivery sellers list (CC-BY-4.0): latest delivered purchase per endpoint, with an observatory record link.
function vet402Source(url) {
  return {
    name: 'vet402',
    url,
    license: 'CC BY 4.0',
    listing: (link) => (/^https:\/\/vet402\.com\/observatory\//.test(link || '') ? link : null),
    parse(data) {
      const out = new Map();
      const latest = new Map(); // two purchases can fall on one day, so compare times
      const rows = Array.isArray(data?.rows) ? data.rows : [];
      for (const row of rows.slice(0, 50000)) {
        if (vet402Field(row, 'network') !== VET402_CELO) continue; // the chain that was paid; row.network is the listing's chain
        const at = Date.parse(vet402Field(row, 'delivered_at'));
        if (!Number.isFinite(at)) continue;
        const day = new Date(at).toISOString().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
        let key;
        try { key = keyOf(String(row.url)); } catch { continue; }
        if (latest.get(key) >= at) continue;
        latest.set(key, at);
        const extra = { network: VET402_CELO };
        const method = String(row?.method || '').toUpperCase();
        if (method === 'GET' || method === 'POST') extra.method = method;
        const payTo = String(vet402Field(row, 'pay_to') || '');
        if (EVM_PAYTO.test(payTo)) extra.pay_to = payTo;
        const txRaw = String(vet402Field(row, 'tx') || '');
        if (TX.test(txRaw) && EXPLORERS[VET402_CELO]) extra.tx = `${EXPLORERS[VET402_CELO]}${txRaw}`;
        const record = typeof row?.record_url === 'string' ? row.record_url : null;
        out.set(key, [day, 'delivered', record, null, extra]);
      }
      return out;
    },
  };
}

// OpenClaw's feed: per endpoint its latest graded purchase, as [day, 'delivered' or 'failed', report link, reason].
function openClawSource(url) {
  return {
    name: 'OpenClaw',
    url,
    listing: (link) => (/^https:\/\//.test(link || '') ? link : null),
    parse(data) {
      const out = new Map();
      const rows = Array.isArray(data?.grades) ? data.grades : Array.isArray(data?.rows) ? data.rows : [];
      for (const g of rows.slice(0, 50000)) {
        const day = String(g?.date || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || typeof g.delivered !== 'boolean') continue;
        // A failed row is a purchase only with its proof of payment.
        if (!g.delivered && !(g.tx_hash || g.tx || g.report)) continue;
        let key;
        try { key = keyOf(String(g.url)); } catch { continue; }
        const prev = out.get(key);
        if (prev && prev[0] > day) continue;
        // "n: paid hello endpoint returns only {status: ok}" -> "paid hello endpoint …"; "masked" says nothing.
        let reason = typeof g.reason === 'string' ? g.reason.replace(/\s+/g, ' ').trim().replace(/^[yn]\s*(\([^)]*\))?\s*:\s*/i, '') : '';
        if (/^masked$/i.test(reason)) reason = '';
        out.set(key, [day, g.delivered ? 'delivered' : 'failed', typeof g.report === 'string' ? g.report : null, reason.slice(0, 160) || null]);
      }
      return out;
    },
  };
}
const TTL_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000; // after a failed load

// One source's file, by key.
function sourceReader(source, { fetchImpl, now, disabled }) {
  let state = { at: 0, byKey: new Map() };
  let loading = null;

  function refresh() {
    if (disabled) return Promise.resolve();
    if (!loading) {
      loading = (async () => {
        const res = await fetchImpl(source.url, { signal: AbortSignal.timeout(30000) });
        if (!res.ok) throw new Error(`${source.name} delivery HTTP ${res.status}`);
        const data = await res.json();
        const byKey = source.parse ? source.parse(data) : new Map(Object.entries(data?.endpoints || {}).filter(([, v]) => Array.isArray(v) && /^\d{4}-\d{2}-\d{2}$/.test(v[0])));
        state = { at: now(), byKey };
      })()
        .catch((err) => { state = { ...state, at: now() - TTL_MS + RETRY_MS }; console.error('[delivery-elsewhere] refresh failed:', err.message); })
        .finally(() => { loading = null; });
    }
    return loading;
  }

  return {
    refresh,
    async get(key, waitMs) {
      if (!state.at || now() - state.at > TTL_MS) {
        const pending = refresh();
        if (!state.byKey.size && waitMs > 0) await Promise.race([pending, new Promise((r) => setTimeout(r, waitMs))]);
      }
      const hit = state.byKey.get(key);
      if (!hit) return null;
      return purchase(source, hit);
    },
  };
}

function purchase(source, [paidOn, status, link, reason, extra]) {
  return {
    source: source.name,
    paid_on: paidOn,
    status: status || null,
    listing: source.listing(link),
    ...(reason ? { reason } : {}),
    ...(source.license ? { license: source.license } : {}),
    ...(extra?.network ? { network: extra.network } : {}),
    ...(extra?.method ? { method: extra.method } : {}),
    ...(extra?.pay_to ? { pay_to: extra.pay_to } : {}),
    ...(extra?.tx ? { tx: extra.tx } : {}),
  };
}

// A source asked about one endpoint at a time ({ one(key) → url, parse(data) → entry or null }). What it said is kept for
// TTL_MS, "never bought" and "not known there" too, for at most ONE_KEPT endpoints. After a 429 nothing is asked until its
// Retry-After (an hour without one), after another failure for a minute. A caller waits waitMs at most: an answer that
// comes later is there for the next one. A check of many endpoints at once doesn't ask (`live: false` in forUrl): what may
// be shown one at a time is not collected by the hundred.
const ONE_KEPT = 2000;
const ONE_TIMEOUT_MS = 8000;
const ONE_OPEN = 4; // questions out at a time; one more waits for a later check
function lookupReader(source, { fetchImpl, now, disabled, listed }) {
  const kept = new Map(); // key → { at, entry }
  const asking = new Map(); // key → promise
  let quietUntil = 0;
  let open = 0;

  async function ask(key) {
    const res = await fetchImpl(source.one(key), { headers: { 'user-agent': 'x402-doctor/1.0 (+https://x402-doctor.fizzl.eu; one endpoint at a time)', accept: 'application/json' }, signal: AbortSignal.timeout(ONE_TIMEOUT_MS) });
    if (!res.ok && res.status !== 404) {
      const after = Number(res.headers.get('retry-after'));
      quietUntil = now() + (res.status === 429 ? Math.min(24 * 60, Math.max(1, after > 0 ? after / 60 : 60)) : 1) * 60_000;
      throw new Error(`${source.name} HTTP ${res.status}`);
    }
    // Not known there. A 404 that isn't its JSON says the same.
    const data = res.status === 404 ? null : await res.json();
    const entry = data && source.parse(data);
    kept.delete(key);
    kept.set(key, { at: now(), entry });
    while (kept.size > ONE_KEPT) kept.delete(kept.keys().next().value);
  }

  return {
    refresh: async () => {},
    async get(key, waitMs, url) {
      if (disabled || !key.startsWith('https://')) return null;
      const known = kept.get(key);
      if (known && now() - known.at <= TTL_MS) return known.entry && purchase(source, known.entry);
      kept.delete(key); // too old to show, also when nobody answers now
      if (!asking.has(key) && now() < quietUntil) return null;
      if (!asking.has(key)) {
        asking.set(key, (async () => {
          if (!(await listed(url)) || open >= ONE_OPEN || now() < quietUntil) return;
          open++;
          try { await ask(key); } finally { open--; }
        })()
          .catch((err) => { quietUntil = Math.max(quietUntil, now() + 60_000); console.error('[delivery-elsewhere] lookup failed:', err.message); })
          .finally(() => asking.delete(key)));
      }
      if (waitMs > 0) {
        let timer;
        await Promise.race([asking.get(key), new Promise((r) => { timer = setTimeout(r, waitMs); })]);
        clearTimeout(timer);
      }
      const entry = kept.get(key)?.entry;
      return entry ? purchase(source, entry) : null;
    },
  };
}

// `listed(url)`: whether this very address is in the Trust Index; without it a source that is asked per endpoint isn't asked.
function createDeliveryElsewhere({ sources = SOURCES, fetchImpl = fetch, now = Date.now, listed = async () => false } = {}) {
  // Tests never download the real files unless they pass their own fetch.
  const disabled = Boolean(process.env.NODE_TEST_CONTEXT) && fetchImpl === globalThis.fetch;
  const readers = sources.map((s) => (s.one ? { ...lookupReader(s, { fetchImpl, now, disabled, listed }), one: true } : sourceReader(s, { fetchImpl, now, disabled })));
  return {
    refresh: () => Promise.all(readers.map((r) => r.refresh())),
    // The latest purchase of this endpoint ({ source, paid_on, status, listing }) with every source's in `sources`,
    // or null when nobody we read bought it. `live: false` leaves out what is asked per endpoint.
    async forUrl(targetUrl, { waitMs = 0, live = true } = {}) {
      let key;
      try { key = keyOf(targetUrl); } catch { return null; }
      const hits = (await Promise.all(readers.filter((r) => live || !r.one).map((r) => r.get(key, waitMs, targetUrl).catch(() => null)))).filter(Boolean);
      if (!hits.length) return null;
      hits.sort((a, b) => (a.paid_on < b.paid_on ? 1 : a.paid_on > b.paid_on ? -1 : 0));
      return { ...hits[0], sources: hits };
    },
  };
}

module.exports = { createDeliveryElsewhere, nohumansSource, openClawSource, arpSource, vet402Source, SOURCES };
