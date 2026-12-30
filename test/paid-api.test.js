// Paid agent API (GET /api/v1/diagnose) against a mock PayAI facilitator that
// really verifies the EIP-3009 signature, paid by a real x402 client.

// No real Base RPC in tests: the payout-wallet lookup fails fast and is skipped.
process.env.BASE_RPC_URL = 'http://127.0.0.1:1';

const test = require('node:test');
const { parsePaymentRequired } = require('@x402/core/schemas');
const assert = require('node:assert/strict');
const http = require('node:http');
const { verifyTypedData } = require('viem');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { wrapFetchWithPayment, x402Client } = require('@x402/fetch');
const { ExactEvmScheme } = require('@x402/evm/exact/client');
const { createApp } = require('../server');
const { createPayerCluster } = require('../lib/payer-cluster');

const BASE = 'eip155:8453';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const PAY_TO_BASE = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const PAY_TO_SOLANA = 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9';

const servers = [];
const state = { verify: 0, settle: 0, extensions: null, chainDown: false };
const askedElsewhere = [];
function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
}
async function body(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}
const json = (res, value) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(value));
};

let facilitatorUrl;
let targetUrl;
let api;

test.before(async () => {
  facilitatorUrl = await listen(async (req, res) => {
    if (req.url.endsWith('/supported')) {
      return json(res, {
        kinds: [
          { x402Version: 2, scheme: 'exact', network: BASE },
          { x402Version: 2, scheme: 'exact', network: SOLANA, extra: { feePayer: '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4' } },
        ],
        extensions: [],
        signers: {},
      });
    }
    const { paymentPayload, paymentRequirements: reqs } = await body(req);
    state.extensions = paymentPayload.extensions;
    const { authorization, signature } = paymentPayload.payload;
    const valid = await verifyTypedData({
      address: authorization.from,
      domain: { name: reqs.extra.name, version: reqs.extra.version, chainId: 8453, verifyingContract: reqs.asset },
      types: {
        TransferWithAuthorization: [
          { name: 'from', type: 'address' },
          { name: 'to', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'validAfter', type: 'uint256' },
          { name: 'validBefore', type: 'uint256' },
          { name: 'nonce', type: 'bytes32' },
        ],
      },
      primaryType: 'TransferWithAuthorization',
      message: authorization,
      signature,
    });
    const ok = valid && authorization.to === reqs.payTo && BigInt(authorization.value) >= BigInt(reqs.amount);
    if (req.url.endsWith('/verify')) {
      state.verify++;
      return json(res, ok ? { isValid: true, payer: authorization.from } : { isValid: false, invalidReason: 'invalid_signature', payer: authorization.from });
    }
    state.settle++;
    return json(res, { success: true, transaction: '0xsettled', network: BASE, payer: authorization.from });
  });

  // The endpoint being diagnosed: a minimal x402 v2 service.
  targetUrl = await listen((_req, res) => {
    const challenge = { x402Version: 2, accepts: [{ scheme: 'exact', network: BASE, amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: PAY_TO_BASE, maxTimeoutSeconds: 60 }] };
    res.statusCode = 402;
    res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
    json(res, challenge);
  });

  const env = { AGENT_PAYOUT_WALLET: PAY_TO_BASE, AGENT_PAYOUT_WALLET_SOLANA: PAY_TO_SOLANA, FACILITATOR_URL: facilitatorUrl, RECEIPT_SIGNER_SECRET: 'paid-api-test-secret-long-enough-0123456789', MPP_SECRET: 'paid-api-mpp-secret-0123456789', BUILDER_CODE: 'fizzl_test' };
  const trustIndex = {
    lookup: async (u) => (u.startsWith(targetUrl) ? { days_checked: 5, days_payable: 1, payable_ratio: 0.2, history: 'nnngn', last: 'n', streak: 1, days: ['2026-10-31'], payto: { a: { 'eip155:8453': '0000000000' }, s: '2026-10-01' } } : null),
    seller: async (u) => (u.startsWith(targetUrl) ? { origin: new URL(targetUrl).origin, resources: 4, payable_now: 1, avg_payable_ratio: 0.25, unreliable: 3 } : null),
    refresh: () => Promise.resolve(),
    summary: () => ({ updated: '2026-09-23T03:00:00Z', days: 5, resources: 1, latest: { go: 0, caution: 0, no_go: 1, unreachable: 0 } }),
  };
  // A tiny simulated Base for the payer cluster check: CLUSTER_WALLET got 0.136325 USDC at block 35,000,000 from an
  // EOA that sent 498 transactions (the 19 Dec 2026 swarm scan's wallet factory).
  const chainUrl = await listen(async (req, res) => {
    const { id, method, params } = await body(req);
    if (state.chainDown) { res.statusCode = 502; return res.end('bad gateway'); }
    const out = (result) => json(res, { jsonrpc: '2.0', id, result });
    const latest = 40_000_000;
    if (method === 'eth_blockNumber') return out(`0x${latest.toString(16)}`);
    if (method === 'eth_call') {
      const who = `0x${params[0].data.slice(-40)}`;
      const has = who === CLUSTER_WALLET.toLowerCase() && Number(BigInt(params[1])) >= 35_000_000;
      return out(`0x${(has ? 136325 : 0).toString(16).padStart(64, '0')}`);
    }
    if (method === 'eth_getLogs') return out(Number(BigInt(params[0].fromBlock)) === 35_000_000 ? [{ topics: [params[0].topics[0], `0x${'0'.repeat(24)}${CLUSTER_FUNDER.slice(2)}`, params[0].topics[2]], data: `0x${(136325).toString(16).padStart(64, '0')}`, transactionHash: '0xfund' }] : []);
    if (method === 'eth_getBlockByNumber') return out({ timestamp: '0x6930ed00' });
    if (method === 'eth_getCode') return out('0x');
    if (method === 'eth_getTransactionCount') return out('0x1f2');
    return json(res, { jsonrpc: '2.0', id, error: { message: 'unsupported' } });
  });
  const payerCluster = createPayerCluster({ rpcUrls: chainUrl }); // only the fake chain, no public nodes behind it
  // Who asked for the latest purchase elsewhere, and whether live (one endpoint) or not (a batch).
  const deliveryElsewhere = { refresh: async () => {}, forUrl: async (url, opts) => { askedElsewhere.push([url, opts.live]); return null; } };
  const app = createApp({ allowPrivate: true, env, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, trustIndex, payerCluster, deliveryElsewhere });
  api = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
});

test.after(() => servers.forEach((s) => s.close()));
test.beforeEach(() => {
  state.verify = 0;
  state.settle = 0;
  state.chainDown = false;
});

const CLUSTER_WALLET = '0x3A5dB87d8fCF46ccA13bd7155982A32e2e24b2b0';
const CLUSTER_FUNDER = '0x6ab0bc1d16a9d59504cfa858def210f9ddadd53d';

const diagnoseUrl = (target, extra = '') => `${api}/api/v1/diagnose?url=${encodeURIComponent(target)}${extra}`;

test('unpaid request: 402 offering $0.01 USDC on Base and Solana, mirrored into the body', async () => {
  const res = await fetch(diagnoseUrl(targetUrl));
  assert.equal(res.status, 402);
  assert.ok(res.headers.get('payment-required'));
  const challenge = await res.json();
  assert.deepEqual(challenge.accepts.map((a) => a.network).sort(), [BASE, SOLANA].sort());
  for (const a of challenge.accepts) assert.equal(a.amount, '10000');
  assert.equal(challenge.accepts.find((a) => a.network === SOLANA).payTo, PAY_TO_SOLANA);
  assert.equal(state.verify, 0);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('an x402 v1 payment gets a 402 that says why: this service speaks v2, and which clients to use', async () => {
  const v1 = Buffer.from(JSON.stringify({ x402Version: 1, scheme: 'exact', network: 'base', payload: { signature: '0x00', authorization: {} } })).toString('base64');
  const res = await fetch(diagnoseUrl(targetUrl), { headers: { 'X-PAYMENT': v1 } });
  assert.equal(res.status, 402);
  const body = await res.json();
  assert.match(body.error, /x402 v1 payment not accepted \(network "base"\): this service speaks x402 v2/);
  assert.ok(body.upgrade.some((u) => /@x402\/fetch/.test(u)));
  assert.ok(Array.isArray(body.accepts), 'the v2 terms are still there');
  assert.equal(state.verify, 0);
  const plain = await (await fetch(diagnoseUrl(targetUrl))).json();
  assert.equal(plain.upgrade, undefined, 'an unpaid request gets the plain 402');
});

test('called on the Render address, a paid route goes to the same route on x402-doctor.fizzl.eu (308), where the challenge names it', async () => {
  const { port } = new URL(api);
  const res = await new Promise((resolve, reject) => {
    require('node:http').get({ host: '127.0.0.1', port, path: '/api/v1/diagnose', headers: { host: 'x402-doctor.onrender.com' } }, (r) => { r.resume(); resolve(r); }).on('error', reject);
  });
  assert.equal(res.statusCode, 308);
  assert.equal(res.headers.location, 'https://x402-doctor.fizzl.eu/api/v1/diagnose');
  assert.equal(res.headers['payment-required'], undefined);
});

test('bare route (no url) answers 402 so indexers like x402scan can register it', async () => {
  const res = await fetch(`${api}/api/v1/diagnose`);
  assert.equal(res.status, 402);
});

test('invalid input is rejected before payment', async () => {
  for (const url of [`${api}/api/v1/diagnose?url=not-a-url`, `${api}/api/v1/diagnose?url=ftp%3A%2F%2Fx.y`, diagnoseUrl(targetUrl, '&method=PUT')]) {
    const res = await fetch(url);
    assert.equal(res.status, 400, url);
    assert.equal(res.headers.get('payment-required'), null, url);
  }
  // An example body: JSON, one value, with POST, one endpoint (not the batch).
  const body = (b) => `&body=${encodeURIComponent(b)}`;
  for (const url of [diagnoseUrl(targetUrl, body('not json')), diagnoseUrl(targetUrl, `&method=GET${body('{}')}`), diagnoseUrl(targetUrl, `${body('{}')}${body('{}')}`),
    `${api}/api/v1/preflight/batch?url=${encodeURIComponent(targetUrl)}${body('{}')}`]) {
    const res = await fetch(url);
    assert.equal(res.status, 400, url.slice(0, 200));
    assert.equal(res.headers.get('payment-required'), null);
  }
  for (const url of [diagnoseUrl(targetUrl, body('{"csvText":"a,b"}')), `${api}/api/v1/fix?url=${encodeURIComponent(targetUrl)}&method=POST${body('{"a":1}')}`, diagnoseUrl(targetUrl, '&body=')]) {
    assert.equal((await fetch(url)).status, 402, 'a valid (or blank) body gets the challenge');
  }
  const header = JSON.parse(Buffer.from((await fetch(diagnoseUrl(targetUrl))).headers.get('payment-required'), 'base64').toString('utf8'));
  assert.equal(header.extensions.bazaar.schema.properties.input.properties.queryParams.properties.body.type, 'string', 'the Bazaar input schema lists body');
});

test('paid request: a real signed Base payment returns the diagnosis and is settled once', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_version, accepts) => accepts.find((a) => a.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  const paidFetch = wrapFetchWithPayment(fetch, client);

  const res = await paidFetch(diagnoseUrl(targetUrl));
  const report = await res.json();
  assert.equal(res.status, 200, JSON.stringify(report));
  assert.equal(report.url, new URL(targetUrl).href);
  assert.ok(report.checks.some((c) => c.id === 'returns-402' && c.status === 'pass'));
  assert.equal(res.headers.get('cache-control'), 'no-store, private', 'a shared cache must not hand the paid answer to the next caller');
  assert.equal(state.verify, 1);
  assert.equal(state.settle, 1);
});

test('paid request: the PAYMENT-RESPONSE carries a standard x402 receipt (offer-receipt, EIP-712) by the receipt signer', async () => {
  const { verifyReceiptSignatureEIP712 } = require('@x402/extensions/offer-receipt');
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_version, accepts) => accepts.find((a) => a.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  const res = await wrapFetchWithPayment(fetch, client)(diagnoseUrl(targetUrl));
  assert.equal(res.status, 200);
  const settle = JSON.parse(Buffer.from(res.headers.get('payment-response'), 'base64').toString('utf8'));
  const receipt = settle.extensions['offer-receipt'].info.receipt;
  assert.equal(receipt.format, 'eip712');
  assert.deepEqual(Object.keys(receipt.payload).sort(), ['issuedAt', 'network', 'payer', 'resourceUrl', 'transaction', 'version']);
  assert.equal(receipt.payload.resourceUrl, `${api}/api/v1/diagnose`, 'no query: a receipt travels, the checked URL stays private');
  assert.equal(receipt.payload.payer.toLowerCase(), account.address.toLowerCase());
  assert.equal(receipt.payload.network, BASE);
  assert.equal(receipt.payload.transaction, '0xsettled');
  const verified = await verifyReceiptSignatureEIP712(receipt);
  const signerFile = await (await fetch(`${api}/.well-known/x402-doctor-signer.json`)).json();
  assert.equal(verified.signer.toLowerCase(), signerFile.signers[0].address.toLowerCase(), 'the same key as the body receipts');
  const did = await (await fetch(`${api}/.well-known/did.json`)).json();
  assert.ok(did.id.startsWith('did:web:'));
  assert.equal(did.verificationMethod[0].blockchainAccountId.toLowerCase(), `eip155:1:${verified.signer}`.toLowerCase());
  // The 402 says receipts come after payment, and has no offers (the header stays small).
  const challenge = JSON.parse(Buffer.from((await fetch(diagnoseUrl(targetUrl))).headers.get('payment-required'), 'base64').toString('utf8'));
  assert.equal(challenge.extensions['offer-receipt'].info.receipt.format, 'eip712');
  assert.equal(challenge.extensions['offer-receipt'].info.offers, undefined);
});

test('paid request with X-Sealed-Delivery: the signed answer arrives sealed to the buyer key, opens, and its receipt verifies', async () => {
  const sealedDelivery = require('../lib/sealed-delivery');
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_version, accepts) => accepts.find((a) => a.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  let paymentHeader = null;
  const recording = (input, init) => {
    const headers = new Headers(input instanceof Request ? input.headers : init && init.headers);
    if (headers.get('payment-signature')) paymentHeader = headers.get('payment-signature');
    return fetch(input, init);
  };
  const buyer = sealedDelivery.createSealedRequest();
  const settledBefore = state.settle;
  const url = diagnoseUrl(targetUrl);
  const res = await wrapFetchWithPayment(recording, client)(url, { headers: buyer.headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type').split(';')[0], 'application/x402-sealed+json');
  assert.equal(state.settle, settledBefore + 1, 'settled once, like an unsealed answer');
  assert.ok(paymentHeader, 'the x402 client sent a payment');
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ['sealed']);
  const { pathname, search } = new URL(url);
  const report = buyer.open(body, { target: `${pathname}${search}`, paymentHeader });
  assert.equal(report.url, new URL(targetUrl).href);
  assert.equal(report.sealed_to, buyer.sealedTo, 'the signed answer names the key it was sealed to');
  // The receipt inside says who answered (the seal alone cannot: anyone can seal to a public key).
  const ok = await fetch(`${api}/api/v1/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ response: report, route: 'GET /api/v1/diagnose', input: { url: targetUrl } }) }).then((r) => r.json());
  assert.deepEqual([ok.valid, ok.known_signer, ok.input_matches], [true, true, true], JSON.stringify(ok));
  // The standard receipt still rides in the PAYMENT-RESPONSE header.
  assert.ok(JSON.parse(Buffer.from(res.headers.get('payment-response'), 'base64').toString('utf8')).extensions['offer-receipt']);
  // The 402 declares the extension.
  const challenge = JSON.parse(Buffer.from((await fetch(url)).headers.get('payment-required'), 'base64').toString('utf8'));
  assert.equal(challenge.extensions['sealed-delivery'].info.kem, 'X-Wing');
});

test('a paid path with a slash at the end or capitals is the same route: sealed, signed, and a bad key is refused', async () => {
  const sealedDelivery = require('../lib/sealed-delivery');
  const client = new x402Client((_version, accepts) => accepts.find((a) => a.network === BASE));
  client.register(BASE, new ExactEvmScheme(privateKeyToAccount(generatePrivateKey())));
  for (const path of ['/api/v1/preflight/', '/API/v1/Preflight']) {
    let paymentHeader = null;
    const recording = (input, init) => {
      const headers = new Headers(input instanceof Request ? input.headers : init && init.headers);
      if (headers.get('payment-signature')) paymentHeader = headers.get('payment-signature');
      return fetch(input, init);
    };
    const buyer = sealedDelivery.createSealedRequest();
    const target = `${path}?url=${encodeURIComponent(targetUrl)}`;
    const settledBefore = state.settle;
    const res = await wrapFetchWithPayment(recording, client)(`${api}${target}`, { headers: buyer.headers });
    assert.deepEqual([res.status, res.headers.get('content-type').split(';')[0], state.settle - settledBefore], [200, 'application/x402-sealed+json', 1], path);
    assert.match(res.headers.get('cache-control'), /no-store/);
    const answer = buyer.open(await res.json(), { target, paymentHeader }); // the path as it was sent
    assert.deepEqual([answer.sealed_to, typeof answer.receipt?.signature], [buyer.sealedTo, 'string']);
    const bad = await fetch(`${api}${target}`, { headers: { 'x-sealed-delivery': 'AAAA' } });
    assert.deepEqual([bad.status, (await bad.json()).error], [400, 'invalid_sealed_delivery_key'], path);
  }
});

test('a malformed X-Sealed-Delivery key is a 400 before the 402: nobody pays for an answer they cannot open', async () => {
  const settledBefore = state.settle;
  const res = await fetch(diagnoseUrl(targetUrl), { headers: { 'x-sealed-delivery': 'AAAA' } });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('payment-required'), null);
  assert.equal((await res.json()).error, 'invalid_sealed_delivery_key');
  assert.equal(state.settle, settledBefore);
});

test('paid preflight with a blank url: 400 (not a 502) and nothing is settled', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_version, accepts) => accepts.find((a) => a.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  const before = state.settle;
  const res = await wrapFetchWithPayment(fetch, client)(`${api}/api/v1/preflight?url=%0A`);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /url is required/);
  assert.equal(state.settle, before);
});

test('paid request without url: 400 and nothing is settled', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_version, accepts) => accepts.find((a) => a.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  const res = await wrapFetchWithPayment(fetch, client)(`${api}/api/v1/diagnose`);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /url is required/);
  assert.equal(state.settle, 0);
});

test('preflight: unpaid 402 at $0.001; a paid call returns the verdict (no_go: the target lacks the EIP-712 domain)', async () => {
  const unpaid = await fetch(`${api}/api/v1/preflight?url=${encodeURIComponent(targetUrl)}`);
  assert.equal(unpaid.status, 402);
  const challenge = await unpaid.json();
  for (const a of challenge.accepts) assert.equal(a.amount, '1000');
  const header = JSON.parse(Buffer.from(unpaid.headers.get('payment-required'), 'base64').toString('utf8'));
  assert.equal(header.extensions.bazaar.info.input.queryParams.url, 'https://ichimoku-signal.fizzl.eu/signal/BTC-USDT');
  // The body mirrors the whole v2 challenge, resource included (x402-trust.com flags a v2 body without it).
  assert.deepEqual(challenge.resource, header.resource);
  assert.match(challenge.resource.url, /\/api\/v1\/preflight/);
  // Discovery lists such as GoPlausible's name the seller from this.
  assert.equal(header.extensions['x402-merchant'].info.name, 'Fizzl');
  assert.equal(header.extensions['x402-merchant'].info.logo, 'https://fizzl.eu/logo-512.png');
  // With BUILDER_CODE set, Base can attribute the payment to Fizzl.
  assert.deepEqual(header.extensions['builder-code'].info, { a: 'fizzl_test' });

  assert.equal((await fetch(`${api}/api/v1/preflight?url=${encodeURIComponent(targetUrl)}&max_usd=abc`)).status, 400);
  assert.equal((await fetch(`${api}/api/v1/preflight?url=${encodeURIComponent(targetUrl)}&purpose=${'x'.repeat(301)}`)).status, 400, 'purpose too long: refused before the paywall');
  assert.equal((await fetch(`${api}/api/v1/preflight?url=${encodeURIComponent(targetUrl)}&client=metamask`)).status, 400);
  assert.equal((await fetch(`${api}/api/v1/preflight?url=${encodeURIComponent(targetUrl)}&network=base`)).status, 400);
  // x402's Algorand id is longer than CAIP-2 allows and has + / = in it; it passes validation to the paywall.
  assert.equal((await fetch(`${api}/api/v1/preflight?url=${encodeURIComponent(targetUrl)}&network=${encodeURIComponent('algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=')}`)).status, 402);
  assert.equal((await fetch(`${api}/api/v1/preflight?url=${encodeURIComponent(targetUrl)}&network=${encodeURIComponent('algorand:short=')}`)).status, 400);

  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_version, accepts) => accepts.find((a) => a.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  const res = await wrapFetchWithPayment(fetch, client)(`${api}/api/v1/preflight?url=${encodeURIComponent(targetUrl)}&max_usd=0.05`);
  const report = await res.json();
  assert.equal(res.status, 200, JSON.stringify(report));
  // The x402 client echoed the app code with its payment, and the payment still went through.
  assert.deepEqual(state.extensions['builder-code'].info, { a: 'fizzl_test' });
  // The fixture seller omits extra.name/version, so a Base payment to it could not be signed.
  assert.equal(report.verdict, 'no_go', JSON.stringify(report.reasons));
  assert.equal(report.options[0].usd, 0.01);
  assert.match(report.options[0].problems.join(' '), /EIP-712 domain/);
  // Track record from the trust index: payable on 1 of 5 days -> caution reason and signal.
  assert.ok(report.reasons.some((r) => r.code === 'unreliable_history' && /1 of the last 5/.test(r.message)));
  // The payout address isn't the one the daily scan saw (lib/payee-history.js).
  assert.ok(report.reasons.some((r) => r.code === 'payto_changed' && /on Base is not the one/.test(r.message)), JSON.stringify(report.reasons));
  assert.equal(report.signals.track_record.history, 'nnngn');
  assert.equal(state.settle, 1);

  // Signed verdict: the published signer signed it, bound to this url and budget; flipping it breaks it.
  const signer = await (await fetch(`${api}/.well-known/x402-doctor-signer.json`)).json();
  assert.equal(signer.signing, true);
  assert.equal(report.receipt.signer, signer.signers[0].address);
  assert.equal(report.receipt.route, 'GET /api/v1/preflight');
  const verify = (body) => fetch(`${api}/api/v1/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const ok = await verify({ response: report, route: 'GET /api/v1/preflight', input: { url: targetUrl, max_usd: '0.05' } });
  assert.deepEqual([ok.valid, ok.known_signer, ok.input_matches], [true, true, true], JSON.stringify(ok));
  assert.equal(report.receipt.payment.payer, account.address, 'HTTP receipts name the payer too');
  assert.equal(report.receipt.payment.proof, 'eip3009');
  const flipped = await verify({ response: { ...report, verdict: 'go' } });
  assert.equal(flipped.valid, false);
});

test('fix: unpaid 402 at $0.05; a paid call returns the code fix for the missing EIP-712 domain; bad stack is 400 before payment', async () => {
  const unpaid = await fetch(`${api}/api/v1/fix?url=${encodeURIComponent(targetUrl)}`);
  assert.equal(unpaid.status, 402);
  for (const a of (await unpaid.json()).accepts) assert.equal(a.amount, '50000');
  assert.equal((await fetch(`${api}/api/v1/fix?url=${encodeURIComponent(targetUrl)}&stack=cobol`)).status, 400);

  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_version, accepts) => accepts.find((a) => a.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  const res = await wrapFetchWithPayment(fetch, client)(`${api}/api/v1/fix?url=${encodeURIComponent(targetUrl)}&stack=generic`);
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(out.stack.id, 'generic');
  const fix = out.fixes.find((f) => f.recipe === 'eip712');
  assert.ok(fix, JSON.stringify(out.fixes.map((f) => f.recipe)));
  assert.equal(fix.severity, 'fail');
  assert.match(fix.code.map((c) => c.snippet).join('\n'), /"name":"USD Coin","version":"2"/);
  assert.ok(out.fixes.every((f) => f.code.every((c) => c.stack !== 'node' && c.stack !== 'express')), 'generic stack gets no Node snippets');
  assert.equal(state.settle, 1);
});

test('free trust lookup: track record for a scanned URL, 404 for an unknown one, 400 without url, summary', async () => {
  const known = await fetch(`${api}/api/trust?url=${encodeURIComponent(targetUrl)}`);
  assert.equal(known.status, 200);
  assert.equal((await known.json()).payable_ratio, 0.2);
  const unknown = await fetch(`${api}/api/trust?url=${encodeURIComponent('https://nobody.example/x')}`);
  assert.equal(unknown.status, 404);
  const miss = await unknown.json();
  assert.equal(miss.index.resources, 1);
  assert.match(miss.how_to_list, /CDP Bazaar, Circle's Agent Marketplace, the discovery lists of GoPlausible, PayAI and Dexter, the XRPL AI Hub, x402-list.com, PayAPI Market, HIVE402, vet402 or the MPP directory/);
  assert.match(miss.check, /\/\?url=https%3A%2F%2F/);
  assert.equal((await fetch(`${api}/api/trust`)).status, 400);
  const summaryRes = await fetch(`${api}/api/trust/summary`);
  assert.equal(summaryRes.headers.get('access-control-allow-origin'), '*', 'other Fizzl sites read the totals in the browser');
  assert.equal((await summaryRes.json()).latest.no_go, 1);
});

test('Bazaar curation metadata: serviceName, category, iconUrl and tags in /.well-known/x402 and in the 402 challenge; the icon is served', async () => {
  const w = await (await fetch(`${api}/.well-known/x402`)).json();
  assert.equal(w.serviceName, 'x402 Doctor');
  assert.equal(w.category, 'developer-tools');
  assert.match(w.iconUrl, /\/icon\.png$/);
  assert.ok(w.tags.length > 0);
  const icon = await fetch(`${api}/icon.png`);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  for (const route of ['/api/v1/diagnose', '/api/v1/preflight', '/api/v1/fix', '/api/v1/preflight/batch', '/api/v1/preflight/deep', '/api/v1/delivery-check']) {
    const res = await fetch(`${api}${route}`);
    assert.equal(res.status, 402, route);
    const challenge = JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString('utf8'));
    // The preflight's name and tags carry the search words "preflight" and "seller check" (lib/paid-api.js).
    assert.equal(challenge.resource.serviceName, route === '/api/v1/preflight' ? 'x402 Doctor Preflight' : 'x402 Doctor', route);
    if (route === '/api/v1/preflight') assert.ok(['preflight', 'x402 preflight', 'seller check'].every((t) => challenge.resource.tags.includes(t)));
    assert.equal(challenge.resource.iconUrl, 'https://x402-doctor.fizzl.eu/icon.png', route);
    assert.ok(challenge.resource.tags.length > 0, route);
    // Strict x402 clients parse the challenge with @x402/core's schema (at most 5 tags, among others).
    const parsed = parsePaymentRequired(challenge);
    assert.ok(parsed.success, `${route}: ${JSON.stringify(parsed.error?.issues)}`);
  }
});

test('discovery: OpenAPI with x-payment-info and /.well-known/x402 listing the route', async () => {
  const spec = await (await fetch(`${api}/openapi.json`)).json();
  for (const p of ['/api/v1/diagnose', '/api/v1/preflight', '/api/v1/fix']) {
    assert.equal(spec.paths[p].get.responses[200].content['application/json'].schema.properties.receipt.properties.algorithm.enum[0], 'eip191-canonical-json-v1', p);
  }
  assert.match(spec.info['x-guidance'], /signed receipt/);
  assert.equal(spec.info.contact.email, 'Fizzl13@protonmail.com', 'x402scan links the origin to its owner by this e-mail');
  assert.match(spec['x-agentcash-provenance'].ownershipProofs[0], /^0x[0-9a-f]{130}$/, 'the payout wallet\'s ownership proof for x402scan');
  assert.deepEqual(spec.paths['/api/v1/delivery-check/{id}'].get.security, [], 'the free status route is declared public');
  assert.equal(spec.paths['/api/v1/delivery-check'].get.security, undefined, 'the paid route stays paid');
  assert.deepEqual([spec.paths['/api/v1/pay-once/look'].get.security, spec.paths['/api/v1/pay-once/{id}'].get.security], [[], []], 'the look and the result of a payment check are free');
  assert.deepEqual([spec.paths['/api/v1/pay-once'], (await fetch(`${api}/api/v1/pay-once`)).status], [undefined, 404], 'orders are closed: not there, and not listed');
  assert.match((await (await fetch(`${api}/.well-known/x402`)).json()).signer, /\/\.well-known\/x402-doctor-signer\.json$/);
  const poppy = await (await fetch(`${api}/.well-known/poppy.json`)).json();
  assert.equal(poppy.protocol_version, '1.0');
  assert.equal(poppy.organization.domain, new URL(api).host, 'organization.domain is the host that served it (Poppy 1.0, 3.1)');
  assert.deepEqual(poppy.apis.map((x) => [x.type, x.url]), [['openapi', 'https://x402-doctor.fizzl.eu/openapi.json'], ['mcp', 'https://x402-doctor.fizzl.eu/mcp']]);
  const agent = await (await fetch(`${api}/.well-known/agent-registration.json`)).json();
  assert.equal(agent.type, 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1');
  assert.deepEqual(agent.services.map((x) => [x.name, x.endpoint]), [['web', 'https://x402-doctor.fizzl.eu/'], ['MCP', 'https://x402-doctor.fizzl.eu/mcp'], ['x402', 'https://x402-doctor.fizzl.eu/api/v1/preflight']], 'always the public address');
  assert.deepEqual(agent.services[2].payees.map((p) => p.network.split(':')[0]), ['solana', 'xrpl', 'xrpl', 'algorand', 'stellar', 'solana', 'near'], 'the payees that are not the agent wallet, each with its signed delegation (the second XRPL one for XRP, the second Solana one for $AFUEL, signed again 1 Dec 2026)');
  assert.strictEqual(agent.x402Support, true);
  assert.deepStrictEqual(agent.registrations, [{ agentId: 'CLgJCXbmpJeL4v8KeXb6UGLHcVG4AkNDXKBWQjm1dupj', agentRegistry: 'solana:101:metaplex' }, { agentId: 97519, agentRegistry: 'eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432' }]);
  const signerDoc = await (await fetch(`${api}/.well-known/x402-doctor-signer.json`)).json();
  assert.equal(signerDoc.authority, '0x6B0F4651eD42893ab58139938175E4a69f175F25', 'the payout wallet authorises keys');
  assert.equal(signerDoc.certificate, null, 'no certificate configured in tests');
  const page = await (await fetch(`${api}/sign-receipt-key`)).text();
  assert.match(page, /service: \$\{SERVICE\}/);
  assert.match(page, /const SERVICE = "x402-doctor"/);
  assert.doesNotMatch(page, /\{\{/, 'all placeholders filled');
  const ownership = await (await fetch(`${api}/sign-ownership`)).text();
  assert.match(ownership, /const AUTHORITY = "0x6B0F4651eD42893ab58139938175E4a69f175F25"/);
  assert.match(ownership, /"https:\/\/presign-guard\.fizzl\.eu"/);
  assert.doesNotMatch(ownership, /\{\{/, 'all placeholders filled');
  const op = spec.paths['/api/v1/diagnose'].get;
  assert.deepEqual(op['x-payment-info'].price, { mode: 'fixed', currency: 'USD', amount: '0.01' });
  assert.ok(op.responses['402']);
  const wellKnown = await (await fetch(`${api}/.well-known/x402`)).json();
  assert.equal(wellKnown.version, 1);
  assert.equal(wellKnown.x402Version, 2);
  const asJson = await fetch(`${api}/.well-known/x402.json`);
  assert.equal(asJson.status, 200);
  assert.deepEqual(await asJson.json(), wellKnown, 'the same list under the .json name');
  const ROUTES = ['/api/v1/diagnose', '/api/v1/preflight', '/api/v1/preflight/batch', '/api/v1/preflight/deep', '/api/v1/fix', '/api/v1/payer-cluster', '/api/v1/delivery-check'];
  assert.deepEqual(wellKnown.resources.map((r) => r.url), ROUTES.map((r) => `${api}${r}`));
  // The XRPL AI Hub lists each resource by its name and description, and the service by the top-level name.
  assert.equal(wellKnown.name, 'x402 Doctor');
  assert.equal(new Set(wellKnown.resources.map((r) => r.name)).size, ROUTES.length, 'names are unique');
  for (const r of wellKnown.resources) {
    assert.equal(r.method, 'GET', r.url);
    assert.ok(r.name.length > 0 && r.name.length <= 40, r.url);
    assert.ok(r.description.length >= 40 && r.description.length <= 200, r.url);
  }
  // fetch cannot set Host; behind the trusted proxy X-Forwarded-Host sets req.hostname the same way.
  const onRender = await (await fetch(`${api}/.well-known/x402`, { headers: { 'x-forwarded-host': 'x402-doctor.onrender.com' } })).json();
  assert.deepEqual(onRender.resources.map((r) => r.url), ROUTES.map((r) => `https://x402-doctor.fizzl.eu${r}`));
  assert.equal(onRender.signer, 'https://x402-doctor.fizzl.eu/.well-known/x402-doctor-signer.json');
  assert.deepEqual(spec.paths['/api/v1/fix'].get['x-payment-info'].price, { mode: 'fixed', currency: 'USD', amount: '0.05' });
  const preflightOp = spec.paths['/api/v1/preflight'].get;
  assert.deepEqual(preflightOp['x-payment-info'].price, { mode: 'fixed', currency: 'USD', amount: '0.001' });
  assert.deepEqual(spec.paths['/api/v1/preflight/batch'].get['x-payment-info'].price, { mode: 'fixed', currency: 'USD', amount: '0.005' });
  assert.equal(spec.paths['/api/v1/preflight/batch'].get.parameters[0].schema.maxItems, 10);
  assert.deepEqual(spec.paths['/api/v1/preflight/deep'].get['x-payment-info'].price, { mode: 'fixed', currency: 'USD', amount: '0.01' });
  assert.ok(spec.paths['/api/v1/preflight/deep'].get.responses[200].content['application/json'].schema.properties.seller);
});

test('browsers get a wallet paywall (mainnet, Base first) instead of the bare 402', async () => {
  const res = await fetch(diagnoseUrl(targetUrl), { headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0' } });
  assert.equal(res.status, 402);
  const html = await res.text();
  assert.match(html, /window\.x402/);
  assert.match(html, /eip155:8453/);
  assert.doesNotMatch(html, /"testnet":\s*true/);
});

test('health reports the facilitator: PayAI by default, CDP first when CDP keys are set', async () => {
  const health = await (await fetch(`${api}/api/health`)).json();
  assert.equal(health.paid.facilitator, 'payai');
  assert.equal(health.paid.delivery.instant, false);
  assert.deepEqual(health.paid.delivery.dispatch, { state: 'off' }, 'no token: orders wait for the schedule');
  assert.ok(health.memory.rss_mb > 0 && health.memory.heap_mb > 0, 'memory in MB, for the monitor');
  assert.ok(health.memory.heap_limit_mb >= health.memory.heap_total_mb && health.memory.heap_total_mb >= health.memory.heap_mb, 'heap used <= total <= limit');
  assert.equal(typeof health.uptime_s, 'number');
  const { createPaidApi } = require('../lib/paid-api');
  const withCdp = createPaidApi({ env: { AGENT_PAYOUT_WALLET: PAY_TO_BASE, CDP_API_KEY_ID: 'id', CDP_API_KEY_SECRET: 'c2VjcmV0', DOCTOR_WARM_BAZAAR_INDEX: '0' } });
  assert.equal(withCdp.paymentInfo.facilitator, 'cdp for base, payai for solana');
  const cdpOnly = createPaidApi({ env: { AGENT_PAYOUT_WALLET: PAY_TO_BASE, CDP_API_KEY_ID: 'id', CDP_API_KEY_SECRET: 'c2VjcmV0', DOCTOR_SOLANA_FACILITATOR: 'cdp', DOCTOR_WARM_BAZAAR_INDEX: '0' } });
  assert.equal(cdpOnly.paymentInfo.facilitator, 'cdp, payai fallback');
});

test('onlyNetworks: PayAI claims Solana only, verify and settle pass through', async () => {
  const { onlyNetworks } = require('../lib/paid-api');
  const calls = [];
  const client = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }, { x402Version: 2, scheme: 'exact', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', extra: { feePayer: 'F' } }], signers: {} }),
    verify: async (p, r) => { calls.push(['verify', p, r]); return { isValid: true }; },
    settle: async (p, r) => { calls.push(['settle', p, r]); return { success: true }; },
  };
  const solanaOnly = onlyNetworks(client, (n) => n.startsWith('solana:'));
  const supported = await solanaOnly.getSupported();
  assert.deepEqual(supported.kinds.map((k) => k.network), ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp']);
  assert.equal(supported.kinds[0].extra.feePayer, 'F');
  assert.deepEqual(supported.signers, {});
  assert.deepEqual(await solanaOnly.verify('p', 'r'), { isValid: true });
  assert.deepEqual(await solanaOnly.settle('p', 'r'), { success: true });
  assert.deepEqual(calls, [['verify', 'p', 'r'], ['settle', 'p', 'r']]);
});

test('free web API still works and the paid route is off without payout wallets', async () => {
  const app = createApp({ allowPrivate: true, env: {}, trustIndex: { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null } });
  const base = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
  assert.equal((await fetch(diagnoseUrl(targetUrl).replace(api, base))).status, 503);
  const free = await fetch(`${base}/api/diagnose`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: targetUrl }) });
  assert.equal(free.status, 200);
  const report = await free.json();
  assert.equal(report.share_url, `${base}/?url=${encodeURIComponent(targetUrl)}`, 'a link that re-runs the check in the browser');
  const withMethod = await (await fetch(`${base}/api/diagnose`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: targetUrl, method: 'GET' }) })).json();
  assert.equal(new URL(withMethod.share_url).searchParams.get('method'), 'GET');
  assert.deepEqual((await (await fetch(`${base}/.well-known/x402`)).json()).resources, []);
});

test('/demo/broken: always 402, broken on purpose (decimal amount, missing Solana fee payer), never settles', async () => {
  const { diagnose } = require('../lib/diagnose');
  const { createSafeFetch } = require('../lib/safe-fetch');
  const withPayment = await fetch(`${api}/demo/broken`, { headers: { 'PAYMENT-SIGNATURE': 'eyJ4IjoxfQ==' } });
  assert.equal(withPayment.status, 402, 'a payment header changes nothing');
  assert.equal(state.verify, 0);
  // Not one that paid already either.
  const client = new x402Client((_version, accepts) => accepts.find((a) => a.network === BASE));
  client.register(BASE, new ExactEvmScheme(privateKeyToAccount(generatePrivateKey())));
  let paid = null;
  const keeping = async (input, init) => { paid = new Request(input, init).headers.get('payment-signature') ?? paid; return fetch(input, init); };
  assert.equal((await wrapFetchWithPayment(keeping, client)(diagnoseUrl(targetUrl))).status, 200);
  assert.deepEqual([(await fetch(diagnoseUrl(targetUrl), { headers: { 'PAYMENT-SIGNATURE': paid } })).status, (await fetch(`${api}/demo/broken`, { headers: { 'PAYMENT-SIGNATURE': paid } })).status], [409, 402]);
  const report = await diagnose(`${api}/demo/broken`, { safeFetch: createSafeFetch({ allowPrivate: true }), rpcUrl: 'http://127.0.0.1:1' });
  assert.equal(report.overall, 'fail');
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId['accepts[0]-amount'].status, 'warn');
  assert.match(byId['accepts[0]-amount'].hint, /smallest unit/);
  assert.equal(byId['accepts[1]-extra'].status, 'fail');
  assert.match(byId['accepts[1]-extra'].message, /feePayer/);
  assert.equal(byId['resource-url'].status, 'pass');
});

test('pictures and the 3D library stay in the browser for a week, pages do not', async () => {
  for (const [file, kept] of [['/media/net-planet.webp', true], ['/vendor/three.min.js', true], ['/trust.html', false]]) {
    const res = await fetch(`${api}${file}`);
    assert.equal(res.status, 200, file);
    assert.equal(res.headers.get('cache-control').includes('max-age=604800'), kept, file);
  }
});

test('/media: redirects to GitHub until the file is cached, then serves it with byte ranges', async () => {
  const { createMediaCache } = require('../lib/media');
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-test-'));
  const body = Buffer.from('0123456789');
  const media = createMediaCache({ base: 'https://raw.test/branch', fixBase: 'https://raw.test/fix-branch', dir, fetchImpl: async () => ({ ok: true, arrayBuffer: async () => body }) });
  const app = createApp({ allowPrivate: true, env: {}, trustIndex: { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null }, media });
  const base = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
  const first = await fetch(`${base}/media/explainer.mp4`, { redirect: 'manual' });
  assert.equal(first.status, 302);
  assert.equal(first.headers.get('location'), 'https://raw.test/branch/x402-doctor-explainer.mp4');
  const fixFirst = await fetch(`${base}/media/fix.mp4`, { redirect: 'manual' });
  assert.equal(fixFirst.headers.get('location'), 'https://raw.test/fix-branch/x402-doctor-fix.mp4');
  await media.warm();
  const ranged = await fetch(`${base}/media/explainer.mp4`, { headers: { range: 'bytes=2-5' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-type'), 'video/mp4');
  assert.equal(await ranged.text(), '2345');
  assert.equal((await fetch(`${base}/media/other.mp4`)).status, 404);
  const home = await (await fetch(`${base}/`)).text();
  assert.match(home, /<video[^>]+poster="\/media\/explainer.jpg"/);
  assert.doesNotMatch(home, /\/media\/fix\./, "one video on the homepage; fix.mp4 stays served for links shared earlier");
  const fixRanged = await fetch(`${base}/media/fix.mp4`, { headers: { range: 'bytes=0-1' } });
  assert.equal(fixRanged.status, 206);
});

test('/media: with the CDN on, videos go to jsDelivr pinned to the video branch commit; posters stay here', async () => {
  const { createMediaCache } = require('../lib/media');
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-cdn-'));
  const SHA = 'c90f59e7e521eae12d626504e120c35600ee600d';
  const FIX_SHA = 'e774982b62d379ce7fdca158bd1f2daee4da8c7b';
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(String(url));
    if (String(url).endsWith('/commits/explainer-video')) return new Response(SHA);
    if (String(url).endsWith('/commits/fix-video')) return new Response(FIX_SHA);
    return new Response('poster');
  };
  const media = createMediaCache({ dir, fetchImpl, cdn: true });
  const app = createApp({ allowPrivate: true, env: {}, trustIndex: { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null }, media });
  const base = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
  await media.warm();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!fetched.some((u) => u.endsWith('.mp4')), 'no video downloaded at start: the CDN serves them');
  const video = await fetch(`${base}/media/explainer.mp4`, { redirect: 'manual' });
  assert.equal(video.status, 302);
  assert.equal(video.headers.get('location'), `https://cdn.jsdelivr.net/gh/Fizzl13/x402-doctor@${SHA}/x402-doctor-explainer.mp4`);
  const fix = await fetch(`${base}/media/fix.mp4`, { redirect: 'manual' });
  assert.equal(fix.headers.get('location'), `https://cdn.jsdelivr.net/gh/Fizzl13/x402-doctor@${FIX_SHA}/x402-doctor-fix.mp4`);
  const poster = await fetch(`${base}/media/explainer.jpg`);
  assert.equal(poster.status, 200);
});

const payingFetch = () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_version, accepts) => accepts.find((a) => a.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  return wrapFetchWithPayment(fetch, client);
};

test('preflight batch: $0.005 for up to 10 endpoints; input checked before payment; one verdict per endpoint plus totals', async () => {
  const q = (urls, extra = '') => `${api}/api/v1/preflight/batch?${urls.map((u) => `url=${encodeURIComponent(u)}`).join('&')}${extra}`;
  const unpaid = await fetch(q([targetUrl, `${targetUrl}/other`]));
  assert.equal(unpaid.status, 402);
  for (const a of (await unpaid.json()).accepts) assert.equal(a.amount, '5000');
  assert.equal((await fetch(`${api}/api/v1/preflight/batch`)).status, 402, 'bare route: indexers get the challenge');
  assert.equal((await fetch(`${api}/api/v1/preflight/batch?url=&max_usd=0.05`)).status, 402, 'a blank url (probers fill empty examples) counts as no url');
  assert.equal((await fetch(`${api}/api/v1/preflight?url=`)).status, 402, 'same for the single preflight');

  const eleven = Array.from({ length: 11 }, (_, i) => `https://example.com/paid/${i}`);
  for (const bad of [q(eleven), q([targetUrl, 'not-a-url']), q([targetUrl, 'ftp://x.y']), q([targetUrl], '&max_usd=abc')]) {
    const res = await fetch(bad);
    assert.equal(res.status, 400, bad);
    assert.equal(res.headers.get('payment-required'), null, bad);
  }

  // The list sent as one value, a JSON array (as in the MCP example) or comma-separated, is read as several urls.
  for (const one of [JSON.stringify([targetUrl, `${targetUrl}/other`]), `${targetUrl}, ${targetUrl}/other`]) {
    const res = await fetch(`${api}/api/v1/preflight/batch?url=${encodeURIComponent(one)}`);
    assert.equal(res.status, 402, one);
  }
  assert.equal((await fetch(`${api}/api/v1/preflight/batch?url=${encodeURIComponent(JSON.stringify([targetUrl, 'not-a-url']))}`)).status, 400);
  assert.equal((await fetch(`${api}/api/v1/preflight/batch?url=${encodeURIComponent(JSON.stringify(eleven))}`)).status, 400, 'still at most 10');

  // The same url twice counts once; the unreachable one is "no_go" (no 402), not an error for the rest.
  askedElsewhere.length = 0;
  const res = await payingFetch()(q([targetUrl, targetUrl, 'http://127.0.0.1:1/paid'], '&max_usd=0.07'));
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(out.count, 2);
  assert.equal(out.results[0].url, targetUrl);
  assert.equal(out.results[0].verdict, 'no_go');
  assert.equal(out.results[0].track_record.payable_ratio, 0.2);
  assert.ok(['no_go', 'unknown'].includes(out.results[1].verdict));
  assert.equal(Object.values(out.counts).reduce((a, b) => a + b, 0), 2);
  assert.equal(out.receipt.route, 'GET /api/v1/preflight/batch');
  assert.equal(state.settle, 1);
  assert.deepEqual(askedElsewhere.map((a) => a[1]), [false, false], 'a batch asks nobody per endpoint');
  // The same endpoint on its own right after: not the batch's cached answer.
  askedElsewhere.length = 0;
  assert.equal((await payingFetch()(`${api}/api/v1/preflight?url=${encodeURIComponent(targetUrl)}&max_usd=0.07`)).status, 200);
  assert.deepEqual(askedElsewhere.map((a) => a[1]), [true]);
});

test('preflight deep: $0.01; the preflight plus the full diagnosis, daily history, seller and domain checks', async () => {
  const unpaid = await fetch(`${api}/api/v1/preflight/deep?url=${encodeURIComponent(targetUrl)}`);
  assert.equal(unpaid.status, 402);
  for (const a of (await unpaid.json()).accepts) assert.equal(a.amount, '10000');
  const two = await fetch(`${api}/api/v1/preflight/deep?url=${encodeURIComponent(targetUrl)}&url=${encodeURIComponent(targetUrl)}`);
  assert.equal(two.status, 400, 'one url; several go to the batch route');

  const res = await payingFetch()(`${api}/api/v1/preflight/deep?url=${encodeURIComponent(targetUrl)}&max_usd=0.05`);
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(out.verdict, 'no_go');
  assert.ok(out.diagnosis.checks.length > 5);
  assert.ok(out.diagnosis.problems.every((c) => c.status === 'fail' || c.status === 'warn'));
  assert.deepEqual(out.history.map((d) => d.status), ['no_go', 'no_go', 'no_go', 'go', 'no_go']);
  assert.equal(out.seller.resources, 4);
  assert.ok(out.reasons.some((r) => r.code === 'unreliable_seller' && /25%/.test(r.message)));
  assert.ok(Array.isArray(out.domain.checks));
  assert.equal(out.receipt.route, 'GET /api/v1/preflight/deep');
  assert.equal(state.settle, 1);
});

test('payer cluster: $0.005; bad input is a 400 before the 402; a paid call names the funder; a chain outage charges nothing', async () => {
  const q = (extra) => `${api}/api/v1/payer-cluster${extra}`;
  const bare = await fetch(q(''));
  assert.equal(bare.status, 402, 'the bare route answers 402 for indexers');
  const unpaid = await fetch(q(`?address=${CLUSTER_WALLET}`));
  assert.equal(unpaid.status, 402);
  const challenge = await unpaid.json();
  for (const a of challenge.accepts) if (a.network === BASE || a.network === SOLANA) assert.equal(a.amount, '5000');
  assert.equal(unpaid.headers.get('cache-control'), 'no-store');
  for (const [extra, pattern] of [['?address=0x123', /0x/], ['?address=', /address is required/], [`?address=${CLUSTER_WALLET}&network=solana`, /Base/]]) {
    const bad = await fetch(q(extra));
    assert.equal(bad.status, 400, extra);
    assert.match((await bad.json()).error, pattern);
  }
  assert.equal(state.verify + state.settle, 0, 'nothing verified or settled for bad input');

  const res = await payingFetch()(q(`?address=${CLUSTER_WALLET}&network=base`));
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(out.verdict, 'caution');
  assert.deepEqual(out.reasons, ['small_funding_from_busy_wallet']);
  assert.equal(out.funder.address, CLUSTER_FUNDER);
  assert.equal(out.funder.sent_txs, 498);
  assert.equal(out.funder.funding.amount, '0.136325');
  assert.equal(out.receipt.route, 'GET /api/v1/payer-cluster');
  assert.equal(state.settle, 1);

  // A wallet not seen before, with the chain down: 503 and the payment is not settled.
  state.chainDown = true;
  state.settle = 0;
  const down = await payingFetch()(q('?address=0x83FB3bA8b4FAC9C6E5166a8dA29d610708176A54'));
  assert.equal(down.status, 503);
  assert.equal((await down.json()).error, 'chain_unavailable');
  assert.equal(state.settle, 0, 'a failed lookup is not charged');

  const spec = await (await fetch(`${api}/openapi.json`)).json();
  assert.deepEqual(spec.paths['/api/v1/payer-cluster'].get['x-payment-info'].price, { mode: 'fixed', currency: 'USD', amount: '0.005' });
  assert.equal(spec.paths['/api/v1/payer-cluster'].get.parameters[0].name, 'address');
});

test('MPP: the 402 also carries an MPP evm challenge; a signed MPP credential is verified, served and settled once', async () => {
  const { keccak256, stringToHex } = require('viem');
  const { parseChallenges } = require('../lib/mpp');
  const unpaid = await fetch(diagnoseUrl(targetUrl));
  assert.equal(unpaid.status, 402);
  assert.ok(unpaid.headers.get('payment-required'), 'x402 challenge still there');
  const [{ params, request }] = parseChallenges(unpaid.headers.get('www-authenticate'));
  assert.equal(params.method, 'evm');
  assert.equal(params.realm, 'x402-doctor.fizzl.eu');
  assert.equal(request.amount, '10000');
  assert.equal(request.recipient, PAY_TO_BASE);

  const account = privateKeyToAccount(generatePrivateKey());
  const nonce = keccak256(stringToHex(JSON.stringify([params.id, params.realm])));
  const validBefore = String(Math.floor(Date.parse(params.expires) / 1000));
  const message = { from: account.address, to: request.recipient, value: BigInt(request.amount), validAfter: 0n, validBefore: BigInt(validBefore), nonce };
  const signature = await account.signTypedData({
    domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: request.currency },
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    primaryType: 'TransferWithAuthorization',
    message,
  });
  const credential = { challenge: params, payload: { type: 'authorization', from: account.address, to: request.recipient, value: request.amount, validAfter: '0', validBefore, nonce, signature } };
  const res = await fetch(diagnoseUrl(targetUrl), { headers: { authorization: `Payment ${Buffer.from(JSON.stringify(credential)).toString('base64url')}` } });
  assert.equal(res.status, 200);
  assert.ok((await res.json()).checks);
  assert.equal(state.verify, 1);
  assert.equal(state.settle, 1);
  const receipt = JSON.parse(Buffer.from(res.headers.get('payment-receipt'), 'base64url').toString());
  assert.deepEqual([receipt.method, receipt.reference, receipt.status], ['evm', '0xsettled', 'success']);
});

test('MPP discovery: openapi.json has an evm offer per paid operation and x-service-info, next to the x402 fields', async () => {
  const spec = await (await fetch(`${api}/openapi.json`)).json();
  assert.ok(spec['x-service-info'].docs.homepage);
  const op = spec.paths['/api/v1/preflight'].get['x-payment-info'];
  assert.deepEqual(op.protocols, [{ x402: {} }, { mpp: { method: 'evm', intent: 'charge', currency: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' } }]);
  assert.equal(spec.info.contact.url, 'https://fizzl.eu');
  assert.deepEqual(op.offers, [{ amount: '1000', currency: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', description: spec.paths['/api/v1/preflight'].get.summary, intent: 'charge', method: 'evm' }]);
  assert.equal(spec.paths['/api/v1/fix'].get['x-payment-info'].offers[0].amount, '50000');
});

test('delivery check: the bare route gives the 402; without a job store an order is refused before payment', async () => {
  const bare = await fetch(`${api}/api/v1/delivery-check`);
  assert.equal(bare.status, 402);
  const challenge = JSON.parse(Buffer.from(bare.headers.get('payment-required'), 'base64').toString('utf8'));
  assert.equal(challenge.accepts.find((a) => a.network === BASE).amount, '250000', '$0.25');
  // Without a payment a well-formed order gets the 402, whatever the state (uptime monitors probe it so); asked
  // with X-Delivery-Precheck, or with a payment, it is refused before anything settles.
  assert.equal((await fetch(`${api}/api/v1/delivery-check?url=${encodeURIComponent('https://a.example/paid')}`)).status, 402);
  const off = await fetch(`${api}/api/v1/delivery-check?url=${encodeURIComponent('https://a.example/paid')}`, { headers: { 'x-delivery-precheck': '1' } });
  assert.equal(off.status, 503);
  assert.match((await off.json()).error, /nothing was charged/);
  assert.equal((await fetch(`${api}/api/v1/delivery-check?url=http://a.example/x`)).status, 400);
  assert.equal((await fetch(`${api}/api/v1/delivery-check/queue`)).status, 503, 'free, and off without a store');
  const spec = await (await fetch(`${api}/openapi.json`)).json();
  assert.equal(spec.paths['/api/v1/delivery-check'].get['x-payment-info'].price.amount, '0.25');
  // The declared example is someone else's endpoint: a fizzl.eu one would be refused by this very route.
  const example = challenge.extensions.bazaar.info.input.queryParams.url;
  assert.doesNotMatch(new URL(example).hostname, /(^|\.)fizzl\.eu$/);
  assert.equal(challenge.extensions.bazaar.info.output.example.url, example);
  // The homepage offers it after a check (the visitor pays with their own wallet) and follows the job by its id.
  const home = await (await fetch(`${api}/`)).text();
  assert.match(home, /id="deliveryCard"/);
  assert.match(home, /\/api\/v1\/delivery-check\?\$\{q\}/);
  assert.match(home, /\/api\/v1\/delivery-check\/\$\{id\}/);
});

test('the 402 header carries the Bazaar output schemas without descriptions; openapi.json keeps them', async () => {
  const { headerSchema, DEEP_SCHEMA } = require('../lib/paid-api');
  const descriptions = (s) => JSON.stringify(s).match(/"description":"/g)?.length || 0;
  assert.ok(descriptions(DEEP_SCHEMA) > 0);
  assert.equal(descriptions(headerSchema(DEEP_SCHEMA)), 0);
  // Shape kept: a property that is itself named "description" stays, and so do types, enums and required.
  assert.deepEqual(headerSchema({ type: 'object', description: 'x', properties: { description: { type: 'string', description: 'y' } }, required: ['description'] }), { type: 'object', properties: { description: { type: 'string' } }, required: ['description'] });
  const res = await fetch(`${api}/api/v1/preflight/deep?url=${encodeURIComponent(targetUrl)}`);
  assert.equal(res.status, 402);
  const header = JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString());
  const output = header.extensions.bazaar.schema.properties.output;
  assert.equal(descriptions(output), 0);
  assert.ok(JSON.stringify(output).includes('"not_checked"'));
  const openapi = await (await fetch(`${api}/openapi.json`)).json();
  assert.ok(descriptions(openapi.paths['/api/v1/preflight/deep']) > 0, 'openapi.json keeps the descriptions');
});

test('every paid 402 fits in 16 kB of response headers with the live option list (Node fetch and Python h11 stop there)', async () => {
  // On 18 Dec 2026 the live preflight 402 reached 16.5 kB of headers and Node clients got "Headers Overflow". This app
  // offers fewer payment options than production, so the live ones are added as measured that day: 14 accepts entries
  // (3,438 bytes of JSON) and 1.7 kB of other headers (two MPP WWW-Authenticate, security headers, Cloudflare).
  const LIVE_ACCEPTS_JSON = 3438;
  const OTHER_HEADERS = 1700;
  const LIMIT = 16384;
  const MARGIN = 1500; // room for a few more options or extensions before this test stops the next one
  const b64 = (n) => Math.ceil(n / 3) * 4;
  for (const path of ['/api/v1/diagnose', '/api/v1/preflight', '/api/v1/fix', '/api/v1/preflight/batch', '/api/v1/preflight/deep']) {
    const res = await fetch(`${api}${path}?url=${encodeURIComponent(targetUrl)}`);
    assert.equal(res.status, 402, path);
    const challenge = JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString());
    const json = JSON.stringify({ ...challenge, accepts: [] }).length + LIVE_ACCEPTS_JSON;
    const total = 'payment-required: '.length + b64(json) + OTHER_HEADERS;
    assert.ok(total <= LIMIT - MARGIN, `${path}: ~${total} bytes of headers live, over ${LIMIT - MARGIN}`);
  }
});

test('search-word paths (lib/bazaar-aliases.js): /api/v1/x402-preflight and /api/v1/seller-check are the paid preflight, under their own resource URL', async () => {
  const q = `?url=${encodeURIComponent(targetUrl)}`;
  const decode = (res) => JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString());
  const plain = decode(await fetch(`${api}/api/v1/preflight${q}`));
  for (const path of ['/api/v1/x402-preflight', '/api/v1/seller-check']) {
    const res = await fetch(`${api}${path}${q}`);
    assert.equal(res.status, 402, path);
    const c = decode(res);
    assert.deepEqual(c.accepts.map((a) => [a.network, a.amount]), plain.accepts.map((a) => [a.network, a.amount]), path);
    assert.equal(new URL(c.resource.url).pathname, path, 'the Bazaar lists the alias by its own URL');
  }
  assert.equal(state.verify, 0);
});
