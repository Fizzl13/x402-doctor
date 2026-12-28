// The payment check that a seller orders for its own shop: is a buyer charged once, whatever happens to the request or the answer?
// The same kind of purchase as lib/live-check.js makes at our own services, judged by what any shop may do rather than by our own
// codes, and named after the six public cases of x402#4774 (draft PR x402-foundation/x402#4921, V6-01 to V6-06).
//
// Only a shop that asks for it is bought from in this way. It says so in a file on the paid endpoint's own host, FILE, which also
// names the two requests to send and the address that is paid:
//   { "allow": "x402-doctor.fizzl.eu", "payTo": "0x…", "checks": [ { "request": { "url": "…", "method": "POST", "body": {…} }, "other": { "url": "…" } } ] }
// The file is read again right before the purchase: taking it away stops the check. look() is the free part: it pays nothing, and
// says what stands in the way of the check.
'use strict';

const { buyerAt, signerOf, headerOf, inAnswerTo, newId, checkSettled, trouble, told, read, BASE, USDC, LONGEST } = require('./live-check');
const { readCapped, createGuardedDispatcher } = require('./safe-fetch');

const FILE = '/.well-known/x402-pay-once.json';
const ALLOW = 'x402-doctor.fizzl.eu';
const CAP_USD = 0.1; // the shop's own price for one purchase
// Where a shop tells about itself (RFC 8615, and its OpenAPI file): free by design, so a 200 there is no fault, and nothing to buy.
const ABOUT = /^\/\.well-known\/|\/openapi\.json$/i;
const about = (url) => ABOUT.test(new URL(url).pathname);
const MAX_BODY = 8192, MAX_CHECKS = 20;
const OWN_HOST = /(^|\.)fizzl\.eu\.?$/i;
const USER_AGENT = 'x402-doctor-pay-once/1.0 (+https://x402-doctor.fizzl.eu; a payment check that this shop allowed)';

const ADDRESS = /^0x[0-9a-f]{40}$/i;
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// An address that may be bought from: { url } or { error }.
function targetOf(raw) {
  if (typeof raw !== 'string') return { error: 'give one url' };
  let u;
  try { u = new URL(raw); } catch { return { error: 'url is not a valid URL' }; }
  if (u.protocol !== 'https:') return { error: 'url must be https' };
  if (u.username || u.password) return { error: 'url must not carry a name or a password' };
  if (OWN_HOST.test(u.hostname)) return { error: 'fizzl.eu endpoints are not checked this way' };
  u.hash = '';
  return { url: u.href };
}

// One request of the file as { url, method, body }, or { error }. It stays on the host that gave the file.
function requestOf(raw, origin) {
  if (!isObject(raw)) return { error: 'is missing' };
  const target = targetOf(raw.url);
  if (target.error) return { error: `has a wrong address: ${target.error}` };
  if (new URL(target.url).origin !== origin) return { error: 'is for another host than the one this file is on' };
  const method = raw.method ?? (raw.body === undefined ? 'GET' : 'POST');
  if (!['GET', 'POST'].includes(method)) return { error: 'has another method than GET or POST' };
  if (method === 'GET' && raw.body !== undefined) return { error: 'has a body with GET' };
  if (method === 'GET') return { url: target.url, method };
  const body = JSON.stringify(raw.body ?? {});
  return Buffer.byteLength(body) > MAX_BODY ? { error: `has a body over ${MAX_BODY} bytes` } : { url: target.url, method, body };
}

// What the shop allows for this address: { check: { request, other, payTo } } or { found, problem }.
async function permissionOf(url, { safeFetch }) {
  const { origin } = new URL(url), no = (problem, found = true) => ({ found, problem });
  let res;
  try { res = await safeFetch(origin + FILE, { headers: { 'user-agent': USER_AGENT } }); } catch (err) { return no(`${FILE} can't be read: ${String(err.message).slice(0, 120)}`, false); }
  if (res.redirects.length) return no(`${FILE} redirects; put the file itself there`, false);
  if (res.status !== 200) return no(`${FILE} answers ${res.status}`, false);
  let file = null;
  try { file = JSON.parse(res.text); } catch { /* said below */ }
  if (!isObject(file)) return no(`${FILE} is not JSON`, false);
  if (file.allow !== ALLOW) return no(`"allow" must be "${ALLOW}"`);
  if (!ADDRESS.test(file.payTo ?? '')) return no('"payTo" must be the address on Base that this shop is paid on');
  if (!Array.isArray(file.checks) || !file.checks.length || file.checks.length > MAX_CHECKS) return no(`"checks" must be a list of 1 to ${MAX_CHECKS}`);
  const raw = file.checks.find((c) => targetOf(c?.request?.url).url === url);
  if (!raw) return no('none of "checks" has this url as its "request"');
  const request = requestOf(raw.request, origin), other = requestOf(raw.other, origin);
  if (request.error) return no(`"request" ${request.error}`);
  if (other.error) return no(`"other" ${other.error}`);
  if (request.url === other.url && request.method === other.method && request.body === other.body) return no('"other" is the same as "request"');
  return { found: true, check: { request, other, payTo: file.payTo } };
}

// The 402 of one request: { offer, required, paymentId } as far as they could be read, and problems: what stands in the way.
async function offerAt(ask, { safeFetch, payTo = null }) {
  const no = (code, message, more) => ({ problems: [{ code, message }], ...more });
  let res;
  try {
    res = await safeFetch(ask.url, { method: ask.method, headers: { 'user-agent': USER_AGENT, ...(ask.body && { 'content-type': 'application/json' }) }, ...(ask.body && { body: ask.body }) });
  } catch (err) { return no('unreachable', `can't be reached: ${String(err.message).slice(0, 120)}`); }
  if (res.redirects.length) return no('redirects', 'redirects; name the address where it ends');
  const required = read(res.headers.get('payment-required'));
  if (res.status === 200 && about(ask.url)) return no('discovery_url', 'is where a shop tells about itself, such as its price list, and rightly answers without a payment; give the address of one of its paid routes');
  if (res.status !== 402) return no('no_402', `answers ${res.status} without a payment, not 402`);
  if (!isObject(required) || required.x402Version !== 2 || !Array.isArray(required.accepts)) return no('no_v2', 'sends no x402 v2 PAYMENT-REQUIRED header');
  const declared = required.extensions?.['payment-identifier'];
  const paymentId = !declared ? 'not_offered' : declared.info?.required === true ? 'required' : 'offered';
  const offer = required.accepts.find((a) => a?.network === BASE && a.scheme === 'exact' && same(a.asset, USDC) && (a.extra?.assetTransferMethod ?? 'eip3009') === 'eip3009');
  if (!offer) return no('no_usdc_on_base', 'has no option for USDC on Base (exact, signed with EIP-3009)', { paymentId });
  const problems = [], add = (code, message) => problems.push({ code, message });
  if (!/^\d{1,18}$/.test(String(offer.amount)) || Number(offer.amount) === 0) add('no_price', 'names no price');
  else if (Number(offer.amount) > CAP_USD * 1e6) add('too_dear', `costs $${Number(offer.amount) / 1e6}; this check buys for at most $${CAP_USD}`);
  if (!ADDRESS.test(offer.payTo ?? '')) add('no_pay_to', 'names no address to pay');
  else if (payTo && !same(offer.payTo, payTo)) add('other_pay_to', 'asks to pay another address than "payTo" in the file');
  if (!Number.isInteger(offer.maxTimeoutSeconds) || offer.maxTimeoutSeconds < 1 || offer.maxTimeoutSeconds > LONGEST) add('long_signature', `wants a signature that stays valid for more than ${LONGEST} seconds, or doesn't say how long; the check waits until it has run out`);
  if (paymentId === 'not_offered') add('no_payment_id', 'does not offer a payment id (the payment-identifier extension): a buyer who lost the answer has nothing to ask it back with, so there is nothing to check');
  return { offer, required, paymentId, problems };
}

// The free part. { target, here, there } are for the purchase and are not shown; the rest is what a caller sees (viewOf).
async function look({ url, method }, { safeFetch }) {
  const target = targetOf(url);
  if (target.error) return { form: true, error: target.error };
  if (method !== undefined && !['GET', 'POST'].includes(method)) return { form: true, error: 'method must be GET or POST' };
  const allowed = await permissionOf(target.url, { safeFetch }), { check } = allowed;
  const ask = check?.request ?? { url: target.url, method: method ?? 'GET', ...(method === 'POST' && { body: '{}' }) };
  const [here, there] = await Promise.all([offerAt(ask, { safeFetch, payTo: check?.payTo }), check ? offerAt(check.other, { safeFetch, payTo: check.payTo }) : null]);
  const problems = [
    ...(allowed.problem ? [{ code: allowed.found ? 'file_wrong' : 'no_file', message: allowed.problem }] : []),
    ...here.problems,
    ...(there?.problems ?? []).map((p) => ({ ...p, message: `the other request ${p.message}` })),
  ];
  if (here.offer && there?.offer && String(here.offer.amount) !== String(there.offer.amount)) problems.push({ code: 'other_price', message: 'the other request has another price; one payment has to fit both' });
  return { url: target.url, ask, other: check?.other ?? null, here, there, allowed, problems, ready: !problems.length, usd: here.offer ? Number(here.offer.amount) / 1e6 : null };
}

const EXAMPLE = (url, paid) => ({ allow: ALLOW, payTo: '0x… (the address your 402 asks to be paid on)', checks: [{ request: { url: paid ? url : 'the address of a paid route on this host' }, other: { url: 'another request on this host, at the same price' } }] });
function viewOf(seen) {
  const { here, allowed } = seen;
  return {
    url: seen.url,
    method: seen.ask.method,
    ready: seen.ready,
    payment_id: here.paymentId ?? 'not_known',
    price_usd: seen.usd,
    pay_to: here.offer?.payTo ?? null,
    file: { url: new URL(seen.url).origin + FILE, ok: Boolean(allowed.check), ...(allowed.check ? {} : { example: EXAMPLE(seen.url, !here.problems.some((p) => p.code === 'discovery_url')) }) },
    problems: seen.problems,
    not_seen_without_paying: 'Whether a buyer is charged once: that takes a real purchase.',
  };
}

// A fetch for a shop of someone else: no private address, no more than 2 MB of an answer. What is larger can't be judged.
function guardedFetch({ dispatcher = createGuardedDispatcher(), maxBytes = 2 * 1024 * 1024 } = {}) {
  return async (url, init) => {
    const res = await fetch(url, { ...init, dispatcher }), { text, truncated } = await readCapped(res, maxBytes);
    return { status: res.status, headers: res.headers, text: async () => { if (truncated) throw Object.assign(new Error(`an answer over ${maxBytes} bytes`), { tooBig: true }); return text; } };
  };
}

// What is done, and which of the six public cases it is. V6-04 (the same id on other payment terms) takes a second price or token
// of the shop, which this doesn't buy.
const CASES = { again: 'V6-01', resigned: 'V6-02', not_charged: 'V6-02', mismatch: 'V6-03', kept: 'V6-03', used: 'V6-05', stranger: 'V6-06' };
const ALL_CASES = ['V6-01', 'V6-02', 'V6-03', 'V6-04', 'V6-05', 'V6-06'];

const served = (a) => a.status >= 200 && a.status < 300;
// The words a shop has for "come back in a moment": 202 that says when or names no transaction, 425, and a 409 that says when. While the first purchase runs any 409 is one.
const pauseOf = (a, first = false) => ((a.status === 202 && (!a.tx || a.wait)) || a.status === 425 || (a.status === 409 && (a.wait || first)) ? a.wait ?? 5 : 0);

// Buys once and sends that payment in every way that could charge it twice or give it away. seen: what look() found, ready. wallet
// pays; stranger is a wallet of nobody, without money. Never throws: what was signed is looked up afterwards. Gives { steps, signed }.
async function buyOnce(seen, { onStep = () => {}, ...options }) {
  const out = { name: 'the shop', steps: [], signed: [] };
  const say = (step, ok, saw) => { out.steps.push({ step, ok, saw }); onStep(out.steps.at(-1)); return ok; };
  try { await buy(seen, out.signed, say, options); } catch (err) { say('stopped', null, String(err?.message ?? err).slice(0, 200)); }
  return out;
}
async function buy({ ask, other, here, there }, signed, say, options) {
  const { send, answer, onTime } = buyerAt({}, { userAgent: USER_AGENT, pauseOf, patienceMs: 240_000, ...options }), sign = signerOf(signed, { ...options, onTime });
  const payment = await sign(here.offer, here.required, true), id = newId(), asked = headerOf(payment, id);
  const both = await Promise.all([send(ask, asked), send(ask, asked)]);
  const got = both.find((a) => served(a) && a.status !== 202) ?? both.find((a) => served(a) && !pauseOf(a)) ?? both.find((a) => a.tooBig) ?? await answer(ask, asked, { paid: true }), pending = pauseOf(got, true) > 0;
  Object.assign(signed.at(-1), { tx: got.tx, unread: got.tooBig ? "the answer couldn't be read here" : pending ? 'the shop still said to come back' : null });
  if (!served(got) || pending) { say('bought', trouble(got) || pending ? null : false, `${told(got)}${pending ? ', still told to come back' : ''}`); return; } // nothing more is signed for a shop that gives nothing
  say('bought', Boolean(got.tx && got.body), !got.body ? 'an empty answer' : got.tx ? 'an answer and its transaction' : 'an answer, but no PAYMENT-RESPONSE that names the transaction');

  const isSame = (a) => served(a) && a.body === got.body && a.tx === got.tx;
  // 202 for this very payment: the shop took it and is still at work. Then what it gives can change until it is ready.
  const ofThis = (a) => Boolean(a.tx) && a.tx === got.tx, early = (a) => a.status === 202 && got.status !== 202 && ofThis(a), moves = (a) => a.status === 202 && got.status === 202 && ofThis(a) && !isSame(a);
  const cant = (a) => trouble(a) || pauseOf(a) || a.status === 500 || moves(a); // nothing is known: it was out of order, or still at work
  const two = both.some((a) => served(a) && !isSame(a) && !early(a) && !moves(a) && (!pauseOf(a) || (a.tx && !ofThis(a)))), again = both.some((a) => a.status === 402);
  const fine = !two && both.every((a) => cant(a) || isSame(a) || early(a) || pauseOf(a, true));
  say('pair', !fine ? false : both.some((a) => trouble(a) || a.status === 500 || moves(a)) ? null : true, `${both.map(told).join(' and ')}${two ? ', two different answers' : ''}${again ? ', told to pay again for a payment that was taken' : ''}`);

  // The same answer again. For a new signature a refusal is right too: then the buyer knows that this id has been paid.
  const repeated = (step, a, { refusal = false } = {}) => {
    if (got.status === 202 && served(a) && a.status !== 202 && ofThis(a)) Object.assign(got, { status: a.status, body: a.body }); // ready now
    const no = refusal && a.status >= 400 && a.status < 500 && a.status !== 402 && !pauseOf(a) && a.status !== 429;
    say(step, isSame(a) || no ? true : cant(a) ? null : false, isSame(a) ? 'the same answer and transaction' : no ? `refused: ${told(a)}` : `${told(a)}${served(a) ? ', another answer or transaction' : a.status === 402 ? ', told to pay again' : ''}`);
  };
  // Nothing may be given. payAgain: whether a bare 402 will do; to a buyer who used an id before, it says "sign once more".
  const refused = (step, a, { payAgain = true } = {}) => {
    const given = a.status < 400 && a.status > 0 && !pauseOf(a) || Boolean(a.tx) || (got.body && a.body === got.body);
    say(step, given ? false : cant(a) ? null : a.status === 402 && !payAgain ? false : true, `${told(a)}${given ? ', and it gave something' : a.status === 402 ? ', asks for a payment' : ''}`);
  };
  repeated('again', await answer(ask, asked));
  repeated('resigned', await answer(ask, headerOf(await sign(here.offer, here.required, false), id)), { refusal: true });
  refused('mismatch', await answer(other, headerOf(inAnswerTo(there, payment), id)), { payAgain: false });
  refused('used', await answer(other, headerOf(inAnswerTo(there, payment), newId())));
  // Not in signed: that wallet is empty and its key is thrown away.
  refused('stranger', await answer(ask, headerOf(await signerOf([], { wallet: options.stranger, onTime })(here.offer, here.required, false), id)));
  repeated('kept', await answer(ask, asked));
}

// Where the chain is before anything is signed. Throws, with nothingSigned, when no node says it.
async function firstBlock({ chain, sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)) }) {
  for (const ms of [2000, 5000, 15_000]) {
    try { return await chain.latest(); } catch { await sleep(ms); }
  }
  try { return await chain.latest(); } catch (err) { throw Object.assign(err, { nothingSigned: true }); }
}
// The whole check: the purchase, and then what Base says once none of the signed payments can land any more.
async function payOnce(seen, options) {
  const fromBlock = (await firstBlock(options)).number, bought = await buyOnce(seen, options);
  const end = await checkSettled([bought], { ...options, fromBlock, onlyTo: seen.here.offer.payTo });
  for (const s of end) options.onStep?.(s);
  return gradeOf([...bought.steps, ...end.map(({ step, ok, saw, transactions, charged }) => ({ step, ok, saw, ...(transactions && { transactions, charged }) }))]);
}

// pass: everything was seen to be right. fail: something was seen to be wrong. incomplete: the rest.
const wordOf = (oks) => (oks.includes(false) ? 'fail' : !oks.length || oks.includes(null) ? 'incomplete' : 'pass');
function gradeOf(steps) {
  const left = steps.find((s) => s.step === 'left'), oksOf = (c) => steps.filter((s) => CASES[s.step] === c).map((s) => s.ok);
  return {
    result: wordOf(steps.map((s) => s.ok)),
    charged_times: left?.charged ?? null,
    cases: Object.fromEntries(ALL_CASES.map((c) => [c, oksOf(c).length ? wordOf(oksOf(c)) : 'not_tried'])),
    steps: steps.map(({ transactions, charged, ...s }) => ({ ...s, ...(CASES[s.step] && { case: CASES[s.step] }) })),
    transactions: left?.transactions ?? [],
  };
}

module.exports = { look, viewOf, payOnce, buyOnce, gradeOf, guardedFetch, targetOf, permissionOf, FILE, ALLOW, CAP_USD, USER_AGENT };
