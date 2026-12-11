// Agent Cards for ccd-agent-kit agents, made from a badge and spending rules and hosted by Doctor (lib/concordium-cards.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { parseRequest, buildCard, finishCard, createCardRoutes } = require('../lib/concordium-cards');
const { cardRules } = require('../lib/concordium-agent');

const BADGE = 'Mf22pgqSM47Jik9LCEXJi'; // Fizzl's mainnet test agent #5695
const OWNER = '45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J';
const PAYEE = '3h5FxEBUs4x14GbB7MJDyQ1An12Lr7d74EkqAGsnUmpkh2vcaG';
const AGENT = { network: 'mainnet', owner: OWNER, agentId: 5695 };
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

// The badge extension of the card #5695 has pinned (x402-examples concordium-pay-guard/live/agent-card-mainnet.json),
// which Concordium's badge check passes on every check.
const LIVE_BADGE_PARAMS = {
  tokenAddress: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb/cis-2:Mf22pgqSM47Jik9LCEXJi',
  owner: { account: `ccd:9dd9ca4d19e9393877d2c44b70f89acb:${OWNER}` },
  agentWallet: `ccd:9dd9ca4d19e9393877d2c44b70f89acb:${OWNER}`,
  contracts: { cis8004: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb:10082.0', cis8: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb:10081.0' },
  verify: 'Resolve tokenAddress via CIS-8004 agent_of; confirm owner + status=Active + card SHA-256 == metadata_hash.',
  verification: {
    service: 'Concordium Agent Registry',
    verifyUrl: 'https://agent-registry-mcp.concordium.com/v1/badge-check/Mf22pgqSM47Jik9LCEXJi',
    mcp: 'https://agent-registry-mcp.concordium.com/mcp',
    docs: 'https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html',
  },
};

test('the request: badge, CCD amounts, payees and plain text are checked', () => {
  const r = parseRequest({ badge: ` ccd:9dd9ca4d19e9393877d2c44b70f89acb/cis-2:${BADGE} `, perTx: '0.010', perDay: 5, payees: `${PAYEE}\n${PAYEE}`, name: 'My\nbuyer', description: 'x'.repeat(400) });
  assert.equal(r.badge, BADGE);
  assert.equal(r.perTx, '0.01');
  assert.equal(r.perDay, '5');
  assert.deepEqual(r.payees, [PAYEE]);
  assert.equal(r.name, 'My buyer');
  assert.equal(r.description.length, 300);
  for (const bad of [
    { badge: 'not-a-badge', perTx: 1, perDay: 1 },
    { badge: BADGE, perTx: 0, perDay: 1 },
    { badge: BADGE, perTx: '1.1234567', perDay: 2 },
    { badge: BADGE, perTx: 2, perDay: 1 },
    { badge: BADGE, perTx: 1, perDay: 1, payees: ['0xabc'] },
    { badge: BADGE, perTx: 1, perDay: 1, payees: Array.from({ length: 21 }, (_, i) => `${PAYEE.slice(0, 48)}${String(i).padStart(2, '0')}`) },
  ]) assert.throws(() => parseRequest(bad), (e) => e.status === 400, JSON.stringify(bad).slice(0, 80));
});

test('the card carries the same Concordium badge extension as the card #5695 has pinned, and rules the guard reads', () => {
  const card = buildCard(parseRequest({ badge: BADGE, perTx: '0.01', perDay: '0.05', payees: [OWNER] }), AGENT);
  const ext = card.capabilities.extensions.find((e) => e.uri === 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1');
  assert.deepEqual(ext.params, LIVE_BADGE_PARAMS);
  assert.deepEqual(card.registrations, [{ agentId: 5695, agentRegistry: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb:10082.0' }]);
  const rules = cardRules(card);
  assert.deepEqual(rules.limits.tokens, { CCD: { perTx: '0.01', perDay: '0.05' } });
  assert.equal(rules.limits.otherTokens, 'deny');
  const params = card.capabilities.extensions[1].params;
  assert.deepEqual(params.payees, [OWNER]);
  assert.equal(params.limits.sellers, 'an allow list of 1');
  const open = buildCard(parseRequest({ badge: BADGE, perTx: 1, perDay: 2 }), { ...AGENT, network: 'testnet' });
  assert.equal(open.capabilities.extensions[1].params.payees, undefined);
  assert.equal(open.capabilities.extensions[1].params.limits.sellers, 'any');
  assert.match(open.capabilities.extensions[0].params.contracts.cis8004, /^ccd:4221332d34e1694168c2a0c0b3fd0f27:12802\.0$/);
});

test('the same badge and rules give the same URL; the url is in the card and the hash is of the served text', () => {
  const req = parseRequest({ badge: BADGE, perTx: '0.01', perDay: '0.05' });
  const a = finishCard(buildCard(req, AGENT), 'https://x402-doctor.fizzl.eu/');
  const b = finishCard(buildCard(req, AGENT), 'https://x402-doctor.fizzl.eu');
  assert.equal(a.url, b.url);
  assert.match(a.url, /^https:\/\/x402-doctor\.fizzl\.eu\/concordium\/cards\/[0-9a-f]{24}\.json$/);
  assert.equal(JSON.parse(a.text).url, a.url);
  assert.equal(a.sha256, sha(a.text));
  const other = finishCard(buildCard(parseRequest({ badge: BADGE, perTx: '0.02', perDay: '0.05' }), AGENT), 'https://x402-doctor.fizzl.eu');
  assert.notEqual(other.url, a.url);
});

function fakeRegistry(answer) {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return { status: answer.status || 200, json: async () => answer.body }; };
  return { fetchImpl, calls };
}
const memoryStore = () => { const m = new Map(); return { m, get: async (id) => m.get(id) || null, put: async (id, text) => { if (!m.has(id)) m.set(id, text); } }; };

async function withApp(opts, fn) {
  const { createApp } = require('../server');
  const app = createApp({ env: { USAGE_LOG_TOKEN: '' }, usageReader: { load: async () => ({ events: [] }) }, ...opts });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}
const post = (base, body) => fetch(`${base}/api/v1/concordium/cards`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('POST makes and stores the card; GET serves the exact text whose hash the owner pins', async () => {
  const store = memoryStore();
  const reg = fakeRegistry({ body: { token_id: 5695, network: 'mainnet', on_chain: { owner_account: OWNER, status: 'Active' } } });
  await withApp({ cardStore: store, cardFetch: reg.fetchImpl }, async (base) => {
    const res = await post(base, { badge: BADGE, perTx: '30', perDay: '150', payees: [PAYEE, OWNER], name: 'Daily buyer' });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.network, 'mainnet');
    assert.equal(out.agent_id, 5695);
    assert.equal(out.owner, OWNER);
    assert.equal(out.card.name, 'Daily buyer');
    assert.match(reg.calls[0], /\/v1\/badge-check\/Mf22pgqSM47Jik9LCEXJi$/);
    assert.equal(new URL(out.pin).pathname, '/concordium-agent.html');
    assert.equal(new URL(out.pin).searchParams.get('uri'), out.url);
    const path = new URL(out.url).pathname;
    const served = await fetch(`${base}${path}`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('access-control-allow-origin'), '*');
    const text = await served.text();
    assert.equal(sha(text), out.sha256);
    assert.deepEqual(JSON.parse(text), out.card);
    assert.equal(store.m.size, 1);
    await post(base, { badge: BADGE, perTx: '30', perDay: '150', payees: [PAYEE, OWNER], name: 'Daily buyer' });
    assert.equal(store.m.size, 1);
    assert.equal((await fetch(`${base}/concordium/cards/${'0'.repeat(24)}.json`)).status, 404);
    assert.equal((await fetch(`${base}/concordium/cards/..%2Fsecret.json`)).status, 404);
  });
});

test('POST refuses what it cannot vouch for: no agent, an agent that is not Active, bad input, hosting off', async () => {
  const cases = [
    [{ status: 404, body: { error: 'not found' } }, 404],
    [{ body: { token_id: 7, network: 'mainnet', on_chain: { owner_account: OWNER, status: 'Revoked' } } }, 409],
    [{ body: { token_id: 7, network: 'devnet', on_chain: { owner_account: OWNER, status: 'Active' } } }, 502],
  ];
  for (const [answer, status] of cases) {
    await withApp({ cardStore: memoryStore(), cardFetch: fakeRegistry(answer).fetchImpl }, async (base) => {
      const res = await post(base, { badge: BADGE, perTx: 1, perDay: 2 });
      assert.equal(res.status, status);
      assert.ok((await res.json()).error);
    });
  }
  await withApp({ cardStore: memoryStore(), cardFetch: async () => { throw new Error('unreachable'); } }, async (base) => {
    assert.equal((await post(base, { badge: 'nope', perTx: 1, perDay: 2 })).status, 400);
    assert.equal((await post(base, { badge: BADGE, perTx: 1, perDay: 2 })).status, 502);
  });
  await withApp({ cardStore: null }, async (base) => {
    assert.equal((await post(base, { badge: BADGE, perTx: 1, perDay: 2 })).status, 503);
  });
});

test('createCardRoutes stays off without a store', async () => {
  const routes = createCardRoutes({ store: null, publicUrl: 'https://x402-doctor.fizzl.eu' });
  let code = 0;
  await routes.serve({ params: { id: 'a'.repeat(24) } }, { status: (c) => { code = c; return { json: () => {} }; } });
  assert.equal(code, 404);
});

test('the store asks GitHub once for an id that is not there, then answers from memory for 10 minutes', async () => {
  const { createCardStore } = require('../lib/concordium-cards');
  let t = 0;
  const calls = [];
  const fetchImpl = async (url, opts = {}) => { calls.push(`${opts.method || 'GET'} ${url}`); return opts.method === 'PUT' ? { ok: true, status: 201 } : { ok: false, status: 404, text: async () => '' }; };
  const store = createCardStore({ env: { USAGE_LOG_TOKEN: 'x' }, fetchImpl, now: () => t });
  const id = 'a'.repeat(24);
  assert.equal(await store.get(id), null);
  assert.equal(await store.get(id), null);
  assert.equal(calls.length, 1);
  t += 11 * 60 * 1000;
  assert.equal(await store.get(id), null);
  assert.equal(calls.length, 2);
  await store.put(id, '{"x":1}\n'); // a miss in memory never stops a real store
  assert.equal(await store.get(id), '{"x":1}\n');
  assert.ok(calls.some((c) => c.startsWith('PUT ')));
});

test('one badge gets at most 10 new cards a day; served cards say nosniff', async () => {
  const store = memoryStore();
  const reg = fakeRegistry({ body: { token_id: 5695, network: 'mainnet', on_chain: { owner_account: OWNER, status: 'Active' } } });
  const routes = createCardRoutes({ store, publicUrl: 'https://x402-doctor.fizzl.eu', fetchImpl: reg.fetchImpl, now: () => Date.parse('2026-12-12T10:00:00Z') });
  const call = async (body) => { let status = 200; let out; const res = { status(s) { status = s; return this; }, json(o) { out = o; return this; } }; await routes.make({ body }, res); return { status, out }; };
  for (let i = 0; i < 10; i++) assert.equal((await call({ badge: BADGE, perTx: '1', perDay: '2', name: `try ${i}` })).status, 200);
  const eleventh = await call({ badge: BADGE, perTx: '1', perDay: '2', name: 'try 10' });
  assert.equal(eleventh.status, 429);
  const headers = {};
  let sent;
  const id = [...store.m.keys()][0];
  await routes.serve({ params: { id } }, { set(h) { Object.assign(headers, h); return this; }, send(t) { sent = t; return this; }, status() { return this; }, json() { return this; } });
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(sent, store.m.get(id));
});
