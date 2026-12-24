// Signed verdicts (lib/receipt.js): canonical JSON (same bytes as examples/canonical.py), a
// Doctor-specific key, verification, tampering and the Express middleware.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { canonicalJson, createSigner, verifyReceipt, signPaidResponses, inputHash } = require('../lib/receipt');

const SECRET = 'test-secret-that-is-long-enough-0123456789';

test('canonical JSON: sorted keys, compact, lowercase \\uXXXX, JavaScript number spelling', () => {
  const v = { verdict: 'no_go', reasons: [{ code: 'x', message: 'Tornado Cash — OFAC ✓' }], b: 1.5, a: [1, null, true, { z: 0, y: 'é' }], n: -0.001, skipped: undefined };
  assert.equal(canonicalJson(v), '{"a":[1,null,true,{"y":"\\u00e9","z":0}],"b":1.5,"n":-0.001,"reasons":[{"code":"x","message":"Tornado Cash \\u2014 OFAC \\u2713"}],"verdict":"no_go"}');
});

test('no secret: no signer; the key is Doctor-specific (same secret, different address than presign-guard)', () => {
  assert.equal(createSigner({}), null);
  const doctor = createSigner({ RECEIPT_SIGNER_SECRET: SECRET });
  const other = createSigner({ RECEIPT_SIGNER_SECRET: SECRET }, { label: 'presign-guard' });
  assert.notEqual(doctor.address, other.address);
  assert.equal(doctor.address, createSigner({ RECEIPT_SIGNER_SECRET: SECRET }).address, 'stable');
});

test('a signed verdict verifies; flipping it, moving it or another input breaks it', async () => {
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: SECRET });
  const input = { url: 'https://api.example.com/paid', max_usd: '0.05' };
  const signed = await signer.sign({ verdict: 'go', reasons: [] }, { route: 'GET /api/v1/preflight', input });
  assert.equal(signed.receipt.input_sha256, inputHash('GET /api/v1/preflight', input));
  assert.deepEqual(await verifyReceipt(signed, { signers: signer.signers, route: 'GET /api/v1/preflight', input }), { valid: true, signer: signer.address, known_signer: true, signer_status: 'current', input_matches: true });
  assert.equal((await verifyReceipt({ ...signed, verdict: 'no_go' })).valid, false);
  assert.equal((await verifyReceipt({ ...signed, receipt: { ...signed.receipt, request_id: 'other' } })).valid, false);
  assert.equal((await verifyReceipt(signed, { signers: signer.signers, route: 'GET /api/v1/preflight', input: { ...input, max_usd: '1' } })).input_matches, false);
  const moved = await verifyReceipt(signed, { signers: signer.signers, route: 'GET /api/v1/diagnose', input });
  assert.deepEqual([moved.valid, moved.input_matches, moved.reason], [false, false, 'signed, but for a different request input']);
  const stranger = createSigner({ RECEIPT_SIGNER_SECRET: `${SECRET}-x` });
  assert.match((await verifyReceipt(await stranger.sign({ verdict: 'go' }, { route: 'r', input }), { signers: signer.signers })).reason, /not by an x402 Doctor signer/);
});

test('middleware: signs 200 JSON on paid routes only, also when mounted under a prefix', async () => {
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: SECRET });
  const router = express.Router();
  router.use(signPaidResponses(signer, ['GET /api/v1/preflight']));
  router.get('/api/v1/preflight', (req, res) => (req.query.url ? res.json({ verdict: 'go' }) : res.status(400).json({ error: 'url is required' })));
  router.get('/api/health', (_req, res) => res.json({ ok: true }));
  const app = express();
  app.use(router);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ok = await (await fetch(`${base}/api/v1/preflight?url=https://x.test`)).json();
    assert.equal((await verifyReceipt(ok, { signers: signer.signers, route: 'GET /api/v1/preflight', input: { url: 'https://x.test' } })).valid, true);
    assert.equal((await (await fetch(`${base}/api/v1/preflight`)).json()).receipt, undefined, 'errors unsigned');
    assert.equal((await (await fetch(`${base}/api/health`)).json()).receipt, undefined, 'free routes unsigned');
  } finally {
    server.close();
  }
});

const { paymentOf, paymentFromHeaders, svmPayer, base58 } = require('../lib/receipt');

test('middleware: a call paid from credits or over MPP names no x402 payment, also when a payment header came along', async () => {
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: SECRET });
  const app = express();
  app.use((req, _res, next) => { if (req.get('x-test-credits')) req.fizzlCredits = { cost: 1 }; if (req.get('x-test-mpp')) req.mppPaid = { payer: null }; next(); });
  app.use(signPaidResponses(signer, ['GET /api/v1/preflight']));
  app.get('/api/v1/preflight', (_req, res) => res.json({ verdict: 'go' }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/v1/preflight`;
  const header = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: 'eip155:8453', amount: '10000' }, payload: { authorization: { from: '0x0fD3D46E688855B24536df33BBa3dFa35b67445C', nonce: '0xabc' } } })).toString('base64');
  try {
    const paid = await (await fetch(url, { headers: { 'payment-signature': header } })).json();
    assert.equal(paid.receipt.payment.nonce, '0xabc');
    const credits = await (await fetch(url, { headers: { 'payment-signature': header, 'x-test-credits': '1' } })).json();
    assert.ok(credits.receipt);
    assert.ok(!credits.receipt.payment);
    const mpp = await (await fetch(url, { headers: { 'payment-signature': header, 'x-test-mpp': '1' } })).json();
    assert.ok(mpp.receipt);
    assert.ok(!mpp.receipt.payment);
  } finally { server.close(); }
});

test('payment: EVM EIP-3009 payer + nonce from either header name; inside the signed bytes', async () => {
  const payload = {
    x402Version: 2,
    accepted: { scheme: 'exact', network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', amount: '1000', payTo: '0x6B0F4651eD42893ab58139938175E4a69f175F25' },
    payload: { signature: '0x11', authorization: { from: '0x0fD3D46E688855B24536df33BBa3dFa35b67445C', value: '1000', nonce: '0xabc' } },
  };
  const header = Buffer.from(JSON.stringify(payload)).toString('base64');
  assert.equal(paymentFromHeaders({ 'payment-signature': header }).nonce, '0xabc');
  assert.equal(paymentFromHeaders({ 'x-payment': header }).payer, '0x0fD3D46E688855B24536df33BBa3dFa35b67445C');
  assert.equal(paymentFromHeaders({ 'payment-signature': 'x' }), null);
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: SECRET });
  const signed = await signer.sign({ verdict: 'go' }, { route: 'GET /api/v1/preflight', input: {}, payment: paymentOf(payload) });
  assert.equal(signed.receipt.payment.proof, 'eip3009');
  const swapped = { ...signed, receipt: { ...signed.receipt, payment: { ...signed.receipt.payment, nonce: '0xdef' } } };
  assert.equal((await verifyReceipt(swapped, { signers: signer.signers })).valid, false);
});

test('payment: Solana transfer authority is signer #2 after the fee payer', () => {
  const authority = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
  const tx = Buffer.concat([Buffer.from([2]), Buffer.alloc(128), Buffer.from([0x80, 2, 0, 1, 3]), Buffer.alloc(32, 7), authority, Buffer.alloc(32, 9), Buffer.alloc(40)]);
  assert.equal(base58(authority), '4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw', 'same as @solana/kit (checked in presign-guard)');
  assert.equal(svmPayer(tx.toString('base64')), '4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw');
  assert.equal(svmPayer('!!'), null);
});

const { certMessage, certValid, AUTHORITY } = require('../lib/receipt');
const { privateKeyToAccount, generatePrivateKey } = require('viem/accounts');

const authority = privateKeyToAccount(generatePrivateKey());
const certFor = async (address, validFrom = '2026-09-01', key = authority) =>
  `${validFrom}:${await key.signMessage({ message: certMessage({ service: 'x402-doctor', signer: address, valid_from: validFrom }) })}`;

test('certificate: the payout wallet authorises the key; it rides in every receipt and verifies without pinned signers', async () => {
  assert.equal(AUTHORITY, '0x6B0F4651eD42893ab58139938175E4a69f175F25');
  const address = createSigner({ RECEIPT_SIGNER_SECRET: SECRET }).address;
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: SECRET, RECEIPT_AUTHORITY: authority.address, RECEIPT_SIGNER_CERT: await certFor(address) });
  const cert = await signer.certificate();
  assert.equal(cert.service, 'x402-doctor');
  assert.equal(await certValid(cert, { authority: authority.address, service: 'presign-guard' }), false, 'bound to the service');
  const signed = await signer.sign({ verdict: 'go' }, { route: 'GET /api/v1/preflight', input: {} });
  const ok = await verifyReceipt(signed, { authority: authority.address });
  assert.deepEqual([ok.valid, ok.signer_status], [true, 'certified']);
  const backdated = { ...signed, receipt: { ...signed.receipt, cert: { ...signed.receipt.cert, valid_from: '2020-01-01' } } };
  assert.equal((await verifyReceipt(backdated, { authority: authority.address })).valid, false);
});

test('certificate: wrong, foreign or future certificates do not make a key trusted', async () => {
  const address = createSigner({ RECEIPT_SIGNER_SECRET: `${SECRET}-2` }).address;
  const env = (cert) => ({ RECEIPT_SIGNER_SECRET: `${SECRET}-2`, RECEIPT_AUTHORITY: authority.address, RECEIPT_SIGNER_CERT: cert });
  assert.equal(await createSigner(env(await certFor(address, '2026-09-01', privateKeyToAccount(generatePrivateKey())))).certificate(), null);
  assert.equal(await createSigner(env('garbage')).certificate(), null);
  const future = await createSigner(env(await certFor(address, '2999-01-01'))).sign({ verdict: 'go' }, { route: 'r', input: {} });
  assert.equal((await verifyReceipt(future, { authority: authority.address })).valid, false);
});

test('examples/canonical.py matches canonicalJson byte for byte', (t) => {
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  const cases = [
    0.000001, 1.0, 1.5e-5, 1e-7, 123.456, 1e21, 1.5e21, 0.1, -0.5, -1e-7, 100, 5e-324, 1.7976931348623157e308, 0, 12345678901234567890,
    { '\u{10000}': 1, '\ue000': 2, b: 3, a: [1.0, 'x\u007fy', 'é', 'tab\t', 'ctl\u001f', '😀'] },
    { price: 0.00001234, liquidity: 1520000.0, name: 'Ünïcødé', nested: { z: null, y: true, x: false } },
    Array.from({ length: 300 }, (_, i) => Math.sin(i + 1) * 10 ** ((i % 50) - 25)),
  ];
  const run = spawnSync('python3', ['-c', 'import json,sys;from canonical import canonical;print(json.dumps([canonical(c) for c in json.load(sys.stdin)]))'], { cwd: path.join(__dirname, '../examples'), input: JSON.stringify(cases), encoding: 'utf8' });
  if (run.error && run.error.code === 'ENOENT') return t.skip('python3 not installed');
  assert.equal(run.status, 0, run.stderr);
  const py = JSON.parse(run.stdout);
  cases.forEach((c, i) => assert.equal(py[i], canonicalJson(c), `case ${i}`));
});

test('payment: an x402 v1 payload puts only what was signed in the receipt', () => {
  const { paymentFromHeaders } = require('../lib/receipt');
  const of = (p) => paymentFromHeaders({ 'x-payment': Buffer.from(JSON.stringify(p)).toString('base64') });
  const authorization = { from: '0x0fD3D46E688855B24536df33BBa3dFa35b67445C', to: '0x6B0F4651eD42893ab58139938175E4a69f175F25', value: '10000', nonce: '0xabc' };
  const claimed = { network: 'eip155:1', asset: '0xother', amount: '999000000', payTo: '0x0000000000000000000000000000000000000001' };
  assert.deepEqual(of({ x402Version: 1, scheme: 'exact', ...claimed, network: 'base', accepted: claimed, payload: { signature: '0x11', authorization } }),
    { network: 'base', asset: null, amount: '10000', pay_to: authorization.to, payer: authorization.from, nonce: '0xabc', proof: 'eip3009' });
  assert.equal(of({ x402Version: 1, scheme: 'exact', network: 'xrpl', accepted: claimed, payload: { signedTxBlob: 'AB' } }), null);
});
