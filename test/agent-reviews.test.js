// Reviews of Fizzl's services (lib/agent-reviews.js): stars from 0-100 values, measurements left out, the contract
// deciding score and revocation over the index, the text from the review's file (data: URI, a test-purchase receipt,
// a hash that doesn't match), the payment link, replies, and the route.
const test = require('node:test');
const assert = require('node:assert/strict');
const { keccak256, toBytes } = require('viem');
const { createAgentReviews, starsOf, readFile, textOf, paymentOf, SERVICES } = require('../lib/agent-reviews');

const LUMI = '0x7722dfae6bbed2fd02dc07455c2f5bf14be25e4a';
const OTHER = '0x564be09d06117a106ecc006a19b67768cbd91666';
const dataUri = (o) => `data:application/json;base64,${Buffer.from(JSON.stringify(o)).toString('base64')}`;
const lumiFile = {
  agentId: 97519, value: 100, valueDecimals: 0, tag1: 'x402-testbuy', tag2: 'delivered',
  proofOfPayment: { chain: 'xrpl:0', txHash: 'F070850FE304CA6999E00C55ED762DCA670A283095D7B629A77402B50BC652F1', fromAddress: 'rM8kmmnz5qPMg7V3r7SHYXgDGvm8PhzLvM' },
  lumiReceipt: { issuer: { name: 'Lumi' }, delivery: { outcome: 'delivered', http_status: 200, latency_ms: 7905, source: 'Lumi daily test-buy (XRPL)' } },
};

test('stars: a 0-100 value as 0-5 in half stars; measurements and out-of-range values are not ratings', () => {
  assert.equal(starsOf('100', 0, 'x402-testbuy'), 5);
  assert.equal(starsOf('87', 0, 'starred'), 4.5);
  assert.equal(starsOf('8700', 2, 'starred'), 4.5);
  assert.equal(starsOf('40', 0, 'starred'), 2);
  assert.equal(starsOf('560', 0, 'responseTime'), null);
  assert.equal(starsOf('9977', 2, 'uptime'), null);
  assert.equal(starsOf('1', 0, 'reachable'), null);
  assert.equal(starsOf('-3', 0, 'starred'), null);
  assert.equal(starsOf('250', 0, 'starred'), null);
});

test('the review file: a data: URI decoded; an https file checked against its hash', async () => {
  assert.deepEqual(await readFile(dataUri({ comment: 'fast' }), null, null), { comment: 'fast' });
  const body = JSON.stringify({ comment: 'good answers' });
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from(body) });
  assert.deepEqual(await readFile('https://r.example/1.json', keccak256(toBytes(body)), fetchImpl), { comment: 'good answers' });
  assert.deepEqual(await readFile('https://r.example/1.json', `0x${'ab'.repeat(32)}`, fetchImpl), { _hashMismatch: true });
  assert.equal(await readFile('http://plain.example/1.json', null, fetchImpl), null, 'only https');
  assert.equal(await readFile('data:application/json;base64,not-json', null, null), null);
});

test('the text: what the reviewer wrote, else a test-purchase receipt in words; the payment with its explorer', () => {
  assert.equal(textOf({ comment: null }, { comment: '  Quick and right.  ' }), 'Quick and right.');
  assert.equal(textOf({}, lumiFile), 'Test purchase: delivered, HTTP 200, 7.9 s · Lumi daily test-buy (XRPL)');
  assert.equal(textOf({}, {}), null);
  assert.deepEqual(paymentOf(lumiFile), { chain: 'xrpl:0', tx: lumiFile.proofOfPayment.txHash, from: 'rM8kmmnz5qPMg7V3r7SHYXgDGvm8PhzLvM', explorer: `https://livenet.xrpl.org/transactions/${lumiFile.proofOfPayment.txHash}` });
  assert.match(paymentOf({ proofOfPayment: { chain: 'stellar:pubnet', txHash: 'aa' } }).explorer, /stellar\.expert/);
  assert.equal(paymentOf({}), null);
});

// An index (8004scan's shape) and a contract for agent 97519; the other services have none.
function world({ chain = 'ok' } = {}) {
  const items = [
    { user_address: LUMI, feedback_index: 1, value: '100', value_decimals: 0, tag1: 'x402-testbuy', tag2: 'delivered', feedback_uri: dataUri(lumiFile), submitted_at: '2026-10-29T11:19:57Z', transaction_hash: '0x2c95', replies: [{ responder_address: '0xfizzl', comment: 'Thanks for testing us every day.', created_at: '2026-11-30T09:00:00Z' }] },
    { user_address: OTHER, feedback_index: 1, value: '100', value_decimals: 0, tag1: 'warden-scan', tag2: 'ruleset-v8', feedback_uri: '', submitted_at: '2026-11-01T00:00:00Z', is_revoked: false },
    { user_address: '0xnotonchain', feedback_index: 3, value: '0', value_decimals: 0, tag1: 'starred', tag2: '', feedback_uri: dataUri({ comment: 'spam' }), submitted_at: '2026-11-02T00:00:00Z' },
  ];
  const fetchImpl = async (url) => {
    const u = String(url);
    const ok = (body) => ({ ok: true, json: async () => body });
    if (/\/agents\/8453\/97519$/.test(u)) return ok({ id: 'uuid-doctor' });
    if (/\/agents\/8453\/\d+$/.test(u)) return ok({ id: 'uuid-other' });
    if (u.includes('agent_id=uuid-doctor')) return ok({ total: items.length, items });
    if (u.includes('feedbacks?')) return ok({ total: 0, items: [] });
    throw new Error(`unexpected ${u}`);
  };
  const readChain = async (agentId) => {
    if (chain === 'down') throw new Error('rpc down');
    if (agentId !== 97519) return new Map();
    return new Map([
      [`${LUMI}:1`, { value: '100', decimals: 0, tag1: 'x402-testbuy', tag2: 'delivered', revoked: false }],
      [`${OTHER}:1`, { value: '100', decimals: 0, tag1: 'warden-scan', tag2: 'ruleset-v8', revoked: true }],
    ]);
  };
  return createAgentReviews({ fetchImpl, readChain, now: () => Date.parse('2026-11-30T10:00:00Z') });
}

test('the contract decides: revoked and unknown reviews are left out; text, reviewer, payment and replies are kept', async () => {
  const all = await world().all();
  assert.deepEqual(all.services.map((s) => s.service), SERVICES.map((s) => s.service));
  const doctor = all.services.find((s) => s.service === 'x402-doctor');
  assert.equal(doctor.checked_on_chain, true);
  assert.equal(doctor.reviews.length, 1, 'the revoked one and the one the contract does not have are gone');
  assert.equal(doctor.stars, 5);
  assert.equal(doctor.count, 1);
  assert.equal(doctor.with_payment, 1);
  const r = doctor.reviews[0];
  assert.equal(r.reviewer.name, 'Lumi');
  assert.match(r.text, /Test purchase: delivered/);
  assert.equal(r.payment.chain, 'xrpl:0');
  assert.deepEqual(r.replies, [{ by: '0xfizzl', text: 'Thanks for testing us every day.', uri: null, at: '2026-11-30T09:00:00Z' }]);
  const presign = all.services.find((s) => s.service === 'presign-guard');
  assert.deepEqual([presign.stars, presign.count, presign.reviews], [null, 0, []]);
});

test('when the chain can not be read the index is used, and the answer says so', async () => {
  const doctor = (await world({ chain: 'down' }).all()).services.find((s) => s.service === 'x402-doctor');
  assert.equal(doctor.checked_on_chain, false);
  assert.equal(doctor.reviews.length, 3, 'nothing revoked according to the index');
  assert.equal(doctor.count, 3);
  assert.equal(doctor.stars, Math.round(((5 + 5 + 0) / 3) * 10) / 10);
});

test('the route: all services, one service, a wrong one refused; CORS open', async () => {
  const { createApp } = require('../server');
  const app = createApp({ agentReviews: world() });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const all = await fetch(`${base}/api/v1/reviews`);
    assert.equal(all.status, 200);
    assert.equal(all.headers.get('access-control-allow-origin'), '*');
    assert.equal((await all.json()).services.length, 4);
    const one = await (await fetch(`${base}/api/v1/reviews?service=x402-doctor`)).json();
    assert.equal(one.service, 'x402-doctor');
    assert.equal(one.stars, 5);
    assert.equal((await fetch(`${base}/api/v1/reviews?service=nope`)).status, 400);
  } finally { await new Promise((r) => server.close(r)); }
});
