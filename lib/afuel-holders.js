'use strict';

// $AFUEL holder tiers: a bot whose wallet holds AFUEL gets a few paid calls a day for free.
//
// The same signed headers as api.agentfuel.eu, so one signing helper works on both:
//   X-Wallet: <base58 Solana address>
//   X-Wallet-Timestamp: <unix seconds, within 5 minutes>
//   X-Wallet-Signature: <base58 ed25519 signature of "agent-coin-api:<timestamp>">
// The signature proves the bot holds the wallet's key (otherwise anyone could name a large holder's address).
// The AFUEL balance is read on-chain (cached a minute per wallet). Nothing is locked or staked.
//
// Thresholds as on agentfuel.eu, fewer free calls (Frits, 7 Nov 2026): at launch prices 1M AFUEL is about $3, and
// 5,000 free Doctor calls a day would be $50. So per wallet per day: Bronze 20, Silver 100, Gold 500; and all
// holders together at most AFUEL_HOLDER_DAILY_CAP (default 2,000) free calls a day, against moving the same tokens
// through new wallets. Only calls priced up to AFUEL_HOLDER_MAX_USD (default $0.01) are free: the fix ($0.05) stays paid.
// Counts live in memory: a restart starts the day's counts again.
//
// The agent of an agent vault on X Layer has the free calls of the AFUEL wallet that is linked to that vault (lib/vault-afuel.js), with
// X-Vault, X-Vault-Timestamp and X-Vault-Signature instead of the three above. Counted with the wallet's own calls.
//
// On with AFUEL_PAYMENTS=on, unless AFUEL_HOLDERS=off. HTTP paywall only (like AFUEL payments); MCP tools are unchanged.

const crypto = require('node:crypto');
const { AFUEL_MINT, AFUEL_DECIMALS } = require('./afuel');
const { whenEnded } = require('./fizzl-vault');

const TIERS = [
  { name: 'gold', minTokens: 1_000_000, freePerDay: 500 },
  { name: 'silver', minTokens: 250_000, freePerDay: 100 },
  { name: 'bronze', minTokens: 100_000, freePerDay: 20 },
];
const MAX_SKEW_S = 300;
const BALANCE_TTL_MS = 60_000;
const MAX_CACHED = 5_000;
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Base58 to bytes, or null for anything that is not base58. */
function b58decode(s) {
  if (typeof s !== 'string' || !s || s.length > 120) return null;
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
  for (const c of s) { if (c !== '1') break; bytes.unshift(0); }
  return Buffer.from(bytes);
}

const authMessage = (ts) => `agent-coin-api:${ts}`;

/** True when signature is the wallet's ed25519 signature of agent-coin-api:<timestamp>, made within 5 minutes. */
function verifyWalletSignature(wallet, timestamp, signature, nowS = Math.floor(Date.now() / 1000)) {
  const ts = Number(timestamp);
  if (!/^\d{1,12}$/.test(String(timestamp)) || Math.abs(nowS - ts) > MAX_SKEW_S) return false;
  const pub = b58decode(wallet);
  const sig = b58decode(signature);
  if (!pub || !sig || pub.length !== 32 || sig.length !== 64) return false;
  return ed25519Ok(pub, Buffer.from(authMessage(ts)), sig);
}
function ed25519Ok(pub, message, sig) {
  try { return crypto.verify(null, message, crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI, pub]), format: 'der', type: 'spki' }), sig); } catch { return false; }
}
/** True when signature (base58) is the Solana wallet's over these bytes. */
function verifyEd25519(wallet, message, signature) {
  const pub = b58decode(wallet), sig = b58decode(signature);
  return pub?.length === 32 && sig?.length === 64 && ed25519Ok(pub, message, sig);
}

/** The tier for a raw balance (base units), or null below Bronze. */
function tierFor(raw, decimals = AFUEL_DECIMALS) {
  const whole = BigInt(raw) / 10n ** BigInt(decimals);
  return TIERS.find((t) => whole >= BigInt(t.minTokens)) || null;
}

const WHY = { vault_not_linked: 'No AFUEL wallet is linked to this vault, or the vault has another owner\'s key since.', not_the_agent: 'This was not signed by the key that is this vault\'s agent now, or the agent was stopped.' };
const carriesPayment = (req) => Boolean(req.headers['payment-signature'] || req.headers['x-payment'] || req.headers['x-credit-key'] || /^Payment\s/i.test(req.headers.authorization || ''));

function createHolders({ env = process.env, fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, vaults = null } = {}) {
  const enabled = env.AFUEL_PAYMENTS === 'on' && env.AFUEL_HOLDERS !== 'off';
  const mint = env.AFUEL_MINT?.trim() || AFUEL_MINT;
  const rpcUrl = env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
  const dailyCap = Math.max(0, Number(env.AFUEL_HOLDER_DAILY_CAP ?? 2000) || 0);
  const maxUsd = Number(env.AFUEL_HOLDER_MAX_USD ?? 0.01) || 0;
  const balances = new Map(); // wallet -> { at, raw }
  let day = '';
  let used = new Map(); // wallet -> free calls today
  let usedTotal = 0;

  function today() {
    const d = new Date(now()).toISOString().slice(0, 10);
    if (d !== day) { day = d; used = new Map(); usedTotal = 0; }
    return d;
  }

  async function balanceOf(wallet) {
    const hit = balances.get(wallet);
    if (hit && now() - hit.at < BALANCE_TTL_MS) return hit.raw;
    const res = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountsByOwner', params: [wallet, { mint }, { encoding: 'jsonParsed' }] }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`Solana RPC HTTP ${res.status}`);
    const body = await res.json();
    if (body.error) throw new Error(`Solana RPC ${body.error.message ?? 'error'}`);
    let raw = 0n;
    for (const a of body.result?.value ?? []) raw += BigInt(a?.account?.data?.parsed?.info?.tokenAmount?.amount ?? 0);
    if (balances.size >= MAX_CACHED) balances.delete(balances.keys().next().value);
    balances.set(wallet, { at: now(), raw });
    return raw;
  }

  /** { wallet, tier, freeLeft } for a request with valid wallet or vault headers; null without them; throws when a chain or the store can't be read. */
  async function fromRequest(req) {
    const wallet = req.headers['x-wallet'];
    const ts = req.headers['x-wallet-timestamp'];
    const sig = req.headers['x-wallet-signature'];
    if (!wallet && !ts && !sig) return vaults && req.headers['x-vault'] ? ofVault(req) : null;
    if (!verifyWalletSignature(wallet, ts, sig, Math.floor(now() / 1000))) return { invalid: 'invalid_signature' };
    return standing(wallet);
  }
  async function ofVault(req) {
    const v = await vaults.walletOf(req);
    return !v || v.invalid ? v : { ...await standing(v.wallet), vault: v.vault };
  }
  async function standing(wallet) {
    const tier = tierFor(await balanceOf(wallet));
    today();
    const freeLeft = tier ? Math.max(0, tier.freePerDay - (used.get(wallet) || 0)) : 0;
    return { wallet, tier, freeLeft };
  }

  // Before the paywall: a holder's call is free while its tier has calls left today (and the daily cap allows).
  // Sets req.fizzlCredits = { holder, wallet, cost: 0 }, so the paywall is skipped as for credits; a failed call
  // (status 400 or more) gives the free call back. priceOf(req) gives the route's price in dollars (null when free).
  function payWithHolding(priceOf) {
    return async (req, res, next) => {
      if (!enabled || req.fizzlCredits || req.fizzlInternal || !(req.headers['x-wallet'] || (vaults && req.headers['x-vault'])) || carriesPayment(req)) return next();
      const usd = priceOf(req);
      if (!(usd > 0) || usd > maxUsd + 1e-9) return next();
      let h;
      try { h = await fromRequest(req); } catch (err) {
        log.warn?.(`[afuel-holders] balance: ${err.message}`);
        res.set('x-afuel-holder', 'unavailable');
        return next();
      }
      if (!h) return next();
      if (h.invalid) { res.set('x-afuel-holder', h.invalid); return next(); }
      if (!h.tier) { res.set('x-afuel-holder', 'below_bronze'); return next(); }
      res.set('x-afuel-tier', h.tier.name);
      // Counted again here, with no wait between this and the count below: calls that came in together all read the old number above.
      today(); h.freeLeft = Math.max(0, h.tier.freePerDay - (used.get(h.wallet) || 0));
      if (h.freeLeft < 1) { res.set('x-afuel-holder', 'used_up'); res.set('x-afuel-free-remaining', '0'); return next(); }
      if (usedTotal >= dailyCap) { res.set('x-afuel-holder', 'daily_cap'); return next(); }
      used.set(h.wallet, (used.get(h.wallet) || 0) + 1);
      usedTotal += 1;
      const countedDay = day;
      // For a vault's agent the usage log has the vault as payer: which wallet it is linked to is for nobody.
      req.fizzlCredits = { holder: h.tier.name, wallet: h.vault ?? h.wallet, cost: 0 };
      res.set('x-afuel-holder', 'free');
      res.set('x-afuel-free-remaining', String(h.freeLeft - 1));
      res.set('Cache-Control', 'private, no-store');
      whenEnded(res, () => {
        if (res.statusCode < 400 || day !== countedDay) return;
        used.set(h.wallet, Math.max(0, (used.get(h.wallet) || 1) - 1));
        usedTotal = Math.max(0, usedTotal - 1);
      });
      next();
    };
  }

  // GET <path>: the tiers and how to sign; with the wallet headers, that wallet's tier and free calls left today.
  function statusHandler() {
    return async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      const info = {
        what: 'Bots whose Solana wallet holds $AFUEL get some paid calls free each day. Sign "agent-coin-api:<unix seconds>" with the wallet key and send X-Wallet, X-Wallet-Timestamp and X-Wallet-Signature (base58), the same headers as api.agentfuel.eu. Nothing is locked or staked; the balance is read on-chain. HTTP API only.',
        ...(vaults ? { vaults: 'The agent of an agent vault on X Layer has the free calls of the AFUEL wallet linked to that vault. Link at https://x402-doctor.fizzl.eu/vault#afuel; then sign "fizzl-vault-agent:<vault in lower case>:<unix seconds>" with the agent\'s key (EIP-191) and send X-Vault, X-Vault-Timestamp and X-Vault-Signature.' } : {}),
        mint,
        tiers: TIERS.map((t) => ({ tier: t.name, min_afuel: t.minTokens, free_calls_per_day: t.freePerDay })),
        free_on: `paid HTTP calls priced up to $${maxUsd}`,
        daily_cap_all_holders: dailyCap,
        on: enabled,
        facts: 'https://agentfuel.eu/token',
      };
      if (!req.headers['x-wallet'] && !(vaults && req.headers['x-vault'])) return res.json(info);
      if (!enabled) return res.status(503).json({ ...info, error: 'holders_off' });
      let h;
      try { h = await fromRequest(req); } catch { return res.status(503).json({ ...info, error: 'balance_unavailable' }); }
      if (h.invalid) return res.status(401).json({ ...info, error: h.invalid, message: WHY[h.invalid] ?? (req.headers['x-wallet'] ? 'X-Wallet-Signature must sign "agent-coin-api:<X-Wallet-Timestamp>" with the X-Wallet key, within 5 minutes.' : 'X-Vault-Signature must sign "fizzl-vault-agent:<X-Vault in lower case>:<X-Vault-Timestamp>" with the agent\'s key, within 5 minutes.') });
      res.json({ ...info, ...(h.vault ? { vault: h.vault } : { wallet: h.wallet }), tier: h.tier ? h.tier.name : null, free_calls_left_today: h.freeLeft });
    };
  }

  return { enabled, payWithHolding, statusHandler, fromRequest, status: () => ({ on: enabled, day, used_today: usedTotal, daily_cap: dailyCap }) };
}

module.exports = { TIERS, authMessage, b58decode, verifyWalletSignature, verifyEd25519, tierFor, createHolders };
