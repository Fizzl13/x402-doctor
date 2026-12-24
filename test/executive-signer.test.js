'use strict';

// lib/executive-signer.js and its routes: a Metaplex agent's executive signs payments within the owner's signed
// limits. No network: a fake RPC gives the blockhash, keys are made in the test.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const {
  getBase58Decoder, getTransactionDecoder, getCompiledTransactionMessageDecoder, decompileTransactionMessage,
  getAddressFromPublicKey, createKeyPairFromBytes, verifySignature, getPublicKeyFromAddress,
} = require('@solana/kit');
const { createExecutiveSigner, memoryLedger, agentAccounts, SOLANA_DEVNET, SOLANA_MAINNET } = require('../lib/executive-signer');
const { createApp } = require('../server.js');

const b58 = (bytes) => getBase58Decoder().decode(bytes);
function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { privateKey, secret: new Uint8Array([...priv, ...pub]), address: b58(pub) };
}
const owner = keypair();
const executive = keypair();
const asset = keypair().address;
const mint = keypair().address;
const sellerA = keypair().address;
const sellerB = keypair().address;
const facilitatorFeePayer = keypair().address;
const TOKEN = 'a'.repeat(40);
const NOW = Date.UTC(2026, 11, 12, 22, 0);

function envFor(policyOver = {}, envOver = {}) {
  const policy = JSON.stringify({ version: 1, expires: '2027-01-31T00:00:00Z', network: SOLANA_DEVNET, asset, owner: owner.address, mint, decimals: 6, maxPerPayment: '20000', maxPerDay: '100000', sellers: [sellerA, sellerB], ...policyOver });
  const sig = b58(crypto.sign(null, Buffer.from(policy), owner.privateKey));
  return { EXECUTIVE_ROUTE: 'on', EXECUTIVE_KEY: b58(executive.secret), EXECUTIVE_API_TOKEN: TOKEN, EXECUTIVE_POLICY: policy, EXECUTIVE_POLICY_SIG: sig, EXECUTIVE_RPC_URL: 'http://rpc.invalid', ...envOver };
}
const blockhash = b58(crypto.randomBytes(32));
const rpc = { getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash, lastValidBlockHeight: 1000n } }) }) };
const quiet = { log() {}, warn() {}, error() {} };
const signerFor = (env, ledger = memoryLedger()) => createExecutiveSigner({ env, rpc, ledger, log: quiet, now: () => NOW });
const req = (over = {}) => ({ scheme: 'exact', network: SOLANA_DEVNET, asset: mint, amount: '20000', payTo: sellerA, maxTimeoutSeconds: 300, extra: { feePayer: facilitatorFeePayer }, ...over });

test('off unless EXECUTIVE_ROUTE=on', async () => {
  const s = createExecutiveSigner({ env: {}, rpc, log: quiet });
  assert.equal(await s.ready, false);
  assert.deepEqual(await s.status(), { enabled: false, reason: 'off' });
  assert.equal((await s.sign(req())).reason, 'off');
});

test('stays off when the owner did not sign this exact policy', async () => {
  const env = envFor();
  const s = signerFor({ ...env, EXECUTIVE_POLICY: env.EXECUTIVE_POLICY.replace('"100000"', '"900000"') });
  assert.equal(await s.ready, false);
  assert.equal((await s.status()).reason, 'policy signature invalid');
});

test('stays off with a short API token, a bad key, or the owner key as executive', async () => {
  assert.match((await signerFor(envFor({}, { EXECUTIVE_API_TOKEN: 'short' })).status()).reason, /32 characters/);
  assert.match((await signerFor(envFor({}, { EXECUTIVE_KEY: 'abc' })).status()).reason, /64-byte/);
  assert.match((await signerFor(envFor({}, { EXECUTIVE_KEY: b58(owner.secret) })).status()).reason, /owner key/);
});

test('mainnet stays off without the Redis day ledger', async () => {
  const s = createExecutiveSigner({ env: envFor({ network: SOLANA_MAINNET }), rpc, log: quiet });
  assert.equal(await s.ready, false);
  assert.match((await s.status()).reason, /Redis/);
});

test('signs a payment within the limits: one transferChecked through ExecuteV1, signed by the executive only', async () => {
  const s = signerFor(envFor());
  assert.equal(await s.ready, true);
  const r = await s.sign(req());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.spentToday, '20000');
  const tx = getTransactionDecoder().decode(Buffer.from(r.payment.payload.transaction, 'base64'));
  const message = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(tx.messageBytes));
  assert.equal(message.feePayer.address, facilitatorFeePayer);
  assert.equal(message.instructions.length, 3);
  const ex = message.instructions[2];
  assert.equal(ex.programAddress, 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d');
  const accounts = await agentAccounts({ asset, executive: executive.address, mint });
  assert.equal(ex.accounts[0].address, asset);
  assert.equal(ex.accounts[7].address, accounts.delegateRecord);
  assert.equal(ex.accounts[8].address, accounts.signerAta);
  // Signatures: the fee payer's slot is empty (the facilitator signs last), the executive's is valid.
  const sigs = Object.entries(tx.signatures);
  assert.equal(sigs.length, 2);
  assert.equal(tx.signatures[facilitatorFeePayer], null);
  const key = await getPublicKeyFromAddress(executive.address);
  assert.equal(await verifySignature(key, tx.signatures[executive.address], tx.messageBytes), true);
  // The executive's address matches the key it was given.
  assert.equal(await getAddressFromPublicKey((await createKeyPairFromBytes(executive.secret)).publicKey), executive.address);
  assert.deepEqual(JSON.parse(Buffer.from(r.paymentHeader, 'base64')), r.payment);
});

test('refuses what the policy does not allow, before signing', async () => {
  const s = signerFor(envFor());
  assert.equal((await s.sign(req({ amount: '20001' }))).reason, 'over_payment_limit');
  assert.equal((await s.sign(req({ payTo: keypair().address }))).reason, 'seller_not_allowed');
  assert.equal((await s.sign(req({ asset: keypair().address }))).reason, 'wrong_asset');
  assert.equal((await s.sign(req({ network: SOLANA_MAINNET }))).reason, 'wrong_network');
  assert.equal((await s.sign(req({ scheme: 'upto' }))).reason, 'scheme_not_exact');
  assert.equal((await s.sign(req({ extra: {} }))).reason, 'missing_fee_payer');
  assert.equal((await s.sign(req({ extra: { feePayer: executive.address } }))).reason, 'fee_payer_not_allowed');
  assert.equal((await s.sign(req({ extra: { feePayer: owner.address } }))).reason, 'fee_payer_not_allowed');
  const st = await s.status();
  assert.equal(st.spentToday, '0');
  assert.equal(st.recent.length, 3); // the three guard refusals are logged
});

test('the day limit holds across sellers, and a failed build gives the amount back', async () => {
  const ledger = memoryLedger();
  const s = signerFor(envFor(), ledger);
  for (let i = 0; i < 5; i++) assert.equal((await s.sign(req({ payTo: i % 2 ? sellerB : sellerA }))).ok, true, `payment ${i + 1}`);
  const sixth = await s.sign(req());
  assert.equal(sixth.reason, 'over_day_limit');
  assert.equal(sixth.spentToday, '100000');
  // A build failure (RPC down) after the reservation does not use up the day.
  const ledger2 = memoryLedger();
  const broken = createExecutiveSigner({ env: envFor(), rpc: { getLatestBlockhash: () => ({ send: async () => { throw new Error('down'); } }) }, ledger: ledger2, log: quiet, now: () => NOW });
  assert.equal((await broken.sign(req())).reason, 'build_failed');
  assert.equal(await ledger2.spent('2026-12-12'), 0n);
  // A ledger that can't take it back: asked once, and the caller still gets its answer.
  let asked = 0;
  const deaf = { ...memoryLedger(), release: async () => { asked += 1; throw new Error('the store did not answer'); } };
  const s3 = createExecutiveSigner({ env: envFor(), rpc: { getLatestBlockhash: () => ({ send: async () => { throw new Error('down'); } }) }, ledger: deaf, log: quiet, now: () => NOW });
  assert.deepEqual([(await s3.sign(req())).reason, asked], ['build_failed', 1]);
});

function listen(app) {
  return new Promise((resolve) => { const srv = http.createServer(app).listen(0, () => resolve(srv)); });
}
async function call(srv, method, path, { token, body } = {}) {
  const res = await fetch(`http://127.0.0.1:${srv.address().port}${path}`, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test('routes: 404 while off, 401 without the token, then sign and status', async () => {
  const off = await listen(createApp({ env: {}, executive: createExecutiveSigner({ env: {}, log: quiet }) }));
  try {
    assert.equal((await call(off, 'POST', '/api/v1/executive/sign', { token: TOKEN, body: { requirements: req() } })).status, 404);
    assert.equal((await call(off, 'GET', '/api/v1/executive/status', { token: TOKEN })).status, 404);
  } finally { off.close(); }
  const on = await listen(createApp({ env: {}, executive: signerFor(envFor()) }));
  try {
    assert.equal((await call(on, 'POST', '/api/v1/executive/sign', { body: { requirements: req() } })).status, 401);
    assert.equal((await call(on, 'POST', '/api/v1/executive/sign', { token: 'b'.repeat(40), body: { requirements: req() } })).status, 401);
    const ok = await call(on, 'POST', '/api/v1/executive/sign', { token: TOKEN, body: { requirements: req() } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    const refused = await call(on, 'POST', '/api/v1/executive/sign', { token: TOKEN, body: { requirements: req({ amount: '30000' }) } });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.reason, 'over_payment_limit');
    const st = await call(on, 'GET', '/api/v1/executive/status', { token: TOKEN });
    assert.equal(st.status, 200);
    assert.equal(st.body.spentToday, '20000');
    assert.equal(st.body.executive, executive.address);
    assert.equal(st.body.recent.length, 2);
  } finally { on.close(); }
});

test('a policy needs a version and an expiry within a year, and stops at the expiry', async () => {
  assert.match((await signerFor(envFor({ version: 0 })).status()).reason, /version/);
  assert.match((await signerFor(envFor({ expires: 'soon' })).status()).reason, /ISO date/);
  assert.match((await signerFor(envFor({ expires: '2026-12-01T00:00:00Z' })).status()).reason, /expired/);
  assert.match((await signerFor(envFor({ expires: '2028-01-01T00:00:00Z' })).status()).reason, /year/);
  let t = NOW;
  const s = createExecutiveSigner({ env: envFor({ expires: '2026-12-13T00:00:00Z' }), rpc, ledger: memoryLedger(), log: quiet, now: () => t });
  assert.equal((await s.sign(req())).ok, true);
  t = Date.UTC(2026, 11, 13, 0, 0);
  assert.equal((await s.sign(req())).reason, 'policy_expired');
  assert.equal((await s.status()).expired, true);
});

test('an older policy version is refused once a newer one has signed', async () => {
  const ledger = memoryLedger();
  const v2 = signerFor(envFor({ version: 2 }), ledger);
  assert.equal((await v2.sign(req())).ok, true);
  const v1 = signerFor(envFor({ version: 1, maxPerPayment: '20000' }), ledger);
  const r = await v1.sign(req());
  assert.equal(r.reason, 'policy_superseded');
  assert.equal(r.highestVersion, 2);
  assert.equal(await ledger.spent('2026-12-12'), 20000n); // the refused one reserved nothing
  assert.equal((await v2.sign(req())).ok, true); // the same version keeps working
});
