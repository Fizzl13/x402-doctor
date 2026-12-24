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
// In a step ok is true, false, or null for what could not be tried.
'use strict';

const { randomBytes } = require('node:crypto');
const { appendPaymentIdentifierToExtensions } = require('@x402/extensions/payment-identifier');
const { onlyPay } = require('./spot-wallet');
const { RPCS, MARGIN } = require('./payment-rail');

const BASE = 'eip155:8453';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'; // Transfer(address,address,uint256)
const AUTHORIZATION_STATE = '0xe94a0102'; // authorizationState(address,bytes32)
const BALANCE_OF = '0x70a08231'; // balanceOf(address)
const LONGEST = 600; // seconds a signature here may stay valid: this waits until it has run out. Our services ask 300
const HOUSE = '0x6B0F4651eD42893ab58139938175E4a69f175F25', BUY = '0x4998D0F55E97598E1711faC4EB196EC318d8e08c';

// about: what the answer has to name. other: the same route for something else, at the same price. units: the most a payment here
// may be, in millionths of USDC.
const signal = (pair) => `https://ichimoku-signal.fizzl.eu/signal/${pair}`;
const SELLERS = [
  { name: 'x402 Doctor', url: `https://x402-doctor.fizzl.eu/api/v1/preflight?url=${encodeURIComponent('https://presign-guard.fizzl.eu/v1/check')}`, other: `https://x402-doctor.fizzl.eu/api/v1/preflight?url=${encodeURIComponent(signal('BTC-USDT'))}`, about: 'https://presign-guard.fizzl.eu/v1/check', payTo: HOUSE, units: 1000, hangUp: true },
  { name: 'Presign Guard', url: `https://presign-guard.fizzl.eu/v1/screen?address=${HOUSE}`, other: `https://presign-guard.fizzl.eu/v1/screen?address=${BUY}`, about: HOUSE, payTo: HOUSE, units: 10000 },
  { name: 'Ichimoku Signal', url: signal('BTC-USDT'), other: signal('ETH-USDT'), about: 'BTC-USDT', payTo: HOUSE, units: 10000 },
  { name: 'Fizzl Pay', method: 'POST', url: `https://buy.fizzl.eu/v1/pay?url=${encodeURIComponent(signal('BTC-USDT'))}`, other: `https://buy.fizzl.eu/v1/pay?url=${encodeURIComponent(signal('ETH-USDT'))}`, about: 'BTC-USDT', payTo: BUY, units: 12000 },
];

const lower = (v) => String(v ?? '').toLowerCase();
const same = (a, b) => lower(a) === lower(b);
const parsed = (text) => { try { return JSON.parse(text); } catch { return null; } };
const read = (header) => (header ? parsed(Buffer.from(header, 'base64').toString('utf8')) : null);
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
// A service's own word for a refusal. It is printed, so nothing else than a word.
const wordOf = (v) => (v === undefined || v === null ? null : typeof v === 'string' && /^[\w.-]{1,60}$/.test(v) ? v : 'a code that is no word');
const newId = () => `live_${randomBytes(12).toString('hex')}`;
const headerOf = (payment, id) => {
  const p = structuredClone(payment);
  p.extensions = appendPaymentIdentifierToExtensions({ 'payment-identifier': { info: { required: false } }, ...p.extensions }, id);
  return { 'payment-signature': Buffer.from(JSON.stringify(p)).toString('base64') };
};

// Reads Base at one block, so that what is said about several payments is about the same moment. rpcs: tried in this order, and
// all of them again after each of the pauses: what was paid can't be asked again without paying again.
function createBaseChain({ rpcs = RPCS[BASE], asset = USDC, fetch = globalThis.fetch, sleep = wait, pauses = [2000, 5000, 15_000] } = {}) {
  async function once(method, params) {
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
  async function ask(method, params) {
    for (const ms of pauses) {
      try { return await once(method, params); } catch { await sleep(ms); }
    }
    return once(method, params);
  }
  const hex = (n) => `0x${n.toString(16)}`, word = (v) => lower(v).replace(/^0x/, '').padStart(64, '0');
  const call = async (data, block) => BigInt(await ask('eth_call', [{ to: asset, data }, hex(block)]));
  return {
    latest: async () => { const b = await once('eth_getBlockByNumber', ['latest', false]); return { number: Number(b.number), time: Number(b.timestamp) }; },
    used: async (from, nonce, block) => (await call(`${AUTHORIZATION_STATE}${word(from)}${word(nonce)}`, block)) === 1n,
    balance: async (from, block) => Number(await call(`${BALANCE_OF}${word(from)}`, block)),
    // What left this wallet. Not transfers of nothing: anyone can make those in somebody else's name. Few free nodes answer
    // this for more than a hundred blocks.
    sent: async (from, first, last) => (await ask('eth_getLogs', [{ address: asset, fromBlock: hex(first), toBlock: hex(last), topics: [TRANSFER, `0x${word(from)}`] }]))
      .map((l) => ({ to: `0x${l.topics[2].slice(-40)}`, units: Number(BigInt(l.data)), tx: l.transactionHash })).filter((t) => t.units > 0),
  };
}

// The 402 of a route, and whether it asks what it should: USDC on Base, to our own address, for no more than its price, with a
// signature that runs out soon. { offer, required } or { wrong }. Nothing is signed before this.
async function offerOf(seller, url, { fetch = globalThis.fetch, userAgent }) {
  const res = await fetch(url, { method: seller.method ?? 'GET', headers: { 'user-agent': userAgent }, redirect: 'error', signal: AbortSignal.timeout(60_000) });
  await res.arrayBuffer().catch(() => {});
  const required = read(res.headers.get('payment-required'));
  if (res.status !== 402 || !required) return { wrong: `answers ${res.status} without a payment, not a 402 with its price` };
  const offer = (required.accepts ?? []).find((a) => a.network === BASE && a.scheme === 'exact' && (a.extra?.assetTransferMethod ?? 'eip3009') === 'eip3009');
  if (!offer) return { wrong: 'has no option for USDC on Base' };
  if (!same(offer.asset, USDC)) return { wrong: 'asks another token than USDC' };
  if (!same(offer.payTo, seller.payTo)) return { wrong: 'asks to pay another address than ours' };
  if (!/^\d{1,9}$/.test(String(offer.amount)) || Number(offer.amount) > seller.units || Number(offer.amount) === 0) return { wrong: `asks another price than from 1 to ${seller.units} millionths of USDC` };
  const seconds = offer.maxTimeoutSeconds;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > LONGEST) return { wrong: `wants a signature that stays valid for longer than ${LONGEST} seconds, or doesn't say how long` };
  if (!required.extensions?.['payment-identifier']) return { wrong: 'does not say that it takes a payment id' };
  return { offer, required };
}

// Both requests of a seller: { offer, required, there } (there: the other one's offer) or { wrong }.
async function offersOf(seller, how) {
  const [here, there] = await Promise.all([seller.url, seller.other].map((url) => offerOf(seller, url, how).catch((err) => ({ wrong: `can't be read: ${err.message}` }))));
  const wrong = here.wrong ?? there.wrong ?? (same(here.offer.amount, there.offer.amount) ? null : 'asks another price for the other request');
  return wrong ? { wrong } : { ...here, there: there.offer };
}

const trouble = (a) => [0, 502, 503, 504].includes(a.status); // lost, or a service that can't do it now
const told = (a) => `${a.status || 'no answer'}${a.code ? ` ${a.code}` : ''}`;
// Sends paid requests to one service. An answer is { status, body, json, code, tx, wait }; status 0 is none.
function buyerAt(seller, { fetch = globalThis.fetch, sleep = wait, userAgent, answerMs = 90_000, tries = 8 }) {
  async function send(url, headers, { hangUp = null } = {}) {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), hangUp ?? answerMs);
    try {
      const res = await fetch(url, { method: seller.method ?? 'GET', headers: { 'user-agent': userAgent, ...headers }, redirect: 'error', signal: stop.signal });
      const body = await res.text(), json = parsed(body), settled = read(res.headers.get('payment-response'));
      return { status: res.status, body, json, code: wordOf(json?.code), tx: settled?.success ? settled.transaction : null, wait: Number(res.headers.get('retry-after')) || null };
    } catch (err) {
      return { status: 0, body: '', json: null, code: err.name === 'AbortError' ? (hangUp === null ? 'no answer in time' : 'hung up') : 'no connection', tx: null, wait: null };
    } finally { clearTimeout(timer); }
  }
  // The same request until it isn't told to come back in a moment. After trouble it is sent twice more.
  async function answer(url, headers) {
    for (let i = 0, troubles = 0; ; i++) {
      const a = await send(url, headers);
      const later = a.status === 409 && a.wait ? Math.min(a.wait, 30) : trouble(a) && ++troubles <= 2 ? 5 : 0;
      if (!later || i >= tries) return a;
      await sleep(later * 1000);
    }
  }
  return { send, answer };
}

// wallet: createSpotWallet() of lib/spot-wallet.js. Gives { name, steps, signed, payment } and never throws, so that what was
// signed is always looked up afterwards. A step is { step, ok, saw }; signed is for checkSettled(): { nonce, validBefore, units,
// payTo, tx, mayLand }; payment is for elsewhere(). onSigned hears of each one before it is sent. chain: to see whether a buyer who
// hung up was charged.
async function payOnceCheck(seller, options) {
  const out = { name: seller.name, steps: [], signed: [], payment: null };
  try { await buy(seller, out, options); } catch (err) { out.steps.push({ step: 'stopped', ok: false, saw: String(err?.message ?? err).slice(0, 200) }); }
  return out;
}
async function buy(seller, out, options) {
  const { wallet, chain = null, onSigned = () => {}, sleep = wait, hangUpMs = 250 } = options;
  const { steps, signed } = out, { send, answer } = buyerAt(seller, options);
  const say = (step, ok, saw) => { steps.push({ step, ok, saw }); return ok; };
  async function sign(offer, required, mayLand) {
    const payment = await onlyPay({ amount: String(offer.amount), asset: offer.asset, pay_to: offer.payTo }, () => wallet.createPayment({ ...required, accepts: [offer] }));
    const { to, value, nonce, validBefore } = payment.payload.authorization;
    if (!same(to, offer.payTo) || String(value) !== String(offer.amount) || !(Number(validBefore) <= Date.now() / 1000 + LONGEST)) throw new Error('something else was signed than the 402 asked; it was not sent');
    signed.push({ nonce, validBefore: Number(validBefore), units: Number(offer.amount), payTo: offer.payTo, tx: null, mayLand });
    onSigned(signed.at(-1));
    return payment;
  }
  const first = (a, name) => {
    signed.at(-1).tx = a.tx;
    const real = a.json !== null && typeof a.json === 'object' && lower(a.body).includes(lower(seller.about));
    return say(name, a.status === 200 && Boolean(a.tx) && real, a.status !== 200 ? told(a) : !a.tx ? 'an answer without a transaction' : real ? 'an answer and its transaction' : 'a transaction, but not the answer to what was asked');
  };

  const { wrong, offer, required, there } = await offersOf(seller, options);
  if (!say('offer', !wrong, wrong ?? `$${Number(offer.amount) / 1e6}, to our own address`)) return;

  const payment = await sign(offer, required, true), id = newId(), asked = headerOf(payment, id);
  const began = Date.now(), both = await Promise.all([send(seller.url, asked), send(seller.url, asked)]), took = Date.now() - began;
  const got = both.find((a) => a.status === 200) ?? await answer(seller.url, asked);
  if (!first(got, 'bought')) return; // nothing more is signed for a service that takes a payment and gives nothing
  const isSame = (a) => a.status === 200 && a.body === got.body && a.tx === got.tx;
  // "Still running" has no code of its own (lib/payment-retry.js).
  const comeBack = (a) => a.status === 409 && a.wait && [null, 'payment_in_use', 'payment_id_in_use'].includes(a.code);
  const fine = both.every((a) => trouble(a) || isSame(a) || comeBack(a)), two = both.some((a) => a.status === 200 && !isSame(a));
  say('pair', fine && both.some(trouble) ? null : fine, `${both.map(told).join(' and ')}${two ? ', two answers or transactions' : ''}`);
  out.payment = { payment, offer };

  const repeated = (name, a) => say(name, trouble(a) ? null : isSame(a), isSame(a) ? 'the same answer and transaction' : `${told(a)}${a.status === 200 ? ', another answer or transaction' : ''}`);
  const refused = (name, a, code) => say(name, trouble(a) ? null : a.status === 409 && a.code === code, told(a));
  repeated('again', await answer(seller.url, asked));
  repeated('resigned', await answer(seller.url, headerOf(await sign(offer, required, false), id)));
  refused('mismatch', await answer(seller.other, asked), 'request_mismatch');
  refused('used', await answer(seller.other, headerOf({ ...payment, accepted: there }, newId())), 'payment_already_used');

  if (!seller.hangUp) return;
  // Halfway the time a purchase took just now: long enough to arrive, too short for the answer.
  const alone = headerOf(await sign(offer, required, true), newId()), { nonce } = signed.at(-1), after = Math.max(hangUpMs, Math.round(took / 2));
  const left = await send(seller.url, alone, { hangUp: after });
  if (left.status === 200) { signed.at(-1).tx = left.tx; say('hang_up', null, `answered within ${after} ms, before the buyer hung up`); return; }
  const charged = left.status === 0 && chain ? await landed(chain, wallet.address, nonce, sleep) : false;
  first(await answer(seller.url, alone), 'hang_up');
  steps.at(-1).saw = `${left.status === 0 ? `${left.code} after ${after} ms, ${charged ? 'charged all the same' : 'not seen as charged'}` : told(left)}, then ${steps.at(-1).saw}`;
}
// Whether a payment is on the chain within half a minute (or, with nodes that don't answer, a little longer).
async function landed(chain, from, nonce, sleep) {
  const began = Date.now();
  for (let i = 0; i < 10 && Date.now() - began < 45_000; i++) {
    try { if (await chain.used(from, nonce, (await chain.latest()).number)) return true; } catch { /* asked again */ }
    await sleep(3000);
  }
  return false;
}

// A payment that bought something at one service, at another one that asks the same amount for the same address.
async function elsewhere(bought, seller, options) {
  const there = await offerOf(seller, seller.url, options).catch((err) => ({ wrong: `can't be read: ${err.message}` }));
  const fits = there.offer && bought.payment && ['asset', 'payTo', 'amount'].every((k) => same(there.offer[k], bought.payment.offer[k]));
  if (!fits) return { step: 'elsewhere', ok: null, saw: `${seller.name}: ${there.wrong ?? 'another price or address, or nothing was bought'}` };
  const a = await buyerAt(seller, options).answer(seller.url, headerOf({ ...bought.payment.payment, accepted: there.offer }, newId()));
  return { step: 'elsewhere', ok: trouble(a) ? null : a.status === 409 && a.code === 'payment_already_used', saw: `${bought.name}'s payment at ${seller.name}: ${told(a)}` };
}

// What the chain says, once none of the signed payments can land any more: read at a block more than MARGIN seconds after the
// last validBefore. A step per payment that should not have landed, and one for everything that left the wallet. Never throws
// either, and what can't be read takes nothing away from what was. startBalance: the wallet's USDC (in millionths) before the first
// payment, for when no node gives the list of transfers.
async function checkSettled(results, options) {
  try { return await settled(results, options); } catch (err) { return [{ step: 'settled', ok: false, saw: String(err?.message ?? err).slice(0, 200) }]; }
}
async function settled(results, { wallet, chain, fromBlock, startBalance = null, sleep = wait, tries = 80, everyMs = 10_000 }) {
  const signed = results.flatMap((r) => r.signed.map((s) => ({ ...s, name: r.name })));
  if (!signed.length) return [];
  const until = Math.max(...signed.map((s) => s.validBefore)) + MARGIN;
  let block = null, why = null;
  for (let i = 0; ; i++) {
    try { block = await chain.latest(); } catch (err) { why = err; }
    if (block?.time > until || i >= tries) break;
    await sleep(everyMs);
  }
  if (!(block?.time > until)) return [{ step: 'settled', ok: false, saw: block ? 'Base did not get far enough to say it' : why.message }];
  const steps = [], tell = async (ask) => { try { return { is: await ask() }; } catch (err) { return { wrong: err.message }; } };
  for (const s of signed) {
    const { is, wrong } = await tell(() => chain.used(wallet.address, s.nonce, block.number));
    s.used = is ?? null;
    if (wrong) steps.push({ name: s.name, step: 'settled', ok: false, saw: `whether payment ${s.nonce} was used: ${wrong}` });
    else if (!s.mayLand) steps.push({ name: s.name, step: 'not_charged', ok: !s.used, saw: s.used ? 'the second signature WAS charged' : `the second signature was not used, and can't be any more (block ${block.number})` });
    else if (!s.used) steps.push({ name: s.name, step: 'charged', ok: !s.tx, saw: s.tx ? 'the service names a transaction, but the payment was not used' : 'the payment was not used: nothing was charged' });
  }
  const due = signed.filter((s) => s.mayLand && (s.used ?? Boolean(s.tx))), purchases = `${due.length} purchase${due.length === 1 ? '' : 's'}`;
  const usd = (units) => `$${units / 1e6}`, sum = (list) => list.reduce((n, t) => n + t.units, 0);
  const { is: left, wrong } = await tell(() => chain.sent(wallet.address, fromBlock, block.number));
  if (left) {
    const key = (tx, units, to) => `${lower(tx)} ${units} ${lower(to)}`, want = due.map((s) => key(s.tx, s.units, s.payTo)).sort(), were = left.map((t) => key(t.tx, t.units, t.to)).sort();
    steps.push({ step: 'left', ok: want.length === were.length && want.every((k, i) => k === were[i]), saw: `${were.length} transfer${were.length === 1 ? '' : 's'}, ${usd(sum(left))}; ${purchases}`, transactions: left.map((t) => t.tx) });
    return steps;
  }
  const { is: now } = startBalance === null ? {} : await tell(() => chain.balance(wallet.address, block.number));
  if (now === undefined) steps.push({ step: 'settled', ok: false, saw: `${wrong}. To look up: what ${wallet.address} sent in blocks ${fromBlock} to ${block.number}; ${purchases}, ${usd(sum(due))}` });
  else steps.push({ step: 'left', ok: startBalance - now === sum(due), saw: `no node gives the list of transfers; the balance went down by ${usd(startBalance - now)}; ${purchases}, ${usd(sum(due))}` });
  return steps;
}

// The most that all of it can cost: every signature charged.
const worstCase = (sellers) => sellers.reduce((n, s) => n + s.units * (s.hangUp ? 3 : 2), 0) / 1e6;

module.exports = { SELLERS, createBaseChain, offersOf, payOnceCheck, elsewhere, checkSettled, worstCase };
