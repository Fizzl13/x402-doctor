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
//   hang_up   another purchase: the buyer hangs up before the answer, and asks for it once the chain says that it was charged
// After that the chain has the last word (settled): which authorizations were used, and what left the wallet.
// In a step ok is true (seen to be right), false (wrong), or null: it couldn't be tried or read, so nothing is known.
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

// about: what the answer has to be about, in the field that names() reads (a receipt in it names our own address and more).
// other: the same route for something else, at the same price. hangUp: a third one, so that the service has the work still to do
// (x402 Doctor keeps a check for ten minutes). units: the most a payment here may be, in millionths of USDC.
const signal = (pair) => `https://ichimoku-signal.fizzl.eu/signal/${pair}`;
const check = (url) => `https://x402-doctor.fizzl.eu/api/v1/preflight?url=${encodeURIComponent(url)}`, screen = (address) => `https://presign-guard.fizzl.eu/v1/screen?address=${address}`, pay = (url) => `https://buy.fizzl.eu/v1/pay?url=${encodeURIComponent(url)}`;
const CHECKED = 'https://presign-guard.fizzl.eu/v1/check';
const SELLERS = [
  { name: 'x402 Doctor', url: check(CHECKED), about: CHECKED, names: (a) => a.url, other: check(signal('BTC-USDT')), hangUp: { url: check(signal('ETH-USDT')), about: signal('ETH-USDT') }, payTo: HOUSE, units: 1000 },
  { name: 'Presign Guard', url: screen(HOUSE), about: HOUSE, names: (a) => a.address?.address, other: screen(BUY), payTo: HOUSE, units: 10000 },
  { name: 'Ichimoku Signal', url: signal('BTC-USDT'), about: 'BTC-USDT', names: (a) => a.pair, other: signal('ETH-USDT'), payTo: HOUSE, units: 10000 },
  { name: 'Fizzl Pay', method: 'POST', url: pay(signal('BTC-USDT')), about: 'BTC-USDT', names: (a) => a.answer?.pair, other: pay(signal('ETH-USDT')), payTo: BUY, units: 12000 },
];

const lower = (v) => String(v ?? '').toLowerCase();
const same = (a, b) => lower(a) === lower(b);
const parsed = (text) => { try { return JSON.parse(text); } catch { return null; } };
const read = (header) => (header ? parsed(Buffer.from(header, 'base64').toString('utf8')) : null);
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const reason = (err) => String(err?.message ?? err).slice(0, 200);
// A service's own word for a refusal. It is printed, so only letters: no payment id or signature that a service sends back.
const wordOf = (v) => (v === undefined || v === null ? null : typeof v === 'string' && /^[a-z]+(_[a-z]+){0,9}$/i.test(v) && v.length <= 80 ? v : 'a code that is no word');
const newId = () => `live_${randomBytes(12).toString('hex')}`;
const headerOf = (payment, id) => {
  const p = structuredClone(payment);
  p.extensions = appendPaymentIdentifierToExtensions({ 'payment-identifier': { info: { required: false } }, ...p.extensions }, id);
  return { 'payment-signature': Buffer.from(JSON.stringify(p)).toString('base64') };
};

// A payment as an answer to another 402: everything in it as that one asks, except what was signed. With the terms of the first 402
// it could be refused for those, and nobody would have looked at the payment.
const inAnswerTo = ({ offer, required }, payment) => ({ ...payment, accepted: offer, resource: required.resource, extensions: required.extensions });

// Reads Base at one block, so that what is said about several payments is about the same moment. rpcs: tried in this order, and
// all of them again after each of the pauses: what was paid can't be asked again without paying again.
function createBaseChain({ rpcs = RPCS[BASE], asset = USDC, fetch = globalThis.fetch, sleep = wait, pauses = [2000, 5000, 15_000] } = {}) {
  async function at(rpc, method, params) {
    const res = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
    const { result, error } = await res.json();
    if (result === undefined || result === null) throw new Error(error?.message || `HTTP ${res.status}`);
    return result;
  }
  const none = (method, why) => new Error(`no node of Base answers ${method}: ${why?.message}`);
  // understand: makes the answer of it, or throws when this node's answer can't be right; then the next one is asked.
  async function once(method, params, understand) {
    let why;
    for (const rpc of rpcs) {
      try { return understand(await at(rpc, method, params)); } catch (err) { why = err; }
    }
    throw none(method, why);
  }
  async function ask(method, params, understand) {
    for (const ms of pauses) {
      try { return await once(method, params, understand); } catch { await sleep(ms); }
    }
    return once(method, params, understand);
  }
  const hex = (n) => `0x${n.toString(16)}`, word = (v) => lower(v).replace(/^0x/, '').padStart(64, '0');
  const call = (data, block) => ask('eth_call', [{ to: asset, data }, hex(block)], (v) => { if (!/^0x[0-9a-f]{64}$/i.test(v)) throw new Error('no number'); return BigInt(v); });
  return {
    // The newest block that any of them has: one that stands still would keep the end waiting for ever.
    latest: async () => {
      const all = await Promise.allSettled(rpcs.map((rpc) => at(rpc, 'eth_getBlockByNumber', ['latest', false])));
      const blocks = all.filter((r) => r.status === 'fulfilled').map(({ value: b }) => ({ number: Number(b.number), time: Number(b.timestamp) })).filter((b) => b.number > 0 && b.time > 0);
      if (!blocks.length) throw none('eth_getBlockByNumber', all.at(-1).reason);
      return blocks.reduce((a, b) => (b.number > a.number ? b : a));
    },
    used: async (from, nonce, block) => (await call(`${AUTHORIZATION_STATE}${word(from)}${word(nonce)}`, block)) === 1n,
    balance: async (from, block) => Number(await call(`${BALANCE_OF}${word(from)}`, block)),
    // What left this wallet. Not transfers of nothing: anyone can make those in somebody else's name. Few free nodes answer
    // this for more than a hundred blocks. A node that is behind gives what it has: fewer than atLeast (to this address) is not the list.
    sent: (from, first, last, atLeast = 0, to = null) => ask('eth_getLogs', [{ address: asset, fromBlock: hex(first), toBlock: hex(last), topics: [TRANSFER, `0x${word(from)}`] }], (logs) => {
      const list = logs.map((l) => ({ to: `0x${l.topics[2].slice(-40)}`, units: Number(BigInt(l.data)), tx: l.transactionHash })).filter((t) => t.units > 0);
      if (list.filter((t) => !to || same(t.to, to)).length < atLeast) throw new Error('a list that misses transfers');
      return list;
    }),
  };
}

// Lost, or a service (or what stands in front of it) that can't do it now. 500 isn't: then it broke on this request.
const trouble = ({ status }) => status === 0 || status === 429 || (status > 500 && status < 600);

// The 402 of a route, and whether it asks what it should: USDC on Base, to our own address, for no more than its price, with a
// signature that runs out soon. { offer, required }, or { wrong, ok } with ok null when the service couldn't be asked. Nothing is
// signed before this.
async function offerOf(seller, url, { fetch = globalThis.fetch, sleep = wait, userAgent }) {
  let res, lost;
  const down = () => trouble(res) || res.status === 500; // nothing was sent that it could break on
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(5000);
    try {
      res = await fetch(url, { method: seller.method ?? 'GET', headers: { 'user-agent': userAgent }, redirect: 'error', signal: AbortSignal.timeout(60_000) });
      await res.arrayBuffer().catch(() => {});
      if (!down()) break;
    } catch (err) { res = null; lost = err.message; }
  }
  if (!res || down()) return { ok: null, wrong: res ? `is out of order: ${res.status}` : `can't be reached: ${lost}` };
  if (res.status === 409) return { ok: null, wrong: "doesn't sell this now: 409" }; // Fizzl Pay, after a seller failed it
  const no = (wrong) => ({ ok: false, wrong }), required = read(res.headers.get('payment-required'));
  if (res.status !== 402 || !required) return no(`answers ${res.status} without a payment, not a 402 with its price`);
  const offer = (Array.isArray(required.accepts) ? required.accepts : []).find((a) => a?.network === BASE && a.scheme === 'exact' && (a.extra?.assetTransferMethod ?? 'eip3009') === 'eip3009');
  if (!offer) return no('has no option for USDC on Base');
  if (!same(offer.asset, USDC)) return no('asks another token than USDC');
  if (!same(offer.payTo, seller.payTo)) return no('asks to pay another address than ours');
  if (!/^\d{1,9}$/.test(String(offer.amount)) || Number(offer.amount) > seller.units || Number(offer.amount) === 0) return no(`asks another price than from 1 to ${seller.units} millionths of USDC`);
  const seconds = offer.maxTimeoutSeconds;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > LONGEST) return no(`wants a signature that stays valid for longer than ${LONGEST} seconds, or doesn't say how long`);
  if (!required.extensions?.['payment-identifier']) return no('does not say that it takes a payment id');
  return { offer, required };
}

// Both requests of a seller: { offer, required, there } (there: the other one, { offer, required }) or { wrong, ok }.
async function offersOf(seller, how) {
  const [here, there] = await Promise.all([seller.url, seller.other].map((url) => offerOf(seller, url, how)));
  const no = [here, there].find((o) => o.ok === false) ?? [here, there].find((o) => o.wrong);
  if (no) return no;
  return same(here.offer.amount, there.offer.amount) ? { ...here, there } : { ok: false, wrong: 'asks another price for the other request' };
}

const later = (a) => a.status === 409 && a.wait; // told to come back
// Retry-After in seconds: a number, or a date.
const waitOf = (v) => Number(v) || Math.max(1, Math.ceil((Date.parse(v) - Date.now()) / 1000)) || null;
const told = (a) => `${a.status || 'no answer'}${a.code ? ` ${a.code}` : ''}`;
// Sends paid requests to one service. An answer is { status, body, json, code, tx, wait }; status 0 is none. After maxMs nothing
// is asked again, and the next thing to do throws: a service that hangs doesn't keep the others and the chain waiting.
function buyerAt(seller, { fetch = globalThis.fetch, sleep = wait, userAgent, answerMs = 90_000, tries = 8, patienceMs = 0, maxMs = 300_000, pauseOf = (a) => (later(a) ? a.wait : 0) }) {
  const end = Date.now() + maxMs, late = () => Date.now() >= end;
  const onTime = () => { if (late()) throw new Error('it took too long, so the rest was not tried'); };
  // url: an address, or a whole request { url, method, body } (lib/pay-once.js: a shop says itself what to ask).
  async function send(url, headers, { hangUp = null } = {}) {
    const ask = typeof url === 'string' ? { url, method: seller.method } : url;
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), hangUp ?? answerMs);
    let tx = null;
    try {
      const res = await fetch(ask.url, { method: ask.method ?? 'GET', headers: { 'user-agent': userAgent, ...(ask.body && { 'content-type': 'application/json' }), ...headers }, ...(ask.body && { body: ask.body }), redirect: 'error', signal: stop.signal });
      const settled = read(res.headers.get('payment-response'));
      tx = settled?.success ? settled.transaction : null;
      const body = await res.text(), json = parsed(body);
      return { status: res.status, body, json, code: wordOf(json?.code ?? settled?.errorReason), tx, wait: waitOf(res.headers.get('retry-after')) };
    } catch (err) {
      if (err.tooBig) return { status: 0, body: '', json: null, code: 'an answer too large to read', tx, wait: null, tooBig: true };
      return { status: 0, body: '', json: null, code: err.name === 'AbortError' ? (hangUp === null ? 'no answer in time' : 'hung up') : 'no connection', tx: null, wait: null };
    } finally { clearTimeout(timer); }
  }
  // The same request until it isn't told to come back in a moment. After trouble it is sent twice more. paid: it is for what this
  // payment buys, so it is sent at least once, also when the time is over: else nobody asked for what was charged. pauseOf: the
  // seconds an answer asks to wait, or 0; it hears of paid too. patienceMs: how long what was paid for is waited for, when that is
  // longer than tries; then no more often than every five seconds.
  async function answer(url, headers, { paid = false } = {}) {
    if (!paid) onTime();
    for (let i = 0, troubles = 0, waited = 0; ; i++) {
      const a = await send(url, headers), pause = a.tooBig ? 0 : Math.min(pauseOf(a, paid), 30);
      const seconds = (pause && i >= tries ? Math.max(pause, 5) : pause) || (trouble(a) && ++troubles <= 2 ? 5 : 0);
      if (!seconds || (i >= tries && !(paid && waited < patienceMs)) || late()) return a;
      waited += seconds * 1000;
      await sleep(seconds * 1000);
    }
  }
  return { send, answer, onTime };
}

// good: what was seen is right. Else it is wrong, unless the service was out of order or still said to come back.
const verdict = (good, a) => (good ? true : trouble(a) || later(a) ? null : false);
// "Come back in a moment" while a purchase runs, or while the service can't look it up. null: a service that still says that
// without a code.
const COME_BACK = [null, 'payment_in_use', 'payment_id_in_use', 'payment_open', 'payment_unknown'];

// wallet: createSpotWallet() of lib/spot-wallet.js. Gives { name, steps, signed, payment } and never throws, so that what was
// signed is always looked up afterwards. A step is { step, ok, saw }, and onStep hears of each one at once; signed is for
// checkSettled(): { nonce, validBefore, units, payTo, tx, mayLand }, and onSigned hears of each one before it is sent; payment is
// for elsewhere(). chain: to see whether a buyer who hung up was charged.
async function payOnceCheck(seller, { onStep = () => {}, ...options }) {
  const out = { name: seller.name, steps: [], signed: [], payment: null };
  const say = (step, ok, saw) => { out.steps.push({ step, ok, saw }); onStep(out.steps.at(-1)); return ok; };
  try { await buy(seller, out, say, options); } catch (err) { say('stopped', null, reason(err)); }
  return out;
}
// Signs a payment for the terms of one 402 and writes it down in signed before anyone gets it.
function signerOf(signed, { wallet, onSigned = () => {}, onTime = () => {} }) {
  return async function sign(offer, required, mayLand) {
    onTime();
    const payment = await onlyPay({ amount: String(offer.amount), asset: offer.asset, pay_to: offer.payTo }, () => wallet.createPayment({ ...required, accepts: [offer] }));
    const { to, value, nonce, validBefore } = payment.payload.authorization;
    if (!same(to, offer.payTo) || String(value) !== String(offer.amount) || !(Number(validBefore) <= Date.now() / 1000 + LONGEST)) throw new Error('something else was signed than the 402 asked; it was not sent');
    signed.push({ nonce, validBefore: Number(validBefore), units: Number(offer.amount), payTo: offer.payTo, tx: null, mayLand });
    onSigned(signed.at(-1));
    return payment;
  };
}
async function buy(seller, out, say, options) {
  const { wallet, chain, onSigned, sleep = wait, hangUpMs = 500 } = options;
  const { signed } = out, { send, answer, onTime } = buyerAt(seller, options);
  const sign = signerOf(signed, { wallet, onSigned, onTime });
  // What the payment that was signed last bought: { ok, saw }.
  const bought = (a, about) => {
    signed.at(-1).tx = a.tx;
    const real = a.json !== null && typeof a.json === 'object' && same(seller.names(a.json), about);
    if (a.status === 409 && !a.code && !a.wait) return { ok: null, saw: "409, it doesn't sell this now" }; // as in offerOf; when it was charged, the chain says so
    return { ok: verdict(a.status === 200 && Boolean(a.tx) && real, a), saw: a.status !== 200 ? told(a) : !a.tx ? 'an answer without a transaction' : real ? 'an answer and its transaction' : 'a transaction, but not the answer to what was asked' };
  };

  const { ok, wrong, offer, required, there } = await offersOf(seller, options);
  if (!say('offer', wrong ? ok : true, wrong ?? `$${Number(offer.amount) / 1e6}, to our own address`)) return;

  const payment = await sign(offer, required, true), id = newId(), asked = headerOf(payment, id);
  const both = await Promise.all([send(seller.url, asked), send(seller.url, asked)]);
  const got = both.find((a) => a.status === 200) ?? await answer(seller.url, asked, { paid: true }), first = bought(got, seller.about);
  if (!say('bought', first.ok, first.saw)) return; // nothing more is signed for a service that takes a payment and gives nothing
  const isSame = (a) => a.status === 200 && a.body === got.body && a.tx === got.tx;
  const fine = both.every((a) => trouble(a) || isSame(a) || (later(a) && COME_BACK.includes(a.code))), two = both.some((a) => a.status === 200 && !isSame(a));
  say('pair', fine && both.some(trouble) ? null : fine, `${both.map(told).join(' and ')}${two ? ', two answers or transactions' : ''}${both.some((a) => a.status === 402) ? ', told to pay again for a payment that is charged' : ''}`);
  out.payment = { payment, offer };

  const repeated = (name, a) => say(name, verdict(isSame(a), a), isSame(a) ? 'the same answer and transaction' : `${told(a)}${a.status === 200 ? ', another answer or transaction' : ''}`);
  const refused = (name, a, code) => say(name, verdict(a.status === 409 && a.code === code, a), told(a));
  repeated('again', await answer(seller.url, asked));
  repeated('resigned', await answer(seller.url, headerOf(await sign(offer, required, false), id)));
  refused('mismatch', await answer(seller.other, headerOf(inAnswerTo(there, payment), id)), 'request_mismatch');
  refused('used', await answer(seller.other, headerOf(inAnswerTo(there, payment), newId())), 'payment_already_used');

  if (!seller.hangUp) return;
  onTime();
  const own = await offerOf(seller, seller.hangUp.url, options);
  if (own.wrong) { say('hang_up', own.ok, own.wrong); return; }
  const alone = headerOf(await sign(own.offer, own.required, true), newId()), { nonce } = signed.at(-1);
  const left = await send(seller.hangUp.url, alone, { hangUp: hangUpMs }), gone = left.status === 0 && left.code === 'hung up';
  // Only a payment that the chain saw while nobody was waiting for the answer shows anything.
  const charged = gone && await landed(chain, wallet.address, nonce, sleep);
  const end = bought(left.status === 200 ? left : await answer(seller.hangUp.url, alone, { paid: true }), seller.hangUp.about);
  say('hang_up', end.ok && !charged ? null : end.ok, `${gone ? `hung up after ${hangUpMs} ms, ${charged ? 'charged all the same' : 'not seen as charged'}, then ` : left.status === 200 ? 'answered before the buyer hung up: ' : `${told(left)}, then `}${end.saw}`);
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
// Never throws either: what was signed still has to be looked up.
async function elsewhere(bought, seller, options) {
  const said = (ok, saw) => ({ step: 'elsewhere', ok, saw });
  try { return await usedThere(bought, seller, options, said); } catch (err) { return said(null, `${seller.name}: ${reason(err)}`); }
}
async function usedThere(bought, seller, options, said) {
  if (!bought.payment) return said(null, `${seller.name}: nothing was bought at ${bought.name}`);
  const there = await offerOf(seller, seller.url, options);
  if (there.wrong) return said(there.ok, `${seller.name} ${there.wrong}`);
  if (!['asset', 'payTo', 'amount'].every((k) => same(there.offer[k], bought.payment.offer[k]))) return said(null, `${seller.name}: another price or address`);
  const a = await buyerAt(seller, options).answer(seller.url, headerOf(inAnswerTo(there, bought.payment.payment), newId()));
  return said(verdict(a.status === 409 && a.code === 'payment_already_used', a), `${bought.name}'s payment at ${seller.name}: ${told(a)}`);
}

// What the chain says, once none of the signed payments can land any more: read at a block more than MARGIN seconds after the
// last validBefore. A step per payment that should not have landed or that gave no answer, and one for everything that left the
// wallet. Never throws either, and what can't be read takes nothing away from what was. startBalance: the wallet's USDC (in
// millionths) before the first payment, for when no node gives the list of transfers. onlyTo: what went to other addresses, or was
// not signed here, is not this shop's: an older payment of this wallet can land meanwhile. unread: why the answer to a
// payment can't be judged; nothing is said about it then.
async function checkSettled(results, options) {
  try { return await settled(results, options); } catch (err) { return [{ step: 'settled', ok: null, saw: reason(err) }]; }
}
async function settled(results, { wallet, chain, fromBlock, startBalance = null, sleep = wait, maxMs = 1_200_000, tries = 100, everyMs = 10_000, onlyTo = null }) {
  const signed = results.flatMap((r) => r.signed.map((s) => ({ ...s, name: r.name })));
  if (!signed.length) return [];
  const until = Math.max(...signed.map((s) => s.validBefore)) + MARGIN, end = Date.now() + maxMs, late = () => Date.now() >= end;
  let block = null, why = null;
  for (let i = 0; ; i++) {
    try { block = await chain.latest(); } catch (err) { why = err; }
    if (block?.time > until || late() || i >= tries) break;
    await sleep(everyMs);
  }
  if (!(block?.time > until)) return [{ step: 'settled', ok: null, saw: block ? 'Base did not get far enough to say it' : why.message }];
  const steps = [], tell = async (ask) => { if (late()) return { lost: 'it took too long' }; try { return { is: await ask() }; } catch (err) { return { lost: err.message }; } };
  for (const s of signed) {
    const { is, lost } = await tell(() => chain.used(wallet.address, s.nonce, block.number)), say = (step, ok, saw) => steps.push({ name: s.name, step, ok, saw });
    s.used = is ?? null;
    if (lost) say('settled', null, `whether payment ${s.nonce} was used: ${lost}`);
    else if (!s.mayLand) say('not_charged', !s.used, s.used ? 'the second signature WAS charged' : `the second signature was not used, and can't be any more (block ${block.number})`);
    else if (!s.used) say('charged', !s.tx, s.tx ? 'the service names a transaction, but the payment was not used' : 'the payment was not used: nothing was charged');
    else if (!s.tx) say('charged', s.unread ? null : false, s.unread ? `charged; ${s.unread}` : 'charged, and the buyer never got its answer and transaction');
  }
  const due = signed.filter((s) => s.mayLand && (s.used ?? Boolean(s.tx))), purchases = `${due.length} purchase${due.length === 1 ? '' : 's'}`;
  const usd = (units) => `$${units / 1e6}`, sum = (list) => list.reduce((n, t) => n + t.units, 0);
  const { is: left, lost } = await tell(() => chain.sent(wallet.address, fromBlock, block.number, signed.filter((s) => s.used ?? (onlyTo && s.tx)).length, onlyTo));
  if (left && onlyTo) {
    // Each signature can be charged once, so what this shop took is counted by them. The list shows whether the transactions it named are real.
    const mine = left.filter((t) => same(t.to, onlyTo)), named = due.filter((s) => s.tx), isIn = (s) => mine.some((t) => same(t.tx, s.tx) && t.units === s.units);
    const known = signed.every((s) => s.used !== null), charged = signed.filter((s) => s.used).length, exact = mine.length === charged;
    steps.push({ step: 'left', ok: !named.every(isIn) || charged > due.length ? false : known && !signed.some((s) => s.unread) ? true : null, saw: `charged ${charged} time${charged === 1 ? '' : 's'}; ${purchases}${named.every(isIn) ? '' : ", and the transaction it names isn't that payment"}`, charged: known ? charged : null, transactions: (exact ? mine : named.filter(isIn)).map((t) => t.tx) });
    return steps;
  }
  if (left) {
    const key = (tx, units, to) => `${lower(tx)} ${units} ${lower(to)}`, want = due.map((s) => key(s.tx, s.units, s.payTo)).sort(), were = left.map((t) => key(t.tx, t.units, t.to)).sort();
    steps.push({ step: 'left', ok: want.length === were.length && want.every((k, i) => k === were[i]), saw: `${were.length} transfer${were.length === 1 ? '' : 's'}, ${usd(sum(left))}; ${purchases}`, transactions: left.map((t) => t.tx) });
    return steps;
  }
  const { is: now } = startBalance === null ? {} : await tell(() => chain.balance(wallet.address, block.number));
  if (now === undefined) steps.push({ step: 'settled', ok: null, saw: `${lost}. To look up: what ${wallet.address} sent in blocks ${fromBlock} to ${block.number}; ${purchases}, ${usd(sum(due))}` });
  // Less than that: somebody sent this wallet something meanwhile, which anyone can, and then the balance shows nothing.
  else steps.push({ step: 'left', ok: startBalance - now === sum(due) || (startBalance - now > sum(due) ? false : null), saw: `no node gives the list of transfers; the balance went down by ${usd(startBalance - now)}; ${purchases}, ${usd(sum(due))}` });
  return steps;
}

// The most that all of it can cost: every signature charged.
const worstCase = (sellers) => sellers.reduce((n, s) => n + s.units * (s.hangUp ? 3 : 2), 0) / 1e6;

module.exports = { SELLERS, createBaseChain, offersOf, payOnceCheck, elsewhere, checkSettled, worstCase, buyerAt, signerOf, headerOf, inAnswerTo, newId, trouble, later, told, read, BASE, USDC, LONGEST, COME_BACK };
