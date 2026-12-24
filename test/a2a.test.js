// A2A endpoint (POST /a2a): free skills answer at once, paid skills ask for an x402 payment in the task (a2a-x402
// v0.1) and settle it, against a mock facilitator that verifies the EIP-3009 signature, like test/mcp.test.js.
process.env.BASE_RPC_URL = 'http://127.0.0.1:1';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { verifyTypedData } = require('viem');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { x402Client } = require('@x402/core/client');
const { ExactEvmScheme } = require('@x402/evm/exact/client');
const { createApp } = require('../server');
const { readMessage, paymentRequiredOf } = require('../lib/a2a');

const BASE = 'eip155:8453';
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

let targetUrl;
let api;

test.before(async () => {
  const facilitatorUrl = await listen(async (req, res) => {
    if (req.url.endsWith('/supported')) return json(res, { kinds: [{ x402Version: 2, scheme: 'exact', network: BASE }], extensions: [], signers: {} });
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
  targetUrl = await listen((_req, res) => {
    const challenge = { x402Version: 2, accepts: [{ scheme: 'exact', network: BASE, amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: PAY_TO_BASE, maxTimeoutSeconds: 60 }] };
    res.statusCode = 402;
    res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
    json(res, challenge);
  });
  const env = { AGENT_PAYOUT_WALLET: PAY_TO_BASE, AGENT_PAYOUT_WALLET_SOLANA: PAY_TO_SOLANA, FACILITATOR_URL: facilitatorUrl, RECEIPT_SIGNER_SECRET: 'a2a-test-secret-that-is-long-enough-0123' };
  const trustIndex = { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null };
  const app = createApp({ allowPrivate: true, env, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, trustIndex });
  api = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
});
test.after(() => servers.forEach((s) => s.close()));

let rpcId = 0;
async function a2a(method, params) {
  const res = await fetch(`${api}/a2a`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  assert.equal(res.status, 200);
  return res.json();
}
const userMessage = (parts, extra = {}) => ({ message: { kind: 'message', messageId: `m${rpcId}`, role: 'user', parts, ...extra } });

test('a2a: a URL in plain text runs the free quick check and completes', async () => {
  const out = await a2a('message/send', userMessage([{ kind: 'text', text: `Is this safe to pay? ${targetUrl}/paid` }]));
  assert.equal(out.result.kind, 'task');
  assert.equal(out.result.status.state, 'completed', JSON.stringify(out.result.status));
  const data = out.result.artifacts[0].parts[0].data;
  assert.equal(out.result.artifacts[0].name, 'quick_check');
  assert.ok(data && typeof data === 'object' && Object.keys(data).length > 0, JSON.stringify(data));
  assert.equal(out.result.metadata, undefined, 'nothing about payment on a free skill');
  const back = await a2a('tasks/get', { id: out.result.id });
  assert.equal(back.result.id, out.result.id);
});

test('a2a: a paid skill asks for an x402 payment (a2a-x402), then settles it once and completes', async () => {
  state.verify = 0;
  state.settle = 0;
  const first = await a2a('message/send', userMessage([{ kind: 'data', data: { skill: 'preflight', url: targetUrl, max_usd: 0.05 } }]));
  const task = first.result;
  assert.equal(task.status.state, 'input-required');
  assert.equal(task.metadata['x402.payment.status'], 'payment-required');
  const required = task.metadata['x402.payment.required'];
  assert.ok(Array.isArray(required.accepts) && required.accepts.some((a) => a.network === BASE), JSON.stringify(required));
  assert.deepEqual([state.verify, state.settle], [0, 0], 'nothing paid or run without a payment');

  const account = privateKeyToAccount(generatePrivateKey());
  const payments = new x402Client((_v, accepts) => accepts.find((a) => a.network === BASE)).register(BASE, new ExactEvmScheme(account));
  const payload = await payments.createPaymentPayload(required);
  const paid = await a2a('message/send', userMessage([{ kind: 'text', text: 'paying' }], {
    taskId: task.id,
    contextId: task.contextId,
    metadata: { 'x402.payment.status': 'payment-submitted', 'x402.payment.payload': payload },
  }));
  assert.equal(paid.result.id, task.id);
  assert.equal(paid.result.status.state, 'completed', JSON.stringify(paid.result.status));
  assert.equal(paid.result.metadata['x402.payment.status'], 'payment-completed');
  assert.equal(paid.result.metadata['x402.payment.receipts'][0].success, true);
  const verdict = paid.result.artifacts[0].parts[0].data;
  assert.ok(['go', 'caution', 'no_go'].includes(verdict.verdict), JSON.stringify(verdict).slice(0, 300));
  assert.equal(verdict.receipt.payment.payer, account.address, 'signed like the HTTP and MCP answers, naming who paid');
  assert.deepEqual([state.verify, state.settle], [1, 1]);

  // The same payment for another task: it is refused with its reason, and there is nothing new to sign.
  const next = (await a2a('message/send', userMessage([{ kind: 'data', data: { skill: 'preflight', url: targetUrl, max_usd: 0.05 } }]))).result;
  const { result: no } = await a2a('message/send', userMessage([{ kind: 'text', text: 'paying' }], { taskId: next.id, contextId: next.contextId, metadata: { 'x402.payment.status': 'payment-submitted', 'x402.payment.payload': payload } }));
  assert.deepEqual([no.status.state, no.metadata], ['failed', { 'x402.payment.status': 'payment-failed', 'x402.payment.error': 'payment_already_used' }]);
  assert.match(no.status.message.parts[0].text, /already used/);
  assert.equal(state.settle, 1);
});

test('a2a: unknown skill, unknown task, wrong method, not JSON-RPC, GET', async () => {
  const unknown = await a2a('message/send', userMessage([{ kind: 'data', data: { skill: 'mint_money', url: targetUrl } }]));
  assert.equal(unknown.result.status.state, 'failed');
  assert.match(unknown.result.status.message.parts[0].text, /Skills: quick_check/);
  const lost = await a2a('message/send', userMessage([{ kind: 'text', text: 'x' }], { taskId: 'nope' }));
  assert.equal(lost.error.code, -32001);
  assert.equal((await a2a('tasks/cancel', { id: 'x' })).error.code, -32601);
  const bad = await (await fetch(`${api}/a2a`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"hello":1}' })).json();
  assert.equal(bad.error.code, -32600);
  const get = await fetch(`${api}/a2a`);
  assert.equal(get.status, 405);
});

test('a2a: hyphenated skill ids, data and text parts, payment-required found in a tool result', () => {
  const m = readMessage({ parts: [{ kind: 'data', data: { skill: 'payee-check', url: 'https://a.example/x' } }, { kind: 'text', text: 'hi' }] });
  assert.deepEqual(m.data, { skill: 'payee-check', url: 'https://a.example/x' });
  const pr = { x402Version: 2, accepts: [{ network: BASE }] };
  assert.deepEqual(paymentRequiredOf({ isError: true, structuredContent: pr }), pr);
  assert.deepEqual(paymentRequiredOf({ isError: true, content: [{ type: 'text', text: JSON.stringify(pr) }] }), pr);
  assert.equal(paymentRequiredOf({ content: [{ type: 'text', text: 'plain' }] }), null);
});

test('a2a: the Agent Card names the A2A endpoint, the a2a-x402 extension and the skills', async () => {
  const card = await (await fetch(`${api}/.well-known/agent-card.json`)).json();
  assert.ok(card.supportedInterfaces.some((i) => i.url.endsWith('/a2a') && i.protocolBinding === 'JSONRPC'));
  assert.ok(card.additionalInterfaces.some((i) => i.url.endsWith('/a2a') && i.transport === 'JSONRPC'));
  assert.ok(card.capabilities.extensions.some((e) => e.uri === 'https://github.com/google-a2a/a2a-x402/v0.1'));
  const { SKILLS } = require('../lib/a2a');
  for (const s of card.skills) assert.ok(SKILLS[s.id], `card skill ${s.id} is served`);
});
