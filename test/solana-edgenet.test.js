// Solana Edgenet (Anza's post-quantum test cluster, SIMD-0759 ML-DSA-44 typed signers): the network is known, a
// payment on it is looked up on Edgenet with v2 transactions allowed (also by its 64-hex id), an ML-DSA-44 signer is
// reported, and a 402 that accepts Edgenet says so in the post-quantum readiness check. No network: stubbed RPC.
const test = require('node:test');
const assert = require('node:assert/strict');
const { NETWORKS } = require('../lib/networks');
const { checkSettlement } = require('../lib/settlement');
const { pqPaymentNetworksOf, describe } = require('../lib/pq-readiness');
const { checkPqReadiness } = require('../lib/diagnose');

const EDGENET = 'solana:wnK3YuJPu95kQmNkCsSNZVphQBANPDxq';
const HEX_ID = '77791d24a2c0549a7f84c84a70147811daebb520da645bf3c047a1d64a2563e5';

function rpcStub(result) {
  const calls = [];
  const fetch = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push({ url, method, params });
    if (result && result.version > (params[1]?.maxSupportedTransactionVersion ?? -1)) {
      return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32015, message: 'Transaction version (2) is not supported by the requesting client.' } });
    }
    return Response.json({ jsonrpc: '2.0', id: 1, result });
  };
  return { fetch, calls };
}
// What edgenet.solana.com returns (jsonParsed) for a v2 transaction with one ML-DSA-44 signer: its "signature" is the
// whole typed signature, 3,734 bytes in base58 (5,099 characters for 77791d24…).
// A base58 typed signature of 3,734 bytes (scheme 0x01, bump, ML-DSA-44 public key and signature), like the RPC's field.
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const b58 = (bytes) => { let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b); let s = ''; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; } for (const b of bytes) { if (b) break; s = '1' + s; } return s; };
const typed = (n, scheme = 1) => { const u = new Uint8Array(n).fill(7); u[0] = scheme; return u; };
const PQ_SIG = b58(typed(3734));
const v2Tx = ({ err = null, version = 2, sig = PQ_SIG } = {}) => ({ slot: 402500, blockTime: 1797614463, version, meta: { err, preTokenBalances: [], postTokenBalances: [] }, transaction: { signatures: [sig], message: { accountKeys: [] } } });

test('Edgenet is a known Solana test network with an RPC and ML-DSA-44 signatures', () => {
  const n = NETWORKS[EDGENET];
  assert.equal(n.family, 'solana');
  assert.equal(n.testnet, true);
  assert.equal(n.rpc, 'https://edgenet.solana.com');
  assert.deepEqual(n.pqSignatures, ['ML-DSA-44']);
  assert.equal(n.usdc, undefined); // no USDC mint is known there
});

test('settlement: an Edgenet payment is looked up on Edgenet with v2 allowed; an ML-DSA-44 signer is reported', async () => {
  const rpc = rpcStub(v2Tx());
  const r = await checkSettlement({ transaction: HEX_ID, network: EDGENET }, { fetch: rpc.fetch });
  assert.equal(rpc.calls[0].url, 'https://edgenet.solana.com');
  assert.equal(rpc.calls[0].params[1].maxSupportedTransactionVersion, 2);
  const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.equal(by.transaction, undefined); // the 64-hex id is accepted on Edgenet
  assert.equal(by.onchain.status, 'pass');
  assert.equal(by['pq-signature'].status, 'pass');
  assert.match(by['pq-signature'].message, /ML-DSA-44/);
  assert.equal(by.usdc.status, 'info');
  assert.equal(r.overall, 'pass');
  assert.equal(r.explorer, `https://explorer.solana.com/tx/${HEX_ID}?cluster=edgenet`);
  assert.equal(r.onchain.pqSigners, 1);
});

test('settlement: this 64-hex id (it has a 0, not base58) is no Solana signature on mainnet; mainnet lookups keep maxSupportedTransactionVersion 1', async () => {
  const rpc = rpcStub(null);
  const r = await checkSettlement({ transaction: HEX_ID, network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }, { fetch: rpc.fetch });
  assert.equal(r.checks.find((c) => c.id === 'transaction').status, 'fail');
  assert.equal(rpc.calls.length, 0);
  const sig = '5'.repeat(88);
  await checkSettlement({ transaction: sig, network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }, { fetch: rpc.fetch });
  assert.equal(rpc.calls[0].params[1].maxSupportedTransactionVersion, 1);
  assert.equal(rpc.calls[0].url, 'https://api.mainnet-beta.solana.com');
});

test('settlement: no pq-signature for a failed transaction, a v0 one with the same long signature, or a long one of another size', async () => {
  const failed = await checkSettlement({ transaction: HEX_ID, network: EDGENET }, { fetch: rpcStub(v2Tx({ err: { InstructionError: [0, { Custom: 1 }] } })).fetch });
  assert.equal(failed.checks.find((c) => c.id === 'onchain').status, 'fail');
  assert.equal(failed.checks.find((c) => c.id === 'pq-signature'), undefined);
  const pq = (r) => r.checks.find((c) => c.id === 'pq-signature');
  assert.equal(pq(await checkSettlement({ transaction: HEX_ID, network: EDGENET }, { fetch: rpcStub(v2Tx({ version: 0 })).fetch })), undefined);
  assert.equal(pq(await checkSettlement({ transaction: HEX_ID, network: EDGENET }, { fetch: rpcStub(v2Tx({ sig: b58(typed(3000)) })).fetch })), undefined);
  assert.equal(pq(await checkSettlement({ transaction: HEX_ID, network: EDGENET }, { fetch: rpcStub(v2Tx({ sig: b58(typed(3734, 2)) })).fetch })), undefined); // another scheme
  assert.equal(pq(await checkSettlement({ transaction: HEX_ID, network: EDGENET }, { fetch: rpcStub(v2Tx()).fetch })).status, 'pass');
});

test('pq-readiness: accepts on Edgenet are listed (once) as a network where payers can sign with ML-DSA-44', async () => {
  const challenge = { accepts: [
    { scheme: 'exact', network: 'eip155:8453' },
    { scheme: 'exact', network: EDGENET },
    { scheme: 'exact', network: EDGENET },
  ] };
  assert.deepEqual(pqPaymentNetworksOf(challenge), [{ network: EDGENET, name: 'Solana Edgenet', signatures: ['ML-DSA-44'], testnet: true }]);
  assert.deepEqual(pqPaymentNetworksOf({ accepts: [{ network: 'eip155:8453' }] }), []);
  assert.deepEqual(pqPaymentNetworksOf({}), []);
  assert.match(describe({ status: 'unknown', reason: 'x' }, { receipts: false, offers: false }, pqPaymentNetworksOf(challenge)), /accepts payment on Solana Edgenet, where the payer can sign the transaction with ML-DSA-44 \(a test cluster, not mainnet\)/);
  const checks = [];
  await checkPqReadiness('https://a.example/x', challenge, checks, { probe: async () => ({ status: 'classical', reason: 'no' }) });
  assert.deepEqual(checks[0].pq.payment_networks, [{ network: EDGENET, name: 'Solana Edgenet', signatures: ['ML-DSA-44'], testnet: true }]);
  const plain = [];
  await checkPqReadiness('https://a.example/x', { accepts: [{ network: 'eip155:8453' }] }, plain, { probe: async () => ({ status: 'classical', reason: 'no' }) });
  assert.equal(plain[0].pq.payment_networks, undefined);
});

test('accepts: an Edgenet option\'s asset is not judged (no stablecoin is known there), and it counts as a test network', async () => {
  const { checkAccepts } = require('../lib/diagnose');
  const checks = [];
  await checkAccepts([{ scheme: 'exact', network: EDGENET, amount: '50000', asset: 'A1Z11FmQQyH3u8DTLzMBpj6q89j1TQ1d8rLuXZbz4zyF', payTo: 'DQHqqUNZqrLoBD1PjiYFDac9wFhCjcDdHssSg9gWscnJ', maxTimeoutSeconds: 60, extra: { feePayer: 'DQHqqUNZqrLoBD1PjiYFDac9wFhCjcDdHssSg9gWscnJ' } }], checks);
  const by = Object.fromEntries(checks.map((c) => [c.id, c]));
  assert.equal(by['accepts[0]-network'].status, 'pass');
  assert.equal(by['accepts[0]-asset'].status, 'info');
  assert.match(by['accepts[0]-asset'].message, /knows no stablecoin on Solana Edgenet/);
  assert.equal(by['testnet-only'].status, 'warn');
});

test('accepts: USDC of another network on Edgenet or a stablecoin-less EVM testnet is still a wrong-chain fail', async () => {
  const { checkAccepts } = require('../lib/diagnose');
  const asset = async (network, a, payTo) => {
    const checks = [];
    await checkAccepts([{ scheme: 'exact', network, amount: '50000', asset: a, payTo, maxTimeoutSeconds: 60, extra: { feePayer: payTo, name: 'USD Coin', version: '2' } }], checks);
    return checks.find((c) => c.id === 'accepts[0]-asset');
  };
  const onEdgenet = await asset(EDGENET, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'DQHqqUNZqrLoBD1PjiYFDac9wFhCjcDdHssSg9gWscnJ');
  assert.notEqual(onEdgenet.status, 'info');
  assert.match(onEdgenet.message, /USDC on Solana, but the network is Solana Edgenet/);
  const onBnbTestnet = await asset('eip155:97', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', '0x2222222222222222222222222222222222222222');
  assert.equal(onBnbTestnet.status, 'fail');
  assert.match(onBnbTestnet.message, /USDC on Base/);
  // Another chain's known stablecoin (BNB Chain's USDT) on BNB Chain Testnet: still judged (warn), not 'not checked'.
  const usdt = await asset('eip155:97', '0x55d398326f99059fF775485246999027B3197955', '0x2222222222222222222222222222222222222222');
  assert.equal(usdt.status, 'warn');
  // An unknown asset there is info.
  assert.equal((await asset('eip155:97', '0x3333333333333333333333333333333333333333', '0x2222222222222222222222222222222222222222')).status, 'info');
});

test('checkSolana: an Edgenet option is read from Edgenet, not devnet or mainnet', async () => {
  const { checkSolana } = require('../lib/diagnose');
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(String(url)); return Response.json({ jsonrpc: '2.0', id: 1, result: { value: [] } }); };
  try {
    await checkSolana([{ scheme: 'exact', network: EDGENET, amount: '1', asset: 'A1Z11FmQQyH3u8DTLzMBpj6q89j1TQ1d8rLuXZbz4zyF', payTo: 'DQHqqUNZqrLoBD1PjiYFDac9wFhCjcDdHssSg9gWscnJ' }], [], { rpcUrl: 'https://mainnet.example', walletCompat: false, emptyRetryMs: 0 });
  } finally { globalThis.fetch = realFetch; }
  assert.ok(urls.length > 0);
  assert.ok(urls.every((u) => u === 'https://edgenet.solana.com'), urls.join(' '));
});
