// One purchase at a live service, checked as a careful buyer would: is it charged once, whatever happens to the request or
// the answer? Real payments, so only at our own services (SELLERS), for their own price, and started by a person
// (scripts/live-payments.js). The offline tests show what the code does with a made-up chain; this shows the same with the
// real services, the facilitator and Base.
//
// At each service one payment is signed and sent in every way that could charge it twice or give it away twice:
//   pair      twice at the same moment, with one payment id
//   again     once more, after the answer
//   resigned  a new signature with the same id: what a client does that lost the answer. It could be charged, and may not be
//   mismatch  the same id for another request
//   used      the same payment for another request, with an id of its own
//   hang_up   a second purchase: the buyer hangs up at once, and asks for the answer afterwards
// After that the chain has the last word (settled): which authorizations were used, and what left the wallet.
'use strict';

const { randomBytes } = require('node:crypto');
const { appendPaymentIdentifierToExtensions } = require('@x402/extensions/payment-identifier');
const { onlyPay } = require('./spot-wallet');
const { RPCS, MARGIN } = require('./payment-rail');

const BASE = 'eip155:8453';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'; // Transfer(address,address,uint256)
const AUTHORIZATION_STATE = '0xe94a0102'; // authorizationState(address,bytes32)
const HOUSE = '0x6B0F4651eD42893ab58139938175E4a69f175F25', BUY = '0x4998D0F55E97598E1711faC4EB196EC318d8e08c';

// other: the same route for something else, at the same price. units: the most a payment here may be, in millionths of USDC.
const signal = (pair) => `https://ichimoku-signal.fizzl.eu/signal/${pair}`;
const SELLERS = [
  { name: 'x402 Doctor', url: `https://x402-doctor.fizzl.eu/api/v1/preflight?url=${encodeURIComponent('https://presign-guard.fizzl.eu/v1/check')}`, other: `https://x402-doctor.fizzl.eu/api/v1/preflight?url=${encodeURIComponent(signal('BTC-USDT'))}`, payTo: HOUSE, units: 1000, hangUp: true },
  { name: 'Presign Guard', url: `https://presign-guard.fizzl.eu/v1/screen?address=${HOUSE}`, other: `https://presign-guard.fizzl.eu/v1/screen?address=${BUY}`, payTo: HOUSE, units: 10000 },
  { name: 'Ichimoku Signal', url: signal('BTC-USDT'), other: signal('ETH-USDT'), payTo: HOUSE, units: 10000 },
  { name: 'Fizzl Pay', method: 'POST', url: `https://buy.fizzl.eu/v1/pay?url=${encodeURIComponent(signal('BTC-USDT'))}`, other: `https://buy.fizzl.eu/v1/pay?url=${encodeURIComponent(signal('ETH-USDT'))}`, payTo: BUY, units: 12000 },
];

const lower = (v) => String(v ?? '').toLowerCase();
const same = (a, b) => lower(a) === lower(b);
const parsed = (text) => { try { return JSON.parse(text); } catch { return null; } };
const read = (header) => (header ? parsed(Buffer.from(header, 'base64').toString('utf8')) : null);
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const newId = () => `live_${randomBytes(12).toString('hex')}`;
const headerOf = (payment, id) => {
  const p = structuredClone(payment);
  p.extensions = appendPaymentIdentifierToExtensions({ 'payment-identifier': { info: { required: false } }, ...p.extensions }, id);
  return { 'payment-signature': Buffer.from(JSON.stringify(p)).toString('base64') };
};

// Reads Base at one block, so that what is said about several payments is about the same moment. rpcs: tried in this order.
function createBaseChain({ rpcs = RPCS[BASE], asset = USDC, fetch = globalThis.fetch } = {}) {
  async function ask(method, params) {
    let why;
    for (const rpc of rpcs) {
      try {
        const res = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
        const { result, error } = await res.json();
        if (result !== undefined && result !== null) return result;
        why = new Error(error?.message || `HTTP ${res.status}`);
      } catch (err) { why = err; }
    }
    throw new Error(`no node of Base answers ${method}: ${why?.message}`);
  }
  const hex = (n) => `0x${n.toString(16)}`, word = (v) => lower(v).replace(/^0x/, '').padStart(64, '0');
  return {
    latest: async () => { const b = await ask('eth_getBlockByNumber', ['latest', false]); return { number: Number(b.number), time: Number(b.timestamp) }; },
    used: async (from, nonce, block) => BigInt(await ask('eth_call', [{ to: asset, data: `${AUTHORIZATION_STATE}${word(from)}${word(nonce)}` }, hex(block)])) === 1n,
    // What left this wallet. Not transfers of nothing: anyone can make those in somebody else's name.
    sent: async (from, first, last) => (await ask('eth_getLogs', [{ address: asset, fromBlock: hex(first), toBlock: hex(last), topics: [TRANSFER, `0x${word(from)}`] }]))
      .map((l) => ({ to: `0x${l.topics[2].slice(-40)}`, units: Number(BigInt(l.data)), tx: l.transactionHash })).filter((t) => t.units > 0),
  };
}

// The 402 of a route, and whether it asks what it should: USDC on Base, to our own address, for no more than its price.
// { offer, required } or { wrong }. Nothing is signed before this.
async function offerOf(seller, url, { fetch, userAgent }) {
  const res = await fetch(url, { method: seller.method ?? 'GET', headers: { 'user-agent': userAgent }, redirect: 'error', signal: AbortSignal.timeout(60_000) });
  await res.arrayBuffer().catch(() => {});
  const required = read(res.headers.get('payment-required'));
  if (res.status !== 402 || !required) return { wrong: `answers ${res.status} without a payment, not a 402 with its price` };
  const offer = (required.accepts ?? []).find((a) => a.network === BASE && a.scheme === 'exact' && (a.extra?.assetTransferMethod ?? 'eip3009') === 'eip3009');
  if (!offer) return { wrong: 'has no option for USDC on Base' };
  if (!same(offer.asset, USDC)) return { wrong: 'asks another token than USDC' };
  if (!same(offer.payTo, seller.payTo)) return { wrong: 'asks to pay another address than ours' };
  if (!/^\d+$/.test(String(offer.amount)) || Number(offer.amount) > seller.units || Number(offer.amount) === 0) return { wrong: `asks ${offer.amount} millionths of USDC, more than ${seller.units}` };
  if (!required.extensions?.['payment-identifier']) return { wrong: 'does not say that it takes a payment id' };
  return { offer, required };
}

// Both requests of a seller: { offer, required, there } (there: the other one's offer) or { wrong }.
async function offersOf(seller, how) {
  const [here, there] = await Promise.all([seller.url, seller.other].map((url) => offerOf(seller, url, how).catch((err) => ({ wrong: `can't be read: ${err.message}` }))));
  const wrong = here.wrong ?? there.wrong ?? (same(here.offer.amount, there.offer.amount) ? null : 'asks another price for the other request');
  return wrong ? { wrong } : { ...here, there: there.offer };
}

// wallet: createSpotWallet() of lib/spot-wallet.js. Gives { name, steps, signed, payment } and never throws, so that what was
// signed is always looked up afterwards. A step is { step, ok, saw }; signed is for checkSettled(): { nonce, validBefore, units,
// payTo, tx, mayLand }; payment is for elsewhere().
async function payOnceCheck(seller, options) {
  const out = { name: seller.name, steps: [], signed: [], payment: null };
  try { await buy(seller, out, options); } catch (err) { out.steps.push({ step: 'stopped', ok: false, saw: String(err?.message ?? err).slice(0, 200) }); }
  return out;
}
async function buy(seller, out, { wallet, fetch = globalThis.fetch, sleep = wait, userAgent, answerMs = 90_000, hangUpMs = 250, tries = 8 }) {
  const { steps, signed } = out;
  const say = (step, ok, saw) => { steps.push({ step, ok, saw }); return ok; };

  async function send(url, headers, { hangUp = null } = {}) {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), hangUp ?? answerMs);
    try {
      const res = await fetch(url, { method: seller.method ?? 'GET', headers: { 'user-agent': userAgent, ...headers }, redirect: 'error', signal: stop.signal });
      const body = await res.text(), settled = read(res.headers.get('payment-response'));
      return { status: res.status, body, code: parsed(body)?.code ?? null, tx: settled?.success ? settled.transaction : null, wait: Number(res.headers.get('retry-after')) || null };
    } catch (err) {
      return { status: 0, body: '', code: err.name === 'AbortError' ? (hangUp === null ? 'no answer in time' : 'hung up') : 'no connection', tx: null, wait: null };
    } finally { clearTimeout(timer); }
  }
  // The same request until it isn't told to come back in a moment.
  async function answer(url, headers) {
    for (let i = 0; ; i++) {
      const a = await send(url, headers);
      if (!(a.status === 409 && a.wait) || i >= tries) return a;
      await sleep(Math.min(a.wait, 30) * 1000);
    }
  }
  const told = (a) => `${a.status || 'no answer'}${a.code ? ` ${a.code}` : ''}`;
  async function sign(offer, required, mayLand) {
    const payment = await onlyPay({ amount: String(offer.amount), asset: offer.asset, pay_to: offer.payTo }, () => wallet.createPayment({ ...required, accepts: [offer] }));
    const { nonce, validBefore } = payment.payload.authorization;
    signed.push({ nonce, validBefore: Number(validBefore), units: Number(offer.amount), payTo: offer.payTo, tx: null, mayLand });
    return payment;
  }
  const first = (a, name) => { signed.at(-1).tx = a.tx; return say(name, a.status === 200 && Boolean(a.tx), a.status === 200 ? (a.tx ? 'an answer and its transaction' : 'an answer without a transaction') : told(a)); };

  const { wrong, offer, required, there } = await offersOf(seller, { fetch, userAgent });
  if (!say('offer', !wrong, wrong ?? `$${Number(offer.amount) / 1e6}, to our own address`)) return;

  const payment = await sign(offer, required, true), id = newId(), asked = headerOf(payment, id);
  const both = await Promise.all([send(seller.url, asked), send(seller.url, asked)]), given = both.filter((a) => a.status === 200);
  const busy = both.filter((a) => a.status !== 200);
  const got = given[0] ?? await answer(seller.url, asked);
  if (!first(got, 'bought')) return; // nothing more is signed for a service that takes a payment and gives nothing
  const isSame = (a) => a.status === 200 && a.body === got.body && a.tx === got.tx;
  say('pair', given.every(isSame) && busy.every((a) => a.status === 409 && ['payment_in_use', 'payment_id_in_use'].includes(a.code) && a.wait), both.map(told).join(' and '));
  out.payment = { payment, offer };

  const again = await answer(seller.url, asked);
  say('again', isSame(again), isSame(again) ? 'the same answer and transaction' : `${told(again)}${again.status === 200 ? ', another answer or transaction' : ''}`);
  const resigned = await answer(seller.url, headerOf(await sign(offer, required, false), id));
  say('resigned', isSame(resigned), isSame(resigned) ? 'the same answer and transaction' : `${told(resigned)}${resigned.status === 200 ? ', another answer or transaction' : ''}`);
  const mismatch = await send(seller.other, asked);
  say('mismatch', mismatch.status === 409 && mismatch.code === 'request_mismatch', told(mismatch));
  const used = await send(seller.other, headerOf({ ...payment, accepted: there }, newId()));
  say('used', used.status === 409 && used.code === 'payment_already_used', told(used));

  if (seller.hangUp) {
    const lost = headerOf(await sign(offer, required, true), newId());
    const left = await send(seller.url, lost, { hangUp: hangUpMs });
    const later = await answer(seller.url, lost);
    first(later, 'hang_up');
    steps.at(-1).saw = `${left.code ?? told(left)}, then ${steps.at(-1).saw}`;
  }
}

// A payment that bought something at one service, at another one that asks the same amount for the same address.
async function elsewhere(bought, seller, { fetch = globalThis.fetch, userAgent }) {
  const there = await offerOf(seller, seller.url, { fetch, userAgent }).catch((err) => ({ wrong: `not tried: ${err.message}` }));
  const fits = there.offer && bought.payment && ['asset', 'payTo', 'amount'].every((k) => same(there.offer[k], bought.payment.offer[k]));
  if (!fits) return { step: 'elsewhere', ok: null, saw: there.wrong ?? 'not tried: another price or address, or nothing was bought' };
  try {
    const res = await fetch(seller.url, { method: seller.method ?? 'GET', headers: { 'user-agent': userAgent, ...headerOf({ ...bought.payment.payment, accepted: there.offer }, newId()) }, redirect: 'error', signal: AbortSignal.timeout(60_000) });
    const code = parsed(await res.text())?.code;
    return { step: 'elsewhere', ok: res.status === 409 && code === 'payment_already_used', saw: `${bought.name}'s payment at ${seller.name}: ${res.status}${code ? ` ${code}` : ''}` };
  } catch (err) { return { step: 'elsewhere', ok: false, saw: `${seller.name} gave no answer: ${err.message}` }; }
}

// What the chain says, once none of the signed payments can land any more: read at a block more than MARGIN seconds after the
// last validBefore. A step per payment that should not have landed, and one for everything that left the wallet. Never throws either.
async function checkSettled(results, options) {
  try { return await settled(results, options); } catch (err) { return [{ step: 'settled', ok: false, saw: String(err?.message ?? err).slice(0, 200) }]; }
}
async function settled(results, { wallet, chain, fromBlock, sleep = wait, tries = 80, everyMs = 10_000 }) {
  const signed = results.flatMap((r) => r.signed.map((s) => ({ ...s, name: r.name })));
  if (!signed.length) return [];
  const until = Math.max(...signed.map((s) => s.validBefore)) + MARGIN;
  let block = await chain.latest();
  for (let i = 0; block.time <= until && i < tries; i++) { await sleep(everyMs); block = await chain.latest(); }
  if (block.time <= until) return [{ step: 'settled', ok: false, saw: 'Base did not get far enough to say it' }];
  const steps = [];
  for (const s of signed) {
    s.used = await chain.used(wallet.address, s.nonce, block.number);
    if (!s.mayLand) steps.push({ name: s.name, step: 'not_charged', ok: !s.used, saw: s.used ? 'the second signature WAS charged' : `the second signature was not used, and can't be any more (block ${block.number})` });
    else if (!s.used) steps.push({ name: s.name, step: 'charged', ok: !s.tx, saw: s.tx ? 'the service names a transaction, but the payment was not used' : 'the payment was not used: nothing was charged' });
  }
  const left = await chain.sent(wallet.address, fromBlock, block.number), due = signed.filter((s) => s.used && s.mayLand);
  const key = (tx, units, to) => `${lower(tx)} ${units} ${lower(to)}`, want = due.map((s) => key(s.tx, s.units, s.payTo)).sort(), were = left.map((t) => key(t.tx, t.units, t.to)).sort();
  const total = left.reduce((n, t) => n + t.units, 0) / 1e6;
  steps.push({ step: 'left', ok: want.length === were.length && want.every((k, i) => k === were[i]), saw: `${were.length} transfer${were.length === 1 ? '' : 's'}, $${total}; ${want.length} purchase${want.length === 1 ? '' : 's'}`, transactions: left.map((t) => t.tx) });
  return steps;
}

// The most that all of it can cost: every signature charged.
const worstCase = (sellers) => sellers.reduce((n, s) => n + s.units * (s.hangUp ? 3 : 2), 0) / 1e6;

module.exports = { SELLERS, createBaseChain, offersOf, payOnceCheck, elsewhere, checkSettled, worstCase };
