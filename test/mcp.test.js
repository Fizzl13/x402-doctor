// MCP endpoint (POST /mcp): a real MCP client and a real x402 MCP client paying on
// Base, against a mock facilitator that verifies the EIP-3009 signature.
process.env.BASE_RPC_URL = 'http://127.0.0.1:1';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { verifyTypedData } = require('viem');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { wrapMCPClientWithPayment } = require('@x402/mcp');
const { x402Client } = require('@x402/core/client');
const { ExactEvmScheme } = require('@x402/evm/exact/client');
const { createApp } = require('../server');
const { FREE_CALLS_PER_HOUR, isAnthropicIp } = require('../lib/mcp');
const facilitatorAsks = [];

const BASE = 'eip155:8453';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const PAY_TO_BASE = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const PAY_TO_SOLANA = 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9';

const servers = [];
const state = { verify: 0, settle: 0 };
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

  const env = { AGENT_PAYOUT_WALLET: PAY_TO_BASE, AGENT_PAYOUT_WALLET_SOLANA: PAY_TO_SOLANA, FACILITATOR_URL: facilitatorUrl, XRPL_PAY_TO: 'r9xmBsRr8Ao7jRgjjxreMiAwGiCK2FGwqw', RECEIPT_SIGNER_SECRET: 'mcp-test-secret-that-is-long-enough-0123' };
  const trustIndex = {
    lookup: async (u) => (u.startsWith(targetUrl) ? { days_checked: 5, days_payable: 1, payable_ratio: 0.2, history: 'nnngn', last: 'n', streak: 1 } : null),
    refresh: () => Promise.resolve(),
    summary: () => ({ updated: '2026-09-23T03:00:00Z', days: 5, resources: 1, latest: { go: 0, caution: 0, no_go: 1, unreachable: 0 } }),
  };
  const facilitatorStatus = { snapshot: async ({ network }) => { facilitatorAsks.push(network); return { checked_at: '2026-11-16T21:00:00.000Z', up: 1, down: 0, facilitators: [{ id: 'a', name: 'A', url: 'https://a.example', state: 'up', note: 'Answers.' }], ...(network && { network: { id: 'eip155:196', facilitators_up: ['a'] } }) }; } };
  const app = createApp({ allowPrivate: true, env, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, trustIndex, facilitatorStatus });
  api = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
});

test.after(() => servers.forEach((s) => s.close()));
test.beforeEach(() => {
  state.verify = 0;
  state.settle = 0;
});

async function mcpClient(path = '/mcp') {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${api}${path}`)));
  return client;
}

// Claude's connectors directory wants a title and readOnlyHint or destructiveHint on every tool.
function assertAnnotated(tools) {
  const names = tools.map((t) => t.name);
  for (const t of tools) {
    // The directory asks that tool descriptions hold no instructions about other tools.
    for (const other of names.filter((n) => n !== t.name)) assert.ok(!new RegExp(`\\b${other}\\b`).test(t.description), `${t.name}: its description names ${other}`);
    assert.ok(t.title, `${t.name} has a title`);
    const a = t.annotations || {};
    assert.equal(a.title, t.title, `${t.name}: annotations.title`);
    // A read-only tool that takes GET or POST is a "catch-all API tool" to the directory.
    if (a.readOnlyHint) assert.ok(!(t.inputSchema.properties || {}).method, `${t.name}: no method on a reading tool`);
    assert.ok(a.readOnlyHint === true || typeof a.destructiveHint === 'boolean', `${t.name}: readOnlyHint or destructiveHint`);
  }
}

test('mcp: a free quick check, six paid tools with their prices, the free payment proof and receipt checks and the free feedback tool', async () => {
  const client = await mcpClient();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['check_payment_proof', 'concordium_badge_check', 'concordium_lock_destinations', 'concordium_receipt_check', 'concordium_refund_record', 'feedback', 'verify_receipt', 'x402_diagnose', 'x402_facilitator_status', 'x402_fix', 'x402_payee_check', 'x402_payer_check', 'x402_preflight', 'x402_preflight_batch', 'x402_preflight_deep', 'x402_quick_check', 'x402_trust_add', 'x402_trust_record']);
  const fb = await client.callTool({ name: 'feedback', arguments: { type: 'feature', message: 'Check Solana payTo token accounts in quick check', endpoint: 'x402_quick_check' } });
  assert.ok(!fb.isError);
  assert.equal(JSON.parse(fb.content[0].text).service, 'doctor');
  assert.match(tools.find((t) => t.name === 'x402_diagnose').description, /\$0\.01/);
  assert.match(tools.find((t) => t.name === 'x402_preflight').description, /\$0\.001/);
  assert.match(tools.find((t) => t.name === 'x402_fix').description, /\$0\.05/);
  assert.match(tools.find((t) => t.name === 'x402_preflight_batch').description, /\$0\.005/);
  assert.match(tools.find((t) => t.name === 'x402_preflight_deep').description, /\$0\.01/);
  // Every tool has an output schema (directories such as Smithery score it) that never rejects new fields.
  for (const t of tools) {
    assert.equal(t.outputSchema && t.outputSchema.type, 'object', `${t.name} has an outputSchema`);
    assert.notEqual(t.outputSchema.additionalProperties, false, `${t.name}: extra fields allowed`);
  }
  assert.equal(fb.structuredContent.service, 'doctor', 'the answer as structured content too');
  assertAnnotated(tools);
  // The price, machine-readable, on every tool (a scanner reads it without calling and without parsing descriptions).
  const price = (name) => tools.find((t) => t.name === name)._meta['eu.fizzl/price'];
  for (const t of tools) assert.equal(typeof (t._meta && t._meta['eu.fizzl/price'] && t._meta['eu.fizzl/price'].paid), 'boolean', `${t.name} says whether it is paid`);
  assert.deepEqual(['x402_diagnose', 'x402_preflight', 'x402_fix', 'x402_preflight_batch', 'x402_preflight_deep', 'x402_payer_check'].map((n) => price(n).amount_usd), [0.01, 0.001, 0.05, 0.005, 0.01, 0.005]);
  assert.equal(price('x402_preflight').protocol, 'x402');
  assert.ok(price('x402_preflight').networks.includes('eip155:8453'), JSON.stringify(price('x402_preflight')));
  assert.equal(price('x402_preflight').payment_meta_key, 'x402/payment');
  for (const t of tools.filter((x) => price(x.name).paid)) {
    assert.deepEqual(price(t.name).networks.filter((n) => n.startsWith('xrpl:')), [], `${t.name}: the XRP Ledger is paid over HTTP only`);
    assert.doesNotMatch(t.description, /RLUSD|XRP/, t.name);
  }
  assert.deepEqual(price('x402_quick_check'), { paid: false, amount_usd: 0 });
  assert.equal(price('feedback').paid, false);
  await client.close();
});

test('mcp/free: only the free tools, annotated, with no price or paid tool in any description', async () => {
  const client = await mcpClient('/mcp/free');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['check_payment_proof', 'concordium_badge_check', 'concordium_lock_destinations', 'concordium_receipt_check', 'concordium_refund_record', 'x402_facilitator_status', 'x402_payee_check', 'x402_quick_check', 'x402_trust_add', 'x402_trust_record']);
  assertAnnotated(tools);
  for (const t of tools) {
    assert.doesNotMatch(t.description, /\$\d|x402_diagnose|x402_preflight|x402_fix/, `${t.name} points to nothing paid`);
    assert.deepEqual(t._meta['eu.fizzl/price'], { paid: false, amount_usd: 0 }, `${t.name} is free`);
  }
  const out = await client.callTool({ name: 'x402_quick_check', arguments: { url: targetUrl } });
  assert.ok(!out.isError, JSON.stringify(out.content));
  assert.ok(['pass', 'warn', 'fail'].includes(out.structuredContent.overall));
  assert.doesNotMatch(out.structuredContent.next, /\$\d|x402_diagnose|x402_fix/, 'the answer points to nothing paid either');
  const badge = await client.callTool({ name: 'concordium_badge_check', arguments: { badge: 'Mf22oVsbu3vf4Jb1cga48' } });
  assert.ok(!badge.isError, JSON.stringify(badge.content));
  assert.equal(badge.structuredContent.valid, false, 'a mistyped badge is caught before any registry call');
  assert.match(badge.structuredContent.issues[0], /checksum/);
  const payee = await client.callTool({ name: 'x402_payee_check', arguments: { url: targetUrl } });
  assert.ok(!payee.isError, JSON.stringify(payee.content));
  assert.equal(payee.structuredContent.status, 'none', 'a seller without an ERC-8004 identity has no payee verdict');
  assert.match(payee.structuredContent.summary, /No ERC-8004 identity found|No payee verdict/);
  assert.deepEqual(payee.structuredContent.payees, []);
  const paid = await client.callTool({ name: 'x402_diagnose', arguments: { url: targetUrl } });
  assert.ok(paid.isError, 'no paid tool here');
  await client.close();
  const get = await fetch(`${api}/mcp/free`);
  assert.equal(get.status, 405);
});

test("mcp: Claude's outbound addresses share one larger free pool", () => {
  assert.equal(isAnthropicIp('160.79.104.1'), true);
  assert.equal(isAnthropicIp('::ffff:160.79.111.255'), true);
  assert.equal(isAnthropicIp('160.79.112.0'), false);
  assert.equal(isAnthropicIp('160.79.103.255'), false);
  assert.equal(isAnthropicIp('127.0.0.1'), false);
  assert.equal(isAnthropicIp('2607:6bc0::1'), false);
  assert.equal(isAnthropicIp(undefined), false);
});

test('mcp: the free Trust Index tools look up a record and refuse a non-https endpoint', async () => {
  const client = await mcpClient();
  const miss = await client.callTool({ name: 'x402_trust_record', arguments: { url: 'https://nobody.example/paid' } });
  assert.ok(!miss.isError);
  assert.equal(miss.structuredContent.found, false);
  assert.match(miss.structuredContent.how_to_list, /x402_trust_add/);
  const add = await client.callTool({ name: 'x402_trust_add', arguments: { url: 'http://insecure.example/paid' } });
  assert.ok(!add.isError);
  assert.equal(add.structuredContent.ok, false);
  assert.match(add.structuredContent.error, /https/);
  await client.close();
});

test('mcp: the server card lists the same tools as tools/list', async () => {
  const client = await mcpClient();
  const { tools } = await client.listTools();
  await client.close();
  const res = await fetch(`${api}/.well-known/mcp/server-card.json`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const card = await res.json();
  assert.equal(card.serverInfo.name, 'x402-doctor');
  assert.deepEqual(card.transport, { type: 'streamable-http', endpoint: '/mcp' });
  assert.deepEqual(card.authentication, { required: false });
  assert.deepEqual(card.tools, tools);
});

test('mcp: the free quick check gives the verdict and the top problems', async () => {
  const client = await mcpClient();
  const result = await client.callTool({ name: 'x402_quick_check', arguments: { url: targetUrl } });
  assert.ok(!result.isError, JSON.stringify(result.content));
  const out = JSON.parse(result.content[0].text);
  assert.ok(['pass', 'warn', 'fail'].includes(out.overall));
  assert.ok(Array.isArray(out.top_problems) && out.top_problems.length <= 3);
  assert.equal(out.checks, undefined, 'not the full report');
  await client.close();
});

test('mcp: a paid tool without payment answers with a challenge on Base and Solana, invalid input is refused first', async () => {
  const client = await mcpClient();
  const result = await client.callTool({ name: 'x402_fix', arguments: { url: targetUrl } });
  assert.ok(result.isError);
  const challenge = result.structuredContent || JSON.parse(result.content[0].text);
  assert.deepEqual(challenge.accepts.map((a) => [a.network, a.amount]).sort(), [[BASE, '50000'], [SOLANA, '50000']].sort());
  assert.equal(challenge.extensions.bazaar.info.input.toolName, 'x402_fix');
  const bad = await client.callTool({ name: 'x402_diagnose', arguments: { url: 'ftp://nope' } });
  assert.ok(bad.isError);
  assert.match(bad.content[0].text, /http\(s\)/);
  // An example body: JSON only, with POST, one endpoint; refused before the payment step.
  const notJson = await client.callTool({ name: 'x402_preflight', arguments: { url: targetUrl, body: 'not json' } });
  assert.ok(notJson.isError);
  assert.match(notJson.content[0].text, /body must be JSON/);
  const good = await client.callTool({ name: 'x402_diagnose', arguments: { url: targetUrl, body: '{"a":1}' } });
  assert.ok((good.structuredContent || JSON.parse(good.content[0].text)).accepts, 'a valid body gets the payment challenge');
  assert.equal(state.verify, 0);
  await client.close();
});

test('mcp: a real signed Base payment returns the full report and settles once', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const payments = new x402Client((_v, accepts) => accepts.find((a) => a.network === BASE)).register(BASE, new ExactEvmScheme(account));
  const client = wrapMCPClientWithPayment(new Client({ name: 'paying-agent', version: '1.0.0' }), payments, { autoPayment: true });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp`)));
  const result = await client.callTool('x402_diagnose', { url: targetUrl });
  assert.ok(!result.isError, JSON.stringify(result.content));
  const report = JSON.parse(result.content[0].text);
  assert.ok(Array.isArray(report.checks) && report.checks.length > 5);
  assert.equal(result.paymentMade, true);
  assert.deepEqual([state.verify, state.settle], [1, 1]);
  const pre = JSON.parse((await client.callTool('x402_preflight', { url: targetUrl, max_usd: 0.05 })).content[0].text);
  assert.ok(['go', 'caution', 'no_go'].includes(pre.verdict));
  const { verifyReceipt, createSigner } = require('../lib/receipt');
  const signers = createSigner({ RECEIPT_SIGNER_SECRET: 'mcp-test-secret-that-is-long-enough-0123' }).signers;
  const check = await verifyReceipt(pre, { signers, route: 'mcp x402_preflight', input: { url: targetUrl, max_usd: 0.05 } });
  assert.deepEqual([check.valid, check.input_matches], [true, true], 'paid MCP verdicts are signed like the HTTP ones');
  assert.equal(pre.receipt.payment.payer, account.address, 'the receipt names who paid');
  assert.match(pre.receipt.payment.nonce, /^0x[0-9a-f]{64}$/);
  // The free verify_receipt tool says the same, and refuses a flipped verdict or another request.
  const verify = async (args) => JSON.parse((await client.callTool('verify_receipt', args)).content[0].text);
  assert.deepEqual(await verify({ response: pre, route: 'mcp x402_preflight', input: { url: targetUrl, max_usd: 0.05 } }), { valid: true, signer: pre.receipt.signer, known_signer: true, signer_status: 'current', input_matches: true });
  const flipped = await verify({ response: { ...pre, verdict: pre.verdict === 'go' ? 'no_go' : 'go' } });
  assert.equal(flipped.valid, false);
  assert.match(flipped.reason, /changed/);
  const other = await verify({ response: pre, route: 'mcp x402_preflight', input: { url: targetUrl, max_usd: 5 } });
  assert.deepEqual([other.valid, other.input_matches], [false, false]);
  // The full diagnose report is larger than the app's 4 kB JSON parser takes.
  assert.ok(JSON.stringify(report).length > 4096, `report is ${JSON.stringify(report).length} bytes`);
  assert.equal((await verify({ response: report, route: 'mcp x402_diagnose', input: { url: targetUrl } })).valid, true);
  await client.close();
});

test('mcp: a payment that was used before gets the reason as a code from every paid tool, and nothing new to sign', async () => {
  const client = await mcpClient();
  const { tools } = await client.listTools(); // from here on the client checks each answer against the tool's own schema
  const names = tools.filter((t) => t._meta['eu.fizzl/price'].usd || t._meta['eu.fizzl/price'].payment_meta_key).map((t) => t.name);
  assert.ok(names.length >= 5 && names.includes('x402_diagnose'), names.join());
  const args = (name) => ({ x402_preflight_batch: { urls: [targetUrl] }, x402_payer_check: { address: PAY_TO_BASE } }[name] || { url: targetUrl });
  const asked = await client.callTool({ name: 'x402_diagnose', arguments: args('x402_diagnose') });
  const payments = new x402Client((_v, accepts) => accepts.find((a) => a.network === BASE)).register(BASE, new ExactEvmScheme(privateKeyToAccount(generatePrivateKey())));
  const _meta = { 'x402/payment': await payments.createPaymentPayload(asked.structuredContent) };
  assert.ok(!(await client.callTool({ name: 'x402_diagnose', arguments: args('x402_diagnose'), _meta })).isError);
  for (const name of names) {
    const again = await client.callTool({ name, arguments: args(name), _meta });
    const { error, ...says } = again.structuredContent;
    assert.deepEqual([again.isError, says], [true, { code: 'payment_already_used', retention: { used_payment_seconds: 604_800, payment_id_seconds: 0, answer_seconds: 0 } }], name);
    assert.match(error, /already used/);
    assert.deepEqual(JSON.parse(again.content[0].text), again.structuredContent);
  }
  assert.deepEqual([state.verify, state.settle], [1, 1]);
  await client.close();
});

test('mcp: the delivery check as a paid tool and its free status, when there is a job store', async () => {
  const { memoryStore } = require('../lib/delivery-checks');
  const store = memoryStore();
  const env = { AGENT_PAYOUT_WALLET: PAY_TO_BASE, AGENT_PAYOUT_WALLET_SOLANA: PAY_TO_SOLANA, FACILITATOR_URL: facilitatorUrl };
  const app = createApp({ allowPrivate: true, env, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, trustIndex: { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null }, deliveryStore: store, deliveryResults: { ids: async () => new Set(), forId: async () => null } });
  const base = await new Promise((resolve) => { const server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)); servers.push(server); });
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const { tools } = await client.listTools();
  const paidTool = tools.find((t) => t.name === 'x402_delivery_check');
  assert.match(paidTool.description, /\$0\.25/);
  assert.deepEqual({ ...paidTool.annotations, title: undefined }, { title: undefined, readOnlyHint: false, destructiveHint: false, openWorldHint: true }, 'a purchase, not a reading');
  assertAnnotated(tools);
  assert.ok(tools.find((t) => t.name === 'x402_delivery_status'), 'the free status tool');
  // Refused before payment: not https (the same check as the HTTP route), nothing verified.
  const refused = await client.callTool({ name: 'x402_delivery_check', arguments: { url: targetUrl } });
  assert.ok(refused.isError);
  assert.match(refused.content[0].text, /https/);
  assert.equal(state.verify, 0);
  // The status tool follows a job; an unknown id is an error.
  await store.add({ id: 'abcde12345', url: 'https://a.example/x', method: null, price_usd: 0.02, queued_at: '2026-10-12T20:00:00.000Z', settled: true });
  const status = await client.callTool({ name: 'x402_delivery_status', arguments: { id: 'abcde12345' } });
  assert.ok(!status.isError, JSON.stringify(status.content));
  assert.equal(status.structuredContent.status, 'queued');
  assert.ok((await client.callTool({ name: 'x402_delivery_status', arguments: { id: 'zzzzz99999' } })).isError);
  await client.close();
});

test('mcp delivery tool: the job is released only once the payment settled', { timeout: 10_000 }, async () => {
  const { deliveryToolCall } = require('../lib/mcp');
  const calls = [];
  const delivery = {
    precheck: async (q) => (q.url.startsWith('https://ok.') ? { status: 0, url: q.url, method: null, price_usd: 0.002 } : { status: 400, error: 'refused before payment' }),
    queue: async (check) => { calls.push(['queue', check.url]); return { id: 'abcde12345', url: check.url }; },
    view: (job) => ({ id: job.id, url: job.url, status: 'queued' }),
    settle: async (job, tx) => { calls.push(['settle', job.id, tx]); },
    unpaid: (job) => { calls.push(['unpaid', job.id]); },
  };
  const paidWith = (meta) => (handler) => async () => ({ ...(await handler()), _meta: meta });
  // Paid and settled: queued, then released with the transaction.
  const ok = await deliveryToolCall({ delivery, paid: paidWith({ 'x402/payment-response': { success: true, transaction: '0xabc' } }), args: { url: 'https://ok.example/x' }, extra: {}, ip: '1.2.3.4' });
  assert.equal(ok.structuredContent.id, 'abcde12345');
  assert.deepEqual(calls, [['queue', 'https://ok.example/x'], ['settle', 'abcde12345', '0xabc']]);
  // The answer doesn't wait for a store that is away.
  const slow = await deliveryToolCall({ delivery: { ...delivery, settle: () => new Promise(() => {}) }, paid: paidWith({ 'x402/payment-response': { success: true, transaction: '0xabc' } }), args: { url: 'https://ok.example/x' }, extra: {} });
  assert.equal(slow.structuredContent.id, 'abcde12345');
  // Unpaid (the payment requirement comes back, the handler never runs): nothing queued or released.
  calls.length = 0;
  const unpaid = await deliveryToolCall({ delivery, paid: () => async () => ({ isError: true, content: [{ type: 'text', text: '{}' }] }), args: { url: 'https://ok.example/x' }, extra: {} });
  assert.ok(unpaid.isError);
  assert.deepEqual(calls, []);
  // Paid but the settlement failed: queued, never released, and its place given back.
  const failed = await deliveryToolCall({ delivery, paid: paidWith({ 'x402/payment-response': { success: false } }), args: { url: 'https://ok.example/x' }, extra: {} });
  assert.ok(!failed.isError);
  assert.deepEqual(calls, [['queue', 'https://ok.example/x'], ['unpaid', 'abcde12345']]);
  // Refused before payment: the payment step is never reached.
  calls.length = 0;
  const refused = await deliveryToolCall({ delivery, paid: () => { throw new Error('should not be called'); }, args: { url: 'https://bad.example/x' }, extra: {} });
  assert.ok(refused.isError);
  assert.match(refused.content[0].text, /refused before payment/);
  assert.deepEqual(calls, []);
});

test('mcp: the free quick check is rate limited', async () => {
  const client = await mcpClient();
  let last;
  for (let i = 0; i < FREE_CALLS_PER_HOUR + 1; i++) last = await client.callTool({ name: 'x402_quick_check', arguments: { url: targetUrl } });
  assert.ok(last.isError);
  assert.match(last.content[0].text, /Free limit reached/);
  await client.close();
});

test('diagnose on an x402 MCP server: tools listed, unpaid calls return the payment requirement, accepts checked', async () => {
  const { diagnose } = require('../lib/diagnose');
  const { createSafeFetch } = require('../lib/safe-fetch');
  const report = await diagnose(`${api}/mcp`, { safeFetch: createSafeFetch({ allowPrivate: true }), rpcUrl: 'http://127.0.0.1:1', evmRpcUrls: {} });
  const byId = (id) => report.checks.filter((c) => c.id === id);
  assert.equal(report.method, 'MCP');
  assert.equal(byId('returns-402')[0].status, 'info');
  assert.equal(byId('mcp-server')[0].status, 'pass');
  assert.match(byId('mcp-server')[0].message, /18 tools/);
  const calls = byId('mcp-payment-required');
  assert.equal(calls.length, 2, JSON.stringify(report.checks, null, 1));
  for (const c of calls) assert.equal(c.status, 'pass', c.message);
  assert.equal(byId('mcp-payment-text').length, 0);
  assert.equal(byId('openapi-present').length, 0, 'no OpenAPI noise for an MCP server');
  assert.ok(report.checks.some((c) => c.group === 'accepts'), 'accepts[] of the tool challenge checked');
  assert.ok(!report.mcp.calls.some((c) => c.tool === 'x402_quick_check'), 'the free tool is not called');
  assert.ok(!report.mcp.calls.some((c) => c.tool === 'feedback'), 'a diagnosis never sends feedback');
  assert.equal(state.settle, 0, 'nothing paid');
});

test('summarize: problems that stop a payer come before findability warnings', () => {
  const { summarize } = require('../lib/mcp');
  const checks = [
    { id: 'envelope-body-mirror', status: 'warn', message: 'header only' },
    { id: 'bazaar', status: 'warn', message: 'no bazaar' },
    { id: 'openapi-present', status: 'warn', message: 'no openapi' },
    { id: 'testnet-only', status: 'warn', message: 'testnet only' },
    { id: 'accepts[0]-asset', status: 'warn', message: 'unknown asset' },
    { id: 'returns-402', status: 'pass', message: 'ok' },
  ];
  const out = summarize({ url: 'https://seller.example/x', overall: 'warn', checks });
  assert.deepEqual(out.top_problems, ['warn: testnet only', 'warn: unknown asset', 'warn: header only']);
  const withFail = summarize({ url: 'https://seller.example/x', overall: 'fail', checks: [...checks, { id: 'challenge-header', status: 'fail', message: 'mismatch' }] });
  assert.equal(withFail.top_problems[0], 'fail: mismatch');
  assert.equal(withFail.warnings, 5);
});

test('mcp: the free x402_facilitator_status tool, on /mcp and /mcp/free, with a network filter', async () => {
  facilitatorAsks.length = 0;
  for (const path of ['/mcp', '/mcp/free']) {
    const client = await mcpClient(path);
    const { tools } = await client.listTools();
    const tool = tools.find((x) => x.name === 'x402_facilitator_status');
    assert.ok(tool, `${path} lists it`);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.deepEqual(tool._meta['eu.fizzl/price'], { paid: false, amount_usd: 0 });
    const out = await client.callTool({ name: 'x402_facilitator_status', arguments: { network: 'xlayer' } });
    assert.ok(!out.isError, JSON.stringify(out.content));
    assert.deepEqual(out.structuredContent.network.facilitators_up, ['a']);
    const bad = await client.callTool({ name: 'x402_facilitator_status', arguments: { network: '<x>' } }).catch(() => ({ isError: true }));
    assert.ok(bad.isError, 'a bad network is refused');
    await client.close();
  }
  assert.deepEqual(facilitatorAsks, ['xlayer', 'xlayer']);
});
