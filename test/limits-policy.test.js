'use strict';

// lib/limits-policy.js: an agent's spending limits read from the fizzl-limits program on Solana, and the routes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { getAddressEncoder, getAddressDecoder } = require('@solana/kit');
const { decodePolicy, createLimitsReader, POLICY_LEN } = require('../lib/limits-policy');
const { createApp } = require('../server');

const enc = getAddressEncoder();
const dec = getAddressDecoder();
const addr = (n) => dec.decode(new Uint8Array(32).fill(n));
const PROGRAM = 'HJXqJq92JvqqXENBsRVMYw6tv6eLFSoGpdGuRExnRM1Q';
const DAY = 20_435; // any UTC day number

function policyBytes({ active = 1, owner = addr(1), asset = addr(2), agent = addr(3), mint = addr(4), perPayment = 20_000n, perDay = 100_000n, day = DAY, spent = 60_000n, sellers = [addr(5), addr(6)] } = {}) {
  const b = Buffer.alloc(POLICY_LEN);
  b[0] = active;
  b[1] = 255;
  b.set(enc.encode(owner), 2);
  b.set(enc.encode(asset), 34);
  b.set(enc.encode(agent), 66);
  b.set(enc.encode(mint), 98);
  b.writeBigUInt64LE(perPayment, 130);
  b.writeBigUInt64LE(perDay, 138);
  b.writeBigInt64LE(BigInt(day), 146);
  b.writeBigUInt64LE(spent, 154);
  b[162] = sellers.length;
  sellers.forEach((s, i) => b.set(enc.encode(s), 163 + i * 32));
  return b.toString('base64');
}

test('decodePolicy reads the program layout; spending counts only on its own UTC day', () => {
  const p = decodePolicy('Policy1', policyBytes(), DAY);
  assert.equal(p.active, true);
  assert.equal(p.owner, addr(1));
  assert.equal(p.asset, addr(2));
  assert.equal(p.agent_key, addr(3));
  assert.equal(p.max_per_payment, '20000');
  assert.equal(p.max_per_day, '100000');
  assert.equal(p.spent_today, '60000');
  assert.deepEqual(p.sellers, [addr(5), addr(6)]);
  assert.equal(decodePolicy('Policy1', policyBytes(), DAY + 1).spent_today, '0'); // a new day
  assert.equal(decodePolicy('Policy1', policyBytes({ active: 0 }), DAY).active, false); // closed
  assert.equal(decodePolicy('x', Buffer.alloc(10).toString('base64')), null); // not a policy
});

const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
const PROGRAM_DATA = addr(7);
const UPGRADE_KEY = addr(8);
// upgradeKey: the ProgramData authority (null: none left); 'fail': the program account can't be read.
function fakeRpc(accounts, mintDecimals = 6, upgradeKey = UPGRADE_KEY) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push(method);
    let result;
    if (method === 'getAccountInfo' && params[0] === PROGRAM) {
      if (upgradeKey === 'fail') return { ok: false, status: 503, json: async () => ({}) };
      const b = Buffer.alloc(36); b.writeUInt32LE(2, 0); b.set(enc.encode(PROGRAM_DATA), 4);
      result = { value: { owner: LOADER, data: [b.toString('base64'), 'base64'] } };
    } else if (method === 'getAccountInfo' && params[0] === PROGRAM_DATA) {
      const b = Buffer.alloc(45); b.writeUInt32LE(3, 0); b[12] = upgradeKey ? 1 : 0;
      if (upgradeKey) b.set(enc.encode(upgradeKey), 13);
      result = { value: { owner: LOADER, data: [b.toString('base64'), 'base64'] } };
    } else if (method === 'getProgramAccounts') result = accounts.map(([pubkey, data]) => ({ pubkey, account: { data: [data, 'base64'] } }));
    else if (method === 'getAccountInfo' && params[1].dataSlice) result = { value: { data: [Buffer.from([mintDecimals]).toString('base64'), 'base64'] } };
    else if (method === 'getAccountInfo') result = { value: accounts.length ? { owner: PROGRAM, data: [accounts[0][1], 'base64'] } : null };
    return { ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result }) };
  };
  return { fetchImpl, calls };
}

test('createLimitsReader lists policies with amounts in token units, and caches', async () => {
  const { fetchImpl, calls } = fakeRpc([['Policy1', policyBytes()]]);
  const r = createLimitsReader({ env: {}, fetchImpl, now: () => DAY * 86_400_000 + 1000 });
  const v = await r.policies();
  assert.equal(v.configured, true);
  assert.equal(v.cluster, 'devnet');
  assert.equal(v.program, PROGRAM);
  assert.ok(v.executive); // the program's executive PDA
  assert.equal(v.upgradeable, true); // who can still replace the program
  assert.equal(v.upgrade_key, UPGRADE_KEY);
  assert.equal(v.policies.length, 1);
  assert.equal(v.policies[0].per_payment, 0.02);
  assert.equal(v.policies[0].per_day, 0.1);
  assert.equal(v.policies[0].spent, 0.06);
  const n = calls.length;
  await r.policies();
  assert.equal(calls.length, n); // cached
});

test('forAsset reads one agent; none yet gives policy null; an unknown cluster is not configured', async () => {
  const one = createLimitsReader({ env: {}, fetchImpl: fakeRpc([['P', policyBytes()]]).fetchImpl, now: () => DAY * 86_400_000 });
  const v = await one.forAsset(addr(2));
  assert.ok(v.policy_address);
  assert.equal(v.policy.agent_key, addr(3));
  const none = createLimitsReader({ env: {}, fetchImpl: fakeRpc([]).fetchImpl });
  assert.equal((await none.forAsset(addr(2))).policy, null);
  assert.deepEqual(await createLimitsReader({ env: { LIMITS_CLUSTER: 'mainnet' } }).policies(), { configured: false, cluster: 'mainnet' });
});

test('the upgrade key: none left reads as nobody; an unreadable program is unknown and not cached', async () => {
  const fixed = createLimitsReader({ env: {}, fetchImpl: fakeRpc([], 6, null).fetchImpl, now: () => DAY * 86_400_000 });
  const v = await fixed.policies();
  assert.equal(v.upgradeable, false);
  assert.equal(v.upgrade_key, null);
  const rpc = fakeRpc([], 6, 'fail');
  const down = createLimitsReader({ env: {}, fetchImpl: rpc.fetchImpl, cacheMs: 0, now: () => DAY * 86_400_000 });
  const d = await down.forAsset(addr(2));
  assert.equal(d.upgradeable, null);
  const before = rpc.calls.filter((m) => m === 'getAccountInfo').length;
  await down.forAsset(addr(2));
  assert.ok(rpc.calls.filter((m) => m === 'getAccountInfo').length > before + 1); // tried again
});

test('GET /api/v1/limits and /limits', async () => {
  const limitsReader = {
    policies: async () => ({ configured: true, cluster: 'devnet', program: PROGRAM, executive: addr(9), policies: [], read_at: new Date().toISOString() }),
    forAsset: async (asset) => ({ configured: true, asset, policy: null }),
  };
  const app = createApp({ allowPrivate: true, env: {}, limitsReader, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) } });
  const url = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => { test.after(() => s.close()); resolve(`http://127.0.0.1:${s.address().port}`); }); });
  const all = await fetch(`${url}/api/v1/limits`);
  assert.equal(all.status, 200);
  assert.equal(all.headers.get('access-control-allow-origin'), '*');
  assert.equal((await all.json()).program, PROGRAM);
  assert.equal((await (await fetch(`${url}/api/v1/limits?asset=${addr(2)}`)).json()).asset, addr(2));
  assert.equal((await fetch(`${url}/api/v1/limits?asset=nope!`)).status, 400);
  const page = await fetch(`${url}/limits`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Agent spending limits, read from Solana/);
});
