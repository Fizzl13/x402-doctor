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
  const payment = { x402Version: 2, resource: challenge.resource, accepted: sol, payload: { transaction: Buffer.from('not a real transaction').toString('base64') } };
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
  assert.equal(paid.paymentInfo.facilitator, 'cdp, payai fallback, own facilitator for solana');
});
