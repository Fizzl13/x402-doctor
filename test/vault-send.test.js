// POST /api/v1/vault/send of the server: off without its key, its own body limit, and the calls it knows are those of the contracts.
// What it sends and refuses, against the real bytecode, is in contracts/agent-vault/tests/send.spec.mjs. No network, no real key.
const test = require('node:test');
const assert = require('node:assert/strict');
const { toFunctionSelector, toFunctionSignature } = require('viem');
const { createApp } = require('../server');
const { createVaultSend, SendError, FACTORY, VAULT, BADGE, ERRORS } = require('../lib/vault-send');
const { AgentVault, AgentVaultFactory, VaultBadge } = require('../contracts/agent-vault/out/contracts.json').contracts;

async function start(t, vaultSend, env = {}) {
  const server = createApp({ env, ...(vaultSend ? { vaultSend } : {}) }).listen(0, '127.0.0.1'); t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));
  return async (body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/vault/send`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, cache: r.headers.get('cache-control'), json: await r.json().catch(() => null) }; };
}

test('without its key it is off, and says so', async (t) => {
  const ask = await start(t), got = await ask();
  assert.deepEqual([got.status, got.cache, got.json], [200, 'no-store', { open: false, why: 'off' }]);
  const r = await ask({ to: '0x00000000000000000000000000000000000000a1', data: '0x12' }); assert.deepEqual([r.status, r.json.error], [503, 'off']);
});

test('it hands over what came in, and passes on a refusal; something unexpected is told without its words', async (t) => {
  const seen = []; let next = async () => ({ transaction: '0x1', vault: '0x2', sent: 'create' });
  const ask = await start(t, { status: async () => ({ open: true }), send: async (b, who) => { seen.push([b, who]); return next(); } });
  const big = { to: '0x3', data: `0x${'ab'.repeat(11_000)}` }, ok = await ask(big); // a new owner: two keys and two signatures
  assert.deepEqual([ok.status, ok.cache, ok.json.sent], [200, 'no-store', 'create']); assert.deepEqual(seen[0], [big, '127.0.0.1']);
  next = async () => { throw new SendError(409, 'refused', 'No.'); }; assert.deepEqual(await ask(big).then((r) => [r.status, r.json]), [409, { error: 'refused', message: 'No.' }]);
  next = async () => { throw new Error('secret words'); }; const odd = await ask(big); assert.deepEqual([odd.status, odd.json.error], [500, 'internal']); assert.doesNotMatch(JSON.stringify(odd.json), /secret words/);
  assert.equal((await ask({ data: 'x'.repeat(40_000) })).status, 413); assert.equal(seen.length, 3);
});

test('the calls it knows are the ones of the contracts, and a payment or a setup is not among them', () => {
  const of = (abi) => Object.fromEntries(abi.filter((x) => x.type === 'function').map((x) => [x.name, toFunctionSelector(toFunctionSignature(x))]));
  const real = { ...of(AgentVault.abi), ...of(AgentVaultFactory.abi) };
  for (const abi of [of(FACTORY), of(VAULT)]) for (const [name, selector] of Object.entries(abi)) assert.equal(selector, real[name], name);
  assert.deepEqual(Object.keys({ ...of(FACTORY), ...of(VAULT) }).sort(), ['changeOwner', 'create', 'setRules', 'withdraw']);
  const badge = of(VaultBadge.abi); assert.deepEqual(of(BADGE), { claim: badge.claim, drop: badge.drop });
  const errors = new Set([AgentVault, AgentVaultFactory, VaultBadge].flatMap((c) => c.abi.filter((x) => x.type === 'error').map((x) => x.name)));
  for (const e of ERRORS) assert.ok(e.name === 'Error' || errors.has(e.name), e.name);
});

test('the key shows in nothing that is said or logged, also when it is not a key', async () => {
  const said = [], error = console.error; console.error = (...a) => said.push(a.join(' '));
  try { const s = createVaultSend({ env: { VAULT_SEND_KEY: 'hunter2hunter2' } }); assert.equal(s.address, null); assert.deepEqual(await s.status(), { open: false, why: 'off' }); } finally { console.error = error; }
  assert.equal(said.length, 1); assert.doesNotMatch(said[0], /hunter2/);
});
