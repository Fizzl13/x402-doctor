'use strict';

// lib/limits-policy.js: an agent's spending limits read from the fizzl-limits program on Solana, and the routes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { getAddressEncoder, getAddressDecoder, getProgramDerivedAddress, address } = require('@solana/kit');
const { decodePolicy, decodeList, decodeSquads, createLimitsReader, POLICY_LEN, CLUSTERS } = require('../lib/limits-policy');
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
function fakeRpc(accounts, mintDecimals = 6, upgradeKey = UPGRADE_KEY, extra = {}) {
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
    } else if (method === 'getAccountInfo' && extra[params[0]]) {
      result = { value: extra[params[0]] };
    } else if (method === 'getProgramAccounts') {
      const size = params[1]?.filters?.find((f) => f.dataSize)?.dataSize;
      result = accounts.filter(([, data]) => !size || Buffer.from(data, 'base64').length === size).map(([pubkey, data]) => ({ pubkey, account: { data: [data, 'base64'] } }));
    }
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

const SQUADS = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf';
// A Squads v4 Multisig account: discriminator, create key, config authority, threshold, time lock, indexes, rent
// collector (none), bump, 3 members.
function squadsBytes({ threshold = 2, timeLock = 600, configAuthority = '11111111111111111111111111111111', members = 3 } = {}) {
  const b = Buffer.alloc(8 + 32 + 32 + 2 + 4 + 16 + 1 + 1 + 4 + members * 33);
  let o = 8 + 32;
  b.set(enc.encode(configAuthority), o); o += 32;
  b.writeUInt16LE(threshold, o); o += 2;
  b.writeUInt32LE(timeLock, o); o += 4 + 16;
  b[o] = 0; o += 1; b[o] = 255; o += 1;
  b.writeUInt32LE(members, o);
  return b.toString('base64');
}

test('decodeSquads reads threshold, members, time lock; the default key means no config authority', () => {
  assert.deepEqual(decodeSquads(squadsBytes()), { threshold: 2, members: 3, time_lock_s: 600, config_authority: null });
  assert.equal(decodeSquads(squadsBytes({ configAuthority: addr(4) })).config_authority, addr(4));
  assert.equal(decodeSquads(Buffer.alloc(20).toString('base64')), null);
});

test('the upgrade key held by the configured Squads multisig is shown as one; anything else is not', async () => {
  const MS = addr(11);
  const [vault] = await getProgramDerivedAddress({ programAddress: address(SQUADS), seeds: ['multisig', enc.encode(address(MS)), 'vault', new Uint8Array([0])] });
  const msAccount = { owner: SQUADS, data: [squadsBytes(), 'base64'] };
  const held = createLimitsReader({ env: { LIMITS_UPGRADE_MULTISIG: MS }, fetchImpl: fakeRpc([], 6, String(vault), { [MS]: msAccount }).fetchImpl, now: () => DAY * 86_400_000 });
  const v = await held.policies();
  assert.equal(v.upgrade_key, String(vault));
  assert.deepEqual(v.upgrade_multisig, { kind: 'squads-v4', address: MS, vault: String(vault), threshold: 2, members: 3, time_lock_s: 600, config_authority: null });
  // A plain key as upgrade authority: no multisig claimed.
  const plain = createLimitsReader({ env: { LIMITS_UPGRADE_MULTISIG: MS }, fetchImpl: fakeRpc([], 6, UPGRADE_KEY, { [MS]: msAccount }).fetchImpl, now: () => DAY * 86_400_000 });
  assert.equal((await plain.policies()).upgrade_multisig, null);
  // The address is not owned by Squads: no multisig claimed.
  const fake = createLimitsReader({ env: { LIMITS_UPGRADE_MULTISIG: MS }, fetchImpl: fakeRpc([], 6, String(vault), { [MS]: { ...msAccount, owner: addr(12) } }).fetchImpl, now: () => DAY * 86_400_000 });
  assert.equal((await fake.policies()).upgrade_multisig, null);
});

test('the frozen v1 vector (programs/fizzl-limits/vectors) decodes to its recorded values', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const dir = path.join(__dirname, '..', 'programs', 'fizzl-limits', 'vectors');
  const v = JSON.parse(fs.readFileSync(path.join(dir, 'policy-v1-devnet-2026-12-14.json'), 'utf8'));
  const bytes = Buffer.from(v.base64, 'base64');
  assert.equal(bytes.length, v.length);
  assert.equal(bytes.length, POLICY_LEN);
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), v.sha256);
  assert.equal(fs.readFileSync(path.join(dir, v.hex_file), 'utf8').trim(), bytes.toString('hex')); // same bytes as the Rust test
  const p = decodePolicy(v.policy_address, v.base64, 20_436);
  for (const k of ['owner', 'asset', 'agent_key', 'mint', 'max_per_payment', 'max_per_day', 'sellers']) assert.deepEqual(p[k], v.decoded[k], k);
  assert.equal(p.active, v.decoded.version === 1);
  assert.equal(p.spent_today, v.decoded.spent);
  assert.equal(p.last_day, null); // day 0: never spent
  for (const f of v.layout) assert.equal(typeof f.offset, 'number');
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

test('decodePolicy and the reader understand a v2 policy (seller root), next to v1', async () => {
  const b = Buffer.alloc(198);
  b[0] = 2;
  b.set(enc.encode(addr(1)), 2);
  b.set(enc.encode(addr(2)), 34);
  b.set(enc.encode(addr(3)), 66);
  b.set(enc.encode(addr(4)), 98);
  b.writeBigUInt64LE(20_000n, 130);
  b.writeBigUInt64LE(100_000n, 138);
  b.writeBigInt64LE(BigInt(DAY), 146);
  b.writeBigUInt64LE(20_000n, 154);
  b.fill(0xab, 162, 194);
  b.writeUInt32LE(200, 194);
  const p = decodePolicy('P2', b.toString('base64'), DAY);
  assert.equal(p.version, 2);
  assert.equal(p.active, true);
  assert.deepEqual(p.sellers, []);
  assert.equal(p.sellers_root, 'ab'.repeat(32));
  assert.equal(p.seller_total, 200);
  assert.equal(p.spent_today, '20000');
  assert.equal(decodePolicy('P1', policyBytes(), DAY).version, 1);
  const v = await createLimitsReader({ env: {}, fetchImpl: fakeRpc([['Policy1', policyBytes()], ['P2', b.toString('base64')]]).fetchImpl, now: () => DAY * 86_400_000 }).policies();
  assert.deepEqual(v.policies.map((x) => [x.policy, x.version]).sort(), [['P2', 2], ['Policy1', 1]], 'each listed once');
});

test('a v3 policy comes with the live list it follows: sellers, sequence, paused, too old, or unreadable', async () => {
  const LIST = addr(20);
  const at = DAY * 86_400 + 1000;
  const policy = Buffer.alloc(202);
  policy[0] = 3;
  [[1, 2], [2, 34], [3, 66], [4, 98]].forEach(([n, o]) => policy.set(enc.encode(addr(n)), o));
  policy.writeBigUInt64LE(20_000n, 130);
  policy.writeBigUInt64LE(100_000n, 138);
  policy.set(enc.encode(LIST), 162);
  policy.writeBigInt64LE(86_400n, 194);
  const list = ({ total = 494, updated = at } = {}) => {
    const b = Buffer.alloc(119);
    b[0] = 0x4c;
    b.set(enc.encode(addr(21)), 3);
    b.set(enc.encode(addr(22)), 35);
    b.fill(total ? 0xab : 0, 67, 99);
    b.writeUInt32LE(total, 99);
    b.writeBigUInt64LE(7n, 103);
    b.writeBigInt64LE(BigInt(updated), 111);
    return b.toString('base64');
  };
  const readWith = async (account) => {
    const { fetchImpl } = fakeRpc([['Policy3', policy.toString('base64')]], 6, UPGRADE_KEY, account ? { [LIST]: account } : { [LIST]: { owner: addr(9), data: [list(), 'base64'] } });
    return (await createLimitsReader({ env: {}, fetchImpl, now: () => at * 1000 }).policies()).policies[0];
  };
  const p = await readWith({ owner: PROGRAM, data: [list(), 'base64'] });
  assert.equal(p.version, 3);
  assert.equal(p.active, true);
  assert.equal(p.per_payment, 0.02);
  assert.equal(p.list, LIST);
  assert.equal(p.list_max_age_s, 86_400);
  assert.deepEqual([p.live_list.total, p.live_list.sequence, p.live_list.paused, p.live_list.too_old, p.live_list.updater], [494, 7, false, false, addr(22)]);
  assert.equal(p.live_list.by_fizzl, false, 'anybody can make a list');
  assert.equal((await readWith({ owner: PROGRAM, data: [list({ updated: at - 86_401 }), 'base64'] })).live_list.too_old, true);
  assert.equal((await readWith({ owner: PROGRAM, data: [list({ total: 0 }), 'base64'] })).live_list.paused, true);
  assert.equal((await readWith(null)).live_list, null, 'an account of another program is no list');
  assert.equal(decodeList('x', policy.toString('base64')), null);
});

test('a v4 policy shows its trust steps, with what they had today', async () => {
  const at = Date.parse('2026-12-31T12:00:00Z'), today = Math.floor(at / 86_400_000);
  const b = Buffer.alloc(236);
  b[0] = 4;
  b.writeBigUInt64LE(20_000_000n, 130); b.writeBigUInt64LE(50_000_000n, 138); b.writeBigInt64LE(BigInt(today), 146); b.writeBigUInt64LE(4_000_000n, 154);
  b.writeBigInt64LE(172_800n, 194); b[202] = 14; b[203] = 28;
  [1_000_000n, 5_000_000n, 500_000n, 4_000_000n].forEach((n, i) => b.writeBigUInt64LE(n, 204 + i * 8));
  const p = decodePolicy('policy', b.toString('base64'), today);
  assert.deepEqual([p.version, p.active, p.list_max_age_s, p.sellers, p.max_per_day], [4, true, 172_800, [], '50000000']);
  assert.deepEqual(p.trust_steps, [{ under_good_days: 14, max_per_day: '1000000', spent_today: '500000' }, { under_good_days: 28, max_per_day: '5000000', spent_today: '4000000' }]);
  assert.deepEqual(decodePolicy('policy', b.toString('base64'), today + 1).trust_steps.map((s) => s.spent_today), ['0', '0']);
  b[0] = 3;
  assert.equal(decodePolicy('policy', b.toString('base64'), today), null, 'the version and the size go together');
});

test('the program with live lists is read next to the first one, and its failure hides nothing', async () => {
  const { fetchImpl } = fakeRpc([['Policy1', policyBytes()]]);
  const v = await createLimitsReader({ env: {}, fetchImpl, now: () => DAY * 86_400_000 }).policies();
  assert.equal(v.v3.program, CLUSTERS.devnet.v3.program);
  assert.notEqual(v.v3.executive, v.executive);
  assert.equal(v.v3.policies.length, 1);
  assert.equal(v.v3.v3, undefined);
  const half = async (url, init) => (init.body.includes(CLUSTERS.devnet.v3.program) ? { ok: false, status: 503 } : fetchImpl(url, init));
  const w = await createLimitsReader({ env: {}, fetchImpl: half, now: () => DAY * 86_400_000 }).policies();
  assert.equal(w.policies.length, 1);
  assert.equal(w.v3, null);
  const named = await createLimitsReader({ env: { LIMITS_PROGRAM: PROGRAM }, fetchImpl, now: () => DAY * 86_400_000 }).policies();
  assert.equal('v3' in named, false);
});

test('one agent: a policy on both programs shows both, and an unreadable program is an error, not "no policy"', async () => {
  const V3 = CLUSTERS.devnet.v3.program;
  const { fetchImpl } = fakeRpc([['P', policyBytes()]]);
  const now = () => DAY * 86_400_000;
  const reader = (f) => createLimitsReader({ env: {}, fetchImpl: f, now });
  // The fake answers every account with owner PROGRAM: the policy counts for the first program only.
  const v = await reader(fetchImpl).forAsset(addr(2));
  assert.equal(v.program, PROGRAM);
  assert.equal(v.v3.program, V3);
  assert.equal(v.v3.policy, null);
  let reads = 0;
  const none = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    if (method === 'getAccountInfo' && params[1].encoding && !params[1].dataSlice) return ++reads === 1 ? { ok: true, json: async () => ({ result: { value: null } }) } : { ok: false, status: 429 };
    return fetchImpl(url, init);
  };
  await assert.rejects(reader(none).forAsset(addr(2)), /429/);
});
