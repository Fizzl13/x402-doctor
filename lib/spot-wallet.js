// The spot-buy wallet (the key in SPOT_BUY_KEY): an x402 client that pays only x402 "exact" on Base, at most capUsd a
// payment, and the wallet's USDC balance on Base read from the chain. Used by scripts/spot-buy.js and
// scripts/index-payment.js.

const { NETWORKS } = require('./networks');
const { createGuardedDispatcher } = require('./safe-fetch');

const BASE = 'eip155:8453';

async function usdcBalance(address, rpc) {
  const data = `0x70a08231${address.slice(2).toLowerCase().padStart(64, '0')}`;
  const res = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: NETWORKS[BASE].usdc, data }, 'latest'] }), signal: AbortSignal.timeout(15000) });
  const j = await res.json();
  if (!j.result) throw new Error(j.error?.message || 'no result');
  return Number(BigInt(j.result));
}

// A fetch that remembers the payment header of the last request that carried one, so a replay test can send the
// same payment once more ("Five Attacks on x402", arXiv 2605.11781, attack II). last() is a new object per payment.
// The payment header of one request in flight: withPayment(fn) runs fn (a payFetch call) and returns
// { payment, result } or throws with err.payment, the header that call sent, also when it was sent and the seller
// then failed or hung. Per request (AsyncLocalStorage), so two purchases at once never see each other's header (Fizzl
// Buy reads its own authorization's nonce from it to find the transaction that settled it, lib/buy/base-payment.js).
const { AsyncLocalStorage } = require('node:async_hooks');
const paymentScope = new AsyncLocalStorage();
function notePayment(payment) {
  const scope = paymentScope.getStore();
  if (scope) scope.payment = payment;
}
async function withPayment(fn) {
  const scope = { payment: null };
  const outer = paymentScope.getStore(); // a withPayment around this one hears of the payment too
  try {
    const result = await paymentScope.run(scope, fn);
    return { payment: scope.payment, result };
  } catch (err) {
    if (err && typeof err === 'object') { try { err.payment = scope.payment ?? err.payment ?? null; } catch { /* frozen */ } }
    throw err;
  } finally {
    if (outer && scope.payment) outer.payment = scope.payment;
  }
}
function recordPayments(baseFetch = fetch) {
  let last = null;
  const recording = (input, init) => {
    const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
    const name = headers.has('payment-signature') ? 'payment-signature' : headers.has('x-payment') ? 'x-payment' : null;
    if (name) {
      last = { name, value: headers.get(name) };
      notePayment(last);
    }
    return baseFetch(input, init);
  };
  return { fetch: recording, last: () => last };
}

// The requirement the wallet pays: x402 "exact" on Base. With eip3009Only, not one that asks for Permit2
// (extra.assetTransferMethod "permit2"): Fizzl Buy finds its own payment on chain by the EIP-3009 nonce it signed
// (lib/buy/base-payment.js), which a Permit2 payment has not, so such a purchase could never be recorded.
const METHOD_REFUSED = 'x402_payment_method_refused';
function pickRequirement(accepts, { eip3009Only = false } = {}) {
  return (accepts || []).find((a) => (a.network === BASE || a.network === 'base') && a.scheme === 'exact'
    && (!eip3009Only || (a.extra?.assetTransferMethod ?? 'eip3009') === 'eip3009'));
}

// What a payment may sign, bound to what was checked just before it: onlyPay({ amount, asset, pay_to }, fn) runs fn (a
// payFetch call), and within it the wallet signs only a requirement for that token, to that address, at that amount
// (in the token's units) or less. A seller can answer the paying request with another 402 than the one the preflight
// saw: another price, or an address the sanctions screen never looked at. That throws before anything is signed.
const TERMS_CHANGED = 'x402_terms_changed';
const termsScope = new AsyncLocalStorage();
const onlyPay = (terms, fn) => termsScope.run(terms, fn);
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
// The price is amount in x402 v2 and maxAmountRequired in v1. A seller can send both: every one it names must fit, so
// it doesn't matter which one the client signs.
function withinTerms(accept, terms) {
  const amounts = [accept?.amount, accept?.maxAmountRequired].filter((v) => v !== undefined);
  return amounts.length > 0 && /^\d+$/.test(String(terms.amount)) && amounts.every((v) => /^\d+$/.test(String(v)) && BigInt(v) <= BigInt(terms.amount))
    && Boolean(terms.pay_to) && same(accept.payTo, terms.pay_to) && Boolean(terms.asset) && same(accept.asset, terms.asset);
}

// allowPrivate: for tests with a seller on this machine. Otherwise no request of this wallet, redirects included,
// reaches a private address: the URL and where it redirects to come from others.
function createSpotWallet({ key, capUsd, rpc = NETWORKS[BASE].rpc, eip3009Only = false, allowPrivate = false }) {
  const { wrapFetchWithPayment, x402Client } = require('@x402/fetch');
  const { ExactEvmScheme } = require('@x402/evm/exact/client');
  const { ExactEvmSchemeV1 } = require('@x402/evm/exact/v1/client');
  const { privateKeyToAccount } = require('viem/accounts');
  const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`);
  // x402 v1 sellers name the network "base" and the price maxAmountRequired; the spend cap applies to both versions.
  // Without the v1 scheme such a seller's payment failed on our side (cnvrt.ing, 25 Oct 2026: "No client registered
  // for x402 version: 1"), which counted against a seller real agents can pay.
  // A requirement refused only because it asks for Permit2 throws a tagged error (err.cause.code from payFetch), so
  // a buyer can tell "a method we don't use" from every other refusal (over the spend cap, a changed 402).
  const client = new x402Client((_version, offered) => {
    const terms = termsScope.getStore();
    const accepts = terms ? (offered || []).filter((a) => withinTerms(a, terms)) : offered;
    if (terms && !accepts.length) throw Object.assign(new Error('the seller now asks other terms (price, token or payout address) than the ones checked'), { code: TERMS_CHANGED });
    const pick = pickRequirement(accepts, { eip3009Only });
    if (!pick && eip3009Only && pickRequirement(accepts)) throw Object.assign(new Error('the seller only takes a payment method this wallet does not use (Permit2)'), { code: METHOD_REFUSED });
    return pick;
  })
    .setSpendControls({ maxAmountPerPayment: `$${capUsd}` });
  client.register(BASE, new ExactEvmScheme(account));
  client.registerV1('base', new ExactEvmSchemeV1(account));
  const dispatcher = allowPrivate ? null : createGuardedDispatcher();
  const payments = recordPayments(dispatcher ? (input, init) => fetch(input, { ...init, dispatcher }) : fetch);
  // createPayment(required) signs a payment for a 402 and sends nothing (lib/live-check.js sends it several times): call it within onlyPay.
  const createPayment = (required) => client.createPaymentPayload(required);
  return { address: account.address, payFetch: wrapFetchWithPayment(payments.fetch, client), createPayment, lastPayment: payments.last, balance: () => usdcBalance(account.address, rpc) };
}

module.exports = { createSpotWallet, onlyPay, withinTerms, TERMS_CHANGED, pickRequirement, METHOD_REFUSED, recordPayments, usdcBalance, withPayment, notePayment };
