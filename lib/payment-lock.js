// One signed payment pays one answer. A payment that is being sent or worked for right now, or that already paid for an
// answer, is not sent again, whichever request, process or service comes with it. Without this it would rest on whoever
// settles it: a chain takes a payment once, but a facilitator that is asked twice may say "settled" twice, about that one
// transaction.
//
// A payment that ended without an answer is free again: it may still go through the next time it is sent, and then it pays
// for that request. (Whether it moved money all the same, and an answer is owed for it, is what lib/payment-retry.js finds
// out for a payment with an id.)
//
// In memory, and with a store (lib/answer-store.js) for every process and service that shares it. A store that doesn't
// answer stops nobody for long: then this process decides alone. Except with `strict`: then nothing is given without the
// store's word. That is for a payment that was made before the request (Tempo, lib/mpp-pay.js): there this is all there is.
'use strict';

const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { xdr } = require('@stellar/stellar-sdk');

const sha = (s) => crypto.createHash('sha256').update(Buffer.isBuffer(s) ? s : String(s)).digest('hex');

// What makes a payment payload unique (the decoded PAYMENT-SIGNATURE / X-PAYMENT, or MCP's _meta["x402/payment"]),
// or null when it can't be read (the paywall refuses those). Read per network from the part that is signed or on chain,
// never from what a sender can add or rewrite around it: with another field, another spelling or a rewritten wrapper it
// is still the same payment. network: the one it settles on, when that is known; else the one the payload names. EVM: the
// payer and the authorization's nonce; Solana: the message (the fee payer's empty signature slot isn't signed yet);
// Algorand: the payer's own transaction in the group; Stellar: the nonce in the signed authorization; XRPL: the signed
// blob; Concordium: the sender and nonce of the signed transaction, or the hash of one already sent. Anything else: the
// whole payload. AMBIGUOUS: more than one candidate, where which one counts is the facilitator's choice; no client sends
// that, and such a payment is refused.
const AMBIGUOUS = 'ambiguous';
const bytes = (b64) => { const b = Buffer.from(String(b64), 'base64'); return b.length ? b : null; };
function solanaMessage(b64) {
  const b = bytes(b64);
  if (!b) return null;
  let n = 0, at = 0;
  for (let shift = 0; at < 3; shift += 7) { const x = b[at++]; if (x === undefined) return null; n |= (x & 0x7f) << shift; if (!(x & 0x80)) break; }
  const message = b.subarray(at + 64 * n);
  return n && message.length ? message : null;
}
// The one signed authorization in a Stellar payment: who signs it and its nonce. Clients send exactly one; a second one
// could be added by anyone, so those are refused. null: not readable (the facilitator refuses it).
function stellarNonce(b64) {
  try {
    const auth = xdr.TransactionEnvelope.fromXDR(String(b64), 'base64').v1.tx.operations.flatMap((o) => o.body.invokeHostFunctionOp?.auth ?? []);
    if (auth.length > 1) return AMBIGUOUS;
    const c = auth[0].credentials.value;
    const signer = c.addressCredentials ?? c;
    return `${signer.address.toXDR('hex')}:${signer.nonce}`;
  } catch { return null; }
}
// Concordium: the transaction as our facilitator reads it, an object or the JSON of one, by sender and nonce.
function concordiumPart(payload) {
  const forms = [payload.submittedTransaction, payload.signedTransaction, payload.transaction].filter((v) => v !== undefined && v !== null);
  if (forms.length !== 1) return AMBIGUOUS;
  if (payload.submittedTransaction) return /^[0-9a-f]{64}$/i.test(payload.submittedTransaction.hash) ? `tx:${payload.submittedTransaction.hash.toLowerCase()}` : AMBIGUOUS;
  try {
    const { sender, nonce } = (typeof forms[0] === 'string' ? JSON.parse(forms[0]) : forms[0]).header;
    return typeof sender === 'string' && sender ? `${sender}:${BigInt(nonce)}` : AMBIGUOUS;
  } catch { return AMBIGUOUS; }
}
function signedPart(network, payload) {
  const family = network.split(':')[0];
  if (family === 'solana' && typeof payload.transaction === 'string') return `tx:${sha(solanaMessage(payload.transaction) ?? bytes(payload.transaction) ?? payload.transaction)}`;
  if (family === 'stellar' && typeof payload.transaction === 'string') {
    const nonce = stellarNonce(payload.transaction);
    return nonce === AMBIGUOUS ? AMBIGUOUS : `tx:${sha(nonce ?? bytes(payload.transaction) ?? payload.transaction)}`;
  }
  if (family === 'algorand' && Array.isArray(payload.paymentGroup)) { const own = bytes(payload.paymentGroup[payload.paymentIndex] ?? ''); return own ? `tx:${sha(own)}` : null; }
  if (family === 'xrpl' && typeof payload.signedTxBlob === 'string') return `tx:${sha(payload.signedTxBlob.trim().toUpperCase())}`;
  if (family === 'near' && payload.signedDelegateAction) return `tx:${sha(typeof payload.signedDelegateAction === 'string' ? bytes(payload.signedDelegateAction) ?? payload.signedDelegateAction : JSON.stringify(payload.signedDelegateAction))}`;
  if (family === 'ccd') return concordiumPart(payload);
  return null;
}
// An address or a nonce with or without 0x: some facilitators read both.
const with0x = (v, digits) => (new RegExp(`^[0-9a-f]{${digits}}$`, 'i').test(v) ? `0x${v}` : v);
function keyOf(p, network) {
  const payload = p && p.payload;
  if (!payload || typeof payload !== 'object') return null;
  network = network || (p.accepted && p.accepted.network) || p.network || '';
  const signed = signedPart(String(network), payload);
  if (signed) return `${network}:${signed}`;
  if (payload.authorization && payload.permit2Authorization) return `${network}:${AMBIGUOUS}`;
  const auth = payload.permit2Authorization || payload.authorization;
  if (auth && auth.nonce) {
    // As a number: a Permit2 nonce is a decimal string, and facilitators read "07" as 7.
    let nonce;
    try { nonce = BigInt(payload.permit2Authorization ? auth.nonce : with0x(auth.nonce, 64)); } catch { return `${network}:${AMBIGUOUS}`; }
    return `${network}:${with0x(String(auth.from || '').toLowerCase(), 40)}:${payload.permit2Authorization ? 'permit2:' : ''}${nonce}`;
  }
  if (typeof payload.transaction === 'string') return `${network}:tx:${sha(payload.transaction)}`;
  return `${network}:${sha(JSON.stringify(payload))}`;
}

// take(key, { strict, storeMs }) -> a hold on that payment, { refused: null, key, done(settled, until) }, or
// { refused: 'in_use' | 'used' | 'ambiguous' | 'unknown' } ('unknown': strict, and the store doesn't say).
// done(true): it paid for an answer, and stays used until then (keepMs from now). done(false): it is free again. The first
// word counts. When the store can't be told it is tried again later (againMs); but a strict done(true) then gives false, as
// it does when another process holds the payment by now: no answer may be given, and the payment is let go.
// within(hold, fn): code that fn runs may take the same payment once more, and gets this hold.
// stuckMs: a hold that nobody ends counts no longer than this; storeMs: how long it counts for other processes, as this one
// may have stopped.
function createPaymentLock({ store = null, stuckMs = 15 * 60_000, storeMs = 120_000, keepMs = 7 * 86_400_000, waitMs = 2500, againMs = [6_000, 30_000, 120_000], max = 20_000, now = () => Date.now(), log = console } = {}) {
  const held = new Map(); // key -> { run, used, until }
  const context = new AsyncLocalStorage();
  const nameOf = (key) => `payment-lock ${key}`;
  const word = (what, until) => ({ status: 0, headers: {}, body: Buffer.from(what), until });
  const read = (found) => { const [what, run] = found.body.toString('utf8').split(' '); return { used: what === 'used', run }; };
  function put(key, entry) {
    held.delete(key);
    held.set(key, entry);
    if (held.size > max) held.delete(held.keys().next().value);
  }
  setInterval(() => { const t = now(); for (const [key, e] of held) if (e.until <= t) held.delete(key); }, 10 * 60_000).unref();
  const soon = (promise) => {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('the store did not answer')), waitMs); timer.unref?.(); })]).finally(() => clearTimeout(timer));
  };
  // Tells the store, now or later. still: whether it is still true by then.
  async function tell(what, still = () => true, tries = againMs) {
    try { await soon(what()); return true; } catch (err) {
      log.warn?.(`[payment-lock] store: ${err.message}`);
      if (tries.length) setTimeout(() => { if (still()) tell(what, still, tries.slice(1)); }, tries[0]).unref?.();
      return false;
    }
  }

  async function take(key, { strict = false, storeMs: forOthers = storeMs } = {}) {
    if (key.endsWith(`:${AMBIGUOUS}`)) return { refused: 'ambiguous' };
    const own = context.getStore();
    if (own?.key === key && own.lend()) return own;
    const there = held.get(key);
    if (there && there.until > now()) return { refused: there.used ? 'used' : 'in_use' };
    const run = crypto.randomBytes(12).toString('hex');
    put(key, { run, used: false, until: now() + stuckMs });
    const inStore = async () => { const found = await store.get(nameOf(key)); return found ? read(found) : null; };
    const letGo = () => {
      if (held.get(key)?.run === run) held.delete(key);
      if (store) tell(async () => { if ((await inStore())?.run === run) await store.del(nameOf(key)); });
      return false;
    };
    if (store) {
      let found = null;
      const from = Date.now(), claim = () => soon(store.claim(nameOf(key), word(`in-use ${run}`, now() + forOthers), { always: true }));
      // A call that fails at once is made once more; it may have been written the first time.
      try { found = await claim().catch((err) => { if (Date.now() - from > waitMs / 4) throw err; return claim(); }); } catch (err) {
        log.warn?.(`[payment-lock] store: ${err.message}`);
        if (strict) { letGo(); return { refused: 'unknown' }; } // it may have been written all the same
      }
      if (found && read(found).run !== run) {
        const { used } = read(found);
        if (used) put(key, { run: null, used, until: found.until }); else held.delete(key);
        return { refused: used ? 'used' : 'in_use' };
      }
    }
    let over = false, lent = false;
    return {
      refused: null,
      key,
      lend: () => !over && !lent && (lent = true),
      async done(settled, until = now() + keepMs) {
        if (over) return false;
        over = true;
        if (!settled) return letGo();
        put(key, { run, used: true, until });
        if (!store) return true;
        const write = () => store.put(nameOf(key), word(`used ${run}`, until), { kind: 'small', always: true });
        if (!strict) { tell(write, () => held.get(key)?.run === run); return true; }
        const kept = await tell(async () => { const there = await inStore(); if (there && there.run !== run) throw new Error('another process holds this payment'); await write(); }, undefined, []);
        return kept || letGo();
      },
    };
  }
  return { take, within: (hold, fn) => context.run(hold, fn), shared: Boolean(store), get up() { return !store || store.ready !== false; } };
}

module.exports = { createPaymentLock, keyOf, AMBIGUOUS };
