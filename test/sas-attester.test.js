'use strict';

// lib/sas-attester.js and lib/buy/attest-hook.js: one SAS record per delivered purchase paid on Solana.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAttester, createAttestationInstruction, serialize, nonceFor, CREATE_ATTESTATION } = require('../lib/sas-attester');
const { decodeData } = require('../lib/sas-reputation');
const { purchaseOf, attestHook, SOLANA_MAINNET } = require('../lib/buy/attest-hook');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const purchase = { payment_tx: 'tx1', network: SOLANA_MAINNET, agent_wallet: 'W', seller: 'api.example.com', mint: 'M', amount: '12000', resource: 'https://api.example.com/x', delivered: true, http_status: 200, response_sha256: 'ab', checked_at: 1797145917 };

test('the record serializes to exactly what the reader decodes', () => {
  assert.deepEqual(decodeData(serialize(purchase)), { ...purchase, amount: '12000' });
});

test('CreateAttestation: discriminator 6, nonce, u32-prefixed data, i64 expiry; six accounts in sas-lib order', () => {
  const payer = { address: '9qusQPPPxSg49RPoRoVRQzbaTm6Df3B9xmgt6gvMDSCL' };
  const nonce = nonceFor('tx1');
  const data = serialize(purchase);
  const ix = createAttestationInstruction({ payer, authority: payer, credential: '3WWnxsdxNMX6Y8F5wDF8xUT6uVPYDcipjfa6LNT4BVqv', schema: 'ANiWEHSCEHYXahUJQ4cn3RJR6nV3C2yArwMPE1r9AEfQ', attestation: 'Edghap4tpJ8ubu7ik5uVeMvP5kyH4hUf2heAiiuJtfFp', nonce, data });
  assert.equal(ix.programAddress, '22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG');
  assert.equal(ix.data[0], CREATE_ATTESTATION);
  assert.equal(Buffer.from(ix.data.subarray(33, 37)).readUInt32LE(), data.length);
  assert.equal(ix.data.length, 1 + 32 + 4 + data.length + 8);
  assert.deepEqual(ix.accounts.map((a) => a.role), [3, 2, 0, 0, 1, 0]); // writable signer, readonly signer, ro, ro, writable, ro
  assert.equal(ix.accounts[5].address, '11111111111111111111111111111111');
});

test('off unless SAS_ATTEST=on with key, credential and schema', async () => {
  assert.equal(createAttester({ env: {} }).enabled, false);
  assert.equal(createAttester({ env: { SAS_ATTEST: 'on', SAS_CREDENTIAL: 'c', SAS_SCHEMA: 's' } }).enabled, false);
  assert.deepEqual(await createAttester({ env: {} }).attest(purchase), { ok: false, reason: 'off' });
});

test('an existing record is not written twice, and the daily cap holds', async () => {
  // A real 64-byte ed25519 keypair (seed + public key), as Solana CLI key files hold it.
  const { createKeyPairSignerFromPrivateKeyBytes } = require('@solana/kit');
  const seed = new Uint8Array(32).fill(7);
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed, true);
  const pub = require('@solana/kit').getAddressEncoder().encode(signer.address);
  const full = JSON.stringify([...seed, ...pub]);
  const rpc = { getAccountInfo: () => ({ send: async () => ({ value: { data: [''] } }) }) };
  const env = { SAS_ATTEST: 'on', SAS_ISSUER_KEY: full, SAS_CREDENTIAL: '3WWnxsdxNMX6Y8F5wDF8xUT6uVPYDcipjfa6LNT4BVqv', SAS_SCHEMA: 'ANiWEHSCEHYXahUJQ4cn3RJR6nV3C2yArwMPE1r9AEfQ', SAS_ATTEST_DAILY_MAX: '1' };
  const a = createAttester({ env, rpc });
  const first = await a.attest(purchase);
  assert.equal(first.ok, true);
  assert.equal(first.existed, true);
  assert.deepEqual(await a.attest({ ...purchase, payment_tx: 'tx2' }), { ok: false, reason: 'daily_max' });
});

test('hook: only a delivered 200 paid on Solana mainnet becomes a record', () => {
  const settled = b64({ success: true, transaction: 'sig1', network: SOLANA_MAINNET, payer: 'Agent1' });
  const payment = b64({ accepted: { network: SOLANA_MAINNET, asset: 'USDCmint', amount: '12000' } });
  const body = { delivered: true, service: { url: 'https://api.example.com/q?x=1' }, answer: { a: 1 } };
  const p = purchaseOf({ path: '/v1/buy', status: 200, settlementHeader: settled, paymentHeader: payment, body, now: 1797145917000 });
  assert.equal(p.payment_tx, 'sig1');
  assert.equal(p.agent_wallet, 'Agent1');
  assert.equal(p.seller, 'api.example.com');
  assert.equal(p.amount, '12000');
  assert.equal(p.mint, 'USDCmint');
  assert.equal(p.checked_at, 1797145917);
  assert.equal(purchaseOf({ path: '/v1/pay', status: 200, settlementHeader: settled, paymentHeader: payment, body: { delivered: true, status: 200, endpoint: { url: 'https://s.example/x' } } }).seller, 's.example');
  assert.equal(purchaseOf({ path: '/v1/buy', status: 200, settlementHeader: settled, paymentHeader: payment, body: { ...body, delivered: false } }), null);
  assert.equal(purchaseOf({ path: '/v1/buy', status: 502, settlementHeader: settled, paymentHeader: payment, body }), null);
  assert.equal(purchaseOf({ path: '/v1/buy', status: 200, settlementHeader: b64({ success: true, transaction: 'x', network: 'eip155:8453' }), paymentHeader: payment, body }), null);
  assert.equal(purchaseOf({ path: '/v1/buy', status: 200, settlementHeader: null, paymentHeader: payment, body }), null);
});

test('hook middleware: calls the attester after the response, never when it is off', async () => {
  const EventEmitter = require('node:events');
  const calls = [];
  const settled = b64({ success: true, transaction: 'sig9', network: SOLANA_MAINNET, payer: 'A' });
  const run = (attester) => {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.json = () => res;
    res.getHeader = (h) => (h === 'PAYMENT-RESPONSE' ? settled : undefined);
    const req = { method: 'POST', path: '/v1/buy', headers: { 'payment-signature': b64({ accepted: { network: SOLANA_MAINNET, asset: 'U', amount: '1' } }) } };
    attestHook(attester)(req, res, () => {});
    res.json({ delivered: true, service: { url: 'https://api.example.com/q' } });
    res.emit('finish');
  };
  run({ enabled: true, maybeAttest: (p) => calls.push(p.payment_tx) });
  run({ enabled: false, maybeAttest: () => calls.push('off') });
  assert.deepEqual(calls, ['sig9']);
});
