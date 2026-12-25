// What a seller asks right now, for the free pick (buy-server.js): the catalog's price is what the seller once listed. On
// 25 Dec 2026 one seller asked $0.002 where its listing said $0.004, and another's price depended on the request ($0.003 with
// its example, $0.03 without). So the pick sends each service it names one unpaid request, with the seller's own example
// input, and reads the price from its 402. A purchase (lib/buy/purchase.js) doesn't use this: its preflight reads the price
// of the request that is really sent.
'use strict';

const { checkEnvelope, readAs, priceOf } = require('../diagnose');
const { isGatewayOption } = require('../networks');
const { requestOf } = require('./fill');
const { USDC } = require('./base-payment');

const ON_BASE = new Set(['eip155:8453', 'base']); // the second is x402 v1's name
const AGENT = 'fizzl-buy/1.0 (+https://buy.fizzl.eu)';

// The lowest price in dollars this 402 asks in USDC on Base for an ordinary x402 payment, or null.
async function askedOnBase(res) {
  if (res?.status !== 402) return null;
  const challenge = await checkEnvelope({ res }, []);
  if (!Array.isArray(challenge?.accepts)) return null;
  const { fromBody } = readAs(challenge);
  const prices = challenge.accepts
    .filter((a) => a?.scheme === 'exact' && ON_BASE.has(a.network) && String(a.asset).toLowerCase() === USDC && !isGatewayOption(a))
    .map((a) => String(priceOf(a, challenge.x402Version ?? challenge.version, fromBody)))
    .filter((p) => /^\d{1,15}$/.test(p) && Number(p) > 0)
    .map((p) => Number(p) / 1e6);
  return prices.length ? Math.min(...prices) : null;
}

// safeFetch: lib/safe-fetch.js, so a listing can't send Fizzl to a private address. An answer is kept ttlMs; no answer isn't.
function createLivePrices({ safeFetch, waitMs = 5000, ttlMs = 10 * 60 * 1000, max = 500, now = () => Date.now() }) {
  const kept = new Map(); // request -> { at, usd }
  async function ask(c) {
    const input = c.example && typeof c.example === 'object' && !Array.isArray(c.example) ? c.example : {};
    const r = requestOf(c, input);
    if (!r) return null; // a path parameter without a value in the example
    const key = `${r.method} ${r.url} ${r.body ?? ''}`;
    const have = kept.get(key);
    if (have && now() - have.at < ttlMs) return have.usd;
    const usd = await askedOnBase(await safeFetch(r.url, { method: r.method, headers: { accept: 'application/json', 'user-agent': AGENT, ...(r.body ? { 'content-type': 'application/json' } : {}) }, body: r.body }));
    if (usd !== null) {
      kept.delete(key);
      if (kept.size >= max) kept.delete(kept.keys().next().value);
      kept.set(key, { at: now(), usd });
    }
    return usd;
  }
  // The candidate with the price its seller asks now (price_from "seller"), or the catalog's when it gave none in time.
  return async function priced(c) {
    let timer;
    const late = new Promise((done) => { timer = setTimeout(done, waitMs, null); });
    const usd = await Promise.race([ask(c).catch(() => null), late]);
    clearTimeout(timer);
    return { ...c, ...(usd === null ? {} : { price_usd: usd }), price_from: usd === null ? 'listing' : 'seller' };
  };
}

module.exports = { createLivePrices, askedOnBase };
