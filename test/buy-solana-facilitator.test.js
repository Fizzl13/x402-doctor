'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buyFacilitators } = require('../buy-server');

const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const BASE_ENV = { AGENT_PAYOUT_WALLET: '0x6B0F4651eD42893ab58139938175E4a69f175F25', XRPL_PAY_TO: 'off' };

// Answers like a facilitator: /supported lists Solana and Base; /settle echoes the headers it got.
function fakeFetch(calls) {
  return async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, headers: Object.fromEntries(new Headers(init.headers || {}).entries()) });
    if (u.endsWith('/supported')) {
      return new Response(JSON.stringify({ kinds: [
        { x402Version: 2, scheme: 'exact', network: SOLANA, extra: { feePayer: 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9' } },
        { x402Version: 2, scheme: 'exact', network: 'eip155:8453' },
      ], extensions: [], signers: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.endsWith('/settle')) return new Response(JSON.stringify({ success: true, transaction: 'tx', network: SOLANA }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('{}', { status: 404 });
  };
}

test('buy facilitators: without SOLANA_FACILITATOR_URL nothing changes (PayAI first without CDP keys)', () => {
  const list = buyFacilitators({ ...BASE_ENV });
  assert.equal(list[0].url, 'https://facilitator.payai.network');
});

test('buy facilitators: SOLANA_FACILITATOR_URL comes first and offers only Solana', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', fakeFetch(calls));
  const list = buyFacilitators({ ...BASE_ENV, SOLANA_FACILITATOR_URL: ' https://x402-doctor.fizzl.eu/facilitator ' });
  const supported = await list[0].getSupported();
  assert.deepEqual(supported.kinds.map((k) => k.network), [SOLANA], 'Base stays with the next facilitators');
  assert.equal(supported.kinds[0].extra.feePayer, 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9');
  assert.equal(calls[0].url, 'https://x402-doctor.fizzl.eu/facilitator/supported');
  assert.equal(list[1].url, 'https://facilitator.payai.network', 'the others follow in the old order');
});

test('buy facilitators: SOLANA_FACILITATOR_CREDIT_KEY goes along on settles only', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', fakeFetch(calls));
  const [solana] = buyFacilitators({ ...BASE_ENV, SOLANA_FACILITATOR_URL: 'https://x402-doctor.fizzl.eu/facilitator', SOLANA_FACILITATOR_CREDIT_KEY: 'xdc_test' });
  await solana.getSupported();
  const requirements = { scheme: 'exact', network: SOLANA, amount: '20000', asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', payTo: 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9', maxTimeoutSeconds: 300, extra: {} };
  await solana.settle({ x402Version: 2, accepted: requirements, payload: { transaction: 'AA==' } }, requirements);
  const supported = calls.find((c) => c.url.endsWith('/supported'));
  const settle = calls.find((c) => c.url.endsWith('/settle'));
  assert.equal(supported.headers['x-credit-key'], undefined);
  assert.equal(settle.headers['x-credit-key'], 'xdc_test');
});
