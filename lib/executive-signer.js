'use strict';

// The executive's signer: signs x402 payments for one Metaplex agent, within limits its owner signed.
//
// Metaplex's agent tools let an agent's owner delegate Core ExecuteV1 to an executive (RegisterExecutiveV1 +
// DelegateExecutionV1). The delegation has no amount, seller or day limit on chain, so this module is where the
// limits hold: it builds the payment itself, checks the built transaction against the owner's policy, and only then
// signs with the executive key. Devnet script: scripts/metaplex-devnet/delegate.mjs (mode `server`).
//
// Off unless EXECUTIVE_ROUTE=on. Then it needs (all set by the owner, never in code or chat):
//   EXECUTIVE_KEY         the executive's 64-byte Solana keypair (base58 or a JSON byte array)
//   EXECUTIVE_API_TOKEN   bearer token for the agent that asks for signatures (at least 32 characters)
//   EXECUTIVE_POLICY      JSON: { version, expires, network, asset, owner, mint, decimals, maxPerPayment, maxPerDay,
//                         sellers }. version is a whole number the owner raises with every new policy; once a
//                         version has been used, an older one is refused (the ledger keeps the highest). expires
//                         is an ISO date at most a year ahead; after it the signer refuses everything.
//   EXECUTIVE_POLICY_SIG  the owner's ed25519 signature (base58) over the exact EXECUTIVE_POLICY text, as a wallet's
//                         signMessage makes it: a policy the owner did not sign is never used
//   EXECUTIVE_RPC_URL     a Solana RPC for that network (for the recent blockhash)
// The day limit is counted in Redis (CREDITS_REDIS_URL); on mainnet the signer stays off without it, because an
// in-memory count would start again at zero after every restart.
const crypto = require('node:crypto');
const {
  AccountRole, appendTransactionMessageInstructions, compileTransaction, createKeyPairFromBytes, createSolanaRpc,
  createTransactionMessage, decompileTransactionMessage, getAddressDecoder, getAddressEncoder,
  getAddressFromPublicKey, getBase58Encoder, getBase64EncodedWireTransaction, getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress, getPublicKeyFromAddress, getTransactionDecoder, isAddress, partiallySignTransaction, pipe,
  setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, verifySignature,
} = require('@solana/kit');
const { createPolicy, checkPayment } = require('./executive-guard');
const { parseSecretKey } = require('./solana-facilitator');

const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const CORE_PROGRAM = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d';
const AGENT_TOOLS_PROGRAM = 'TLREGni9ZEyGC3vnPZtqUh95xQ8oPqJSvNjvB7FGK8S';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const EXECUTE_V1 = 31; // Core ExecuteV1 discriminator
const TRANSFER_CHECKED = 12; // SPL Token TransferChecked
const COMPUTE_UNITS = 80_000;
const COMPUTE_UNIT_PRICE = 1n; // micro-lamports

const enc = new TextEncoder();
const addr = getAddressEncoder();
const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };
const pda = async (programAddress, seeds) => (await getProgramDerivedAddress({ programAddress, seeds }))[0];

// The accounts of one agent and its executive.
async function agentAccounts({ asset, executive, mint }) {
  const assetSigner = await pda(CORE_PROGRAM, [enc.encode('mpl-core-execute'), addr.encode(asset)]);
  const executiveProfile = await pda(AGENT_TOOLS_PROGRAM, [enc.encode('executive_profile'), addr.encode(executive)]);
  const delegateRecord = await pda(AGENT_TOOLS_PROGRAM, [enc.encode('execution_delegate_record'), addr.encode(executiveProfile), addr.encode(asset)]);
  const signerAta = await ataOf(assetSigner, mint);
  return { assetSigner, executiveProfile, delegateRecord, signerAta };
}
const ataOf = (owner, mint) => pda(ATA_PROGRAM, [addr.encode(owner), addr.encode(TOKEN_PROGRAM), addr.encode(mint)]);

// ComputeBudget x2, then Core ExecuteV1 (signed by the executive) around one transferChecked from the agent wallet.
// The delegate record is the first remaining account: Core's AgentIdentity check reads it and strips it before the CPI.
function paymentInstructions({ asset, executive, accounts, mint, destination, amount, decimals }) {
  const inner = concat([TRANSFER_CHECKED], u64(amount), [decimals]);
  return [
    { programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data: concat([2], u32(COMPUTE_UNITS)) },
    { programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data: concat([3], u64(COMPUTE_UNIT_PRICE)) },
    {
      programAddress: CORE_PROGRAM,
      accounts: [
        { address: asset, role: AccountRole.WRITABLE },
        { address: CORE_PROGRAM, role: AccountRole.READONLY }, // no collection
        { address: accounts.assetSigner, role: AccountRole.READONLY },
        { address: executive, role: AccountRole.WRITABLE_SIGNER }, // payer of Core's small rent top-up
        { address: executive, role: AccountRole.READONLY_SIGNER }, // authority
        { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
        { address: TOKEN_PROGRAM, role: AccountRole.READONLY },
        { address: accounts.delegateRecord, role: AccountRole.READONLY },
        { address: accounts.signerAta, role: AccountRole.WRITABLE },
        { address: mint, role: AccountRole.READONLY },
        { address: destination, role: AccountRole.WRITABLE },
        { address: accounts.assetSigner, role: AccountRole.READONLY },
      ],
      data: concat([EXECUTE_V1], u32(inner.length), inner),
    },
  ];
}

// Read the built transaction back and check that it does exactly what the policy allows: one transferChecked of
// `amount` of the policy's mint from the agent wallet to payTo's token account, through ExecuteV1 on the agent's
// asset, and nothing else. This is what gets signed, so the check is on it, not on the request.
function checkBuiltPayment(base64, { policy, accounts, executive, destination, amount }) {
  const tx = getTransactionDecoder().decode(Buffer.from(base64, 'base64'));
  const message = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(tx.messageBytes));
  const ixs = message.instructions;
  const fail = (why) => ({ ok: false, reason: 'built_transaction_mismatch', detail: why });
  if (message.feePayer.address === executive) return fail('the executive is the fee payer');
  if (ixs.length !== 3) return fail(`${ixs.length} instructions`);
  if (ixs[0].programAddress !== COMPUTE_BUDGET_PROGRAM || ixs[1].programAddress !== COMPUTE_BUDGET_PROGRAM) return fail('compute budget');
  const ex = ixs[2];
  const a = (i) => ex.accounts?.[i]?.address;
  if (ex.programAddress !== CORE_PROGRAM || ex.data[0] !== EXECUTE_V1) return fail('not Core ExecuteV1');
  if (a(0) !== policy.agent || a(2) !== accounts.assetSigner || a(4) !== executive || a(6) !== TOKEN_PROGRAM) return fail('execute accounts');
  if (ex.accounts.length !== 12) return fail('execute account count');
  if (a(7) !== accounts.delegateRecord || a(8) !== accounts.signerAta || a(9) !== policy.mint || a(10) !== destination || a(11) !== accounts.assetSigner) return fail('transfer accounts');
  const view = new DataView(ex.data.buffer, ex.data.byteOffset, ex.data.byteLength);
  const len = view.getUint32(1, true);
  if (len !== 10 || ex.data.length !== 5 + len) return fail('inner instruction length');
  if (ex.data[5] !== TRANSFER_CHECKED) return fail('inner instruction is not transferChecked');
  if (view.getBigUint64(6, true) !== BigInt(amount) || ex.data[14] !== policy.decimals) return fail('amount or decimals');
  for (const ix of ixs) if ((ix.accounts ?? []).some((m) => m.address === message.feePayer.address)) return fail('fee payer inside an instruction');
  return { ok: true };
}

// Day totals per UTC day. reserve() is atomic: it adds the amount only when the day stays within the limit.
function memoryLedger() {
  const days = new Map();
  let highest = 0;
  return {
    kind: 'memory',
    async reserve(day, amount, max) {
      const next = (days.get(day) ?? 0n) + amount;
      if (next > max) return { ok: false, spent: days.get(day) ?? 0n };
      days.set(day, next);
      return { ok: true, spent: next };
    },
    async release(day, amount) { days.set(day, (days.get(day) ?? 0n) - amount); },
    async spent(day) { return days.get(day) ?? 0n; },
    // The highest policy version used so far; an older one is refused.
    async checkVersion(v) { if (v < highest) return { ok: false, highest }; highest = v; return { ok: true, highest }; },
  };
}

const VERSION = "local h = tonumber(redis.call('GET', KEYS[1]) or '0') local v = tonumber(ARGV[1]) if v < h then return -h end redis.call('SET', KEYS[1], ARGV[1]) return v";
const RESERVE = "local v = redis.call('INCRBY', KEYS[1], ARGV[1]) if v > tonumber(ARGV[2]) then redis.call('DECRBY', KEYS[1], ARGV[1]) return -1 - (v - tonumber(ARGV[1])) end redis.call('EXPIRE', KEYS[1], 864000) return v";
// ready is whether the connection works now. No call waits longer than answerMs; a reservation that came through too late
// stays on the day's total, so the day can only end up spending less.
function redisLedger(rawUrl, { log = console, connect = null, prefix = 'doctor-executive', answerMs = 2000 } = {}) {
  const { normalizeRedisUrl } = require('./credits');
  const { within } = require('./fizzl-vault');
  const url = normalizeRedisUrl(rawUrl);
  let client = null;
  const ledger = { kind: 'redis' };
  Object.defineProperty(ledger, 'ready', { get: () => Boolean(client) && client.isReady !== false, enumerable: true });
  if (!url) return ledger;
  const need = () => { if (!ledger.ready) throw new Error('executive ledger not connected'); return client; };
  const k = (day) => `${prefix}:spent:${day}`;
  (async () => {
    const { createClient } = connect ? { createClient: connect } : require('redis');
    const mine = createClient({ url, socket: { reconnectStrategy: (tries) => Math.min(tries * 200, 5000) } });
    mine.on('error', (err) => log.warn(`[executive] redis: ${err.message}`));
    client = mine;
    await mine.connect();
  })().catch((err) => log.warn(`[executive] ledger off: ${err.message}`));
  const calls = {
    async reserve(day, amount, max) {
      const r = BigInt(await need().eval(RESERVE, { keys: [k(day)], arguments: [String(amount), String(max)] }));
      return r < 0n ? { ok: false, spent: -1n - r } : { ok: true, spent: r };
    },
    async release(day, amount) { await need().decrBy(k(day), Number(amount)); },
    async spent(day) { return BigInt((await need().get(k(day))) ?? 0); },
    async checkVersion(v) {
      const r = Number(await need().eval(VERSION, { keys: [`${prefix}:policy-version`], arguments: [String(v)] }));
      return r < 0 ? { ok: false, highest: -r } : { ok: true, highest: r };
    },
  };
  for (const [name, call] of Object.entries(calls)) ledger[name] = (...args) => within(call(...args), answerMs);
  return ledger;
}

const sameToken = (given, expected) => {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
};

// Read and check the configuration. Returns { enabled: false, reason } when anything is missing or wrong.
async function loadConfig(env, now) {
  if (env.EXECUTIVE_ROUTE !== 'on') return { enabled: false, reason: 'off' };
  const missing = ['EXECUTIVE_KEY', 'EXECUTIVE_API_TOKEN', 'EXECUTIVE_POLICY', 'EXECUTIVE_POLICY_SIG', 'EXECUTIVE_RPC_URL'].filter((n) => !env[n]);
  if (missing.length) return { enabled: false, reason: `missing ${missing.join(', ')}` };
  if (String(env.EXECUTIVE_API_TOKEN).length < 32) return { enabled: false, reason: 'EXECUTIVE_API_TOKEN is shorter than 32 characters' };
  let raw;
  try { raw = JSON.parse(env.EXECUTIVE_POLICY); } catch { return { enabled: false, reason: 'EXECUTIVE_POLICY is not JSON' }; }
  if (!Number.isInteger(raw.version) || raw.version < 1) return { enabled: false, reason: 'policy version must be a whole number from 1' };
  const expires = typeof raw.expires === 'string' ? Date.parse(raw.expires) : NaN;
  if (!Number.isFinite(expires)) return { enabled: false, reason: 'policy expires must be an ISO date' };
  if (expires <= now) return { enabled: false, reason: 'policy expired' };
  if (expires > now + 366 * 86400_000) return { enabled: false, reason: 'policy expires more than a year ahead' };
  if (![SOLANA_MAINNET, SOLANA_DEVNET].includes(raw.network)) return { enabled: false, reason: 'policy network must be Solana mainnet or devnet' };
  for (const f of ['asset', 'owner', 'mint']) if (!isAddress(String(raw[f] ?? ''))) return { enabled: false, reason: `policy ${f} is not a Solana address` };
  if (!Number.isInteger(raw.decimals) || raw.decimals < 0 || raw.decimals > 18) return { enabled: false, reason: 'policy decimals' };
  if (!Array.isArray(raw.sellers) || !raw.sellers.every((s) => isAddress(String(s)))) return { enabled: false, reason: 'policy sellers must be Solana addresses' };
  // The owner's signature over the exact policy text.
  try {
    const key = await getPublicKeyFromAddress(raw.owner);
    const sig = getBase58Encoder().encode(String(env.EXECUTIVE_POLICY_SIG).trim());
    if (sig.length !== 64 || !(await verifySignature(key, sig, enc.encode(env.EXECUTIVE_POLICY)))) return { enabled: false, reason: 'policy signature invalid' };
  } catch { return { enabled: false, reason: 'policy signature invalid' }; }
  let guard;
  try { guard = createPolicy({ asset: raw.mint, maxPerPayment: raw.maxPerPayment, maxPerDay: raw.maxPerDay, sellers: raw.sellers }); } catch (err) { return { enabled: false, reason: `policy: ${err.message}` }; }
  let keyPair;
  try { keyPair = await createKeyPairFromBytes(parseSecretKey(env.EXECUTIVE_KEY)); } catch { return { enabled: false, reason: 'EXECUTIVE_KEY is not a 64-byte Solana keypair' }; }
  const executive = await getAddressFromPublicKey(keyPair.publicKey);
  if (executive === raw.owner) return { enabled: false, reason: 'the executive key is the owner key' };
  const policy = { version: raw.version, expires, network: raw.network, agent: raw.asset, owner: raw.owner, mint: raw.mint, decimals: raw.decimals, guard };
  const accounts = await agentAccounts({ asset: raw.asset, executive, mint: raw.mint });
  return { enabled: true, policy, keyPair, executive, accounts, token: env.EXECUTIVE_API_TOKEN, rpcUrl: env.EXECUTIVE_RPC_URL };
}

function createExecutiveSigner({ env = process.env, rpc = null, ledger = null, log = console, now = () => Date.now() } = {}) {
  const state = { enabled: false, reason: 'loading', recent: [] };
  const remember = (entry) => { state.recent.unshift({ t: new Date(now()).toISOString(), ...entry }); state.recent.length = Math.min(state.recent.length, 50); };
  const ready = (async () => {
    const cfg = await loadConfig(env, now());
    if (!cfg.enabled) { Object.assign(state, cfg); if (cfg.reason !== 'off') log.warn(`[executive] off: ${cfg.reason}`); return false; }
    const book = ledger ?? (env.CREDITS_REDIS_URL ? redisLedger(env.CREDITS_REDIS_URL, { log }) : memoryLedger());
    if (cfg.policy.network === SOLANA_MAINNET && book.kind !== 'redis') {
      Object.assign(state, { enabled: false, reason: 'mainnet needs the Redis day ledger (CREDITS_REDIS_URL)' });
      log.warn(`[executive] off: ${state.reason}`);
      return false;
    }
    Object.assign(state, cfg, { ledger: book, rpc: rpc ?? createSolanaRpc(cfg.rpcUrl), enabled: true, reason: null });
    log.log(`[executive] on: ${cfg.policy.network}, agent ${cfg.policy.agent}, executive ${cfg.executive}, ledger ${book.kind}`);
    return true;
  })().catch((err) => { Object.assign(state, { enabled: false, reason: `error: ${err.message}` }); return false; });

  async function sign(requirements) {
    await ready;
    if (!state.enabled) return { ok: false, status: 404, reason: 'off' };
    const { policy, accounts, executive } = state;
    const r = requirements && typeof requirements === 'object' ? requirements : {};
    if (r.scheme !== 'exact') return { ok: false, status: 400, reason: 'scheme_not_exact' };
    if (r.network !== policy.network) return { ok: false, status: 400, reason: 'wrong_network' };
    const feePayer = String(r.extra?.feePayer ?? '');
    if (!isAddress(feePayer)) return { ok: false, status: 400, reason: 'missing_fee_payer' };
    if ([executive, policy.owner, accounts.assetSigner].includes(feePayer)) return { ok: false, status: 403, reason: 'fee_payer_not_allowed' };
    const at = now();
    if (at >= policy.expires) { remember({ payTo: r.payTo, amount: String(r.amount), refused: 'policy_expired' }); return { ok: false, status: 403, reason: 'policy_expired' }; }
    const decision = checkPayment(policy.guard, r, {}, at); // amount, token and seller; the day total is the ledger's
    if (!decision.ok) { remember({ payTo: r.payTo, amount: String(r.amount), refused: decision.reason }); return { ok: false, status: 403, reason: decision.reason }; }
    const { day, amount } = decision;
    // A newer policy version may have been used since this one was loaded (another instance, a redeploy): then this
    // one is out of date and signs nothing.
    let version;
    try { version = await state.ledger.checkVersion(policy.version); } catch { return { ok: false, status: 503, reason: 'ledger_unavailable' }; }
    if (!version.ok) { remember({ payTo: r.payTo, amount: String(amount), refused: 'policy_superseded' }); return { ok: false, status: 403, reason: 'policy_superseded', highestVersion: version.highest }; }
    let reserved;
    try { reserved = await state.ledger.reserve(day, amount, policy.guard.maxPerDay); } catch (err) { return { ok: false, status: 503, reason: 'ledger_unavailable' }; }
    if (!reserved.ok) { remember({ payTo: r.payTo, amount: String(amount), refused: 'over_day_limit' }); return { ok: false, status: 403, reason: 'over_day_limit', spentToday: String(reserved.spent) }; }
    let signed = null;
    const giveBack = () => state.ledger.release(day, amount).catch(() => {}); // asked once: a second time could take off too much
    try {
      const destination = await ataOf(r.payTo, policy.mint);
      const { value: blockhash } = await state.rpc.getLatestBlockhash().send();
      const message = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(feePayer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
        (m) => appendTransactionMessageInstructions(paymentInstructions({ asset: policy.agent, executive, accounts, mint: policy.mint, destination, amount, decimals: policy.decimals }), m),
      );
      const unsigned = getBase64EncodedWireTransaction(compileTransaction(message));
      const check = checkBuiltPayment(unsigned, { policy, accounts, executive, destination, amount });
      if (!check.ok) { await giveBack(); remember({ payTo: r.payTo, amount: String(amount), refused: check.detail }); return { ok: false, status: 500, ...check }; }
      signed = getBase64EncodedWireTransaction(await partiallySignTransaction([state.keyPair], compileTransaction(message)));
    } catch (err) {
      // Nothing was signed: give the amount back to the day.
      if (!signed) await giveBack();
      log.warn(`[executive] build failed: ${err.message}`);
      return { ok: false, status: 502, reason: 'build_failed' };
    }
    // From here the payment can land, so it stays counted.
    remember({ payTo: r.payTo, amount: String(amount), signed: true });
    log.log(`[executive] signed ${amount} to ${r.payTo} (day ${day}: ${reserved.spent}/${policy.guard.maxPerDay})`);
    const payload = { x402Version: 2, accepted: r, payload: { transaction: signed } };
    return { ok: true, status: 200, payment: payload, paymentHeader: Buffer.from(JSON.stringify(payload)).toString('base64'), spentToday: String(reserved.spent) };
  }

  async function status() {
    await ready;
    if (!state.enabled) return { enabled: false, reason: state.reason };
    const day = new Date(now()).toISOString().slice(0, 10);
    let spent = null;
    try { spent = String(await state.ledger.spent(day)); } catch { /* ledger down */ }
    const { policy } = state;
    return {
      enabled: true, version: policy.version, expires: new Date(policy.expires).toISOString(), expired: now() >= policy.expires, network: policy.network, agent: policy.agent, owner: policy.owner, executive: state.executive,
      agentWallet: state.accounts.assetSigner, delegateRecord: state.accounts.delegateRecord, mint: policy.mint,
      maxPerPayment: String(policy.guard.maxPerPayment), maxPerDay: String(policy.guard.maxPerDay), sellers: [...policy.guard.sellers],
      day, spentToday: spent, ledger: state.ledger.kind, recent: state.recent,
    };
  }

  return {
    ready,
    get enabled() { return state.enabled; },
    authorized: (header) => state.enabled && typeof header === 'string' && header.startsWith('Bearer ') && sameToken(header.slice(7), state.token),
    sign,
    status,
  };
}

module.exports = { createExecutiveSigner, checkBuiltPayment, agentAccounts, memoryLedger, redisLedger, SOLANA_DEVNET, SOLANA_MAINNET };
