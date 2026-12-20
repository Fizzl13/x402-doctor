// Post-quantum readiness (lib/pq-readiness.js, diagnose check 'pq-readiness'): a real TLS handshake against local
// servers with and without the hybrid group, the ML-DSA receipts read from a 402, and the check's lines.
const test = require('node:test');
const assert = require('node:assert/strict');
const tls = require('node:tls');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { probePqTls, pqReceiptsOf, describe, PQ_GROUP } = require('../lib/pq-readiness');
const { checkPqReadiness } = require('../lib/diagnose');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-tls-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
const server = (ecdhCurve) => new Promise((resolve) => {
  const s = tls.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')), ecdhCurve }, (c) => c.end());
  s.listen(0, '127.0.0.1', () => resolve(s));
});
const local = (hostname, options, cb) => cb(null, options && options.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4);

test('TLS probe: a server with X25519MLKEM768 is "pq", a classical one is "classical"', async (t) => {
  const pq = await server(`${PQ_GROUP}:X25519`);
  const classical = await server('X25519:P-256');
  t.after(() => { pq.close(); classical.close(); });
  const a = await probePqTls(`https://localhost:${pq.address().port}/x`, { lookup: local });
  assert.equal(a.status, 'pq');
  assert.equal(a.protocol, 'TLSv1.3');
  const b = await probePqTls(`https://localhost:${classical.address().port}/x`, { lookup: local });
  assert.equal(b.status, 'classical');
});

test('TLS probe: http is classical; an unreachable host, a private address and a bad URL are "unknown"', async () => {
  assert.equal((await probePqTls('http://example.com/x')).status, 'classical');
  assert.equal((await probePqTls('not a url')).status, 'unknown');
  assert.equal((await probePqTls('https://127.0.0.1:1/x')).status, 'unknown', 'the private-address guard refuses it');
  const refused = await probePqTls('https://localhost:1/x', { lookup: local, timeoutMs: 2000 });
  assert.equal(refused.status, 'unknown');
});

test('ML-DSA receipts and offers in a 402 (x402#4599)', () => {
  const jws = (alg) => `${Buffer.from(JSON.stringify({ alg, kid: 'did:web:a#k' })).toString('base64url')}.e30.c2ln`;
  assert.deepEqual(pqReceiptsOf({}), { receipts: false, offers: false });
  assert.deepEqual(pqReceiptsOf({ extensions: { 'offer-receipt': { info: { receipt: { format: 'eip712', alternatives: [{ format: 'jws', alg: 'ML-DSA-65' }] } } } } }), { receipts: true, offers: false });
  assert.deepEqual(pqReceiptsOf({ extensions: { 'offer-receipt': { info: { offers: [{ format: 'jws', signature: jws('ML-DSA-65') }] } } } }), { receipts: false, offers: true });
  assert.deepEqual(pqReceiptsOf({ extensions: { 'offer-receipt': { info: { offers: [{ format: 'jws', signature: jws('ES256K') }], receipt: { format: 'eip712' } } } } }), { receipts: false, offers: false });
});

test('diagnose check: pass with PQ TLS, info (with a hint) without; nothing for http', async () => {
  const challenge = { extensions: { 'offer-receipt': { info: { receipt: { format: 'eip712', alternatives: [{ format: 'jws', alg: 'ML-DSA-65' }] } } } } };
  const checks = [];
  await checkPqReadiness('https://a.example/x', challenge, checks, { probe: async () => ({ status: 'pq', group: PQ_GROUP }) });
  assert.equal(checks[0].id, 'pq-readiness');
  assert.equal(checks[0].status, 'pass');
  assert.deepEqual(checks[0].pq, { tls: 'pq', group: PQ_GROUP, receipts: true, offers: false });
  assert.match(checks[0].message, /signs x402 receipts with ML-DSA/);
  const c2 = [];
  await checkPqReadiness('https://b.example/x', {}, c2, { probe: async () => ({ status: 'classical', reason: 'no' }) });
  assert.equal(c2[0].status, 'info');
  assert.match(c2[0].hint, /X25519MLKEM768/);
  const c3 = [];
  await checkPqReadiness('http://c.example/x', {}, c3, { probe: async () => { throw new Error('not called'); } });
  assert.equal(c3.length, 0);
  assert.match(describe({ status: 'unknown', reason: 'timeout' }, { receipts: false, offers: false }), /not checked \(timeout\)/);
});

test('pq-readiness: Algorand accepts list Falcon-1024 payers once, with the @x402/avm caveat', () => {
  const { pqPaymentNetworksOf } = require('../lib/pq-readiness');
  const SHORT = 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k';
  const FULL = 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=';
  const TESTNET = 'algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe';
  const nets = pqPaymentNetworksOf({ accepts: [{ network: SHORT }, { network: FULL }, { network: TESTNET }, { network: 'algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=' }, { network: 'eip155:8453' }] });
  assert.deepEqual(nets.map((n) => [n.name, n.testnet]), [['Algorand', false], ['Algorand Testnet', true]]);
  assert.deepEqual(nets[0].signatures, ['Falcon-1024']);
  assert.match(nets[0].caveat, /@x402\/avm 2\.34 and earlier refuse Falcon-signed payments as unsigned/);
  const text = describe({ status: 'unknown', reason: 'x' }, { receipts: false, offers: false }, nets);
  assert.equal(text.match(/accepts payment on Algorand,/g).length, 1);
  assert.match(text, /accepts payment on Algorand, where the payer can sign the transaction with Falcon-1024 \(but x402 facilitators built on @x402\/avm 2\.34 and earlier refuse Falcon-signed payments as unsigned, so pay from an ed25519 account here\)/);
  assert.match(text, /accepts payment on Algorand Testnet, where the payer can sign the transaction with Falcon-1024 \(a test network, not mainnet; but x402 facilitators/);
});

test('pq-readiness check: the JSON carries the Algorand caveat', async () => {
  const checks = [];
  await checkPqReadiness('https://seller.example/api', { accepts: [{ network: 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k' }] }, checks, { probe: async () => ({ status: 'pq', group: PQ_GROUP }) });
  const nets = checks[0].pq.payment_networks;
  assert.equal(nets.length, 1);
  assert.match(nets[0].caveat, /refuse Falcon-signed payments as unsigned/);
});
