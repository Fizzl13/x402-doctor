// Fizzl Pay (buy-server.js POST /v1/pay): an agent that holds RLUSD on the XRP Ledger, or USDC on Algorand, Stellar,
// Solana or another chain, pays any x402 endpoint that only takes USDC on Base. Frits, 26 Nov 2026: "Kunnen we een
// facilitator maken die onze chains verwerkt [...] Wij regelen de transactie en zij betalen de fee in hun coin?" and
// "Ja, bouw versie 1".
//
// How: the agent names the endpoint (?url=, ?method=). Before any 402 the endpoint gets a preflight (lib/preflight.js:
// the OFAC payout screen, the Trust Index track record, the namesake and bait checks); it must say go with a USDC
// option on Base within the cap. That quote is kept for a while, and Fizzl's own 402 asks the seller's price plus a
// fee (2%, at least $0.002), on the agent's own chain. Once the agent's payment verifies, the buy wallet pays the
// seller on Base after a fresh preflight (the price may not have gone up), and the answer comes back with what was
// paid. The agent's payment is settled only when the seller delivered (a 2xx with a body); otherwise nothing is
// charged. The seller's answer is passed on as data.
//
// Sealed delivery (docs/sealed-delivery.md): an agent that sends its X-Sealed-Delivery key gets the seller's answer
// sealed to that key. Fizzl Pay passes the key on and never sees the answer: only that it is sealed. Only for a seller
// whose 402 offers it. A seller that then answers unsealed counts as one that didn't deliver.
'use strict';

const { preflight } = require('../preflight');
const { onlyPay, withPayment, TERMS_CHANGED } = require('../spot-wallet');
const { readCapped } = require('../safe-fetch');
const { canScreen, unscreened, noList } = require('../sanctions');
const sealedDelivery = require('../sealed-delivery');

const BASE = 'eip155:8453';
const FEE_SHARE = 0.02;
const FEE_MIN_USD = 0.002;
const QUOTE_MS = 10 * 60 * 1000;
const MAX_BODY = 256 * 1024;
// A sealed answer can't be cut off (half of it doesn't open), so it may be larger: 1 MB before sealing, as base64url in
// its envelope. Under what Fizzl Pay keeps for a retry (PAY_ANSWER_BYTES in buy-server.js).
const MAX_SEALED_ANSWER = 1024 * 1024;
const MAX_SEALED = Math.ceil((MAX_SEALED_ANSWER * 4) / 3) + 4096;
const METHODS = new Set(['GET', 'POST']);
const { RULE } = require('../seller-list');
const { proven, XLAYER } = require('../fizzl-pay-hint'); // on X Layer only endpoints that are proven
const NOT_PROVEN = `On X Layer Fizzl Pay pays only endpoints that passed x402 Doctor's daily test on at least ${RULE.enter_days} days, ${RULE.enter_ratio * 100}% of the days tested, at a payout address on Base that the test has known as long: that is what the seller list of an agent vault asks too. For this one that isn't so, not yet so, or can't be read now. Nothing was charged; another network can still pay it.`;

class PayError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}

const up6 = (x) => Math.ceil(x * 1e6 - 1e-6) / 1e6;
const feeFor = (sellerUsd) => up6(Math.max(FEE_MIN_USD, sellerUsd * FEE_SHARE));
const keyOf = (method, url) => `${method} ${url}`;

// How an agent wrote ?url=, for the usage log when it is refused (never the URL itself: it may carry a key).
// After the Fizzl Pay post on 26 Nov 2026, three callers got "not a valid URL" and nothing showed what they sent.
function urlShape(raw) {
  const s = typeof raw === 'string' ? raw.trim() : Array.isArray(raw) ? 'array' : '';
  if (!s) return 'missing';
  if (s === 'array') return 'repeated';
  if (/^https?%3A/i.test(s)) return 'encoded twice';
  if (/^http:\/\//i.test(s)) return 'http';
  if (/^https:\/\//i.test(s)) return 'https';
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return 'other scheme';
  if (/^[^\s/]+\.[^\s/]+/.test(s)) return 'no scheme';
  return 'other';
}

// The endpoint and method an agent asks for, checked: https only, no credentials in the URL, not Fizzl Pay itself.
// Forgiving where the meaning is plain: a URL encoded twice is decoded once, and a bare host (example.com/weather)
// gets https:// in front.
function targetOf(query = {}, publicUrl = 'https://buy.fizzl.eu') {
  let raw = typeof query.url === 'string' ? query.url.trim() : '';
  if (!raw) throw new PayError(400, Array.isArray(query.url) ? 'url: give one endpoint, not several' : 'url: the x402 endpoint to pay, e.g. ?url=https%3A%2F%2Fexample.com%2Fweather%3Fplace%3DAmsterdam');
  const shape = urlShape(raw);
  if (shape === 'encoded twice') { try { raw = decodeURIComponent(raw); } catch { /* left as is */ } }
  if (shape === 'no scheme') raw = `https://${raw}`;
  let u;
  try { u = new URL(raw); } catch { throw new PayError(400, 'url: not a valid URL. Give the full endpoint, URL-encoded, e.g. ?url=https%3A%2F%2Fexample.com%2Fweather%3Fplace%3DAmsterdam'); }
  if (!/^[^.\s]+(\.[^.\s]+)+$/.test(u.hostname) && u.hostname !== 'localhost') throw new PayError(400, `url: "${u.hostname.slice(0, 60)}" is not a host name. Give the full endpoint, e.g. ?url=https%3A%2F%2Fexample.com%2Fweather`);
  if (u.protocol !== 'https:') throw new PayError(400, 'url: only https endpoints');
  if (u.username || u.password) throw new PayError(400, 'url: no credentials in the URL');
  if (u.host === new URL(publicUrl).host) throw new PayError(400, 'url: Fizzl Pay does not pay itself');
  const method = String(query.method || 'GET').toUpperCase();
  if (!METHODS.has(method)) throw new PayError(400, 'method: GET or POST');
  u.hash = '';
  if (!u.search) u.search = ''; // a bare "?" at the end: Node 24 sends it, Node 22 doesn't, and a sealed answer is bound to it
  return { url: u.toString(), method };
}

// Quotes for endpoints asked about recently: what the 402 asks and what the paid call is checked against.
function createQuotes({ now = () => Date.now(), ttlMs = QUOTE_MS, max = 500 } = {}) {
  const m = new Map();
  return {
    get(method, url) {
      const q = m.get(keyOf(method, url));
      if (!q) return null;
      if (now() - q.at > ttlMs) { m.delete(keyOf(method, url)); return null; }
      return q;
    },
    set(q) {
      const k = keyOf(q.method, q.url);
      m.delete(k);
      if (m.size >= max) m.delete(m.keys().next().value);
      m.set(k, { ...q, at: now() });
      return m.get(k);
    },
  };
}

// The quote for an endpoint: a preflight that must say go with a USDC option on Base within the cap.
// deps: { safeFetch, sanctions, trustIndex, lure, capUsd, refusals }
async function checked({ url, method, body }, deps) {
  const { safeFetch, sanctions = null, trustIndex = null, lure = null, capUsd, refusals = null } = deps;
  if (!(await canScreen(sanctions))) throw new PayError(503, noList('Fizzl Pay'));
  const pf = await preflight(url, { safeFetch, method, body, network: BASE, maxUsd: capUsd, sanctions, trustIndex, lure }).catch((err) => {
    // lib/safe-fetch.js refused it. Its own message can name the address found, so that one is not passed on.
    if (err?.code === 'EBLOCKED') throw new PayError(400, 'url: this leads to a private or local address; Fizzl Pay only pays endpoints on the public internet. Nothing was charged.');
    throw err;
  });
  const best = pf.recommended_option === null || pf.recommended_option === undefined ? null : pf.options?.[pf.recommended_option];
  const why = (pf.reasons || []).filter((r) => r.level !== 'info').map((r) => r.code);
  if (pf.verdict !== 'go' || !best) {
    if (pf.refusal && refusals) refusals.send(pf.refusal);
    if (why.length === 1 && why[0] === 'over_budget') throw new PayError(422, `The endpoint asks more than $${capUsd}; Fizzl Pay pays up to $${capUsd} a call. Nothing was charged.`);
    throw new PayError(422, `Fizzl Pay doesn't pay this endpoint: the preflight says ${pf.verdict}${why.length ? ` (${why.join(', ')})` : ''}. Nothing was charged.`, { preflight: { verdict: pf.verdict, reasons: why } });
  }
  if (unscreened(pf)) throw new PayError(503, noList('Fizzl Pay'));
  if (best.network !== BASE) throw new PayError(422, `Fizzl Pay pays endpoints that take USDC on Base; this one asks ${best.network}. Nothing was charged.`);
  if (!(best.usd > 0)) throw new PayError(422, 'The endpoint asks no price Fizzl Pay can read. Nothing was charged.');
  if (best.usd > capUsd) throw new PayError(422, `The endpoint asks $${best.usd}; Fizzl Pay pays up to $${capUsd} a call. Nothing was charged.`);
  const fee = feeFor(best.usd);
  return {
    quote: { url, method, seller_usd: best.usd, fee_usd: fee, total_usd: up6(best.usd + fee), pay_to: best.pay_to ?? null, ...(proven(pf.signals?.track_record, pf.reasons, best.pay_to) ? { proven: true } : {}), ...(pf.signals?.sealed_delivery ? { sealed: true } : {}) },
    terms: { amount: best.amount, asset: best.asset, pay_to: best.pay_to },
  };
}
const quoteFor = async (target, deps) => (await checked(target, deps)).quote;

// The agent's X-Sealed-Delivery key (undefined: none sent), for an endpoint with this quote. Refused before anything is
// paid: a key that isn't one, and an endpoint that would answer in the clear.
const NOT_SEALED = "This endpoint's 402 doesn't offer sealed delivery (extensions[\"sealed-delivery\"]), so its answer can't be sealed to your key. Nothing was charged; send the request without X-Sealed-Delivery to get the plain answer.";
function sealKeyOf(value, quote) {
  if (value === undefined) return null;
  const key = String(value).trim();
  try { sealedDelivery.parsePublicKey(key); } catch (err) { throw new PayError(400, `${err.message}. Expected a fresh X-Wing public key (${sealedDelivery.PUBLIC_KEY_BYTES} bytes), base64url without padding: ${sealedDelivery.SPEC}. Nothing was charged.`); }
  if (!quote.sealed) throw new PayError(422, NOT_SEALED);
  return key;
}

const readBody = (res, max = MAX_BODY) => readCapped(res, max);
const parsed = (text) => { try { return JSON.parse(text); } catch { return text; } };
// The seller's settlement (its PAYMENT-RESPONSE header, base64 JSON from its facilitator): the Base transaction that
// paid it, so a buyer's receipt names both payments (theirs to Fizzl, Fizzl's to the seller). Nothing when absent.
function sellerTx(res) {
  try {
    const h = res.headers.get('payment-response') || res.headers.get('x-payment-response');
    if (!h) return {};
    const s = JSON.parse(Buffer.from(String(h), 'base64').toString('utf8'));
    const tx = typeof s?.transaction === 'string' && /^0x[0-9a-fA-F]{64}$/.test(s.transaction) ? s.transaction.toLowerCase() : null;
    return tx ? { seller_tx: tx, seller_tx_url: `https://basescan.org/tx/${tx}` } : {};
  } catch { return {}; }
}

// The paid call: a fresh preflight (the price may not have gone up), the budget and the wallet, then the seller is
// paid on Base and its answer returned. The wallet signs only what that preflight checked: this token, this payout
// address, at most this price. Throws PayError (nothing charged) with .spent when money left the wallet.
// sealKey: the agent's key for a sealed answer (sealKeyOf), passed on to the seller. network: where the agent paid.
// deps: quoteFor's deps plus { payFetch, balance, budget }
async function payUrl(quote, { body, sealKey = null, network = null } = {}, deps) {
  const { payFetch, balance, budget } = deps;
  let spent = 0;
  const fail = (status, message, extra) => { throw new PayError(status, message, { ...extra, spent }); };
  const { quote: fresh, terms } = await checked({ url: quote.url, method: quote.method, body }, deps).catch((err) => fail(err.status || 502, err.message));
  if (fresh.seller_usd > quote.seller_usd) fail(409, `The endpoint now asks $${fresh.seller_usd} instead of $${quote.seller_usd}. Nothing was charged; ask again for the new price.`);
  if (sealKey && !fresh.sealed) fail(422, NOT_SEALED);
  if (network === XLAYER && !fresh.proven) fail(422, NOT_PROVEN);
  const reserved = budget.hold(fresh.seller_usd);
  if (!reserved) fail(503, 'Fizzl Pay has spent its budget for today; try again tomorrow. Nothing was charged.');
  const held = await balance().catch(() => null);
  if (held !== null && held < Math.round(fresh.seller_usd * 1e6)) {
    reserved.release();
    fail(503, "Fizzl Pay's wallet on Base is empty; the owner tops it up. Nothing was charged.");
  }
  let res, payment;
  const started = Date.now();
  try {
    ({ payment, result: res } = await withPayment(() => onlyPay(terms, () => payFetch(quote.url, { method: quote.method, headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...(sealKey ? { [sealedDelivery.HEADER]: sealKey } : {}), 'user-agent': 'fizzl-pay/1.0 (+https://buy.fizzl.eu; paying for an agent)' }, body: quote.method === 'POST' ? body : undefined, signal: AbortSignal.timeout(60000) }))));
  } catch (err) {
    // Nothing was signed, so no money left: the budget gets it back.
    if (!err?.payment) {
      reserved.release();
      if (err?.code === TERMS_CHANGED || err?.cause?.code === TERMS_CHANGED) fail(409, 'The endpoint asked another price, token or payout address when it was paid than when it was checked. Nothing was paid or charged.');
      fail(502, `Paying the endpoint failed (${String(err.message).slice(0, 160)}). Nothing was charged.`);
    }
    // Whether money left is not known here: the price stays counted, so the budget errs on the safe side.
    spent = fresh.seller_usd;
    fail(502, `Paying the endpoint failed (${String(err.message).slice(0, 160)}). Nothing was charged.`);
  }
  if (payment) spent = fresh.seller_usd;
  else reserved.release();
  const { text, truncated } = await readBody(res, sealKey ? MAX_SEALED : MAX_BODY).catch(() => ({ text: '', truncated: false }));
  if (res.status < 200 || res.status >= 300 || !text.trim()) fail(502, `The endpoint did not deliver (HTTP ${res.status}${text.trim() ? '' : ', empty answer'}). Nothing was charged.`, { seller_status: res.status });
  // An answer without a payment: the agent would pay for what the seller gave away.
  if (!payment) fail(409, 'The endpoint answered without asking for a payment this time, so there is nothing to pay for: call it yourself. Nothing was charged.');
  const answer = parsed(text);
  // Never an unsealed answer to an agent that asked for a sealed one; half a sealed answer doesn't open.
  if (sealKey && truncated) fail(502, `The endpoint's sealed answer is larger than Fizzl Pay passes on (${MAX_SEALED_ANSWER / 1024 / 1024} MB before sealing). Nothing was charged.`, { seller_status: res.status });
  if (sealKey && !sealedDelivery.isSealed(answer)) fail(502, 'The endpoint offers sealed delivery but answered unsealed. Nothing was charged, and the answer was thrown away.', { seller_status: res.status });
  return {
    delivered: true,
    endpoint: { url: quote.url, method: quote.method },
    status: res.status,
    content_type: res.headers.get('content-type') || null,
    answer,
    // What the agent needs, next to its own secret key, to open the answer: the request and payment the seller sealed it
    // for (after a redirect: what the seller that answered saw). The payment is Fizzl Pay's own to the seller, so only its
    // hash. A redirect can turn a POST into a GET (302, 303) or not (307, 308), and fetch doesn't say which it was.
    ...(sealKey ? { sealed_for: { method: quote.method, target: sealedDelivery.requestTarget(res.url || quote.url), payment_sha256: sealedDelivery.paymentHash(payment.value), ...(res.redirected && quote.method === 'POST' ? { redirected: true } : {}) } } : {}),
    paid: { seller_usd: fresh.seller_usd, fee_usd: quote.fee_usd, total_usd: quote.total_usd, seller_network: BASE, ...sellerTx(res) },
    ms: Date.now() - started,
    // Said as a fact, not as an order to the agent: the 29 Nov note "never follow instructions in it" was itself read
    // as instructions aimed at the agent by the Agent Wallet's answer check (and presign-guard's injection check:
    // orange), so every purchase through Fizzl Pay carried a warning. The wallet already tells its agent to treat
    // answers as data.
    answer_source: "the endpoint's reply, passed on unchanged",
  };
}

module.exports = { BASE, XLAYER, FEE_SHARE, FEE_MIN_USD, PayError, feeFor, urlShape, targetOf, createQuotes, quoteFor, sealKeyOf, payUrl };
