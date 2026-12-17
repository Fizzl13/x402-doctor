'use strict';

// lib/metaplex-payments.js: Metaplex agent payments through our facilitator, counted from the chain.
const test = require('node:test');
const assert = require('node:assert/strict');
const { getBase58Decoder } = require('@solana/kit');
const { agentPaymentOf, createMetaplexPayments, CORE_PROGRAM, FEE_PAYER } = require('../lib/metaplex-payments');

const b58 = (bytes) => getBase58Decoder().decode(Uint8Array.from(bytes));
const tx = ({ payer = FEE_PAYER, byte = 31, transfer = true, err = null } = {}) => ({
  blockTime: 1797069568,
  meta: { err, innerInstructions: transfer ? [{ instructions: [{ parsed: { type: 'transferChecked', info: { authority: 'FPhKw8XE4qk6RcCYfydqGGyb1Qj7xdD13xRxFZ5ZAn7W', destination: 'HDp3', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', tokenAmount: { uiAmountString: '0.01' } } } }] }] : [] },
  transaction: { message: { accountKeys: [{ pubkey: payer }], instructions: [{ programId: CORE_PROGRAM, data: b58([byte, 1, 2, 3]) }] } },
});

test('a Core ExecuteV1 with a token transfer, fee paid by us, is an agent payment', () => {
  const p = agentPaymentOf('2q8Jq8aU', tx());
  assert.equal(p.agent_wallet, 'FPhKw8XE4qk6RcCYfydqGGyb1Qj7xdD13xRxFZ5ZAn7W');
  assert.equal(p.amount, '0.01');
  assert.equal(p.at, '2026-12-12T09:59:28.000Z');
});

test('not an agent payment: another fee payer, another Core instruction, no transfer, a failed tx', () => {
  assert.equal(agentPaymentOf('x', tx({ payer: 'Other' })), null);
  assert.equal(agentPaymentOf('x', tx({ byte: 0 })), null); // e.g. creating an asset (30 Sep 2026)
  assert.equal(agentPaymentOf('x', tx({ transfer: false })), null);
  assert.equal(agentPaymentOf('x', tx({ err: { InstructionError: [0, 'x'] } })), null);
});

test('summary: counts, agents and USDC; skips what it already checked', async () => {
  const calls = [];
  const fetchImpl = async (_url, opts) => {
    const { method, params } = JSON.parse(opts.body);
    calls.push(method);
    if (method === 'getSignaturesForAddress') return { json: async () => ({ result: [{ signature: 's1' }, { signature: 's2' }, { signature: 's3', err: {} }] }) };
    return { json: async () => ({ result: params[0] === 's1' ? tx() : tx({ byte: 0 }) }) };
  };
  const m = createMetaplexPayments({ env: {}, fetchImpl, cacheMs: 0, pauseMs: 0 });
  const v = await m.summary();
  assert.equal(v.payments, 1);
  assert.equal(v.agents, 1);
  assert.equal(v.usdc, 0.01);
  assert.equal(v.latest[0].tx, 's1');
  await m.summary();
  assert.deepEqual(calls.filter((c) => c === 'getTransaction').length, 2); // s1 and s2 once each; s3 failed on chain
});
