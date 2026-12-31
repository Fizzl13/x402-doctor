// DOCTOR_SOLANA_FACILITATOR=self: Doctor's own paid routes settle Solana through its own facilitator (the one
// server.js builds from SOLANA_FACILITATOR_KEY), so a Metaplex agent paying through Core ExecuteV1 (which PayAI
// refuses) can pay Doctor. Base stays with PayAI here (no CDP keys), and without the setting nothing changes.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createPaidApi } = require('../lib/paid-api');

const BASE = 'eip155:8453';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const PAY_TO_BASE = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const PAY_TO_SOLANA = 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9';
const PAYAI_FEE_PAYER = '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4';
const OWN_FEE_PAYER = 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9';

const servers = [];
function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
}
test.after(() => { for (const s of servers) s.close(); });

// A PayAI stand-in that supports Base and Solana and counts the verify calls it gets.
const payaiCalls = { verify: 0, settle: 0 };
async function fakePayai() {
  return listen(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/supported')) {
      return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: 'exact', network: BASE }, { x402Version: 2, scheme: 'exact', network: SOLANA, extra: { feePayer: PAYAI_FEE_PAYER } }], extensions: [], signers: {} }));
    }
    if (req.url.endsWith('/verify')) payaiCalls.verify++;
    if (req.url.endsWith('/settle')) payaiCalls.settle++;
    res.end(JSON.stringify({ isValid: false, invalidReason: 'payai_stand_in' }));
  });
}

// The own Solana facilitator, as createSolanaFacilitator returns it (a FacilitatorClient), with a few call counters.
function fakeOwn() {
  const calls = { verify: [], settle: 0 };
  return {
    calls,
    network: SOLANA,
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: 'exact', network: SOLANA, extra: { feePayer: OWN_FEE_PAYER } }], extensions: [], signers: {} };
    },
    async verify(payload, requirements) { calls.verify.push(requirements); return { isValid: false, invalidReason: 'own_stand_in' }; },
    async settle() { calls.settle++; return { success: false, errorReason: 'own_stand_in' }; },
  };
}

// A Solana transaction in wire format (base64, signatures left empty) with the given compute budget, for the fee
// checks. `signers` extra signer accounts besides the fee payer.
function txB64({ limit = null, microLamports = null, signers = 0, version = 0, config = null } = {}) {
  const kit = require('@solana/kit');
  const crypto = require('node:crypto');
  const b58 = kit.getBase58Decoder();
  const addr = () => kit.address(b58.decode(new Uint8Array(crypto.randomBytes(32))));
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const CB = kit.address('ComputeBudget111111111111111111111111111111');
  const ixs = [];
  if (limit !== null) ixs.push({ programAddress: CB, accounts: [], data: new Uint8Array(Buffer.concat([Buffer.from([2]), u32(limit)])) });
  if (microLamports !== null) ixs.push({ programAddress: CB, accounts: [], data: new Uint8Array(Buffer.concat([Buffer.from([3]), u64(microLamports)])) });
  const extra = Array.from({ length: signers }, () => ({ address: addr(), role: kit.AccountRole.READONLY_SIGNER }));
  ixs.push({ programAddress: addr(), accounts: extra, data: new Uint8Array([1]) });
  const msg = kit.pipe(
    kit.createTransactionMessage({ version }),
    (m) => kit.setTransactionMessageFeePayer(addr(), m),
    (m) => kit.setTransactionMessageLifetimeUsingBlockhash({ blockhash: b58.decode(new Uint8Array(32).fill(7)), lastValidBlockHeight: 1n }, m),
    (m) => kit.appendTransactionMessageInstructions(ixs, m),
    (m) => (config ? { ...m, config } : m),
  );
  return kit.getBase64EncodedWireTransaction(kit.compileTransaction(msg));
}

async function serve(paid) {
  const app = express();
  app.use(paid);
  return listen(app);
}

function challengeOf(res) {
  const header = res.headers.get('payment-required');
  assert.ok(header, 'a PAYMENT-REQUIRED header');
  return JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
}

const env = (extra) => ({ AGENT_PAYOUT_WALLET: PAY_TO_BASE, AGENT_PAYOUT_WALLET_SOLANA: PAY_TO_SOLANA, RECEIPT_SIGNER_SECRET: 'solana-self-test-secret-long-enough-0123456789', DOCTOR_WARM_BAZAAR_INDEX: '0', ...extra });
const preflight = (api) => `${api}/api/v1/preflight?url=${encodeURIComponent('https://example.com/x402')}`;

test('self: the Solana option names the own fee payer, and a Solana payment is verified by the own facilitator only', async () => {
  const payaiUrl = await fakePayai();
  const own = fakeOwn();
  const paid = createPaidApi({ env: env({ FACILITATOR_URL: payaiUrl, DOCTOR_SOLANA_FACILITATOR: 'self' }), solana: own });
  assert.match(paid.paymentInfo.facilitator, /own facilitator for solana/);
  const api = await serve(paid);

  const first = await fetch(preflight(api));
  assert.equal(first.status, 402);
  const challenge = challengeOf(first);
  const sol = challenge.accepts.find((a) => a.network === SOLANA);
  assert.ok(sol, 'Solana is still offered');
  assert.equal(sol.payTo, PAY_TO_SOLANA);
  assert.equal(sol.extra.feePayer, OWN_FEE_PAYER, 'the own facilitator pays the fee, not PayAI');
  assert.ok(challenge.accepts.find((a) => a.network === BASE), 'Base is still offered (through PayAI)');

  // A (fake) signed Solana payment for that option goes to the own facilitator's verify, never to PayAI's.
  const payment = { x402Version: 2, resource: challenge.resource, accepted: sol, payload: { transaction: txB64({ limit: 80000, microLamports: 1, signers: 1 }) } };
  const before = payaiCalls.verify;
  const paidTry = await fetch(preflight(api), { headers: { 'payment-signature': Buffer.from(JSON.stringify(payment)).toString('base64') } });
  assert.equal(paidTry.status, 402, 'the stand-in refuses, so no answer and no settle');
  assert.equal(own.calls.verify.length, 1);
  assert.equal(own.calls.verify[0].payTo, PAY_TO_SOLANA);
  assert.equal(own.calls.settle, 0);
  assert.equal(payaiCalls.verify, before, 'PayAI was not asked');
});

test('without the setting, or with it but no own facilitator, Solana stays with PayAI', async () => {
  const payaiUrl = await fakePayai();
  const own = fakeOwn();
  const off = createPaidApi({ env: env({ FACILITATOR_URL: payaiUrl }), solana: own });
  assert.equal(off.paymentInfo.facilitator, 'payai');
  const offApi = await serve(off);
  const sol = challengeOf(await fetch(preflight(offApi))).accepts.find((a) => a.network === SOLANA);
  assert.equal(sol.extra.feePayer, PAYAI_FEE_PAYER);
  assert.equal(own.calls.verify.length, 0);

  const warn = console.warn;
  const warnings = [];
  console.warn = (m) => warnings.push(String(m));
  let missing;
  try {
    missing = createPaidApi({ env: env({ FACILITATOR_URL: payaiUrl, DOCTOR_SOLANA_FACILITATOR: 'self' }) });
  } finally { console.warn = warn; }
  assert.ok(warnings.some((w) => /DOCTOR_SOLANA_FACILITATOR=self without a Solana facilitator/.test(w)));
  assert.equal(missing.paymentInfo.facilitator, 'payai');
  const missingApi = await serve(missing);
  const sol2 = challengeOf(await fetch(preflight(missingApi))).accepts.find((a) => a.network === SOLANA);
  assert.equal(sol2.extra.feePayer, PAYAI_FEE_PAYER);
});

test('self with CDP keys: CDP still handles Base, and the status names both', () => {
  const own = fakeOwn();
  const paid = createPaidApi({ env: env({ CDP_API_KEY_ID: 'id', CDP_API_KEY_SECRET: 'c2VjcmV0', DOCTOR_SOLANA_FACILITATOR: 'self' }), solana: own });
  assert.equal(paid.paymentInfo.facilitator, 'cdp for base, own facilitator for solana');
});

test('the daily maximum: past it, verify refuses Solana and settle is not attempted; a new UTC day starts again', async () => {
  const { cappedSolanaSelf } = require('../lib/paid-api');
  const calls = { verify: 0, settle: 0 };
  const inner = {
    getSupported: async () => ({ kinds: [] }),
    verify: async () => { calls.verify++; return { isValid: true }; },
    settle: async () => { calls.settle++; return { success: true, transaction: 'sig', network: SOLANA }; },
  };
  let t = Date.parse('2026-12-20T10:00:00Z');
  const lines = [];
  const capped = cappedSolanaSelf(inner, { max: 2, now: () => t, log: { log: (m) => lines.push(m) } });
  const req = { network: SOLANA };
  const ok = { payload: { transaction: txB64({ limit: 80000, microLamports: 1, signers: 1 }) } };
  for (let i = 0; i < 2; i++) {
    assert.equal((await capped.verify(ok, req)).isValid, true);
    assert.equal((await capped.settle({}, req)).success, true);
  }
  const refused = await capped.verify(ok, req);
  assert.equal(refused.isValid, false);
  assert.equal(refused.invalidReason, 'doctor_solana_daily_max');
  assert.equal((await capped.settle({}, req)).success, false);
  assert.deepEqual(calls, { verify: 2, settle: 2 }, 'nothing reaches the facilitator past the maximum');
  assert.deepEqual(capped.stats(), { day: '2026-12-20', settles: 2, max: 2 });
  assert.match(lines[1], /own Solana settle ok: 2\/2 on 2026-12-20/);
  t = Date.parse('2026-12-21T00:00:01Z');
  assert.equal((await capped.verify(ok, req)).isValid, true, 'the next UTC day starts at zero');
});

test('solanaCoreFromEnv: null without a key, with a malformed key or a bad extra program; a client with a good key', async () => {
  const { solanaCoreFromEnv } = require('../lib/facilitator-service');
  const errors = [];
  const log = { log() {}, error: (m) => errors.push(String(m)) };
  assert.equal(solanaCoreFromEnv({}, log), null);
  assert.equal(solanaCoreFromEnv({ SOLANA_FACILITATOR_KEY: 'not-a-key' }, log), null);
  assert.match(errors.at(-1), /Solana facilitator off/);
  const { key, address } = freshKey();
  assert.equal(solanaCoreFromEnv({ SOLANA_FACILITATOR_KEY: key, SOLANA_FACILITATOR_EXTRA_PROGRAMS: 'bad!' }, log), null);
  assert.match(errors.at(-1), /not a Solana program address/);
  const core = solanaCoreFromEnv({ SOLANA_FACILITATOR_KEY: key }, log);
  assert.ok(core);
  assert.equal(await core.feePayer(), address);
});

// A throwaway 64-byte Solana keypair (seed + public key) in base58, and its address. Made fresh for each run.
function freshKey() {
  const crypto = require('node:crypto');
  const { getBase58Decoder } = require('@solana/kit');
  const jwk = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const seed = Buffer.from(jwk.d, 'base64url');
  const pub = Buffer.from(jwk.x, 'base64url');
  const b58 = getBase58Decoder();
  return { key: b58.decode(new Uint8Array(Buffer.concat([seed, pub]))), address: b58.decode(new Uint8Array(pub)) };
}

test('server.js wiring: with the key and =self, the 402 and /facilitator name the same fee payer; without =self, PayAI', async () => {
  const { createApp } = require('../server');
  const payaiUrl = await fakePayai();
  const { key, address } = freshKey();
  const start = async (extra) => {
    const app = createApp({ allowPrivate: true, env: env({ FACILITATOR_URL: payaiUrl, SOLANA_FACILITATOR_KEY: key, ...extra }), bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, trustIndex: { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null } });
    return new Promise((resolve) => { const server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)); servers.push(server); });
  };
  const self = await start({ DOCTOR_SOLANA_FACILITATOR: 'self' });
  const sol = challengeOf(await fetch(preflight(self))).accepts.find((a) => a.network === SOLANA);
  assert.equal(sol.extra.feePayer, address, "Doctor's own 402 names its own fee payer");
  const supported = await (await fetch(`${self}/facilitator/supported`)).json();
  assert.equal(supported.kinds.find((k) => k.network === SOLANA).extra.feePayer, address, 'the facilitator service uses the same key');
  const health = await (await fetch(`${self}/api/health`)).json();
  assert.equal(health.paid.facilitator, 'payai, own facilitator for solana');

  const plain = await start({});
  const sol2 = challengeOf(await fetch(preflight(plain))).accepts.find((a) => a.network === SOLANA);
  assert.equal(sol2.extra.feePayer, PAYAI_FEE_PAYER);
});

test('the fee limit: signatures plus priority fee, refused above the maximum and when the transaction cannot be read', async () => {
  const { cappedSolanaSelf, solanaFeeLamports } = require('../lib/paid-api');
  // The executive's layout: fee payer + executive, 80,000 units at 1 micro-lamport.
  assert.equal(solanaFeeLamports(txB64({ limit: 80000, microLamports: 1, signers: 1 })), 10001n);
  // No compute budget at all: signatures only.
  assert.equal(solanaFeeLamports(txB64()), 5000n);
  // The library's highest price (5,000,000 micro-lamports) at 1.4 million units: 7,000,000 lamports of priority fee.
  assert.equal(solanaFeeLamports(txB64({ limit: 1_400_000, microLamports: 5_000_000 })), 7_005_000n);
  // Without a limit instruction 200,000 units are counted per instruction (here 2: the price and the transfer); an
  // upper bound, the runtime gives the compute-budget program itself less.
  assert.equal(solanaFeeLamports(txB64({ microLamports: 1_000_000 })), 405_000n);

  // Version 1 (what @x402/svm signs by default since 2.34) names its priority fee as an amount.
  assert.equal(solanaFeeLamports(txB64({ version: 1 })), 5000n);
  assert.equal(solanaFeeLamports(txB64({ version: 1, signers: 1, config: { computeUnitLimit: 80000, priorityFeeLamports: 7n } })), 10007n);
  assert.equal(solanaFeeLamports(txB64({ version: 1, config: { computeUnitLimit: 1_400_000 } })), 5000n);

  let verified = 0;
  const inner = { getSupported: async () => ({ kinds: [] }), verify: async () => { verified++; return { isValid: true }; }, settle: async () => ({ success: true }) };
  const capped = cappedSolanaSelf(inner, { maxFeeLamports: 20000, log: { log() {} } });
  const req = { network: SOLANA };
  assert.equal((await capped.verify({ payload: { transaction: txB64({ limit: 80000, microLamports: 1, signers: 1 }) } }, req)).isValid, true);
  const dear = await capped.verify({ payload: { transaction: txB64({ limit: 1_400_000, microLamports: 5_000_000 }) } }, req);
  assert.equal(dear.isValid, false);
  assert.equal(dear.invalidReason, 'doctor_solana_fee_too_high');
  assert.equal((await capped.verify({ payload: { transaction: txB64({ version: 1, config: { priorityFeeLamports: 15_000n } }) } }, req)).isValid, true);
  assert.equal((await capped.verify({ payload: { transaction: txB64({ version: 1, config: { priorityFeeLamports: 15_001n } }) } }, req)).invalidReason, 'doctor_solana_fee_too_high');
  const junk = await capped.verify({ payload: { transaction: 'bm90IGEgdHJhbnNhY3Rpb24=' } }, req);
  assert.equal(junk.invalidReason, 'doctor_solana_unreadable_transaction');
  assert.equal(verified, 2, 'only the cheap ones reached the facilitator');
});

test('a payment that was sent but not confirmed in time is not checked again: settle only looks up how it ended', async () => {
  const { cappedSolanaSelf } = require('../lib/paid-api');
  let t = Date.parse('2026-12-31T10:00:00Z');
  const calls = { verify: 0, settle: 0 };
  let next = { success: false, errorReason: 'settlement_pending', transaction: 'sig', payer: 'buyer' };
  const inner = {
    getSupported: async () => ({ kinds: [] }),
    verify: async () => { calls.verify++; return { isValid: false, invalidReason: 'simulation failed: already processed' }; },
    settle: async () => { calls.settle++; return next; },
  };
  const capped = cappedSolanaSelf(inner, { max: 1, now: () => t, log: { log() {} } });
  const terms = { scheme: 'exact', network: SOLANA, asset: 'usdc', amount: '10000', payTo: 'seller' };
  const payment = { payload: { transaction: txB64({ version: 1 }) } };
  await capped.settle(payment, terms);
  assert.deepEqual(await capped.verify(payment, terms), { isValid: true, payer: 'buyer' });
  assert.equal(calls.verify, 0);
  for (const other of [{ amount: '50000' }, { payTo: 'someone' }, { asset: 'another' }, { network: 'solana:other' }, { scheme: 'upto' }]) {
    assert.equal((await capped.verify(payment, { ...terms, ...other })).isValid, false, `on other terms it is another payment: ${JSON.stringify(other)}`);
  }
  assert.equal((await capped.verify({ payload: { transaction: txB64({ version: 1 }) } }, terms)).isValid, false, 'another transaction');
  next = { ...next, payer: '' };
  assert.deepEqual(await capped.settle(payment, terms), { ...next, payer: 'buyer' }, "also when the day's maximum is reached: nothing is sent");
  assert.deepEqual(await capped.verify(payment, terms), { isValid: true, payer: 'buyer' }, 'the payer that was known first');
  assert.equal(capped.stats().settles, 1, 'a look-up takes no place of the day');
  next = { success: true, transaction: 'sig', payer: '' };
  assert.deepEqual(await capped.settle(payment, terms), { success: true, transaction: 'sig', payer: 'buyer' }, 'a sale needs to know who paid');
  assert.equal((await capped.verify(payment, terms)).isValid, false, 'settled: from here on it is checked like any other');
  next = { success: false, errorReason: 'settlement_pending', transaction: 'sig', payer: 'buyer' };
  const other = cappedSolanaSelf(inner, { now: () => t, log: { log() {} } });
  await other.settle(payment, terms);
  t += 4 * 60_000;
  await other.settle(payment, terms);
  t += 60_000;
  assert.equal((await other.verify(payment, terms)).isValid, false, 'after five minutes too, however often it was asked in between');
  next = { success: false, errorReason: 'settlement_pending', transaction: '', payer: 'buyer' };
  await other.settle(payment, terms);
  assert.equal((await other.verify(payment, terms)).isValid, false, 'nothing was sent, so there is nothing to look up');
});

test('settings: blank or malformed values fall back to the defaults', () => {
  const { wholeNumber } = require('../lib/paid-api');
  assert.equal(wholeNumber(undefined, 300), 300);
  assert.equal(wholeNumber('', 300), 300);
  assert.equal(wholeNumber('  ', 300), 300);
  assert.equal(wholeNumber('abc', 300), 300);
  assert.equal(wholeNumber('-5', 300), 300);
  assert.equal(wholeNumber('1.5', 300), 300);
  assert.equal(wholeNumber(' 50 ', 300), 50);
  assert.equal(wholeNumber('0', 300), 0);
});

test('the daily count: a settle that sent nothing (a duplicate) gives its slot back; one that was sent counts', async () => {
  const { cappedSolanaSelf } = require('../lib/paid-api');
  let n = 0;
  const inner = {
    getSupported: async () => ({ kinds: [] }),
    verify: async () => ({ isValid: true }),
    settle: async () => (n++ === 0 ? { success: true, transaction: 'sig1', network: SOLANA } : { success: false, errorReason: 'duplicate_settlement', transaction: '', network: SOLANA }),
  };
  const capped = cappedSolanaSelf(inner, { max: 2, log: { log() {} } });
  const results = await Promise.all(Array.from({ length: 5 }, () => capped.settle({}, { network: SOLANA })));
  assert.equal(results.filter((r) => r.success).length, 1);
  assert.equal(capped.stats().settles, 1, 'only the one that sent a transaction counts');
});

test('createPaidApi reads the two limits from the environment', async () => {
  const payaiUrl = await fakePayai();
  const own = fakeOwn();
  const paid = createPaidApi({ env: env({ FACILITATOR_URL: payaiUrl, DOCTOR_SOLANA_FACILITATOR: 'self', DOCTOR_SOLANA_SELF_MAX_FEE_LAMPORTS: '9000', DOCTOR_SOLANA_SELF_DAILY_MAX: '0' }), solana: own });
  const api = await serve(paid);
  const challenge = challengeOf(await fetch(preflight(api)));
  const sol = challenge.accepts.find((a) => a.network === SOLANA);
  const pay = (transaction) => fetch(preflight(api), { headers: { 'payment-signature': Buffer.from(JSON.stringify({ x402Version: 2, resource: challenge.resource, accepted: sol, payload: { transaction } })).toString('base64') } });
  assert.equal((await pay(txB64())).status, 402, 'a daily maximum of 0 refuses every Solana payment');
  assert.equal(own.calls.verify.length, 0);

  const own2 = fakeOwn();
  const paid2 = createPaidApi({ env: env({ FACILITATOR_URL: payaiUrl, DOCTOR_SOLANA_FACILITATOR: 'self', DOCTOR_SOLANA_SELF_MAX_FEE_LAMPORTS: '9000' }), solana: own2 });
  const api2 = await serve(paid2);
  const challenge2 = challengeOf(await fetch(preflight(api2)));
  const sol2 = challenge2.accepts.find((a) => a.network === SOLANA);
  const pay2 = (transaction) => fetch(preflight(api2), { headers: { 'payment-signature': Buffer.from(JSON.stringify({ x402Version: 2, resource: challenge2.resource, accepted: sol2, payload: { transaction } })).toString('base64') } });
  await pay2(txB64({ limit: 80000, microLamports: 1, signers: 1 }));
  assert.equal(own2.calls.verify.length, 0, '10,001 lamports is above a 9,000 limit: refused before the facilitator');
  await pay2(txB64());
  assert.equal(own2.calls.verify.length, 1, '5,000 lamports is within it');
});
