'use strict';

// The owner's spending limits of a Metaplex agent, read from the chain (programs/fizzl-limits, x402-doctor#753).
//
// fizzl-limits is the agent's executive: its PDA ["executive"] holds the delegation, and it signs a payment only inside
// the policy PDA ["policy", asset] the owner wrote. This module reads those policies straight from Solana, so anyone
// can see what an agent may spend without trusting us: per payment, per UTC day, spent today, the sellers, the key
// that may ask. One getProgramAccounts call lists them all; one getAccountInfo reads one.
//
// Policy layout (programs/fizzl-limits/src/lib.rs, 291 bytes): u8 version (1 = active), u8 bump, owner, asset,
// agent key, mint (32 bytes each), u64 max per payment, u64 max per day, i64 UTC day of `spent`, u64 spent,
// u8 seller count, 4 x 32-byte seller token accounts. Policy v2 (198 bytes, version 2): the same up to `spent`, then a
// Merkle root of the seller token accounts and u32 how many sit under it (any number; `pay` takes a proof). Policy v3
// (202 bytes, version 3): the same up to `spent`, then the live seller list it follows and i64 how many seconds old that
// list may be. Policy v4 (236 bytes, version 4): v3, then two trust steps: 2 x u8 days, 2 x u64 the most that sellers with
// fewer good days than that get a UTC day, all together, and 2 x u64 what they had. A list (119 bytes, first byte 'L'): bump, id, admin, updater, root, u32 total (0 = paused), u64
// sequence, i64 unix time of the last publish.
const { address, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress } = require('@solana/kit');
const { readUpgradeKey } = require('./token-controls');

const POLICY_LEN = 291;
const POLICY_V2_LEN = 198;
const POLICY_V3_LEN = 202;
const POLICY_V4_LEN = 236;
const LIST_LEN = 119;
// Per cluster: the program and a public RPC. Mainnet is empty until the program is audited and deployed there; then
// LIMITS_CLUSTER=mainnet with LIMITS_PROGRAM and LIMITS_RPC_URL names it.
// multisig: the Squads v4 multisig whose vault holds the upgrade key (scripts/metaplex-devnet/multisig.mjs), so the
// page can say "a 2-of-3 multisig with a time lock" instead of only an address. LIMITS_UPGRADE_MULTISIG overrides.
const CLUSTERS = {
  devnet: { rpcUrl: 'https://api.devnet.solana.com', program: 'HJXqJq92JvqqXENBsRVMYw6tv6eLFSoGpdGuRExnRM1Q', multisig: 'Djp8EVLqeQ4PQC6x6x2JNEJtiYyjYhzsBcsi7unDxWPj',
    // The program with live seller lists (policy v3) has an address of its own: the keys that could upgrade the first one
    // are gone. `lists`: the ones Fizzl publishes; anybody can make a list.
    v3: { program: '3pBgMkEnMMeH7qj3nJbM6uzWyR3sDQwJDoMieLxXGU3D', lists: ['CYVBHKk4FKWuZQHAxqCVPKPNB5YpYNq1xRwnkccwtync'] } },
};
const SQUADS = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf';
const NO_KEY = '11111111111111111111111111111111';

// A Squads v4 Multisig account: 8 discriminator, create key, config authority (the default key = none: every change
// needs the members' votes), u16 threshold, u32 time lock (s), u64 transaction index, u64 stale index, Option rent
// collector, u8 bump, Vec<Member { key, u8 permissions }>.
function decodeSquads(base64) {
  const b = Buffer.from(base64, 'base64');
  if (b.length < 8 + 64 + 6 + 16 + 1 + 1 + 4) return null;
  let o = 8 + 32;
  const configAuthority = key(b, o); o += 32;
  const threshold = b.readUInt16LE(o); o += 2;
  const timeLock = b.readUInt32LE(o); o += 4 + 16;
  o += b[o] === 1 ? 33 : 1;
  o += 1;
  if (o + 4 > b.length) return null;
  const members = b.readUInt32LE(o);
  return { threshold, members, time_lock_s: timeLock, config_authority: configAuthority === NO_KEY ? null : configAuthority };
}

const dec = getAddressDecoder();
const enc = getAddressEncoder();
const key = (b, at) => dec.decode(b.subarray(at, at + 32));
const u64 = (b, at) => b.readBigUInt64LE(at);

// Decode one policy account. Returns null for anything that isn't one.
function decodePolicy(pubkey, base64, today = Math.floor(Date.now() / 86_400_000)) {
  const b = Buffer.from(base64, 'base64');
  const v2 = b.length === POLICY_V2_LEN && b[0] === 2;
  const v4 = b.length === POLICY_V4_LEN && b[0] === 4;
  const v3 = v4 || (b.length === POLICY_V3_LEN && b[0] === 3); // v4 has all of v3
  if (b.length !== POLICY_LEN && !v2 && !v3) return null;
  const n = v2 || v3 ? 0 : Math.min(b[162], 4);
  const day = Number(b.readBigInt64LE(146));
  return {
    policy: pubkey,
    version: v4 ? 4 : v3 ? 3 : v2 ? 2 : 1,
    active: v2 || v3 || b[0] === 1,
    owner: key(b, 2),
    asset: key(b, 34),
    agent_key: key(b, 66),
    mint: key(b, 98),
    max_per_payment: String(u64(b, 130)),
    max_per_day: String(u64(b, 138)),
    spent_today: day === today ? String(u64(b, 154)) : '0',
    last_day: day ? new Date(day * 86_400_000).toISOString().slice(0, 10) : null,
    sellers: Array.from({ length: n }, (_, i) => key(b, 163 + i * 32)),
    ...(v2 ? { sellers_root: b.subarray(162, 194).toString('hex'), seller_total: b.readUInt32LE(194) } : {}),
    ...(v3 ? { list: key(b, 162), list_max_age_s: Number(b.readBigInt64LE(194)) } : {}),
    ...(v4 ? { trust_steps: [0, 1].map((i) => ({ under_good_days: b[202 + i], max_per_day: String(u64(b, 204 + i * 8)), spent_today: day === today ? String(u64(b, 220 + i * 8)) : '0' })) } : {}),
  };
}

// Decode one live seller list account. Returns null for anything that isn't one.
function decodeList(pubkey, base64) {
  const b = Buffer.from(base64, 'base64');
  if (b.length !== LIST_LEN || b[0] !== 0x4c) return null;
  const total = b.readUInt32LE(99);
  return {
    list: pubkey, id: b[2], admin: key(b, 3), updater: key(b, 35), root: b.subarray(67, 99).toString('hex'), total, paused: total === 0,
    sequence: Number(b.readBigUInt64LE(103)), updated_at: new Date(Number(b.readBigInt64LE(111)) * 1000).toISOString(),
  };
}

function createLimitsReader({ env = process.env, fetchImpl = globalThis.fetch, cacheMs = 60_000, now = () => Date.now(), only = null } = {}) {
  const cluster = env.LIMITS_CLUSTER || 'devnet';
  const base = CLUSTERS[cluster] || {};
  const cfg = { cluster, rpcUrl: env.LIMITS_RPC_URL || base.rpcUrl, program: env.LIMITS_PROGRAM || base.program, multisig: env.LIMITS_UPGRADE_MULTISIG || base.multisig || null, ...only };
  const ours = new Set(base.v3?.lists || []);
  // The second program is read by a reader of its own, unless a program was named.
  const v3 = base.v3 && !only && !env.LIMITS_PROGRAM ? createLimitsReader({ env, fetchImpl, cacheMs, now, only: { program: base.v3.program, multisig: null } }) : null;
  let cache = { at: 0, value: null };
  let keyCache = { at: 0, value: undefined };
  const decimalsCache = new Map();

  async function rpc(method, params) {
    const res = await fetchImpl(cfg.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (!res.ok) throw new Error(`RPC ${method}: HTTP ${res.status}`);
    const j = await res.json();
    if (j.error) throw new Error(`RPC ${method}: ${j.error.message}`);
    return j.result;
  }

  async function decimalsOf(mint) {
    if (decimalsCache.has(mint)) return decimalsCache.get(mint);
    const r = await rpc('getAccountInfo', [mint, { encoding: 'base64', dataSlice: { offset: 44, length: 1 } }]);
    const d = r?.value ? Buffer.from(r.value.data[0], 'base64')[0] : null;
    decimalsCache.set(mint, d);
    return d;
  }

  async function withDecimals(p) {
    const decimals = await decimalsOf(p.mint).catch(() => null);
    const human = (v) => (decimals == null ? null : Number(v) / 10 ** decimals);
    return { ...p, decimals, per_payment: human(p.max_per_payment), per_day: human(p.max_per_day), spent: human(p.spent_today),
      ...(p.trust_steps ? { trust_steps: p.trust_steps.map((s) => ({ ...s, per_day: human(s.max_per_day), spent: human(s.spent_today) })) } : {}) };
  }

  // Who can still replace the program, and with it the limits (THREAT-MODEL.md, "Upgrade key"): the upgrade
  // authority in its ProgramData account. upgradeable false: nobody can; null: it could not be read right now.
  // Read at most every 10 minutes; a failed read is not cached.
  async function upgradeKey() {
    if (keyCache.value !== undefined && now() - keyCache.at < 600_000) return keyCache.value;
    const getAccount = async (addr, slice) => (await rpc('getAccountInfo', [addr, { encoding: 'base64', dataSlice: slice }]))?.value || null;
    const k = await readUpgradeKey(cfg.program, getAccount).catch(() => null);
    const value = k ? { upgradeable: k.upgradeKey !== null, upgrade_key: k.upgradeKey } : { upgradeable: null, upgrade_key: null };
    if (k?.upgradeKey && cfg.multisig) value.upgrade_multisig = await squadsHolding(k.upgradeKey).catch(() => null);
    if (k) keyCache = { at: now(), value };
    return value;
  }

  // The configured multisig, when its vault (index 0) is the upgrade key; read from its account on chain.
  async function squadsHolding(upgradeKey) {
    const [vault] = await getProgramDerivedAddress({ programAddress: address(SQUADS), seeds: ['multisig', enc.encode(address(cfg.multisig)), 'vault', new Uint8Array([0])] });
    if (String(vault) !== upgradeKey) return null;
    const r = await rpc('getAccountInfo', [cfg.multisig, { encoding: 'base64' }]);
    if (r?.value?.owner !== SQUADS) return null;
    const m = decodeSquads(r.value.data[0]);
    return m ? { kind: 'squads-v4', address: cfg.multisig, vault: String(vault), ...m } : null;
  }

  // The lists the v3 policies follow, each read once, with whether this policy would still accept it now.
  async function withLists(list) {
    const lists = new Map();
    for (const a of new Set(list.map((p) => p?.list).filter(Boolean))) {
      const r = await rpc('getAccountInfo', [a, { encoding: 'base64' }]).catch(() => null);
      lists.set(a, r?.value?.owner === cfg.program ? decodeList(a, r.value.data[0]) : null);
    }
    return list.map((p) => {
      if (!p?.list) return p;
      const l = lists.get(p.list);
      return { ...p, live_list: l ? { ...l, by_fizzl: ours.has(p.list), too_old: now() - Date.parse(l.updated_at) > p.list_max_age_s * 1000 } : null };
    });
  }

  const header = async () => {
    const [executive] = await getProgramDerivedAddress({ programAddress: address(cfg.program), seeds: [Buffer.from('executive')] });
    return { configured: true, cluster: cfg.cluster, program: cfg.program, executive: String(executive), ...(await upgradeKey()) };
  };

  // Every policy of the program.
  async function policies() {
    if (!cfg.rpcUrl || !cfg.program) return { configured: false, cluster };
    if (cache.value && now() - cache.at < cacheMs) return cache.value;
    const today = Math.floor(now() / 86_400_000);
    const accounts = (await Promise.all([POLICY_LEN, POLICY_V2_LEN, POLICY_V3_LEN, POLICY_V4_LEN].map((size) => rpc('getProgramAccounts', [cfg.program, { encoding: 'base64', filters: [{ dataSize: size }] }])))).flat();
    const list = [];
    for (const a of accounts || []) {
      const p = decodePolicy(a.pubkey, a.account.data[0], today);
      if (p) list.push(await withDecimals(p));
    }
    const value = { ...(await header()), policies: await withLists(list), ...(v3 ? { v3: await v3.policies().catch(() => null) } : {}), read_at: new Date(now()).toISOString() };
    cache = { at: now(), value };
    return value;
  }

  // The policy of one agent asset.
  async function forAsset(asset) {
    if (!cfg.rpcUrl || !cfg.program) return { configured: false, cluster };
    const [pda] = await getProgramDerivedAddress({ programAddress: address(cfg.program), seeds: [Buffer.from('policy'), enc.encode(address(asset))] });
    const r = await rpc('getAccountInfo', [String(pda), { encoding: 'base64' }]);
    const p = r?.value && r.value.owner === cfg.program ? decodePolicy(String(pda), r.value.data[0], Math.floor(now() / 86_400_000)) : null;
    // One agent can have a policy on both programs, each with a day limit of its own. When there is none here and the
    // other program can't be read, the answer is an error, not "no policy".
    let other = null;
    if (v3) { try { other = await v3.forAsset(asset); } catch (err) { if (!p) throw err; } }
    if (!p && other?.policy) return other;
    return { ...(await header()), asset, policy_address: String(pda), policy: p ? (await withLists([await withDecimals(p)]))[0] : null, ...(p && v3 ? { v3: other } : {}), read_at: new Date(now()).toISOString() };
  }

  return { policies, forAsset, config: cfg };
}

module.exports = { createLimitsReader, decodePolicy, decodeList, decodeSquads, POLICY_LEN, CLUSTERS };
