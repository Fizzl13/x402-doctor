// Fizzl Buy's paid MCP tool x402_buy: a real MCP client paying on Base against a mock facilitator that verifies the
// EIP-3009 signature; the purchase itself uses a local seller and a fake payFetch (nothing real is paid).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { verifyTypedData } = require('viem');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { wrapMCPClientWithPayment } = require('@x402/mcp');
const { x402Client } = require('@x402/core/client');
const { createPaymentLock } = require('../lib/payment-lock');
const { paymentIdentifierExtension } = require('../lib/payment-retry');
const { appendPaymentIdentifierToExtensions } = require('@x402/extensions/payment-identifier');
const { ExactEvmScheme } = require('@x402/evm/exact/client');
const { ExactEvmScheme: ExactEvmServer } = require('@x402/evm/exact/server');
const { x402ResourceServer } = require('@x402/express');
const { HTTPFacilitatorClient } = require('@x402/core/server');
const { notePayment } = require('../lib/spot-wallet');
const { createBuyApp } = require('../buy-server');
const { createBudget } = require('../lib/buy/purchase');
const { createSafeFetch } = require('../lib/safe-fetch');
const { createSigner, verifyReceipt } = require('../lib/receipt');
const crypto = require('node:crypto');
const { createPassVerifier } = require('../lib/fizzl-pass');
const { memoryVault } = require('../lib/fizzl-vault');

// A Fizzl Pass proof signed by a test key, for the vault test.
const passKeys = crypto.generateKeyPairSync('ed25519');
const jwks = { keys: [{ kty: 'OKP', crv: 'Ed25519', kid: 'k', x: passKeys.publicKey.export({ format: 'jwk' }).x }] };
const proof = (wallets) => { const b = `fzp1.${Buffer.from(JSON.stringify({ kid: 'k', tier: 'bronze', until: Date.now() + 86400000, wallets })).toString('base64url')}`; return `${b}.${crypto.sign(null, Buffer.from(b), passKeys.privateKey).toString('base64url')}`; };
const vaultStore = memoryVault();

const BASE = 'eip155:8453';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0x1111111111111111111111111111111111111111';
const SECRET = 'buy-mcp-test-secret-long-enough-0123456789';
const servers = [];
const state = { verify: 0, settle: 0, fails: null };
const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}`)); servers.push(s); });
const json = (res, v) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); };
async function body(req) { let raw = ''; for await (const c of req) raw += c; return raw ? JSON.parse(raw) : {}; }

let api; let paid; let gate = null; let answers = []; const logged = [];

const lock = createPaymentLock({ log: { warn() {} } });
const ends = []; // until when each payment that is taken can go through
test.before(async () => {
  const facilitator = await listen(async (req, res) => {
    if (req.url.endsWith('/supported')) return json(res, { kinds: [{ x402Version: 2, scheme: 'exact', network: BASE }], extensions: [], signers: {} });
    const { paymentPayload, paymentRequirements: reqs } = await body(req);
    const { authorization, signature } = paymentPayload.payload;
    const valid = await verifyTypedData({
      address: authorization.from,
      domain: { name: reqs.extra.name, version: reqs.extra.version, chainId: 8453, verifyingContract: reqs.asset },
      types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
      primaryType: 'TransferWithAuthorization', message: authorization, signature,
    });
    const ok = valid && authorization.to.toLowerCase() === reqs.payTo.toLowerCase() && BigInt(authorization.value) >= BigInt(reqs.amount);
    if (req.url.endsWith('/verify')) { state.verify++; return json(res, ok ? { isValid: true, payer: authorization.from } : { isValid: false, invalidReason: 'invalid_signature', payer: authorization.from }); }
    state.settle++;
    if (state.fails !== null) return json(res, { success: false, errorReason: state.fails, transaction: '', network: BASE, payer: authorization.from });
    return json(res, { success: true, transaction: '0xsettled', network: BASE, payer: authorization.from });
  });
  // The seller the inkoper buys from: a 402 of $0.002 on Base for its preflight.
  const seller = await listen((req, res) => {
    const challenge = { x402Version: 2, resource: { url: `http://${req.headers.host}${req.url}`, description: 'weather', mimeType: 'application/json' }, accepts: [{ scheme: 'exact', network: BASE, amount: '2000', asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
    res.statusCode = 402;
    res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
    json(res, challenge);
  });
  const results = [{ url: `${seller}/w`, host: '127.0.0.1', description: 'weather forecast', method: 'GET', example: { place: 'London' }, prices: [{ network: 'Base', usd: 0.002 }], relevance: 0.95, record: { days: 30, payableDays: 30, ratio: 1 } }];
  paid = [];
  const payFetch = async (url) => {
    notePayment({ name: 'payment-signature', value: 'signed' }); // as the real wallet does
    paid.push(url);
    if (gate) await gate;
    const a = answers.shift() ?? { status: 200, body: { temp_c: 11 } };
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
  };
  const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitator })).register(BASE, new ExactEvmServer());
  await resourceServer.initialize();
  const usageLog = { middleware: (describe) => (req, res, next) => { const chunks = []; const keep = (c) => { if (c && typeof c !== 'function') chunks.push(Buffer.from(c)); }; const write = res.write.bind(res); const end = res.end.bind(res); res.write = (c, ...r) => { keep(c); return write(c, ...r); }; res.end = (c, ...r) => { keep(c); return end(c, ...r); }; res.on('finish', () => { let b; try { b = JSON.parse(Buffer.concat(chunks).toString()); } catch {} logged.push(describe(req, res, b)); }); next(); } };
  const app = createBuyApp({
    env: { AGENT_PAYOUT_WALLET: PAY_TO, PUBLIC_URL: 'https://buy.test', XRPL_PAY_TO: 'r9xmBsRr8Ao7jRgjjxreMiAwGiCK2FGwqw' },
    resourceServer,
    deps: {
      fetch: async () => Response.json({ results }), safeFetch: createSafeFetch({ allowPrivate: true }), sanctions: null, trustIndex: null, lure: null,
      answerCheck: { enabled: true, check: async () => ({ delivered: { verdict: 'yes' }, injection: { flagged: false } }) },
      filler: { enabled: true, fill: async (_n, c) => ({ fits: true, request: { method: 'GET', url: `${c.url}?place=Amsterdam` } }) },
      wallet: { address: '0xBuy', payFetch, balance: async () => 5_000_000 }, budget: createBudget({ dailyUsd: 5 }),
      paymentLock: { ...lock, take: (key, how) => { ends.push(how?.end); return lock.take(key, how); } },
      usageLog, vaultStore, pass: createPassVerifier({ keys: jwks }), signer: createSigner({ RECEIPT_SIGNER_SECRET: SECRET }, { label: 'fizzl-buy', service: 'fizzl-buy' }), instance: 'me',
    },
  });
  api = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}`)); servers.push(s); });
});
test.after(() => servers.forEach((s) => s.close()));
test.beforeEach(() => { state.verify = 0; state.settle = 0; state.fails = null; paid.length = 0; gate = null; answers = []; logged.length = 0; });

async function plainClient() { const c = new Client({ name: 'test', version: '1.0.0' }); await c.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp`))); return c; }
const account = privateKeyToAccount(generatePrivateKey());
const payments = (from = account) => new x402Client((_v, accepts) => accepts.find((a) => a.network === BASE)).register(BASE, new ExactEvmScheme(from));

test('x402_buy: listed next to the free pick; unpaid it asks $0.02 and buys nothing; bad input is refused before payment', async () => {
  const c = await plainClient();
  const { tools } = await c.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['feedback', 'x402_buy', 'x402_pick']);
  const buyTool = tools.find((t) => t.name === 'x402_buy');
  assert.match(buyTool.description, /\$0\.02 via x402 in USDC on Base,/);
  assert.doesNotMatch(buyTool.description, /RLUSD|XRP/, 'the XRP Ledger is paid over HTTP only');
  assert.equal(buyTool.annotations.destructiveHint, false);
  // Output schemas and server instructions, for clients and MCP directories that read tools/list and initialize.
  for (const t of tools) assert.equal(t.outputSchema?.type, 'object', t.name);
  assert.ok(tools.find((t) => t.name === 'x402_pick').outputSchema.properties.pick);
  assert.ok(buyTool.outputSchema.properties.answer);
  assert.match(c.getInstructions(), /x402_pick \(free\)/);
  const unpaid = await c.callTool({ name: 'x402_buy', arguments: { need: 'weather forecast for Amsterdam tomorrow' } });
  assert.ok(unpaid.isError);
  const required = unpaid.structuredContent ?? JSON.parse(unpaid.content[0].text);
  assert.deepEqual(required.accepts.map((a) => [a.network, a.amount, a.payTo]), [[BASE, '20000', PAY_TO]]);
  const bad = await c.callTool({ name: 'x402_buy', arguments: { need: 'x' } });
  assert.ok(bad.isError);
  assert.match(bad.content[0].text, /3 to 500 characters/);
  assert.deepEqual([state.verify, state.settle, paid.length], [0, 0, 0]);
  await c.close();
});

test('server card: the same tools as tools/list, for MCP directories', async () => {
  const res = await fetch(`${api}/.well-known/mcp/server-card.json`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const card = await res.json();
  assert.deepEqual(card.serverInfo, { name: 'fizzl-buy', version: '1.1.0', title: 'Fizzl Buy', websiteUrl: 'https://buy.fizzl.eu', icons: [{ src: 'https://buy.fizzl.eu/icon.png', mimeType: 'image/png', sizes: ['512x512'] }] });
  assert.deepEqual(card.transport, { type: 'streamable-http', endpoint: '/mcp' });
  assert.deepEqual(card.tools.map((t) => t.name).sort(), ['feedback', 'x402_buy', 'x402_pick']);
  assert.deepEqual(card.tools.find((t) => t.name === 'x402_pick').inputSchema.required, ['need']);
  assert.deepEqual(logged.at(-1), { route: 'mcp server card', via: 'discovery', input: {}, result: { status: 200 } });
  assert.deepEqual([state.verify, state.settle, paid.length], [0, 0, 0]);
});

test('x402_buy: a real signed payment buys the answer, settles once, carries a receipt and logs the spend', async () => {
  const c = wrapMCPClientWithPayment(new Client({ name: 'paying-agent', version: '1.0.0' }), payments(), { autoPayment: true });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp`)));
  const result = await c.callTool('x402_buy', { need: 'weather forecast for Amsterdam tomorrow' });
  assert.ok(!result.isError, JSON.stringify(result.content));
  const out = JSON.parse(result.content[0].text);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.answer, { temp_c: 11 });
  assert.equal(out.paid_usd, 0.002);
  assert.equal(result.paymentMade, true);
  assert.deepEqual([state.verify, state.settle, paid.length], [1, 1, 1]);
  const signers = createSigner({ RECEIPT_SIGNER_SECRET: SECRET }, { label: 'fizzl-buy', service: 'fizzl-buy' }).signers;
  assert.equal((await verifyReceipt(out, { signers, route: 'mcp x402_buy', input: { need: 'weather forecast for Amsterdam tomorrow' }, service: 'fizzl-buy' })).valid, true);
  const entry = logged.find((e) => e && e.route === 'x402_buy' && e.payment);
  assert.deepEqual(entry.input, { chars: 39, spent_usd: 0.002, instance: 'me' });
  assert.equal(entry.result.delivered, true);
  assert.equal(entry.payment.network, 'base');
  assert.equal(entry.payment.usd, 0.02);
  await c.close();
});

test('x402_buy: no seller delivers, nothing is settled', async () => {
  answers = [{ status: 500, body: { error: 'down' } }];
  const c = wrapMCPClientWithPayment(new Client({ name: 'paying-agent', version: '1.0.0' }), payments(), { autoPayment: true });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp`)));
  const result = await c.callTool('x402_buy', { need: 'weather forecast for Amsterdam tomorrow' });
  assert.ok(result.isError);
  assert.match(result.content[0].text, /None of the services tried delivered/);
  assert.deepEqual([state.verify, state.settle, paid.length], [1, 0, 1]);
  await c.close();
});

test('x402_buy: one payment buys one answer, also sent twice at once', async () => {
  const c = await plainClient();
  const need = 'current bitcoin price in usd';
  const unpaid = await c.callTool({ name: 'x402_buy', arguments: { need } });
  const payload = await payments().createPaymentPayload(unpaid.structuredContent ?? JSON.parse(unpaid.content[0].text));
  let release;
  gate = new Promise((r) => { release = r; });
  const call = () => c.callTool({ name: 'x402_buy', arguments: { need }, _meta: { 'x402/payment': payload } });
  const first = call();
  while (paid.length === 0) await new Promise((r) => setTimeout(r, 5));
  const second = await call();
  const retention = { used_payment_seconds: 604_800, payment_id_seconds: 0, answer_seconds: 0 };
  const says = ({ isError, content, structuredContent }) => { assert.equal(isError, true); assert.deepEqual(JSON.parse(content[0].text), structuredContent); const { error, ...rest } = structuredContent; return rest; };
  assert.deepEqual(says(second), { code: 'payment_in_use', retry_after: 10, retention });
  assert.match(second.content[0].text, /already in use/);
  release();
  assert.ok(!(await first).isError);
  const third = await call();
  assert.deepEqual(says(third), { code: 'payment_already_used', retention });
  assert.match(third.content[0].text, /already used/);
  assert.doesNotMatch(second.content[0].text + third.content[0].text, /payment id/, 'MCP has no retry by id, so it does not promise one');
  const http = await fetch(`${api}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': Buffer.from(JSON.stringify(payload)).toString('base64') }, body: JSON.stringify({ need }) });
  const body = await http.json();
  assert.deepEqual([http.status, body.code, body.retention, http.headers.get('x-payment-retention')], [409, 'payment_already_used', retention, 'used-payment=604800, payment-id=0, answer=0'], 'nor over HTTP');
  const extensions = appendPaymentIdentifierToExtensions(structuredClone(paymentIdentifierExtension), 'pay_0123456789abcdef');
  const named = await fetch(`${api}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': Buffer.from(JSON.stringify({ ...payload, extensions })).toString('base64') }, body: JSON.stringify({ need }) });
  assert.deepEqual([(await named.json()).retention, named.headers.get('x-payment-retention')], [{ used_payment_seconds: 604_800, payment_id_seconds: 604_800, answer_seconds: 86_400 }, 'used-payment=604800, payment-id=604800, answer=86400'], 'with an id, an answer is kept');
  assert.deepEqual([paid.length, state.settle], [1, 1]);
  await c.close();
});

test('a purchase takes its payment with the time that it runs out, first of all: that one counts for how long it is known as used', async () => {
  const c = await plainClient();
  const need = 'current bitcoin price in usd', end = Math.floor(Date.now() / 1000) + 30 * 86_400;
  const unpaid = await c.callTool({ name: 'x402_buy', arguments: { need } });
  const sign = async () => { const payment = await payments().createPaymentPayload(unpaid.structuredContent); payment.payload.authorization.validBefore = String(end); return payment; };
  ends.length = 0;
  await c.callTool({ name: 'x402_buy', arguments: { need }, _meta: { 'x402/payment': await sign() } });
  await fetch(`${api}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': Buffer.from(JSON.stringify(await sign())).toString('base64') }, body: JSON.stringify({ need }) });
  assert.ok(ends.length >= 2);
  assert.deepEqual([...new Set(ends)], [end * 1000]);
  await c.close();
});

test('x402_buy: a payment that was not accepted is let go: well signed, it buys', async () => {
  const c = await plainClient();
  const need = 'current bitcoin price in usd';
  const unpaid = await c.callTool({ name: 'x402_buy', arguments: { need } });
  const payload = await payments().createPaymentPayload(unpaid.structuredContent ?? JSON.parse(unpaid.content[0].text));
  const call = (signature) => c.callTool({ name: 'x402_buy', arguments: { need }, _meta: { 'x402/payment': { ...payload, payload: { ...payload.payload, signature } } } });
  const another = await privateKeyToAccount(generatePrivateKey()).signMessage({ message: 'not this payment' });
  assert.ok((await call(another)).isError);
  assert.equal(paid.length, 0);
  const good = await call(payload.payload.signature);
  assert.ok(!good.isError, good.content[0].text);
  assert.deepEqual([paid.length, state.settle], [1, 1]);
  await c.close();
});

test('x402_buy: a settlement that failed offers a new payment, one that nobody knows the end of does not', async () => {
  const c = await plainClient();
  await c.listTools(); // from here on the client checks each answer against the tool's own schema
  const need = 'current bitcoin price in usd';
  const unpaid = await c.callTool({ name: 'x402_buy', arguments: { need } });
  const call = async (validBefore) => {
    const payment = await payments(privateKeyToAccount(generatePrivateKey())).createPaymentPayload(unpaid.structuredContent);
    if (validBefore) payment.payload.authorization.validBefore = validBefore;
    return c.callTool({ name: 'x402_buy', arguments: { need }, _meta: { 'x402/payment': payment } });
  };
  state.fails = 'insufficient_funds';
  const failed = await call();
  assert.deepEqual([failed.isError, failed.structuredContent.accepts, failed.structuredContent.error], [true, unpaid.structuredContent.accepts, 'Payment settlement failed: insufficient_funds']);
  state.fails = 'unexpected_settle_error';
  const unclear = (await call()).structuredContent;
  assert.deepEqual([unclear.accepts, unclear.code, unclear.reason], [undefined, 'payment_unknown', 'settlement_unclear']);
  const times = [paid.length, state.verify];
  const old = (await call(String(Math.floor(Date.now() / 1000) - 8 * 86_400))).structuredContent;
  assert.deepEqual([old.accepts, old.code, old.reason], [undefined, 'payment_unknown', 'retention_expired']);
  assert.deepEqual([paid.length, state.verify], times, 'before a seller is paid, or the facilitator asked');
  await c.close();
});

test('x402_buy: a payment that was sent and may have landed pays no seller a second time, over MCP or HTTP', async () => {
  const c = await plainClient();
  await c.listTools();
  const need = 'current bitcoin price in usd';
  const unpaid = await c.callTool({ name: 'x402_buy', arguments: { need } });
  const payment = await payments(privateKeyToAccount(generatePrivateKey())).createPaymentPayload(unpaid.structuredContent);
  const call = async () => (await c.callTool({ name: 'x402_buy', arguments: { need }, _meta: { 'x402/payment': payment } })).structuredContent;
  state.fails = 'unexpected_settle_error';
  assert.equal((await call()).reason, 'settlement_unclear');
  const before = [paid.length, state.verify, state.settle];
  state.fails = null;
  const again = await call();
  assert.deepEqual([again.code, again.reason, again.accepts, again.retention.answer_seconds], ['payment_unknown', 'settlement_unclear', undefined, 0]);
  assert.match(again.error, /No seller was paid for it again/);
  const http = await fetch(`${api}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': Buffer.from(JSON.stringify(payment)).toString('base64') }, body: JSON.stringify({ need }) });
  assert.deepEqual([http.status, (await http.json()).reason], [409, 'settlement_unclear']);
  assert.deepEqual([paid.length, state.verify, state.settle], before);
  await c.close();
});

// Fizzl Pass vault (lib/fizzl-vault.js): a paid x402_buy by a pass wallet earns 10% back; a call with the proof on
// the request and no payment is paid from the vault, and given back when no seller delivers.
test('x402_buy: a paid purchase earns credit back; then purchases with the proof and no payment are paid from the vault', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const wallet = account.address.toLowerCase();
  const headers = { 'x-fizzl-pass': proof([wallet]) };
  const payments = new x402Client((_v, accepts) => accepts.find((a) => a.network === BASE)).register(BASE, new ExactEvmScheme(account));
  const paying = wrapMCPClientWithPayment(new Client({ name: 'paying-agent', version: '1.0.0' }), payments, { autoPayment: true });
  await paying.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp`), { requestInit: { headers } }));
  const bought = await paying.callTool('x402_buy', { need: 'weather forecast for Amsterdam tomorrow' });
  assert.ok(!bought.isError, JSON.stringify(bought.content));
  assert.equal(bought.paymentMade, true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(await vaultStore.balance([wallet]), 2000, '$0.02 paid: $0.002 back');
  await paying.close();
  await vaultStore.credit(wallet, 18000, 86400); // topped up to the $0.02 a purchase costs

  const plain = new Client({ name: 'vault-agent', version: '1.0.0' });
  await plain.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp`), { requestInit: { headers } }));
  const settled = state.settle;
  // No seller delivers: the credit comes back.
  answers = [{ status: 500, body: { error: 'down' } }];
  const failed = await plain.callTool({ name: 'x402_buy', arguments: { need: 'weather forecast for Amsterdam tomorrow' } });
  assert.ok(failed.isError);
  assert.match(failed.content[0].text, /credit was given back/);
  assert.equal(await vaultStore.balance([wallet]), 20000);
  const fromVault = await plain.callTool({ name: 'x402_buy', arguments: { need: 'weather forecast for Amsterdam tomorrow' } });
  assert.ok(!fromVault.isError, JSON.stringify(fromVault.content));
  assert.deepEqual(fromVault._meta['fizzl/vault'], { paid: true, usd: 0.02, balance_usd: 0 });
  assert.equal(state.settle, settled, 'no payment');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(logged.at(-1).via, 'vault');
  const again = await plain.callTool({ name: 'x402_buy', arguments: { need: 'weather forecast for Amsterdam tomorrow' } });
  assert.ok(again.isError, 'empty vault: the normal payment request');
  assert.equal(again._meta?.['fizzl/vault'], undefined);
  await plain.close();
});
