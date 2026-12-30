'use strict';

// An $AFUEL wallet (Solana) linked to an agent vault on X Layer (contracts/agent-vault): the vault's agent then has the free calls of that
// wallet's holder tier here (lib/afuel-holders.js). The wallet and the vault are of one owner, on two chains with two kinds of keys.
//
// To link, both sign the same text: the wallet with its Solana key (Ed25519), and the vault's owner with the ML-DSA-65 key that the vault
// itself obeys. So a thief with the agent's key can use the free calls until the owner stops the agent, and can't move the link to another wallet or vault.
// Either of the two can end it alone, and the vault's owner doesn't have to know the wallet for that. Nothing is moved, locked or spent, and the link gives no access to the wallet or the vault.
//
// To use it, the agent signs "fizzl-vault-agent:<vault>:<unix seconds>" with the key that the vault has as its agent now, and sends X-Vault,
// X-Vault-Timestamp and X-Vault-Signature. Read from X Layer each time (kept for a minute): the vault is one of ours, its agent, and the
// owner's key. A stopped agent, or an owner's key that was replaced since, has no link any more.
//
// Counted per AFUEL wallet: ten vaults on one wallet share one wallet's free calls.
const { keccak256, toHex, isAddress, recoverMessageAddress } = require('viem');
const { ml_dsa65 } = require('@noble/post-quantum/ml-dsa.js');
const { b58decode, verifyEd25519 } = require('./afuel-holders');
const { normalizeRedisUrl, within } = require('./fizzl-vault');

const RPC_URLS = ['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com'];
const DOMAIN = 'fizzl-agent-vault-afuel/1:'; // before what the owner's key signs: no other text it signs begins like this
const MAX_AGE_MS = 10 * 60_000; // a signed link or unlink is good this long
const MAX_AHEAD_MS = 60_000; // and no further ahead: what is signed later must be newer. The page takes the time from the answer of GET
const MAX_SKEW_S = 300;
const KEEP_S = 400 * 86400;
const READ_MS = 60_000;
const AWAY_MS = 10_000; // no node of X Layer answered: the next agents aren't kept waiting for the same
const MAX_KEPT = 5_000;
const SELECT = Object.fromEntries(['rules', 'ownerKeyHash'].map((n) => [n, keccak256(toHex(`${n}()`)).slice(0, 10)]));

class LinkError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

// What is signed. The same text as in contracts/agent-vault/wallet.mjs (a test keeps the two in step); a wallet shows it to its owner.
const linkMessage = ({ vault, wallet, at, unlink = false }) => [
  unlink ? 'Fizzl: end the link between my AFUEL wallet and an agent vault on X Layer' : 'Fizzl: link my AFUEL wallet to an agent vault on X Layer', '',
  `Vault: ${String(vault).toLowerCase()}`, `AFUEL wallet: ${wallet ?? 'the one that is linked now'}`, `Time: ${at}`, '',
  unlink ? 'The vault\'s agent no longer gets this wallet\'s free calls at x402 Doctor.' : 'The vault\'s agent gets this wallet\'s free calls at x402 Doctor. This moves nothing, and gives no access to the wallet or the vault.',
].join('\n');
const agentMessage = (vault, ts) => `fizzl-vault-agent:${String(vault).toLowerCase()}:${ts}`;

const bytes = (hex, n) => (typeof hex === 'string' && hex.length === 2 + 2 * n && /^0x[0-9a-fA-F]*$/.test(hex) ? new Uint8Array(Buffer.from(hex.slice(2), 'hex')) : null);
function ownerSigned(message, key, signature) {
  const pk = bytes(key, 1952), sig = bytes(signature, 3309);
  try { return Boolean(pk && sig) && ml_dsa65.verify(sig, new Uint8Array(Buffer.from(DOMAIN + message, 'utf8')), pk); } catch { return false; }
}

function memoryLinkStore() {
  const kept = new Map();
  return { durable: false, async get(vault) { return kept.get(vault) ?? null; }, async put(vault, link) { kept.set(vault, link); } };
}
function redisLinkStore(rawUrl, { log = console, connect = null, answerMs = 2000 } = {}) {
  const url = normalizeRedisUrl(rawUrl);
  if (!url) { log.warn('[vault-afuel] CREDITS_REDIS_URL is not a redis:// or rediss:// URL: links kept in memory only'); return memoryLinkStore(); }
  let client = null;
  (async () => {
    const { createClient } = connect ? { createClient: connect } : require('redis');
    const mine = createClient({ url, socket: { reconnectStrategy: (tries) => Math.min(tries * 200, 5000) } });
    mine.on('error', (err) => log.warn(`[vault-afuel] redis: ${err.message}`));
    await mine.connect();
    client = mine;
  })().catch((err) => log.warn(`[vault-afuel] redis connect: ${err.message}`));
  const ask = (what) => { if (!client || client.isReady === false) throw new Error('link store not connected'); return within(what(client), answerMs); };
  const k = (vault) => `fizzl-vault-afuel:${vault}`;
  return {
    durable: true,
    async get(vault) { const v = await ask((c) => c.get(k(vault))); return v ? JSON.parse(v) : null; },
    async put(vault, link) { await ask((c) => c.set(k(vault), JSON.stringify(link), { EX: KEEP_S })); },
  };
}

function createVaultAfuel({ env = process.env, store = env.CREDITS_REDIS_URL ? redisLinkStore(env.CREDITS_REDIS_URL) : memoryLinkStore(), fetchImpl = globalThis.fetch, now = () => Date.now(), code = null } = {}) {
  let vaultCode = code;
  if (!vaultCode) { try { vaultCode = require('../contracts/agent-vault/deployments.json').xlayer?.code || null; } catch { /* none yet */ } }
  const proxy = vaultCode && `0x363d3d373d3d3d363d73${vaultCode.slice(2)}5af43d82803e903d91602b57fd5bf3`.toLowerCase();
  const urls = [env.XLAYER_RPC_URL, ...RPC_URLS].filter(Boolean);
  const states = new Map(); // vault -> { at, state }
  let away = null; // { at, err } since no node answered
  const turns = new Map(); // vault -> the last change under way: two at once are written one after the other

  async function rpc(method, params) {
    let last;
    for (const url of urls) {
      try {
        const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(5_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const answer = await res.json();
        if (answer.error || typeof answer.result !== 'string') throw new Error(answer.error?.message || 'no result');
        return answer.result.toLowerCase();
      } catch (err) { last = err; }
    }
    away = { at: now(), err: new LinkError(503, 'chain_unreachable', `X Layer can't be read now (${last.message}). Try again in a minute.`) };
    throw away.err;
  }
  // { agent, ownerHash } of a vault as it stands in one block, or null when there is none of ours at this address.
  async function vaultAt(vault, { fresh = false } = {}) {
    if (!proxy) throw new LinkError(503, 'not_deployed', 'There are no vaults on X Layer yet.');
    const hit = states.get(vault);
    if (!fresh && hit && now() - hit.at < READ_MS) return hit.state;
    if (!fresh && away && now() - away.at < AWAY_MS) throw away.err;
    const block = await rpc('eth_blockNumber', []);
    let state = null;
    if (await rpc('eth_getCode', [vault, block]) === proxy) {
      const [rules, ownerHash] = await Promise.all([rpc('eth_call', [{ to: vault, data: SELECT.rules }, block]), rpc('eth_call', [{ to: vault, data: SELECT.ownerKeyHash }, block])]);
      if (!/^0x[0-9a-f]{384}$/.test(rules) || !/^0x[0-9a-f]{64}$/.test(ownerHash)) throw new LinkError(503, 'chain_unreachable', 'X Layer gave no clear answer about this vault. Try again in a minute.');
      const word = (i) => rules.slice(2 + 64 * i, 66 + 64 * i), none = (i) => /^0+$/.test(word(i)); // agent, token, list, per payment, per day, age of the list
      state = { agent: none(0) || none(3) || none(4) ? null : `0x${word(0).slice(24)}`, ownerHash }; // null: the owner stopped it
    }
    if (states.size >= MAX_KEPT) states.delete(states.keys().next().value);
    states.set(vault, { at: now(), state }); away = null;
    return state;
  }
  const stored = async (vault) => { try { return await store.get(vault); } catch (err) { console.warn(`[vault-afuel] ${err.message}`); throw new LinkError(503, 'unavailable', 'The links can\'t be read now. Try again in a minute.'); } };

  /** Links, or ends a link. `body`: { vault, wallet, at, wallet_signature, owner_key, owner_signature, unlink? }. The owner alone ends one without `wallet`. */
  async function link(body) {
    const { at, unlink = false } = body || {}, wallet = body?.wallet ?? null, vault = String(body?.vault ?? '').toLowerCase();
    if (!isAddress(vault)) throw new LinkError(400, 'bad_vault', 'vault must be the address of an agent vault on X Layer.');
    if (!(wallet === null && unlink === true) && b58decode(wallet)?.length !== 32) throw new LinkError(400, 'bad_wallet', 'wallet must be a Solana address.');
    const time = typeof at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at) ? Date.parse(at) : NaN;
    if (typeof unlink !== 'boolean' || Number.isNaN(time)) throw new LinkError(400, 'bad_request', 'at must be the time as in 2026-12-30T12:00:00.000Z, and unlink true or false.');
    if (now() - time > MAX_AGE_MS || time - now() > MAX_AHEAD_MS) throw new LinkError(401, 'too_old', 'This was signed more than ten minutes ago, or the clock of this device is off. Sign again.');
    const message = linkMessage({ vault, wallet, at, unlink });
    const byWallet = verifyEd25519(wallet, Buffer.from(message), body.wallet_signature), byOwner = ownerSigned(message, body.owner_key, body.owner_signature);
    if (body.wallet_signature != null && !byWallet) throw new LinkError(401, 'wallet_signature', 'The AFUEL wallet\'s signature is not right.');
    if (body.owner_signature != null && !byOwner) throw new LinkError(401, 'owner_signature', 'The signature with the vault\'s post-quantum key is not right.');
    if (unlink ? !byWallet && !byOwner : !byWallet || !byOwner) throw new LinkError(401, 'not_signed', unlink ? 'To end a link, the AFUEL wallet or the vault\'s owner must sign.' : 'To link, both the AFUEL wallet and the vault\'s owner must sign.');
    // First whose vault it is: nobody else is told anything about a wallet that they only name.
    if (byOwner) {
      const state = await vaultAt(vault, { fresh: true });
      if (!state) throw new LinkError(404, 'not_a_vault', 'There is no agent vault at this address on X Layer.');
      if (keccak256(toHex(bytes(body.owner_key, 1952))) !== state.ownerHash) throw new LinkError(403, 'not_the_owner', 'This is not the key that this vault obeys.');
    }
    const before = turns.get(vault), mine = Promise.resolve(before).then(() => write({ vault, wallet, unlink, time, at, body }));
    const quiet = mine.catch(() => {}); turns.set(vault, quiet);
    try { return await mine; } finally { if (turns.get(vault) === quiet) turns.delete(vault); }
  }
  async function write({ vault, wallet, unlink, time, at, body }) {
    // Read after the waiting on X Layer: what came in meanwhile counts. A signed text counts once, and none that is older than the last one.
    const old = await stored(vault);
    if (unlink && (!old?.wallet || (wallet !== null && old.wallet !== wallet))) throw new LinkError(404, 'not_linked', wallet === null ? 'This vault is not linked to a wallet.' : 'This vault is not linked to this wallet.');
    if (old && time <= old.time) throw new LinkError(409, 'newer_link', 'Something newer was signed for this vault already. Sign again.');
    const next = unlink ? { wallet: null, time } : { wallet, time, ownerHash: keccak256(toHex(bytes(body.owner_key, 1952))) };
    try { await store.put(vault, next); } catch (err) { console.warn(`[vault-afuel] ${err.message}`); throw new LinkError(503, 'unavailable', 'The link can\'t be kept now. Try again in a minute.'); }
    return { vault, linked: !unlink, since: at };
  }

  /** The AFUEL wallet whose free calls this request may use: { wallet }, { invalid: why } or null without the headers. Throws when it can't be read. */
  async function walletOf(req) {
    const vault = String(req.headers['x-vault'] ?? '').toLowerCase(), ts = req.headers['x-vault-timestamp'], signature = req.headers['x-vault-signature'];
    if (!vault) return null;
    if (!isAddress(vault) || !/^\d{1,12}$/.test(String(ts)) || Math.abs(Math.floor(now() / 1000) - Number(ts)) > MAX_SKEW_S || !/^0x[0-9a-fA-F]{130}$/.test(String(signature))) return { invalid: 'invalid_signature' };
    let signer;
    try { signer = (await recoverMessageAddress({ message: agentMessage(vault, ts), signature })).toLowerCase(); } catch { return { invalid: 'invalid_signature' }; }
    const link = await stored(vault);
    if (!link?.wallet) return { invalid: 'vault_not_linked' };
    const state = await vaultAt(vault);
    if (!state?.agent || state.agent !== signer) return { invalid: 'not_the_agent' };
    if (state.ownerHash !== link.ownerHash) return { invalid: 'vault_not_linked' }; // another owner since: they decide again
    return { wallet: link.wallet, vault };
  }

  /** Whether a vault is linked. Not to which wallet: that is for its owner. */
  async function status(address) {
    const vault = String(address ?? '').toLowerCase();
    if (!isAddress(vault)) throw new LinkError(400, 'bad_vault', 'vault must be the address of an agent vault on X Layer.');
    const link = await stored(vault), state = link?.wallet ? await vaultAt(vault) : null;
    const linked = Boolean(state && state.ownerHash === link.ownerHash);
    return { vault, linked, ...(linked ? { since: new Date(link.time).toISOString() } : {}), now: new Date(now()).toISOString() };
  }

  return { link, walletOf, status };
}

module.exports = { createVaultAfuel, memoryLinkStore, redisLinkStore, LinkError, linkMessage, agentMessage, DOMAIN };
