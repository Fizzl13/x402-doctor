// Paid agent API: GET /api/v1/diagnose?url=...&method=GET|POST, and next to it
// /api/v1/preflight (before paying an endpoint), /api/v1/preflight/batch (up to
// 10 endpoints), /api/v1/preflight/deep (for expensive calls), /api/v1/fix and /api/v1/delivery-check (one real
// purchase of an endpoint, made by GitHub Actions; lib/delivery-checks.js).
//
// The same diagnosis as the free web page, sold per call over x402 so agents
// and CI pipelines can use it without the web page's rate limit. Payment is
// USDC on Base and/or Solana (whichever payout wallet is configured). With
// CDP_API_KEY_ID/CDP_API_KEY_SECRET set, Coinbase's CDP facilitator verifies
// and settles Base (payments through it get the route listed in the CDP
// Bazaar). Solana goes through PayAI, so the Doctor counts among PayAI's
// sellers; CDP takes Solana over if PayAI is down, or always with
// DOCTOR_SOLANA_FACILITATOR=cdp. With DOCTOR_SOLANA_FACILITATOR=self (and
// SOLANA_FACILITATOR_KEY set) Doctor's own Solana facilitator settles them
// (lib/solana-facilitator.js): it takes smart-wallet payments, such as a
// Metaplex agent's wallet paying through Core ExecuteV1 or Phantom's
// Lighthouse layout, which PayAI refuses. Its fee payer then pays Solana's
// network fee for each payment.
// The x402 middleware only settles after a successful (2xx) response, so a
// diagnosis that errors out is never charged.

const { partnerKeys } = require('./partner-keys');
const express = require('express');
const { paymentMiddleware, x402ResourceServer } = require('@x402/express');
const { sharedXrpRate } = require('./xrp-rate');
const { createAfuel } = require('./afuel');
const { createCcd } = require('./concordium-ccd');
const { setTokenPrice } = require('./usage-log');
const { createHolders } = require('./afuel-holders');
const { v1PaymentOf, v1Hint } = require('./x402-v1');
const { createFacilitatorStart } = require('./facilitator-start');
const { HTTPFacilitatorClient } = require('@x402/core/server');
const { ExactXrplScheme } = require('@x402/xrpl/exact/server');
const { createXrplFacilitator, XRPL, X402_SOURCE_TAG } = require('./xrpl-facilitator');
const { ExactEvmScheme } = require('@x402/evm/exact/server');
const { ExactSvmScheme } = require('@x402/svm/exact/server');
const { ExactAvmScheme } = require('@x402/avm/exact/server');
const { ExactStellarScheme } = require('@x402/stellar/exact/server');
const { declareDiscoveryExtension } = require('@x402/extensions/bazaar');
const { refusalExtension } = require('./refusal');
const CONTACT = { email: 'frits@fizzl.eu', note: 'Running this check on every payment in your product? Ask about a monthly plan.' };
const contactExtension = () => ({ contact: { info: { ...CONTACT } } });
const { createPaywall, evmPaywall, svmPaywall } = require('@x402/paywall');
const { scriptSafePaywall } = require('./paywall-safe');
const { createFacilitatorConfig } = require('@coinbase/x402');
const { createDescribe } = require('./jev-describe');
const { normaliseBody } = require('./request-body');
const { createLure } = require('./jev-lure');
const { createPurposeCheck, cleanPurpose, MAX_PURPOSE } = require('./jev-purpose');
const { createPriceCheck } = require('./jev-price');
const { createPoisonCheck } = require('./jev-poison');
const diagnoseLib = require('./diagnose');
const { createPreflight, PREFLIGHT_SCHEMA } = require('./preflight');
const { createSanctions } = require('./sanctions');
const { createPayerCluster, RPC_MIN_GAP_MS, RPC_TIMEOUT_MS, validateQuery: validateClusterQuery } = require('./payer-cluster');
const { batchPreflight, deepPreflight, BATCH_SCHEMA, BATCH_MAX } = require('./preflight-plus');
const { createBazaarIndex } = require('./bazaar-index');
const { createTrustIndex } = require('./trust-index');
const { buildFixes } = require('./recipes');
const { NETWORK_ID_RE } = require('./networks');
const { CONCORDIUM_MAINNET, concordiumAccepts, concordiumFacilitatorClient, ExactConcordiumScheme } = require('./concordium-pay');
const { merchantExtension, builderCodeExtension } = require('./merchant');
const { createPaymentRetry, paymentIdentifierExtension } = require('./payment-retry');
const { createPaymentLock } = require('./payment-lock');
const { createVerdictEvidence } = require('./verdict-evidence');
const { createRail } = require('./payment-rail');
const { redisAnswerStore } = require('./answer-store');
const afterEnd = require('./after-end');
const offerReceipt = require('./offer-receipt');
const { STACKS } = require('./stack');
const { createMcpRouter } = require('./mcp');
const { lookupBadge } = require('./concordium-agent');
const { concordiumDestinations } = require('./concordium-destinations');
const { receiptCheckAnswer } = require('./concordium-receipt');
const { createSigner, signPaidResponses, verifyReceipt, AUTHORITY } = require('./receipt');
const sealedDelivery = require('./sealed-delivery');
const { canonicalPath } = require('./buy/once');
const { onPublicHost } = require('./public-host');
const { createMppPay, unlessMppPaid } = require('./mpp-pay');
const credits = require('./credits');
const { createVault, redisVault, within } = require('./fizzl-vault');
const { createPassPerks, memoryPerks, redisPerks } = require('./pass-perks');
const { createPassSale, passSaleRoutes, PASS_SALE, PASS_ROUTE } = require('./pass-sale');
const delivery = require('./delivery-checks');
const { createDeliveryResults } = require('./delivery-results');
const { createDispatcher } = require('./delivery-dispatch');
const { createPayOnceOrders, ordersOpen, priceOf: payOncePrice, PAY_ONCE_ROUTE, EXAMPLE_URL: PAY_ONCE_EXAMPLE, RESULTS_URL: PAY_ONCE_RESULTS, DAILY_MAX: PAY_ONCE_DAILY_MAX } = require('./pay-once-orders');
const { CAP_USD: PAY_ONCE_CAP_USD, FILE: PAY_ONCE_FILE } = require('./pay-once');
const { createForgeResale, TOOLS_ROUTE: FORGE_TOOLS_ROUTE, TOOL_PATTERN: FORGE_TOOL_PATTERN } = require('./forge-resale');
// The service icon in the x402 Bazaar (served from public/icon.png).
const ICON_URL = 'https://x402-doctor.fizzl.eu/icon.png';

const BASE = 'eip155:8453';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
// Algorand mainnet, paid in USDC (ASA 31566704), settled by GoPlausible's facilitator. CAIP-2 names it by the first
// 32 characters of the genesis hash; @x402/avm 2.29.0 accepts only that form (2.28.0 also took the whole hash).
const ALGORAND = 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k';
const DEFAULT_ALGORAND_FACILITATOR = 'https://facilitator.goplausible.xyz';
// Stellar mainnet, paid in USDC (the Stellar Asset Contract, 7 decimals), settled by OpenZeppelin's "Built on
// Stellar" facilitator, which pays the fee. It needs an API key (channels.openzeppelin.com/gen).
const STELLAR = 'stellar:pubnet';
// X Layer (OKX): USD₮0, what every x402 seller there asks for (lib/networks.js). PayAI settles it (exact, x402 v2);
// @x402/evm has no default asset for X Layer, so the price is the USD₮0 amount (6 decimals).
const XLAYER = 'eip155:196';
const XLAYER_USDT0 = '0x779ded0c9e1022225f8e0630b35a9b54be713736';
const DEFAULT_STELLAR_FACILITATOR = 'https://channels.openzeppelin.com/x402';
// Monad mainnet, paid in Circle's USDC (0x7547…b603), @x402/evm's default asset there, so the price stays in dollars.
// Coinbase's facilitator settles it where it lists Monad (and puts the route in the x402 Bazaar); otherwise the
// facilitator in Monad's own x402 guide (docs.monad.xyz/guides/x402) does. MONAD_FACILITATOR_URL replaces that one,
// "off" leaves Monad to Coinbase alone.
const MONAD = 'eip155:143';
const DEFAULT_MONAD_FACILITATOR = 'https://x402-facilitator.molandak.org';
const ROUTE = '/api/v1/diagnose';
const PREFLIGHT_ROUTE = '/api/v1/preflight';
const FIX_ROUTE = '/api/v1/fix';
const BATCH_ROUTE = '/api/v1/preflight/batch';
const DEEP_ROUTE = '/api/v1/preflight/deep';
// Payer cluster check (lib/payer-cluster.js): who funded a Base wallet, and is it one of many run by one operator?
const CLUSTER_ROUTE = '/api/v1/payer-cluster';
const DEFAULT_PRICE = '$0.01';
const DEFAULT_PREFLIGHT_PRICE = '$0.001';
const DEFAULT_FIX_PRICE = '$0.05';
const DEFAULT_BATCH_PRICE = '$0.005';
const DEFAULT_DEEP_PRICE = '$0.01';
const DEFAULT_CLUSTER_PRICE = '$0.005';
const MCP_CLUSTER_TIMEOUT_MS = 50000; // the MCP tool x402_payer_check answers within this (MCP clients wait 60 s)
const DELIVERY_ROUTE = delivery.DELIVERY_ROUTE;
const DEFAULT_FACILITATOR = 'https://facilitator.payai.network';

// The Bazaar output schemas ride in every 402's PAYMENT-REQUIRED header, and Node clients refuse headers over 16 KB
// (the deep preflight's 402 was 14.6 KB with ten networks). In the header they keep their shape (properties, types,
// enums, required) but not their descriptions: openapi.json and the MCP tools keep the full schemas. A property named
// "description" is an object, so it stays.
const stripDescriptions = (s) => (Array.isArray(s) ? s.map(stripDescriptions)
  : s && typeof s === 'object' ? Object.fromEntries(Object.entries(s).filter(([k, v]) => !(k === 'description' && typeof v === 'string')).map(([k, v]) => [k, stripDescriptions(v)]))
  : s);
// The 402 travels base64 in the PAYMENT-REQUIRED header, and Node's fetch (undici) and Python's h11 stop at 16 kB of
// response headers: the preflight 402 reached 16.5 kB on 18 Dec 2026 and Node clients got "Headers Overflow". So the
// header carries the output schema one level deep (each top-level field with its type, enum and required; nested
// objects and arrays by type only), without descriptions. /openapi.json keeps the full schemas.
const shallow = (p) => {
  const types = [].concat(p.type || []);
  if (types.includes('object') || types.includes('array')) return { type: p.type };
  const out = { type: p.type };
  if (p.enum) out.enum = p.enum;
  if (p.const !== undefined) out.const = p.const;
  return out;
};
// The body parameter in the 402 (the full text is in /openapi.json and the MCP tools).
const HEADER_BODY_DESCRIPTION = 'Example JSON body for a POST endpoint that checks its input before the 402 (implies POST, at most 16 KB). Default: {} or the example in its /openapi.json.';
const headerSchema = (s) => {
  const flat = stripDescriptions(s);
  if (!flat || typeof flat !== 'object' || !flat.properties) return flat;
  return { ...flat, properties: Object.fromEntries(Object.entries(flat.properties).map(([k, v]) => [k, shallow(v)])) };
};

const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    url: { type: 'string' },
    method: { type: ['string', 'null'], enum: ['GET', 'POST', null] },
    overall: { type: 'string', enum: ['pass', 'warn', 'fail'] },
    checks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          group: { type: 'string', enum: ['challenge', 'accepts', 'resource', 'settlement', 'wallets', 'discovery', 'browser'] },
          status: { type: 'string', enum: ['pass', 'warn', 'fail', 'info', 'skip'] },
          message: { type: 'string' },
          hint: { type: 'string' },
        },
        required: ['id', 'status', 'message'],
      },
    },
    wallets: {
      type: 'array',
      description: 'Which wallets can pay: per wallet, the networks where payment works (yes) and where it fails, with the reason (no).',
      items: {
        type: 'object',
        properties: {
          wallet: { type: 'string' },
          agent: { type: 'boolean' },
          yes: { type: 'array', items: { type: 'string' } },
          no: { type: 'array', items: { type: 'object', properties: { network: { type: 'string' }, reason: { type: 'string' } } } },
        },
      },
    },
    challenge: { type: ['object', 'null'] },
  },
  required: ['url', 'overall', 'checks'],
};

// Deep preflight: the preflight answer plus the full diagnosis, the daily
// history, the seller's other endpoints and the domain-move checks.
const DEEP_SCHEMA = {
  ...PREFLIGHT_SCHEMA,
  properties: {
    ...PREFLIGHT_SCHEMA.properties,
    diagnosis: { type: 'object', properties: { overall: { type: ['string', 'null'] }, problems: { type: 'array' }, checks: { type: 'array' } } },
    history: { type: 'array', items: { type: 'object', properties: { date: { type: ['string', 'null'] }, status: { type: 'string', enum: ['go', 'caution', 'no_go', 'unreachable', 'unknown'] } } } },
    seller: { type: ['object', 'null'], properties: { origin: { type: 'string' }, resources: { type: 'integer' }, payable_now: { type: 'integer' }, avg_payable_ratio: { type: 'number' }, unreliable: { type: 'integer' } } },
    domain: { type: 'object', properties: { checks: { type: 'array' } } },
  },
};

const FIX_SCHEMA = {
  type: 'object',
  properties: {
    url: { type: 'string' },
    overall: { type: 'string', enum: ['pass', 'warn', 'fail'] },
    stack: { type: 'object', properties: { id: { type: 'string', enum: Object.keys(STACKS) }, name: { type: 'string' }, detected_from: { type: 'string' } } },
    summary: { type: 'string' },
    fixes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          recipe: { type: 'string' },
          severity: { type: 'string', enum: ['fail', 'warn'] },
          checks: { type: 'array', items: { type: 'string' } },
          title: { type: 'string' },
          why: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
          code: { type: 'array', items: { type: 'object', properties: { language: { type: 'string' }, stack: { type: 'string' }, label: { type: 'string' }, snippet: { type: 'string' } } } },
          verify: { type: 'string' },
        },
        required: ['title', 'why', 'steps', 'code'],
      },
    },
    improvements: { type: 'array', items: { type: 'object' } },
    unfixed: { type: 'array', items: { type: 'object' } },
  },
  required: ['url', 'fixes'],
};

// The XRP Ledger account paid in RLUSD: XRPL_PAY_TO, else Frits's account (it has the RLUSD trust line) when the
// service runs with the CDP facilitator (production). XRPL_PAY_TO=off turns it off; tests and local runs are off.
function xrplPayTo(env) {
  if (env.XRPL_PAY_TO === 'off') return null;
  if (env.XRPL_PAY_TO) return env.XRPL_PAY_TO.trim();
  return env.CDP_API_KEY_ID && env.CDP_API_KEY_SECRET ? 'r9xmBsRr8Ao7jRgjjxreMiAwGiCK2FGwqw' : null;
}

// The Algorand account paid in USDC: ALGORAND_PAY_TO only (no default). The account must have opted in to USDC
// (ASA 31566704), or payments to it fail.
function algorandPayTo(env) {
  const a = (env.ALGORAND_PAY_TO || '').trim();
  return a && a !== 'off' ? a : null;
}

// The X Layer wallet paid in USD₮0: XLAYER_PAY_TO, else the Base payout wallet (a plain wallet works on every EVM
// chain), only when the service runs with the CDP facilitator (production). XLAYER_PAY_TO=off turns it off.
function xlayerPayTo(env) {
  const own = (env.XLAYER_PAY_TO || '').trim();
  if (own === 'off') return null;
  if (own) return own;
  const base = env.DOCTOR_PAYOUT_WALLET || env.AGENT_PAYOUT_WALLET;
  return base && env.CDP_API_KEY_ID && env.CDP_API_KEY_SECRET ? base : null;
}

// The Monad wallet paid in USDC: MONAD_PAY_TO, else the Base payout wallet (a plain wallet works on every EVM chain),
// only when the service runs with the CDP facilitator (production). MONAD_PAY_TO=off turns it off.
function monadPayTo(env) {
  const own = (env.MONAD_PAY_TO || '').trim();
  if (own === 'off') return null;
  if (own) return own;
  const base = env.DOCTOR_PAYOUT_WALLET || env.AGENT_PAYOUT_WALLET;
  return base && env.CDP_API_KEY_ID && env.CDP_API_KEY_SECRET ? base : null;
}

// USDC on Polygon, Arbitrum and Avalanche C-Chain: Circle's USDC is x402's default asset on each, so the price stays
// in dollars. PayAI settles all three (its /supported lists eip155:137, 42161 and 43114, checked 5 Nov 2026); CDP
// comes first in the facilitator list and takes any it lists. In production to the Base payout wallet (a plain
// wallet works on every EVM chain), or <NAME>_PAY_TO (POLYGON_PAY_TO, ARBITRUM_PAY_TO, AVALANCHE_PAY_TO); "off"
// turns one off. When no facilitator lists a network it stays out of the 402, as for any network.
// USDC on NEAR (near:mainnet, Circle's USDC 17208628…a1, 6 decimals), the @x402/near "exact" scheme: the buyer signs a
// NEP-366 delegate for one ft_transfer to NEAR_PAY_TO (default x402fizzl.near, registered on USDC), and the relayer of
// Doctor's own NEAR facilitator (lib/near-facilitator.js, one instance shared with /facilitator: one nonce queue, one
// settle-once guard) submits it and pays the gas. On only when that facilitator is on; NEAR_PAY_TO=off turns it off.
const NEAR = 'near:mainnet';
const DEFAULT_NEAR_PAY_TO = 'x402fizzl.near';
function nearPayTo(env, near) {
  if (!near || (env.NEAR_PAY_TO || '').trim() === 'off') return null;
  return (env.NEAR_PAY_TO || '').trim() || DEFAULT_NEAR_PAY_TO;
}

// Celo mainnet (eip155:42220), settled by Celo's own x402 facilitator (x402.celo.org, api.x402.celo.org): its /verify is
// open, its /settle needs the account's API key (X-API-Key; CELO_X402_API_KEY, which Frits makes by signing a message
// at x402.celo.org; 100 free settles, then gas at cost + 0.3%). Offered only with that key: USDC (x402's default asset
// on Celo, so the price stays in dollars) and, unless CELO_USDT=off, USD₮ (named with its EIP-712 domain: it signs as
// "Tether USD", version "1"; never its 18-decimal fee-currency adapter). Paid to CELO_PAY_TO, else the Base payout
// wallet (a plain wallet works on every EVM chain); CELO_PAY_TO=off turns Celo off. CELO_FACILITATOR_URL replaces
// the facilitator (https only).
const CELO = 'eip155:42220';
const CELO_USDT = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e';
const DEFAULT_CELO_FACILITATOR = 'https://api.x402.celo.org';
function celoPayTo(env) {
  const own = (env.CELO_PAY_TO || '').trim();
  if (own === 'off' || !(env.CELO_X402_API_KEY || '').trim()) return null;
  return own || env.DOCTOR_PAYOUT_WALLET || env.AGENT_PAYOUT_WALLET || null;
}
// USD₮ on Celo at a dollar price p, or at a price function (Fizzl Pay's per-request price): its 6-decimal amount.
function celoUsdtPrice(p) {
  const of = (usd) => ({ amount: usdt0Amount(usd), asset: CELO_USDT, extra: { name: 'Tether USD', version: '1' } });
  // A price it can't express in 6 decimals leaves the option out for that request rather than failing the 402.
  return typeof p === 'function' ? (ctx) => { const usd = p(ctx); try { return usd ? of(usd) : null; } catch { return null; } } : of(p);
}
// The Celo options at price p (extra fields, such as maxTimeoutSeconds, added to each).
function celoAccepts(env, p, more = {}) {
  const payTo = celoPayTo(env);
  if (!payTo) return [];
  return [
    { scheme: 'exact', price: p, network: CELO, payTo, ...more },
    ...(env.CELO_USDT === 'off' ? [] : [{ scheme: 'exact', price: celoUsdtPrice(p), network: CELO, payTo, ...more }]),
  ];
}
// The facilitator for Celo, only for Celo and only when Celo is offered; the key goes to it alone.
function celoFacilitator(env) {
  if (!celoPayTo(env)) return null;
  const url = (env.CELO_FACILITATOR_URL || '').trim() || DEFAULT_CELO_FACILITATOR;
  // https, or a local one (tests, a facilitator on this machine): the key never goes out in plain text.
  if (!/^https:\/\/\S+$/.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/\S*)?$/.test(url)) return null;
  const key = env.CELO_X402_API_KEY.trim();
  return onlyNetworks(new HTTPFacilitatorClient({
    url,
    createAuthHeaders: async () => { const h = { 'X-API-Key': key }; return { verify: h, settle: h, supported: h }; },
  }), (network) => network === CELO);
}

const EXTRA_EVM = { POLYGON: 'eip155:137', ARBITRUM: 'eip155:42161', AVALANCHE: 'eip155:43114' };
const EXTRA_EVM_NAMES = { 'eip155:137': 'Polygon', 'eip155:42161': 'Arbitrum', 'eip155:43114': 'Avalanche' };
function extraEvmPayTo(env, name) {
  const own = (env[`${name}_PAY_TO`] || '').trim();
  if (own === 'off') return null;
  if (own) return own;
  const base = env.DOCTOR_PAYOUT_WALLET || env.AGENT_PAYOUT_WALLET;
  return base && env.CDP_API_KEY_ID && env.CDP_API_KEY_SECRET ? base : null;
}
// The options for those networks at price p (extra fields, such as maxTimeoutSeconds, added to each).
function extraEvmAccepts(env, p, more = {}) {
  return Object.entries(EXTRA_EVM).flatMap(([name, network]) => {
    const payTo = extraEvmPayTo(env, name);
    return payTo ? [{ scheme: 'exact', price: p, network, payTo, ...more }] : [];
  });
}

// The fallback facilitator for Monad (see MONAD above), only for Monad and only when Monad is offered.
function monadFacilitator(env) {
  const url = (env.MONAD_FACILITATOR_URL || '').trim();
  if (url === 'off' || !monadPayTo(env)) return null;
  return onlyNetworks(new HTTPFacilitatorClient({ url: url || DEFAULT_MONAD_FACILITATOR }), (network) => network === MONAD);
}

// "$0.01" → "10000" (USD₮0 has 6 decimals).
function usdt0Amount(price) {
  const m = /^\$?(\d+)(?:\.(\d{1,6}))?$/.exec(String(price).trim());
  if (!m) throw new Error(`unsupported price ${price}`);
  return (BigInt(m[1]) * 1000000n + BigInt((m[2] || '').padEnd(6, '0'))).toString();
}

// The Stellar account paid in USDC: STELLAR_PAY_TO, else Frits's account (it has the USDC trustline), only when a
// Stellar facilitator is configured (STELLAR_FACILITATOR_KEY, or STELLAR_FACILITATOR_URL for one without a key).
// STELLAR_PAY_TO=off turns it off. The account must trust USDC, or payments to it fail.
function stellarPayTo(env) {
  if (env.STELLAR_PAY_TO === 'off') return null;
  if (!env.STELLAR_FACILITATOR_KEY?.trim() && !env.STELLAR_FACILITATOR_URL?.trim()) return null;
  return env.STELLAR_PAY_TO?.trim() || 'GCH2J5UAY24YNKA65MPAATVKWRCZZRZNF3JZKYYS5MIBZPG6U7WJ6CDQ';
}

function stellarFacilitator(env) {
  const key = env.STELLAR_FACILITATOR_KEY?.trim();
  return new HTTPFacilitatorClient({
    url: env.STELLAR_FACILITATOR_URL?.trim() || DEFAULT_STELLAR_FACILITATOR,
    ...(key ? { createAuthHeaders: async () => { const h = { Authorization: `Bearer ${key}` }; return { verify: h, settle: h, supported: h }; } } : {}),
  });
}

// The options for an x402 Forge tool (lib/forge-resale.js), whose price is set per request (usdOf(ctx) gives "$0.001",
// or null): every network of acceptsFor below but Concordium, where the payment comes before the answer, so a failed
// run would be charged. An option whose price can't be had now (XRP without a rate) is left out for that request.
function forgeAccepts(env, usdOf, { near = null } = {}) {
  const base = env.DOCTOR_PAYOUT_WALLET || env.AGENT_PAYOUT_WALLET;
  const solana = env.DOCTOR_PAYOUT_WALLET_SOLANA || env.AGENT_PAYOUT_WALLET_SOLANA;
  const xrpl = xrplPayTo(env);
  const algorand = algorandPayTo(env);
  const stellar = stellarPayTo(env);
  const xlayer = xlayerPayTo(env);
  const monad = monadPayTo(env);
  const nearTo = nearPayTo(env, near);
  const xrp = (ctx) => { const u = usdOf(ctx); return u ? sharedXrpRate().price(u)() : null; };
  const usdt0 = (ctx) => { const u = usdOf(ctx); try { return u ? { amount: usdt0Amount(u), asset: XLAYER_USDT0, extra: { name: 'USD₮0', version: '1' } } : null; } catch { return null; } };
  const xrplExtra = { invoiceId: 'x402-doctor.fizzl.eu', sourceTag: X402_SOURCE_TAG };
  return [
    ...(base ? [{ scheme: 'exact', price: usdOf, network: BASE, payTo: base }] : []),
    ...(solana ? [{ scheme: 'exact', price: usdOf, network: SOLANA, payTo: solana }] : []),
    ...(xrpl ? [{ scheme: 'exact', price: usdOf, network: XRPL, payTo: xrpl, extra: xrplExtra }] : []),
    ...(xrpl && env.XRPL_XRP !== 'off' ? [{ scheme: 'exact', price: xrp, network: XRPL, payTo: xrpl, extra: xrplExtra }] : []),
    ...(algorand ? [{ scheme: 'exact', price: usdOf, network: ALGORAND, payTo: algorand }] : []),
    ...(stellar ? [{ scheme: 'exact', price: usdOf, network: STELLAR, payTo: stellar }] : []),
    ...(xlayer ? [{ scheme: 'exact', price: usdt0, network: XLAYER, payTo: xlayer }] : []),
    ...(monad ? [{ scheme: 'exact', price: usdOf, network: MONAD, payTo: monad }] : []),
    ...extraEvmAccepts(env, usdOf),
    ...celoAccepts(env, usdOf),
    ...(nearTo ? [{ scheme: 'exact', price: usdOf, network: NEAR, payTo: nearTo }] : []),
  ];
}

// What a buyer can pay a Forge tool with, for people: one line per network, with its coins.
function forgePayWith(accepts, env) {
  const names = { [BASE]: 'Base', [SOLANA]: 'Solana', [XRPL]: 'XRP Ledger', [ALGORAND]: 'Algorand', [STELLAR]: 'Stellar', [XLAYER]: 'X Layer', [MONAD]: 'Monad', [CELO]: 'Celo', [NEAR]: 'NEAR', ...EXTRA_EVM_NAMES };
  const coins = { [XRPL]: env.XRPL_XRP === 'off' ? 'RLUSD' : 'RLUSD or XRP', [XLAYER]: 'USD₮0', [CELO]: env.CELO_USDT === 'off' ? 'USDC' : 'USDC or USD₮' };
  return [...new Set(accepts.map((a) => a.network))].filter((n) => names[n]).map((n) => ({ network: n, name: names[n], coins: coins[n] || 'USDC' }));
}

function paymentConfig(env, { near = null } = {}) {
  const price = env.DOCTOR_PRICE || DEFAULT_PRICE;
  const preflightPrice = env.DOCTOR_PREFLIGHT_PRICE || DEFAULT_PREFLIGHT_PRICE;
  const fixPrice = env.DOCTOR_FIX_PRICE || DEFAULT_FIX_PRICE;
  const batchPrice = env.DOCTOR_BATCH_PRICE || DEFAULT_BATCH_PRICE;
  const deepPrice = env.DOCTOR_DEEP_PRICE || DEFAULT_DEEP_PRICE;
  const deliveryPrice = env.DOCTOR_DELIVERY_PRICE || delivery.DEFAULT_DELIVERY_PRICE;
  const clusterPrice = env.DOCTOR_CLUSTER_PRICE || DEFAULT_CLUSTER_PRICE;
  const base = env.DOCTOR_PAYOUT_WALLET || env.AGENT_PAYOUT_WALLET;
  const solana = env.DOCTOR_PAYOUT_WALLET_SOLANA || env.AGENT_PAYOUT_WALLET_SOLANA;
  const xrpl = xrplPayTo(env);
  const algorand = algorandPayTo(env);
  const stellar = stellarPayTo(env);
  const xlayer = xlayerPayTo(env);
  const monad = monadPayTo(env);
  const nearTo = nearPayTo(env, near);
  const acceptsFor = (p) => [
    ...(base ? [{ scheme: 'exact', price: p, network: BASE, payTo: base }] : []),
    ...(solana ? [{ scheme: 'exact', price: p, network: SOLANA, payTo: solana }] : []),
    // RLUSD on the XRP Ledger, the same dollar price; the InvoiceID binds the payment to this service.
    ...(xrpl ? [{ scheme: 'exact', price: p, network: XRPL, payTo: xrpl, extra: { invoiceId: 'x402-doctor.fizzl.eu', sourceTag: X402_SOURCE_TAG } }] : []),
    // And native XRP: the dollar price in drops at the XRP/RLUSD pool's rate on the ledger (lib/xrp-rate.js); without
    // a rate this option is left out (lib/facilitator-start.js). HTTP only: lib/mcp.js skips it. XRPL_XRP=off: none.
    ...(xrpl && env.XRPL_XRP !== 'off' ? [{ scheme: 'exact', price: sharedXrpRate().price(p), network: XRPL, payTo: xrpl, extra: { invoiceId: 'x402-doctor.fizzl.eu', sourceTag: X402_SOURCE_TAG } }] : []),
    ...(algorand ? [{ scheme: 'exact', price: p, network: ALGORAND, payTo: algorand }] : []),
    ...(stellar ? [{ scheme: 'exact', price: p, network: STELLAR, payTo: stellar }] : []),
    ...(xlayer ? [{ scheme: 'exact', price: { amount: usdt0Amount(p), asset: XLAYER_USDT0, extra: { name: 'USD₮0', version: '1' } }, network: XLAYER, payTo: xlayer }] : []),
    // USDC on Monad (MONAD above).
    ...(monad ? [{ scheme: 'exact', price: p, network: MONAD, payTo: monad }] : []),
    // USDC on Polygon, Arbitrum and Avalanche (EXTRA_EVM above).
    ...extraEvmAccepts(env, p),
    // USDC and USD₮ on Celo (CELO above).
    ...celoAccepts(env, p),
    // USDR on Concordium mainnet through our own facilitator, on routes of $0.05 and up (lib/concordium-pay.js).
    ...concordiumAccepts(env, p),
    // USDC on NEAR (NEAR above), last: the relayer pays the gas.
    ...(nearTo ? [{ scheme: 'exact', price: p, network: NEAR, payTo: nearTo }] : []),
  ];
  return {
    price, preflightPrice, fixPrice, batchPrice, deepPrice, deliveryPrice, clusterPrice,
    accepts: acceptsFor(price), preflightAccepts: acceptsFor(preflightPrice), fixAccepts: acceptsFor(fixPrice),
    batchAccepts: acceptsFor(batchPrice), deepAccepts: acceptsFor(deepPrice), deliveryAccepts: acceptsFor(deliveryPrice), clusterAccepts: acceptsFor(clusterPrice), acceptsFor,
  };
}

// Rejects clearly wrong input before the paywall, so nobody signs a payment
// for a request that can only fail. A missing url is let through on purpose:
// indexers such as x402scan probe the bare route and need the 402 challenge
// (with the input schema) to register it. Paying without a url gets a 400,
// and a non-2xx response is never settled.
// The optional parameters every route shares; an error message or null.
function optionError(query) {
  if (query.stack !== undefined && !STACKS[query.stack]) return `stack must be one of ${Object.keys(STACKS).join(', ')}`;
  if (query.max_usd !== undefined && !(Number(query.max_usd) > 0)) return 'max_usd must be a positive number, e.g. 0.05';
  if (query.network !== undefined && !NETWORK_ID_RE.test(String(query.network))) {
    return 'network must be a CAIP-2 id, e.g. eip155:8453 or solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
  }
  if (query.client !== undefined && query.client !== 'gateway') return "client must be gateway (your agent pays with Circle's Gateway client), or left out";
  if (query.pay_to !== undefined && (Array.isArray(query.pay_to) || !PAY_TO_RE.test(String(query.pay_to)))) {
    return 'pay_to must be one payout address, the payTo your agent was asked to pay, e.g. 0x2222222222222222222222222222222222222222';
  }
  if (query.purpose !== undefined) {
    try { cleanPurpose(Array.isArray(query.purpose) ? 1 : String(query.purpose)); } catch (err) { return err.message; }
  }
  return null;
}

// One payout address as a 402 names it: EVM, Solana, Stellar, Algorand, XRPL, Concordium and the like.
const PAY_TO_RE = /^[A-Za-z0-9:._-]{20,128}$/;

// An example request body (?body=<JSON>) for a POST route that checks its input before the 402.
function bodyError(query) {
  if (query.body === undefined || query.body === '') return null;
  if (Array.isArray(query.body)) return 'give one body';
  const { error } = normaliseBody(String(query.body));
  if (error) return error;
  return query.method === 'GET' ? 'body goes with POST' : null;
}

// The validated body (validate() refused anything else before payment), and the method it implies.
function bodyArgs(query) {
  const body = query.body === undefined || query.body === '' ? undefined : String(query.body);
  return body === undefined ? { method: query.method } : { method: 'POST', body };
}

function urlError(url, label = 'url', isLocal) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return `${label} is not a valid URL`;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return `${label} must be http(s)`;
  return isLocal?.(parsed) ? `${label} is a local/internal address; only public endpoints can be checked` : null;
}

// No url, or only whitespace (probers fill empty examples): the paid handlers answer 400, so nothing is settled.
const noUrl = (url) => url === undefined || (typeof url === 'string' && url.trim() === '');

// isLocal (lib/safe-fetch.js): an address that is never fetched is a 400 before the 402.
const validateWith = (isLocal) => function validate(req, res, next) {
  const { url, method } = req.query;
  if (method !== undefined && !['GET', 'POST'].includes(method)) {
    return res.status(400).json({ error: 'method must be GET or POST' });
  }
  if (noUrl(url)) return next(); // bare route or blank ?url=
  const error = optionError(req.query) || bodyError(req.query) || (Array.isArray(url) ? 'give one url (the batch route takes several)' : urlError(url, 'url', isLocal));
  if (error) return res.status(400).json({ error });
  next();
};

// Agents sometimes send the whole list as one value: a JSON array ('["https://a…","https://b…"]', as in the MCP
// example) or urls separated by commas. Read those as several urls; a single url with a comma in it stays one.
function expandUrls(values) {
  return values.flatMap((value) => {
    const s = String(value).trim();
    if (s.startsWith('[')) {
      try {
        const list = JSON.parse(s);
        if (Array.isArray(list) && list.every((u) => typeof u === 'string')) return list.map((u) => u.trim());
      } catch { /* not JSON: checked as a url below */ }
    }
    const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
    return parts.length > 1 && parts.every((p) => /^https?:\/\//i.test(p)) ? parts : [s];
  });
}

// The batch takes the url parameter once per endpoint (?url=a&url=b), at most
// BATCH_MAX. Like validate(): no url passes (indexers probe the bare route),
// anything else wrong is a 400 before payment.
const validateBatchWith = (isLocal) => function validateBatch(req, res, next) {
  const { url, method } = req.query;
  if (method !== undefined && !['GET', 'POST'].includes(method)) {
    return res.status(400).json({ error: 'method must be GET or POST' });
  }
  // Blank values (?url= from probers that fill in empty example parameters)
  // count as no url, so they get the 402 challenge like the bare route.
  const urls = url === undefined ? [] : [...new Set(expandUrls([].concat(url)).filter(Boolean))];
  if (urls.length === 0) return next();
  if (urls.length > BATCH_MAX) return res.status(400).json({ error: `at most ${BATCH_MAX} urls per batch` });
  if (req.query.body !== undefined && req.query.body !== '') return res.status(400).json({ error: 'body goes with one endpoint: use /api/v1/preflight for each POST route that needs one' });
  const error = optionError(req.query) || urls.map((u) => urlError(u, `url ${u.slice(0, 200)}`, isLocal)).find(Boolean);
  if (error) return res.status(400).json({ error });
  req.batchUrls = urls;
  next();
};

// @x402/express puts the v2 challenge only in the PAYMENT-REQUIRED header;
// some clients read accepts[] from the body, so mirror it there.
function mirrorChallengeIntoBody(req, res, next) {
  const json = res.json.bind(res);
  const v1 = v1PaymentOf(req); // an x402 v1 payment: the 402 says why it isn't accepted (lib/x402-v1.js)
  res.json = (body) => {
    if (res.statusCode === 402 && v1) body = { ...(body || {}), ...v1Hint(v1) };
    if (res.statusCode === 402 && !(body && Array.isArray(body.accepts))) {
      const header = res.getHeader('PAYMENT-REQUIRED');
      if (header) {
        try {
          const challenge = JSON.parse(Buffer.from(String(header), 'base64').toString('utf8'));
          if (Array.isArray(challenge.accepts)) {
            // the whole challenge: x402 v2 carries resource next to accepts
            body = { ...(body || {}), ...challenge, ...(v1 ? v1Hint(v1) : {}) };
          }
        } catch {
          // leave the body as is
        }
      }
    }
    return json(body);
  };
  next();
}

// A facilitator client that only offers the networks `keep` accepts, so an
// earlier client in the list can claim those networks and leave the rest to
// the ones after it.
function onlyNetworks(client, keep) {
  return {
    verify: (...args) => client.verify(...args),
    settle: (...args) => client.settle(...args),
    async getSupported() {
      const supported = await client.getSupported();
      return { ...supported, kinds: supported.kinds.filter((k) => keep(k.network)) };
    },
  };
}

// Doctor's own Solana settles (DOCTOR_SOLANA_FACILITATOR=self) each cost the fee payer the transaction's network fee:
// 5,000 lamports a signature plus the priority fee the payer's transaction asks for (compute-unit limit x price).
// Two limits keep that small:
// - per payment: a transaction whose fee would be above `maxFeeLamports` (DOCTOR_SOLANA_SELF_MAX_FEE_LAMPORTS,
//   default 20,000 = 0.00002 SOL) is refused at verify, so a payer can't make Doctor pay a large priority fee;
// - per UTC day: at most `max` settles that sent a transaction (DOCTOR_SOLANA_SELF_DAILY_MAX, default 300), so at
//   most about 0.006 SOL a day. One that was sent and then failed on chain counts too. The count is kept in memory, so a restart starts it again.
// Past either limit, verify refuses Solana (the buyer can still pay on another network). Each settle is logged with
// the day's count. Outside sellers' settles keep their own limits (lib/facilitator-service.js).
const SOLANA_SELF_DAILY_MAX = 300;
const SOLANA_SELF_MAX_FEE_LAMPORTS = 20000;
const SOLANA_PENDING_MS = 5 * 60_000; // as long as @x402/core's InMemoryPendingSettlementStore
const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
const SIGNATURE_FEE_LAMPORTS = 5000;
// The most a Solana transaction (base64 wire format) can cost its fee payer: its signatures plus its priority fee.
// A version 1 message names its priority fee itself, as an amount; in older ones it is the compute-unit limit times the price.
// Without a compute-unit limit instruction this counts 200,000 units for every instruction (1.4 million at most): an
// upper bound, as the runtime gives built-in programs less.
function solanaFeeLamports(transactionBase64) {
  const { getTransactionDecoder, getCompiledTransactionMessageDecoder, decompileTransactionMessage, getBase64Encoder } = require('@solana/kit');
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(transactionBase64));
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const signatures = BigInt(SIGNATURE_FEE_LAMPORTS * msg.header.numSignerAccounts);
  if (msg.version === 1) return signatures + (decompileTransactionMessage(msg).config?.priorityFeeLamports ?? 0n);
  if (msg.version !== 'legacy' && msg.version !== 0) throw new Error(`unsupported transaction version ${msg.version}`);
  let limit = null;
  let microLamports = 0n;
  for (const ix of msg.instructions) {
    if (String(msg.staticAccounts[ix.programAddressIndex]) !== COMPUTE_BUDGET_PROGRAM) continue;
    const data = ix.data ?? new Uint8Array();
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (data[0] === 2 && data.length >= 5) limit = view.getUint32(1, true);
    if (data[0] === 3 && data.length >= 9) microLamports = view.getBigUint64(1, true);
  }
  const units = BigInt(limit ?? Math.min(1_400_000, 200_000 * msg.instructions.length));
  const priority = (units * microLamports + 999_999n) / 1_000_000n;
  return signatures + priority;
}

// A setting that must be a whole number from 0: unset, blank or anything else gives the default.
function wholeNumber(value, fallback) {
  const text = String(value ?? '').trim();
  return /^\d+$/.test(text) ? Number(text) : fallback;
}

function cappedSolanaSelf(client, { max = SOLANA_SELF_DAILY_MAX, maxFeeLamports = SOLANA_SELF_MAX_FEE_LAMPORTS, now = () => Date.now(), log = console } = {}) {
  let day = '';
  let used = 0;
  const roll = () => {
    const d = new Date(now()).toISOString().slice(0, 10);
    if (d !== day) { day = d; used = 0; }
  };
  const full = () => used >= max;
  // Sent, but not confirmed in time (settlement_pending). By the time the buyer asks again it has usually landed, and a chain
  // that has it refuses to simulate it once more, so checking it again would say no to a buyer who paid. It was checked before it
  // was sent: the same transaction on the same terms goes straight to settle, where the library only looks up how that one ended
  // and sends nothing. Without that memory of the library settle checks it again itself. The time counts from the first settle, however
  // often the buyer asks: after it a check says so when the transaction can't land any more, and the buyer hears that.
  const pending = new Map(); // transaction and terms -> { payer, until }
  const nameOf = (payload, r) => JSON.stringify([payload?.payload?.transaction, r?.scheme, r?.network, r?.asset, r?.amount, r?.payTo]);
  const pendingOf = (name) => {
    for (const [key, { until }] of pending) if (until <= now()) pending.delete(key);
    return pending.get(name);
  };
  return {
    getSupported: () => client.getSupported(),
    async verify(payload, requirements) {
      roll();
      const sent = pendingOf(nameOf(payload, requirements));
      if (sent) return { isValid: true, payer: sent.payer };
      if (full()) return { isValid: false, invalidReason: 'doctor_solana_daily_max', invalidMessage: `Doctor settles at most ${max} Solana payments a UTC day; pay on another network or try again tomorrow.` };
      let fee;
      try { fee = solanaFeeLamports(payload?.payload?.transaction); } catch { return { isValid: false, invalidReason: 'doctor_solana_unreadable_transaction', invalidMessage: 'The Solana transaction could not be read.' }; }
      if (fee > BigInt(maxFeeLamports)) return { isValid: false, invalidReason: 'doctor_solana_fee_too_high', invalidMessage: `This transaction would cost Doctor's fee payer ${fee} lamports; at most ${maxFeeLamports} (lower the compute-unit price or limit).` };
      return client.verify(payload, requirements);
    },
    async settle(payload, requirements) {
      roll();
      const name = nameOf(payload, requirements), sent = pendingOf(name);
      if (full() && !sent) return { success: false, errorReason: 'doctor_solana_daily_max', transaction: '', network: requirements?.network };
      // A slot is taken before the await (so concurrent settles can't pass the maximum) and given back when nothing
      // was sent (e.g. a duplicate of a settle already made): only a transaction sent costs a fee.
      if (!sent) used++;
      let result;
      try { result = await client.settle(payload, requirements); } catch (err) { log.log(`[paid-api] own Solana settle threw (${err.message}): ${used}/${max} on ${day}`); throw err; }
      if (!result?.transaction && !sent) used = Math.max(0, used - 1);
      // Looking up a payment from a smart wallet, the library doesn't say who paid. A sale needs that (lib/pass-sale.js).
      if (sent && !result?.payer) result = { ...result, payer: sent.payer };
      if (result?.errorReason === 'settlement_pending' && result.transaction) pending.set(name, sent ?? { payer: result.payer, until: now() + SOLANA_PENDING_MS });
      else pending.delete(name);
      log.log(`[paid-api] own Solana settle ${result?.success ? 'ok' : `failed (${result?.errorReason || 'unknown'})`}: ${used}/${max} on ${day}`);
      return result;
    },
    stats: () => { roll(); return { day, settles: used, max }; },
  };
}

function createPaidApi({ safeFetch, vaultAfuel = null, env = process.env, bazaarIndex = createBazaarIndex(), cdpValidate = null, trustIndex = createTrustIndex(), feedback = null, outcomes = null, checkPaymentProof = null, describe = createDescribe({ apiKey: env.TYPESAFE_API_KEY }), lure = createLure({ apiKey: env.TYPESAFE_API_KEY }), purposeCheck = createPurposeCheck({ apiKey: env.TYPESAFE_API_KEY }), poison = createPoisonCheck({ apiKey: env.TYPESAFE_API_KEY }), sanctions = createSanctions({ env }), priceCheck = createPriceCheck({ apiKey: env.TYPESAFE_API_KEY, trustIndex }), creditStore, answerStore, rail = createRail(), spotResults = null, deliveryElsewhere = null, onchainPayments = null, deliveryStore, deliveryResults = createDeliveryResults(), deliveryDispatcher = createDispatcher({ token: env.DELIVERY_DISPATCH_TOKEN?.trim() || null }), payOnceStore, payOnceResults = createDeliveryResults({ url: PAY_ONCE_RESULTS }), payOnceDispatcher = createDispatcher({ token: env.DELIVERY_DISPATCH_TOKEN?.trim() || null, workflow: 'pay-once.yml', waits: 'paid payment checks wait for its schedule' }), trust = null, pass = null, vaultStore, passSale: passSaleOverride = null, refunds = null, facilitators: facilitatorStatus = null, near = null, solana = null, payerCluster = null } = {}) {
  const router = express.Router();
  const payOnceOpen = ordersOpen(env);
  // Express and the paywall also answer /api/v1/diagnose/ and /API/v1/diagnose. What signs, seals, counts and caches
  // compares paths exactly, so a paid route gets its one spelling first (req.originalUrl stays as sent).
  const paidPaths = new Set([ROUTE, PREFLIGHT_ROUTE, FIX_ROUTE, BATCH_ROUTE, DEEP_ROUTE, DELIVERY_ROUTE, ...(payOnceOpen ? [PAY_ONCE_ROUTE] : []), CLUSTER_ROUTE]);
  const oneSpelling = new Set([...paidPaths, ...Object.keys(credits.PACKS).map((s) => `${credits.PACK_ROUTE}/${s}`), ...Object.keys(PASS_SALE).map((t) => `${PASS_ROUTE}/${t}`)]);
  router.use((req, _res, next) => {
    const path = canonicalPath(req.path);
    if (path !== req.path && oneSpelling.has(path)) req.url = path + req.url.slice(req.path.length);
    next();
  });
  const { price, preflightPrice, fixPrice, batchPrice, deepPrice, deliveryPrice, clusterPrice, accepts, preflightAccepts, fixAccepts, batchAccepts, deepAccepts, deliveryAccepts, clusterAccepts, acceptsFor } = paymentConfig(env, { near });
  // Signed verdicts (receipt.js); unsigned when RECEIPT_SIGNER_SECRET is not set.
  const signer = createSigner(env);
  router.signer = signer;
  router.sanctions = sanctions;
  router.paymentVerdicts = () => null; // with paid routes: lib/verdict-evidence.js
  // The payer cluster check reads Base through BASE_RPC_URL (an archive node: it reads past balances).
  const cluster = payerCluster || createPayerCluster({ rpcUrl: env.BASE_RPC_URL || process.env.BASE_RPC_URL, rpcUrls: env.PAYER_CLUSTER_RPC_URLS || process.env.PAYER_CLUSTER_RPC_URLS, minGapMs: RPC_MIN_GAP_MS, timeoutMs: RPC_TIMEOUT_MS, sharedNodes: true, sanctions });

  if (accepts.length === 0) {
    const off = (_req, res) => res.status(503).json({ error: 'paid API not configured (set AGENT_PAYOUT_WALLET and/or AGENT_PAYOUT_WALLET_SOLANA)' });
    router.get(ROUTE, off);
    router.get(PREFLIGHT_ROUTE, off);
    router.get(FIX_ROUTE, off);
    router.get(BATCH_ROUTE, off);
    router.get(DEEP_ROUTE, off);
    router.get(DELIVERY_ROUTE, off);
    if (payOnceOpen) router.get(PAY_ONCE_ROUTE, off);
    router.get(CLUSTER_ROUTE, off);
    router.paymentInfo = null;
    return router;
  }

  // Prepaid credits (credits.js): only with CREDITS_REDIS_URL (or a store passed in by tests).
  const creditsStore = creditStore !== undefined ? creditStore : (env.CREDITS_REDIS_URL ? credits.redisStore(env.CREDITS_REDIS_URL) : null);
  router.creditsStore = creditsStore; // also used by the Solana facilitator (lib/facilitator-service.js)
  const creditCosts = credits.creditCosts({ [`GET ${ROUTE}`]: price, [`GET ${PREFLIGHT_ROUTE}`]: preflightPrice, [`GET ${FIX_ROUTE}`]: fixPrice, [`GET ${BATCH_ROUTE}`]: batchPrice, [`GET ${DEEP_ROUTE}`]: deepPrice });
  // Fizzl Pass vault (fizzl-vault.js): credit back after a paid call by a pass wallet, and calls paid from the vault.
  const vaultBacking = vaultStore !== undefined ? vaultStore : (env.CREDITS_REDIS_URL ? redisVault(env.CREDITS_REDIS_URL) : null);
  const vault = createVault({ store: vaultBacking, pass, statusUrl: env.PASS_STATUS_URL || undefined });
  // Fizzl Pass extras (lib/pass-perks.js): Silver 1 and Gold 3 free delivery checks a month, counted in the vault's
  // Redis (in memory with a test vault store).
  const perks = createPassPerks({ pass, store: !vaultBacking ? null : 'client' in vaultBacking ? redisPerks(() => vaultBacking.client) : memoryPerks() });
  const vaultPrice = (req) => { const c = creditCosts[`${req.method} ${req.path}`]; return c ? c * credits.CREDIT_USD : null; };
  // Fizzl Pass sold over x402 (pass-sale.js): only with PASS_SALE_KEY, the same on the Agent Wallet.
  const passSale = passSaleOverride || createPassSale({ key: env.PASS_SALE_KEY?.trim() || null, walletUrl: env.WALLET_URL || undefined });
  // With credits on: the bulk hint on each paid route's description, plus the routes that sell the packs.
  const withPacks = (routes) => ({
    ...(creditsStore
      ? { ...Object.fromEntries(Object.entries(routes).map(([k, r]) => [k, { ...r, description: credits.withCreditsHint(r.description) }])), ...credits.packRoutes(acceptsFor) }
      : routes),
    ...(passSale.enabled ? passSaleRoutes(acceptsFor) : {}),
  });

  const useCdp = Boolean(env.CDP_API_KEY_ID && env.CDP_API_KEY_SECRET);
  // DOCTOR_SOLANA_FACILITATOR=self: Solana through Doctor's own facilitator (server.js passes it as `solana`). Without
  // SOLANA_FACILITATOR_KEY there is none, and Solana stays with PayAI/CDP as before.
  const wantsSelf = env.DOCTOR_SOLANA_FACILITATOR === 'self';
  if (wantsSelf && !solana) console.warn('[paid-api] DOCTOR_SOLANA_FACILITATOR=self without a Solana facilitator (SOLANA_FACILITATOR_KEY): Solana stays with PayAI/CDP');
  const solanaSelf = wantsSelf && solana ? cappedSolanaSelf(solana, { max: wholeNumber(env.DOCTOR_SOLANA_SELF_DAILY_MAX, SOLANA_SELF_DAILY_MAX), maxFeeLamports: wholeNumber(env.DOCTOR_SOLANA_SELF_MAX_FEE_LAMPORTS, SOLANA_SELF_MAX_FEE_LAMPORTS) }) : null;
  const solanaViaPayai = !solanaSelf && useCdp && env.DOCTOR_SOLANA_FACILITATOR !== 'cdp';
  const payai = new HTTPFacilitatorClient({ url: env.FACILITATOR_URL || DEFAULT_FACILITATOR });
  const cdp = useCdp ? new HTTPFacilitatorClient(createFacilitatorConfig(env.CDP_API_KEY_ID, env.CDP_API_KEY_SECRET)) : null;
  // The first facilitator that supports a network handles it: Doctor's own for Solana (with =self), else PayAI for
  // Solana, then CDP (Base, and Solana when PayAI is down), then PayAI. If the own facilitator doesn't answer at
  // start, the next one that supports Solana takes it.
  const facilitators = [
    ...(solanaSelf ? [onlyNetworks(solanaSelf, (network) => network.startsWith('solana:'))] : []),
    ...(solanaViaPayai ? [onlyNetworks(payai, (network) => network.startsWith('solana:'))] : []),
    ...(cdp ? [cdp] : []),
    // Algorand through GoPlausible (it pays the Algorand fee), before PayAI so PayAI never claims it.
    ...(algorandPayTo(env) ? [onlyNetworks(new HTTPFacilitatorClient({ url: env.ALGORAND_FACILITATOR_URL || DEFAULT_ALGORAND_FACILITATOR }), (network) => network.startsWith('algorand:'))] : []),
    // Stellar through OpenZeppelin's facilitator, before PayAI for the same reason.
    ...(stellarPayTo(env) ? [onlyNetworks(stellarFacilitator(env), (network) => network.startsWith('stellar:'))] : []),
    // Concordium mainnet through our own facilitator (lib/concordium-pay.js), before PayAI.
    ...(concordiumFacilitatorClient(env) ? [onlyNetworks(concordiumFacilitatorClient(env), (network) => network === CONCORDIUM_MAINNET)] : []),
    // Celo through Celo's own facilitator (CELO above), with our API key; nobody else is asked for Celo.
    ...(celoFacilitator(env) ? [celoFacilitator(env)] : []),
    // Monad through the facilitator in Monad's guide, only when CDP doesn't list it (CDP comes first).
    ...(monadFacilitator(env) ? [monadFacilitator(env)] : []),
    // PayAI also settles X Layer (USD₮0), which CDP doesn't list.
    payai,
    // USDC on NEAR through Doctor's own NEAR facilitator (NEAR above); nobody else is asked for near:mainnet.
    ...(nearPayTo(env, near) ? [onlyNetworks(near, (network) => network === NEAR)] : []),
    // The XRP Ledger in this process (lib/xrpl-facilitator.js); PayAI and CDP don't do XRPL.
    ...(xrplPayTo(env) ? [createXrplFacilitator({ wsUrl: env.XRPL_WS_URL || 'wss://xrplcluster.com' })] : []),
  ];
  // MPP (mpp-pay.js): the same Base USDC payment for agents that speak MPP, through the
  // facilitator that handles Base. Only with its own MPP_SECRET (signs the challenge ids).
  // MPP_TEMPO_RECIPIENT adds the tempo method: USDC.e on Tempo to that address, checked
  // on a Tempo RPC (MPP_TEMPO_CHAIN 42431 = the Moderato testnet, MPP_TEMPO_RPC overrides).
  const baseWallet = env.DOCTOR_PAYOUT_WALLET || env.AGENT_PAYOUT_WALLET;
  const tempo = env.MPP_TEMPO_RECIPIENT
    ? { recipient: env.MPP_TEMPO_RECIPIENT, chainId: Number(env.MPP_TEMPO_CHAIN || 4217), rpc: env.MPP_TEMPO_RPC || undefined }
    : null;
  // Paid answers, kept (encrypted) in the shared Redis, so a restart loses neither them nor what a payment (lib/payment-lock.js)
  // or a payment id was used for.
  const answers = answerStore !== undefined ? answerStore : (env.CREDITS_REDIS_URL ? redisAnswerStore(env.CREDITS_REDIS_URL) : null);
  const paymentLock = createPaymentLock({ store: answers });
  const mpp = baseWallet && env.MPP_SECRET ? createMppPay({
    secret: env.MPP_SECRET,
    realm: new URL(env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu').host,
    recipient: baseWallet,
    routes: { [`GET ${ROUTE}`]: price, [`GET ${PREFLIGHT_ROUTE}`]: preflightPrice, [`GET ${FIX_ROUTE}`]: fixPrice, [`GET ${BATCH_ROUTE}`]: batchPrice, [`GET ${DEEP_ROUTE}`]: deepPrice },
    facilitator: cdp || payai,
    noteSent: (payment, requirements) => paymentRetry.noteSent(payment, requirements),
    refusalOf: (payment, how) => paymentRetry.refusalOf(payment, how),
    lock: paymentLock,
    tempo,
  }) : null;
  // Supported kinds fetched without x402's start-up exit (facilitator-start.js).
  const facilitatorStart = createFacilitatorStart(facilitators, { retryMs: Number(env.FACILITATOR_RETRY_MS) || undefined });
  const resourceServer = new x402ResourceServer(facilitatorStart.clients)
    .register(BASE, new ExactEvmScheme())
    .register(SOLANA, new ExactSvmScheme())
    .register(XRPL, new ExactXrplScheme())
    .register(ALGORAND, new ExactAvmScheme())
    .register(STELLAR, new ExactStellarScheme())
    .register(XLAYER, new ExactEvmScheme())
    .register(MONAD, new ExactEvmScheme())
    .register(CELO, new ExactEvmScheme())
    .register(CONCORDIUM_MAINNET, new ExactConcordiumScheme());
  for (const network of Object.values(EXTRA_EVM)) resourceServer.register(network, new ExactEvmScheme());
  // @x402/near loads only when NEAR is offered (memory).
  if (nearPayTo(env, near)) resourceServer.register(NEAR, new (require('@x402/near/exact/server').ExactNearScheme)());
  facilitatorStart.attach(resourceServer, [...new Set(accepts.map((a) => a.network))]);
  // Standard x402 receipts (lib/offer-receipt.js) in the PAYMENT-RESPONSE, signed by the receipt signer.
  const receipts = offerReceipt.enabled(env, signer);
  if (receipts) resourceServer.registerExtension(offerReceipt.createReceiptExtension(signer, { publicUrl: env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu' }));
  // x402 Forge's tools, sold here (lib/forge-resale.js): on only with the receipt signer, which signs the request to Forge.
  let forgePay = [];
  const forge = createForgeResale({ safeFetch, signer, env, headerSchema, payWith: () => forgePay });
  router.forge = forge;
  // The Bazaar part of a tool's 402: that tool's schemas and description (nothing changes on the other routes).
  if (forge.enabled) resourceServer.registerExtension(forge.bazaar);
  const forgeToolAccepts = forgeAccepts(env, forge.price, { near });
  forgePay = forgePayWith(forgeToolAccepts, env);
  // $AFUEL (afuel.js): with AFUEL_PAYMENTS=on, every USDC-on-Solana option of the HTTP paywall also gets an AFUEL
  // option, discounted. The MCP tools keep their fixed accepts[].
  const afuel = createAfuel({ env });
  afuel.attach(resourceServer);
  if (afuel.enabled) afuel.ensurePrice().catch(() => {});
  router.afuel = afuel;
  // The usage log values AFUEL payments at the live AFUEL price, not as if AFUEL base units were USDC.
  setTokenPrice(afuel.mint, 'AFUEL', () => afuel.usdPrice());
  // CCD (concordium-ccd.js): with CONCORDIUM_CCD=on, every Concordium token option of the HTTP paywall also gets a CCD
  // option, at the chain's own CCD/euro rate. The MCP tools keep their fixed accepts[].
  const ccd = createCcd({ env });
  ccd.attach(resourceServer);
  if (ccd.enabled) ccd.ensureRate().catch(() => {});
  router.ccd = ccd;
  setTokenPrice('CCD', 'CCD', () => ccd.usdPerCcd());
  // $AFUEL holders (afuel-holders.js): a wallet that signs and holds Bronze or more gets a few paid calls a day free.
  const holders = createHolders({ env, vaults: vaultAfuel });
  router.holders = holders;

  // Browsers get a wallet-connect page instead of the bare 402. It offers the
  // first accepts[] option, Base, where MetaMask and Coinbase Wallet work.
  // Nothing from the request can end the page's config script (lib/paywall-safe.js).
  const paywall = scriptSafePaywall(createPaywall()
    .withNetwork(evmPaywall)
    .withNetwork(svmPaywall)
    .withConfig({ appName: 'x402 Doctor', testnet: false })
    .build());

  const example = 'https://ichimoku-signal.fizzl.eu/signal/BTC-USDT';
  const discovery = declareDiscoveryExtension({
    method: 'GET',
    input: { url: example, method: 'GET' },
    inputSchema: {
      properties: {
        url: { type: 'string', description: 'The x402 endpoint to diagnose (public http(s) URL).' },
        method: { type: 'string', enum: ['GET', 'POST'], description: 'HTTP method of the endpoint. Default: try GET, then POST.' },
        body: { type: 'string', description: HEADER_BODY_DESCRIPTION },
      },
      required: ['url'],
    },
    output: {
      schema: headerSchema(REPORT_SCHEMA),
      // A broken endpoint, a check for each part the description names, with fix hints: with only one passing check,
      // TypeSafe Jev judged the output not to fit "every check with a fix hint" (0.9 on 23 Oct 2026), an info line
      // in every paid preflight of this endpoint. Jev reads the first 800 characters, so the example stays short.
      example: {
        url: 'https://x402-doctor.fizzl.eu/demo/broken',
        method: 'GET',
        overall: 'fail',
        checks: [
          { id: 'returns-402', status: 'pass', message: 'Returns 402 for GET.' },
          { id: 'accepts[0]-amount', status: 'warn', message: 'amount "0.01" is not in atomic units.', hint: 'Use "10000" for $0.01 USDC.' },
          { id: 'accepts[1]-extra', status: 'fail', message: 'No extra.feePayer: Solana cannot pay.', hint: "Add the facilitator's feePayer." },
          { id: 'solana-payout-account', status: 'pass', message: 'payTo has a USDC account.' },
          { id: 'wallets', status: 'info', message: 'MetaMask ✓ Base, Phantom ✗ Solana' },
          { id: 'bazaar', status: 'warn', message: 'No Bazaar extension.', hint: 'Add declareDiscoveryExtension().' },
          { id: 'paywall', status: 'info', message: 'No browser paywall.', hint: 'Optional: @x402/paywall.' },
        ],
      },
    },
  });

  const preflightExample = 'https://ichimoku-signal.fizzl.eu/signal/BTC-USDT';
  const preflightDiscovery = declareDiscoveryExtension({
    method: 'GET',
    input: { url: preflightExample, max_usd: '0.05' },
    inputSchema: {
      properties: {
        url: { type: 'string', description: 'The x402 endpoint you are about to pay.' },
        method: { type: 'string', enum: ['GET', 'POST'], description: 'HTTP method you will call it with. Default: try GET, then POST.' },
        body: { type: 'string', description: HEADER_BODY_DESCRIPTION },
        max_usd: { type: 'string', description: 'Your budget per call in USD; above it the verdict is no_go.' },
        network: { type: 'string', description: 'CAIP-2 network you want to pay on, e.g. eip155:8453 or solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp.' },
        client: { type: 'string', enum: ['gateway'], description: "gateway: your agent pays with Circle's Gateway client from a Gateway balance (Gateway options first; Gateway-only is then no caution)." },
        pay_to: { type: 'string', description: 'The payTo your agent was asked to pay, from its 402. Screened too (OFAC SDN); caution payto_not_shown when the seller showed x402 Doctor another one.' },
        purpose: { type: 'string', description: `What the agent may spend on: its mandate purpose or task (at most ${MAX_PURPOSE} characters). TypeSafe Jev judges the fit; outside or unsure is a caution.` },
      },
      required: ['url'],
    },
    output: {
      schema: headerSchema(PREFLIGHT_SCHEMA),
      example: {
        url: preflightExample,
        method: 'GET',
        verdict: 'go',
        safe_to_pay: true,
        next_step: 'pay',
        summary: 'OK to pay: $0.02 on Base.',
        recommended_option: 0,
        options: [{ index: 0, network: BASE, network_name: 'Base', asset_symbol: 'USDC', amount: '20000', usd: 0.02, pay_to: '0x6B0F4651eD42893ab58139938175E4a69f175F25', payable: true, problems: [] }],
        signals: { https: true, advertised_price_usd: 0.02, listed_in_cdp_bazaar: false },
        reasons: [],
        checked_at: '2026-09-23T17:00:00.000Z',
        cached: false,
      },
    },
  });
  const fixExample = 'https://x402-doctor.fizzl.eu/demo/broken';
  const fixDiscovery = declareDiscoveryExtension({
    method: 'GET',
    input: { url: fixExample },
    inputSchema: {
      properties: {
        url: { type: 'string', description: 'Your x402 endpoint (public http(s) URL).' },
        method: { type: 'string', enum: ['GET', 'POST'], description: 'HTTP method of the endpoint. Default: try GET, then POST.' },
        body: { type: 'string', description: HEADER_BODY_DESCRIPTION },
        stack: { type: 'string', enum: Object.keys(STACKS), description: 'Your stack, if detection from response headers is wrong. Default: detected.' },
      },
      required: ['url'],
    },
    output: {
      schema: headerSchema(FIX_SCHEMA),
      example: {
        url: fixExample,
        overall: 'fail',
        stack: { id: 'express', name: 'Express (@x402/express)', detected_from: 'x-powered-by: Express' },
        summary: '1 fix (0 blocking), for Express (@x402/express).',
        fixes: [{ recipe: 'amount', severity: 'warn', checks: ['accepts[0]-amount'], title: 'Amount "0.01" → "10000" ($0.01)', why: 'x402 amounts are integer strings in the smallest unit.', steps: ['Let the SDK convert it: price "$0.01" instead of an amount.'], code: [{ language: 'javascript', stack: 'node', label: 'Route config', snippet: 'accepts: [{ scheme: "exact", price: "$0.01", network: "eip155:8453", payTo: process.env.PAY_TO }]' }], verify: 'Run x402 Doctor again.' }],
        improvements: [],
        unfixed: [],
      },
    },
  });
  const batchExample = ['https://ichimoku-signal.fizzl.eu/signal/BTC-USDT', 'https://x402-doctor.fizzl.eu/demo/broken'];
  const batchDiscovery = declareDiscoveryExtension({
    method: 'GET',
    input: { url: batchExample, max_usd: '0.05' },
    inputSchema: {
      properties: {
        url: { type: 'array', items: { type: 'string' }, maxItems: BATCH_MAX, description: `The x402 endpoints to check, one url parameter each (?url=a&url=b), at most ${BATCH_MAX}.` },
        method: { type: 'string', enum: ['GET', 'POST'], description: 'HTTP method you will call them with. Default: try GET, then POST.' },
        max_usd: { type: 'string', description: 'Your budget per call in USD; above it the verdict is no_go.' },
        network: { type: 'string', description: 'CAIP-2 network you want to pay on.' },
        client: { type: 'string', enum: ['gateway'], description: "Set to gateway when your agent pays with Circle's Gateway client from a Gateway balance." },
      },
      required: ['url'],
    },
    output: {
      schema: headerSchema(BATCH_SCHEMA),
      example: {
        // One go and one caution with its reason: with two bare go's, TypeSafe Jev judged the output not to fit "the
        // recommended payment option and why" (0.6 on 23 Oct 2026). The second is the demo endpoint broken on purpose.
        count: 2,
        counts: { go: 1, caution: 1, no_go: 0, unknown: 0 },
        results: [
          { url: batchExample[0], verdict: 'go', safe_to_pay: true, next_step: 'pay', summary: 'OK to pay: $0.02 on Base.', recommended_option: 0, options: [{ index: 0, network: 'eip155:8453', usd: 0.02, payable: true, problems: [] }], reasons: [] },
          { url: batchExample[1], verdict: 'caution', safe_to_pay: true, next_step: 'ask_user', summary: 'Ask your user first: payable ($0.01 on Base), but amount "0.01" looks like dollars, not atomic units. Pay only if they accept this.', recommended_option: 0, options: [], reasons: [{ level: 'caution', code: 'suspicious_amount', message: 'amount "0.01" looks like dollars, not atomic units.' }] },
        ],
        checked_at: '2026-09-29T12:00:00.000Z',
      },
    },
  });
  const deepExample = 'https://ichimoku-signal.fizzl.eu/setups';
  const deepDiscovery = declareDiscoveryExtension({
    method: 'GET',
    input: { url: deepExample, max_usd: '0.5' },
    inputSchema: {
      properties: {
        url: { type: 'string', description: 'The x402 endpoint you are about to pay (worth it for expensive calls).' },
        method: { type: 'string', enum: ['GET', 'POST'], description: 'HTTP method you will call it with. Default: try GET, then POST.' },
        body: { type: 'string', description: HEADER_BODY_DESCRIPTION },
        max_usd: { type: 'string', description: 'Your budget per call in USD; above it the verdict is no_go.' },
        network: { type: 'string', description: 'CAIP-2 network you want to pay on.' },
        client: { type: 'string', enum: ['gateway'], description: "Set to gateway when your agent pays with Circle's Gateway client from a Gateway balance." },
      },
      required: ['url'],
    },
    output: {
      schema: headerSchema(DEEP_SCHEMA),
      example: {
        url: deepExample,
        verdict: 'go',
        safe_to_pay: true,
        next_step: 'pay',
        summary: 'OK to pay: $0.5 on Base.',
        recommended_option: 0,
        options: [],
        reasons: [],
        diagnosis: { overall: 'pass', problems: [], checks: [] },
        history: [{ date: '2026-09-28', status: 'go' }],
        seller: { origin: 'https://ichimoku-signal.fizzl.eu', resources: 6, payable_now: 6, avg_payable_ratio: 1, unreliable: 0 },
        domain: { checks: [] },
      },
    },
  });
  const runPreflight = createPreflight({ safeFetch, bazaarIndex, trustIndex, outcomes, lure, purposeCheck, price: priceCheck, sanctions, spot: spotResults, payments: onchainPayments, delivery: deliveryElsewhere, concordium: true, refunds });
  const runDiagnose = (url, method, body) => diagnoseLib.diagnose(String(url), { safeFetch, method, body, bazaarIndex });
  // For sellers (MCP diagnose and fix): also Coinbase's own validator. The deep preflight, for buyers, goes without.
  const runSellerDiagnose = (url, method, body) => diagnoseLib.diagnose(String(url), { safeFetch, method, body, bazaarIndex, cdpValidate, payments: onchainPayments });
  const runBatch = (urls, opts) => batchPreflight(urls.map(String), { runPreflight: (url, o) => runPreflight(url, { ...o, many: true }), ...opts });
  const runDeep = (url, opts) => deepPreflight(String(url), { runPreflight, diagnose: runDiagnose, trustIndex, ...opts });
  // Delivery checks: jobs in the credits Redis (or a store passed in by tests); without one the route answers 503
  // before payment.
  const jobs = deliveryStore !== undefined ? deliveryStore : (env.CREDITS_REDIS_URL ? delivery.redisStore(env.CREDITS_REDIS_URL) : null);
  const deliveryRoutes = delivery.createDelivery({ express, isLocal: safeFetch?.isLocal, store: jobs, results: deliveryResults, runPreflight: (url, opts) => runPreflight(url, opts), publicUrl: env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu', onSettled: () => deliveryDispatcher.dispatch() });
  if (jobs && !deliveryDispatcher.enabled) console.warn('[delivery] DELIVERY_DISPATCH_TOKEN not set: paid orders wait for the workflow schedule');
  // Check the token now and every 6 hours (a revoked or expired one shows in /api/health as dispatch.state "failed").
  if (deliveryDispatcher.enabled && deliveryDispatcher.verify) {
    deliveryDispatcher.verify();
    setInterval(() => deliveryDispatcher.verify(), 6 * 3600e3).unref();
  }
  // Payment checks that a seller orders for its own shop (lib/pay-once.js): the same way of working, with a list of their own.
  const payOnceJobs = payOnceStore !== undefined ? payOnceStore : (env.CREDITS_REDIS_URL ? delivery.redisStore(env.CREDITS_REDIS_URL, { prefix: 'doctor-pay-once' }) : null);
  const payOnce = createPayOnceOrders({ express, store: payOnceJobs, results: payOnceResults, safeFetch, runPreflight, publicUrl: env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu', onSettled: () => payOnceDispatcher.dispatch(), open: payOnceOpen, sanctions });
  // The price is that of the look at the shop made for this very request; a bare probe gets the fee alone.
  const payOnceUsd = (ctx) => ctx.adapter?.req?.res?.locals?.payOnceUsd ?? payOncePrice(0);
  const payOnceAccepts = [
    ...accepts.filter((a) => a.network === BASE || a.network === SOLANA).map((a) => ({ ...a, price: payOnceUsd })),
    ...extraEvmAccepts(env, payOnceUsd),
  ];
  const deliveryExample = delivery.DELIVERY_EXAMPLE;
  const deliveryDiscovery = declareDiscoveryExtension({
    method: 'GET',
    input: { url: deliveryExample },
    inputSchema: {
      properties: {
        url: { type: 'string', description: `The x402 endpoint to buy once (https, payable in USDC on Base, at most $${delivery.CAP_USD}).` },
        method: { type: 'string', enum: ['GET', 'POST'], description: 'HTTP method of the endpoint. Default: the one its 402 answers to.' },
      },
      required: ['url'],
    },
    output: {
      example: { id: 'k3v9x2m7qa', url: deliveryExample, method: null, status: 'queued', queued_at: '2026-10-12T17:00:00.000Z', endpoint_price_usd: 0.002, eta: 'usually within 30 minutes', status_url: 'https://x402-doctor.fizzl.eu/api/v1/delivery-check/k3v9x2m7qa' },
    },
  });
  const payOnceDiscovery = declareDiscoveryExtension({
    method: 'GET',
    input: { url: PAY_ONCE_EXAMPLE },
    inputSchema: { properties: { url: { type: 'string', description: `Your paid endpoint, as named in ${PAY_ONCE_FILE} on its host (https, USDC on Base).` } }, required: ['url'] },
    output: { example: { id: 'k3v9x2m7qa', url: PAY_ONCE_EXAMPLE, status: 'queued', status_url: 'https://x402-doctor.fizzl.eu/api/v1/pay-once/k3v9x2m7qa' } },
  });
  const clusterExample = '0x3A5dB87d8fCF46ccA13bd7155982A32e2e24b2b0';
  const clusterDiscovery = declareDiscoveryExtension({
    method: 'GET',
    input: { address: clusterExample, network: 'base' },
    inputSchema: {
      properties: {
        address: { type: 'string', description: 'The payer wallet (0x… address on Base).' },
        network: { type: 'string', enum: ['base', 'eip155:8453'], description: 'Base only for now. Default: base.' },
      },
      required: ['address'],
    },
    output: {
      example: {
        address: clusterExample,
        network: 'eip155:8453',
        verdict: 'caution',
        reasons: ['small_funding_from_busy_wallet'],
        funder: { address: '0x6ab0bc1d16a9d59504cfa858def210f9ddadd53d', kind: 'eoa', sent_txs: 498, funding: { amount: '0.136325', asset: 'USDC', time: '2026-09-21T10:12:03.000Z', tx: '0x…' } },
        wallet: { funded: '2026-09-21T10:12:03.000Z', age_days: 89 },
        cluster: { same_funder_asked: 1, scope: 'wallets x402 Doctor was asked about since its last restart' },
        sanctions_screen: 'done',
      },
    },
  });
  // Load the Bazaar index at startup (it takes longer than a request waits),
  // so the first pre-payment checks already carry the listing signal.
  if (env.DOCTOR_WARM_BAZAAR_INDEX !== '0') {
    bazaarIndex.refresh?.();
    trustIndex.refresh?.();
  }

  // MCP (POST /mcp): the same diagnose, preflight and fix as tools, paid inside the MCP call. POST /mcp/free: only the
  // free tools, for directories whose clients do not pay (Claude's connectors directory).
  router.use(createMcpRouter({
    isLocal: safeFetch?.isLocal,
    overMcp: (payment, call) => paymentRetry.overMcp(payment, call),
    resourceServer,
    config: { price, preflightPrice, fixPrice, batchPrice, deepPrice, clusterPrice, accepts, preflightAccepts, fixAccepts, batchAccepts, deepAccepts, clusterAccepts },
    diagnose: runSellerDiagnose,
    runPreflight: (url, opts) => runPreflight(String(url), opts),
    runBatch,
    runDeep,
    buildFixes,
    signer,
    feedback,
    checkPaymentProof,
    // The free receipt check, as POST /api/v1/verify in server.js.
    verifyReceipt: (response, route, input) => verifyReceipt(response, { signers: signer ? signer.signers : [], route, input, authority: env.RECEIPT_AUTHORITY || AUTHORITY }),
    // The delivery check as a paid tool and its free status, when there is a job store.
    delivery: jobs ? { ...deliveryRoutes, accepts: deliveryAccepts, price: deliveryPrice, capUsd: delivery.CAP_USD, example: delivery.DELIVERY_EXAMPLE } : null,
    // The Trust Index record and adding an endpoint, as free tools (server.js builds both).
    trust,
    // Look up a Concordium badge (or the registry app's Agent ID) on its own, as a free tool.
    concordium: (badge) => lookupBadge(badge, { safeFetch, exam: true }),
    // Which x402 facilitators answer now and what they settle, as a free tool (lib/facilitators.js).
    facilitators: facilitatorStatus,
    // Prepaid credit keys pay paid tools too (x-credit-key, or Bearer xdc_… from a Claude Managed Agents vault).
    creditStore: creditsStore,
    // The payer cluster check as the paid tool x402_payer_check (the same lookup and cluster counts as the HTTP route).
    // An MCP client gives up after 60 s by default, so the tool answers within 50 s: a slower lookup is an error result,
    // which is never charged, instead of a payment the caller no longer waits for.
    runCluster: async (address, network) => {
      const checked = validateClusterQuery({ address, network });
      if (checked.error) throw Object.assign(new Error(checked.error), { statusCode: 400 });
      let timer;
      const late = new Promise((_ok, fail) => { timer = setTimeout(() => fail(new Error('Base RPC too slow for this lookup; try again in a minute')), MCP_CLUSTER_TIMEOUT_MS); });
      try {
        return await Promise.race([cluster.lookup(checked.address, { network: checked.network }), late]);
      } finally {
        clearTimeout(timer);
      }
    },
    concordium: (badge, mandate = null) => lookupBadge(badge, { safeFetch, exam: true, mandate }),
    // Check a Concordium payment's receipt against its transaction, as a free tool (POST /api/v1/concordium/receipt).
    concordiumReceipt: async (receipt, tx) => (await receiptCheckAnswer(receipt, tx, { env })).body,
    // Lock destinations for a list of sellers, as a free tool (POST /api/v1/concordium/destinations).
    concordiumDestinations: (urls) => concordiumDestinations(urls, { safeFetch }),
    // A seller's refund record, or one payment's refund, as a free tool (GET /api/v1/concordium/refund).
    concordiumRefunds: refunds,
    // Fizzl Pass holders get the tier's higher free limit (lib/fizzl-pass.js).
    pass,
    // Fizzl Pass credit pays a tool call without a payment, and paid calls earn credit back (lib/fizzl-vault.js).
    vault,
  }));

  // The delivery check's queue and status pages are free: before the paywall.
  router.use(deliveryRoutes.free);
  // So are the look at a shop that wants a payment check, and that check's queue and results.
  router.use(payOnce.free);
  // The list of x402 Forge tools sold here: free.
  router.get(FORGE_TOOLS_ROUTE, forge.list);
  // How many free delivery checks a Fizzl Pass has left this month: free, before the paywall.
  router.get('/api/v1/pass/perks', perks.status());
  // Which $AFUEL holder tier a wallet has and how many free calls it has left today: free, before the paywall.
  router.get('/api/v1/afuel/holder', holders.statusHandler());
  // A paid answer (and its 402) must not be stored by a shared cache, a CDN or proxy, and handed to the next caller
  // for free: "Five Attacks on x402" (arXiv 2605.11781), attack III. The spot-buy grades other sellers on the same.
  router.use((req, res, next) => {
    if (paidPaths.has(req.path)) res.set('Cache-Control', 'no-store');
    next();
  });
  // A retry with an x402 payment id this service already answered gets that answer again, without a second charge. Before
  // the checks below: they are for a new purchase (a delivery check's own order may have taken the day's last place).
  // An id whose payment went out without word of its end is given free only when the chain says so (lib/payment-rail.js).
  // What a delivery check and a pass do once they are paid, for a payment that only the chain knows of.
  const onLanded = async ({ work, tx, payer }) => {
    // The buyer doesn't wait until the store is back: told that it is paid, they ask again, and meanwhile it goes on.
    if (work.delivery) {
      const settled = deliveryRoutes.settle({ id: work.delivery }, tx);
      settled.catch((err) => console.error('[delivery] settle mark failed:', err.message));
      await within(settled, 2000);
    }
    if (work.payOnce) {
      const settled = payOnce.settle({ id: work.payOnce }, tx);
      settled.catch((err) => console.error('[pay-once] settle mark failed:', err.message));
      await within(settled, 2000);
    }
    if (work.pass) passSale.handIn({ wallet: payer, ...work.pass, tx }).catch(() => {}); // tries for a while, and says so when it gives up
  };
  const verdictEvidence = createVerdictEvidence({ store: answers, service: 'x402-doctor' });
  router.paymentVerdicts = verdictEvidence.status;
  const paymentRetry = createPaymentRetry({ store: answers, service: 'x402-doctor', rail, onLanded, evidence: verdictEvidence, lock: paymentLock });
  paymentRetry.attach(resourceServer);
  // A Forge tool is known, priced and its input read before the payment id and the paywall (unknown: 404, no 402).
  router.use(forge.before);
  router.use(paymentRetry.middleware);
  router.get(DELIVERY_ROUTE, deliveryRoutes.validate);
  router.get(DELIVERY_ROUTE, perks.deliveryChecks());
  if (payOnceOpen) router.get(PAY_ONCE_ROUTE, payOnce.validate);
  const validate = validateWith(safeFetch?.isLocal);
  router.get(ROUTE, validate);
  router.get(PREFLIGHT_ROUTE, validate);
  router.get(FIX_ROUTE, validate);
  router.get(BATCH_ROUTE, validateBatchWith(safeFetch?.isLocal));
  router.get(DEEP_ROUTE, validate);
  // A bad address or another network is a 400 before the 402: nobody pays for a question this route can't answer.
  router.get(CLUSTER_ROUTE, (req, res, next) => {
    if (req.query.address === undefined && req.query.network === undefined) return next(); // bare route: the 402, for indexers
    const checked = validateClusterQuery(req.query);
    if (checked.error) return res.status(400).json({ error: checked.error, ...(checked.code && { code: checked.code }) });
    next();
  });
  const paidRoutes = [`GET ${ROUTE}`, `GET ${PREFLIGHT_ROUTE}`, `GET ${FIX_ROUTE}`, `GET ${BATCH_ROUTE}`, `GET ${DEEP_ROUTE}`, `GET ${DELIVERY_ROUTE}`, ...(payOnceOpen ? [`GET ${PAY_ONCE_ROUTE}`] : []), `GET ${CLUSTER_ROUTE}`];
  const sealedOn = sealedDelivery.enabled(env);
  // A bad X-Sealed-Delivery key is a 400 before anything is paid, by any route (lib/sealed-delivery.js).
  router.use(sealedDelivery.checkKey(paidRoutes, { on: sealedOn }));
  // The same for a Forge tool, whose route has the slug in it: sealed, signed and checked like the others.
  const forForgeTool = (make) => (req, res, next) => (res.locals.forgeTool ? make([`${req.method} ${req.baseUrl}${req.path}`])(req, res, next) : next());
  router.use(forForgeTool((routes) => sealedDelivery.checkKey(routes, { on: sealedOn })));
  // What a route does once its paid answer is out (lib/after-end.js), also when the buyer hung up.
  router.use(afterEnd.hooks);
  // A signed $AFUEL holder's free calls come first, before credits and the vault.
  router.use(holders.payWithHolding(vaultPrice));
  if (creditsStore) {
    router.use(credits.packGate(creditsStore));
    router.use(credits.payWithCredits({ store: creditsStore, costs: creditCosts }));
  }
  // Buying credit packs or a pass earns no credit back.
  router.use((req, res, next) => { if (/^\/api\/v1\/(credits|pass)\//.test(req.path)) res.locals.noVaultCredit = true; next(); });
  router.use(vault.creditBack());
  router.use(vault.payFromVault(vaultPrice));
  // A marketplace that bills its own buyers (PARTNER_API_KEYS, partner-keys.js; Orthogonal) calls with its API key
  // instead of paying, at the route's own price; it pays Fizzl per call afterwards.
  const partnerUsd = { [`GET ${ROUTE}`]: price, [`GET ${PREFLIGHT_ROUTE}`]: preflightPrice, [`GET ${FIX_ROUTE}`]: fixPrice, [`GET ${BATCH_ROUTE}`]: batchPrice, [`GET ${DEEP_ROUTE}`]: deepPrice };
  router.use(partnerKeys({ value: env.PARTNER_API_KEYS, priceOf: (req) => { const p = partnerUsd[`${req.method} ${req.path}`]; return p ? Number(String(p).replace('$', '')) : null; } }));
  const unlessCredits = (mw) => (req, res, next) => (req.fizzlCredits ? next() : mw(req, res, next));
  // On every paid route: who sells it, and the Base Builder Code once BUILDER_CODE is set.
  // refusal (draft, lib/refusal.js): where a buyer that doesn't pay can say why.
  // contact: how whoever pays our checks in a product reaches us about a monthly plan (x402 gives a wallet, not a
  // contact; 17 Dec 2026). Kept tiny: the 402 also travels base64 in a header.
  const sellerExtensions = { ...merchantExtension, ...builderCodeExtension(env.BUILDER_CODE), ...paymentIdentifierExtension, ...refusalExtension(env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu'), ...contactExtension(), ...(receipts ? offerReceipt.declareReceipts(env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu', { pq: offerReceipt.pqOn(env) }) : {}), ...(sealedOn ? sealedDelivery.declare() : {}) };
  if (mpp) router.use(unlessCredits(mpp.middleware));
  router.use(mirrorChallengeIntoBody);
  router.use(
    // Challenges (and so the Bazaar listing) name x402-doctor.fizzl.eu, also when called on the Render address.
    unlessCredits(unlessMppPaid(onPublicHost(env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu', paymentMiddleware(ccd.withCcd(afuel.withAfuel({
      ...withPacks({
        [`GET ${ROUTE}`]: {
          accepts,
          description:
            "x402 endpoint checker: why is my x402 endpoint broken? Diagnose and debug an x402 payment endpoint (or MCP server) when payments fail: checks the 402 challenge, accepts[] (network, payTo, amount, asset), resource URL, Solana settlement readiness, which wallets and agents can pay, Bazaar/OpenAPI discovery and the browser paywall. Returns every check with a fix hint. Read-only: never pays.",
          mimeType: 'application/json',
          serviceName: 'x402 Doctor',
          iconUrl: ICON_URL,
          tags: ['x402', 'developer-tools', 'diagnostics', 'debug', 'payments'],
          extensions: { ...discovery, ...sellerExtensions },
        },
        [`GET ${PREFLIGHT_ROUTE}`]: {
          accepts: preflightAccepts,
          description:
            'x402 preflight check: is this x402 endpoint or seller safe to pay? Check it before your AI agent pays an endpoint it has not used before. Returns a go / caution / no_go verdict, the recommended payment option (network and amount) and the reasons (payment would fail, payout address on the OFAC sanctions list, over your budget, price above advertised, not HTTPS, unknown token). Never pays the endpoint. Cached 10 min.',
          mimeType: 'application/json',
          // The Bazaar's search matches serviceName and tags first (25 Nov 2026: "preflight" found every other
          // preflight but not this one, named "x402 Doctor" and without the word in its tags). So the name and tags
          // carry the words buyers search for; "x402 Doctor" stays in the name, the brand namesakes are judged by.
          serviceName: 'x402 Doctor Preflight',
          iconUrl: ICON_URL,
          tags: ['x402 preflight', 'preflight', 'seller check', 'pre-payment', 'sanctions'], // at most 5: the x402 schema refuses more
          extensions: { ...preflightDiscovery, ...sellerExtensions },
        },
        [`GET ${FIX_ROUTE}`]: {
          accepts: fixAccepts,
          description:
            'How do I fix or improve my x402 endpoint? Diagnoses it, then returns per problem the concrete change as code for your stack (Express, Next.js, Hono or raw HTTP), filled in with your own payTo, amount, network and route. A working endpoint gets improvements to be found, trusted and paid: ERC-8004 identity, Base Builder Code, x402scan ownership proof, skill.md, browser paywall.',
          mimeType: 'application/json',
          serviceName: 'x402 Doctor',
          iconUrl: ICON_URL,
          tags: ['x402', 'developer-tools', 'fix', 'code'],
          extensions: { ...fixDiscovery, ...sellerExtensions },
        },
        [`GET ${BATCH_ROUTE}`]: {
          accepts: batchAccepts,
          description: `Batch x402 preflight: are these x402 endpoints safe to pay? Up to ${BATCH_MAX} endpoints in one call (?url=a&url=b): per endpoint go / caution / no_go, the recommended payment option and why, plus totals. For marketplaces and agents that weigh several services. Never pays the endpoints.`,
          mimeType: 'application/json',
          serviceName: 'x402 Doctor',
          iconUrl: ICON_URL,
          tags: ['x402', 'payments', 'safety', 'pre-payment', 'batch'],
          extensions: { ...batchDiscovery, ...sellerExtensions },
        },
        [`GET ${DEEP_ROUTE}`]: {
          accepts: deepAccepts,
          description:
            'Deep x402 preflight: should my agent pay this expensive x402 endpoint? Call it before a costly or repeated payment. Returns the go / caution / no_go verdict plus the full diagnosis, the endpoint\'s check history per day over 30 days, how reliable the seller\'s other endpoints are and whether the endpoint moved domains. Never pays the endpoint.',
          mimeType: 'application/json',
          serviceName: 'x402 Doctor',
          iconUrl: ICON_URL,
          tags: ['x402', 'payments', 'safety', 'pre-payment', 'due-diligence'],
          extensions: { ...deepDiscovery, ...sellerExtensions },
        },
      }),
      // Not payable with credits, so outside withPacks (which adds the credits hint).
      [`GET ${DELIVERY_ROUTE}`]: {
        accepts: deliveryAccepts,
        description:
          `x402 delivery check: does this x402 endpoint really deliver? x402 Doctor buys it once with the example input its own listing declares (at most $${delivery.CAP_USD}, USDC on Base), checks the answer against the declared output schema, has TypeSafe's Jev judge whether it is what was paid for, and measures the charge on chain. Answers with a job id at once; the result is public, usually within 30 minutes. For sellers who want proof, and buyers before a big order.`,
        mimeType: 'application/json',
        serviceName: 'x402 Doctor',
        iconUrl: ICON_URL,
        tags: ['x402', 'payments', 'verification', 'delivery', 'trust'],
        extensions: { ...deliveryDiscovery, ...sellerExtensions },
      },
      // Its price differs per shop, so only x402, on Base, Solana, Polygon, Arbitrum and Avalanche: no credits, no MPP.
      ...(payOnceOpen && { [`GET ${PAY_ONCE_ROUTE}`]: {
        accepts: payOnceAccepts,
        description:
          `x402 payment check for your own shop: does it charge a buyer once, whatever happens to the request or the answer? x402 Doctor buys once, sends that payment again in the ways that could charge it twice or give it away, and reads Base. $1 plus your own price (at most $${PAY_ONCE_CAP_USD.toFixed(2)}). Your host must allow it in ${PAY_ONCE_FILE}; look first, free: ${PAY_ONCE_ROUTE}/look?url=. Answers with a job id; the result is public.`,
        mimeType: 'application/json',
        serviceName: 'x402 Doctor',
        iconUrl: ICON_URL,
        tags: ['x402', 'payments', 'conformance', 'idempotency', 'sellers'],
        extensions: { ...payOnceDiscovery, ...sellerExtensions },
      } }),
      // x402 Forge's tools (lib/forge-resale.js): the price is the tool's, set per request; x402 only (no credits, vault or
      // MPP). The route's Bazaar part and description are the tool's own, filled in per request by forge.bazaar.
      ...(forge.enabled && Object.fromEntries(['GET', 'POST'].map((method) => [`${method} ${FORGE_TOOL_PATTERN}`, {
        accepts: forgeToolAccepts,
        description: 'An x402 Forge tool (forge.fizzl.eu), run by Forge and sold by x402 Doctor at the Forge price on Doctor\'s networks, with a signed receipt. A failed run is not charged. List: /api/v1/tools.',
        mimeType: 'application/json',
        serviceName: 'x402 Doctor',
        iconUrl: ICON_URL,
        tags: ['x402', 'x402 forge', 'tools', 'agents'],
        extensions: { ...declareDiscoveryExtension({ method, ...(method === 'POST' ? { bodyType: 'json' } : {}), input: {}, inputSchema: { properties: {} } }), ...sellerExtensions },
      }]))),
      // Not payable with credits over HTTP: a new route, priced on its own (lib/payer-cluster.js). The MCP tool
      // x402_payer_check takes credit keys and a Fizzl Pass vault like every paid MCP tool (5 credits).
      [`GET ${CLUSTER_ROUTE}`]: {
        accepts: clusterAccepts,
        description:
          'Payer cluster check: is this Base wallet one of many run by one operator (a swarm of fresh wallets)? Finds who funded the wallet with USDC, whether that funder is a contract, a mint (bridged USDC) or an ordinary wallet, how busy it is and how many other wallets asked about came from it, and screens wallet and funder against the OFAC sanctions list. Returns go / caution / no_go with reason codes; no_go only for a sanctioned wallet or funder.',
        mimeType: 'application/json',
        serviceName: 'x402 Doctor Payer Check',
        iconUrl: ICON_URL,
        tags: ['payer check', 'sybil', 'wallet cluster', 'sanctions', 'x402'],
        extensions: { ...clusterDiscovery, ...sellerExtensions },
      },
    })),
      resourceServer,
      { appName: 'x402 Doctor', testnet: false },
      paywall,
      false, // no start-up check that exits the process: facilitator-start.js fetches the kinds
    ))))
  );
  // Sealed delivery (lib/sealed-delivery.js): with an X-Sealed-Delivery key, the signed answer is sealed to it. Mounted
  // before the signer, so the signer's res.json hands this one the signed answer.
  if (sealedOn) router.use(sealedDelivery.sealPaidResponses(paidRoutes));
  if (sealedOn) router.use(forForgeTool((routes) => sealedDelivery.sealPaidResponses(routes)));
  router.use(signPaidResponses(signer, paidRoutes));
  router.use(forForgeTool((routes) => signPaidResponses(signer, routes)));
  if (sealedOn) router.use(sealedDelivery.nameKey(paidRoutes));
  if (sealedOn) router.use(forForgeTool((routes) => sealedDelivery.nameKey(routes)));
  router.get('/api/v1/vault', vault.balanceHandler());
  router.use(passSale.router(express));
  if (creditsStore) router.use(credits.creditsRouter(express, { store: creditsStore, costs: creditCosts, publicUrl: env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu' }));

  router.get(ROUTE, async (req, res) => {
    const { url } = req.query;
    const { method, body } = bodyArgs(req.query);
    if (noUrl(url)) return res.status(400).json({ error: 'url is required, e.g. ?url=https://api.example.com/paid' });
    try {
      res.json(await diagnoseLib.diagnose(String(url), { safeFetch, method, body, bazaarIndex, cdpValidate, describe, poison, price: priceCheck, payments: onchainPayments }));
    } catch (err) {
      res.status(err.statusCode || 502).json({ error: err.message });
    }
  });

  router.get(PREFLIGHT_ROUTE, async (req, res) => {
    const { url, max_usd: maxUsd, network, client, pay_to: payTo } = req.query;
    const { method, body } = bodyArgs(req.query);
    if (noUrl(url)) return res.status(400).json({ error: 'url is required, e.g. ?url=https://api.example.com/paid&max_usd=0.05' });
    try {
      const purpose = req.query.purpose === undefined ? null : cleanPurpose(String(req.query.purpose));
      res.json(await runPreflight(String(url), { method, body, maxUsd: maxUsd === undefined ? undefined : Number(maxUsd), network, client, payTo: payTo === undefined ? undefined : String(payTo), purpose }));
    } catch (err) {
      res.status(err.statusCode || 502).json({ error: err.message });
    }
  });

  router.get(FIX_ROUTE, async (req, res) => {
    const { url, stack } = req.query;
    const { method, body } = bodyArgs(req.query);
    if (noUrl(url)) return res.status(400).json({ error: 'url is required, e.g. ?url=https://api.example.com/paid' });
    try {
      const report = await diagnoseLib.diagnose(String(url), { safeFetch, method, body, bazaarIndex, cdpValidate, describe, poison, price: priceCheck, payments: onchainPayments });
      res.json(buildFixes(report, { stack }));
    } catch (err) {
      res.status(err.statusCode || 502).json({ error: err.message });
    }
  });

  router.get(BATCH_ROUTE, async (req, res) => {
    const { method, max_usd: maxUsd, network, client } = req.query;
    if (!req.batchUrls) return res.status(400).json({ error: 'url is required, once per endpoint, e.g. ?url=https://a.example/paid&url=https://b.example/paid' });
    try {
      res.json(await runBatch(req.batchUrls, { method, maxUsd: maxUsd === undefined ? undefined : Number(maxUsd), network, client }));
    } catch (err) {
      res.status(err.statusCode || 502).json({ error: err.message });
    }
  });

  router.get(DELIVERY_ROUTE, deliveryRoutes.order);
  // Paid: x402 Forge runs the tool (lib/forge-resale.js); only its 200 is settled.
  if (forge.enabled) {
    router.get(FORGE_TOOL_PATTERN, forge.run);
    router.post(FORGE_TOOL_PATTERN, forge.run);
  }
  if (payOnceOpen) router.get(PAY_ONCE_ROUTE, payOnce.order);

  router.get(DEEP_ROUTE, async (req, res) => {
    const { url, max_usd: maxUsd, network, client } = req.query;
    const { method, body } = bodyArgs(req.query);
    if (noUrl(url)) return res.status(400).json({ error: 'url is required, e.g. ?url=https://api.example.com/paid&max_usd=0.5' });
    try {
      res.json(await runDeep(url, { method, body, maxUsd: maxUsd === undefined ? undefined : Number(maxUsd), network, client }));
    } catch (err) {
      res.status(err.statusCode || 502).json({ error: err.message });
    }
  });

  router.get(CLUSTER_ROUTE, async (req, res) => {
    const checked = validateClusterQuery(req.query);
    if (checked.error) return res.status(400).json({ error: checked.error, ...(checked.code && { code: checked.code }) });
    try {
      res.json(await cluster.lookup(checked.address, { network: checked.network }));
    } catch (err) {
      // 503 (chain unreachable) or any other error: >= 400, so the x402 middleware cancels the settlement.
      res.status(err.statusCode || 502).json({ error: err.code || 'payer_cluster_failed', message: err.message });
    }
  });

  router.payOnceBook = payOnce.book; // for the owner's usage page
  router.paymentInfo = {
    route: ROUTE,
    price,
    networks: accepts.map((a) => a.network),
    facilitator: solanaSelf ? `${useCdp ? 'cdp for base' : 'payai'}, own facilitator for solana` : solanaViaPayai ? 'cdp for base, payai for solana' : useCdp ? 'cdp, payai fallback' : 'payai',
    mpp: mpp ? { method: 'evm', intent: 'charge', network: BASE, currency: 'USDC', tempo: mpp.tempo } : null,
    credits: creditsStore ? { info: credits.PACK_ROUTE, header: credits.CREDIT_HEADER, unit_usd: credits.CREDIT_USD, packs: Object.fromEntries(Object.entries(credits.PACKS).map(([k, v]) => [k, `$${v.price}`])) } : null,
    preflight: { route: PREFLIGHT_ROUTE, price: preflightPrice },
    fix: { route: FIX_ROUTE, price: fixPrice },
    batch: { route: BATCH_ROUTE, price: batchPrice, max_urls: BATCH_MAX },
    deep: { route: DEEP_ROUTE, price: deepPrice },
    cluster: { route: CLUSTER_ROUTE, price: clusterPrice, networks: ['eip155:8453'] },
    delivery: { route: DELIVERY_ROUTE, price: deliveryPrice, cap_usd: delivery.CAP_USD, daily_max: delivery.DAILY_MAX, instant: deliveryDispatcher.enabled, get dispatch() { return deliveryDispatcher.status?.() ?? null; } },
    forge: { route: `${FORGE_TOOL_PATTERN}`, list: FORGE_TOOLS_ROUTE, networks: [...new Set(forgeToolAccepts.map((a) => a.network))], get status() { return forge.status(); } },
    pay_once: { open: payOnceOpen, route: PAY_ONCE_ROUTE, price: payOncePrice(0), plus: 'the price of the test purchase', networks: payOnceAccepts.map((a) => a.network), cap_usd: PAY_ONCE_CAP_USD, daily_max: PAY_ONCE_DAILY_MAX, instant: payOnceDispatcher.enabled },
  };
  return router;
}

module.exports = { forgeAccepts, cappedSolanaSelf, solanaFeeLamports, wholeNumber, NEAR, createPaidApi, headerSchema, onlyNetworks, mirrorChallengeIntoBody, ROUTE, PREFLIGHT_ROUTE, FIX_ROUTE, BATCH_ROUTE, DEEP_ROUTE, DELIVERY_ROUTE, CLUSTER_ROUTE, REPORT_SCHEMA, FIX_SCHEMA, DEEP_SCHEMA, paymentConfig, xrplPayTo, algorandPayTo, stellarPayTo, xlayerPayTo, usdt0Amount, stellarFacilitator, monadPayTo, monadFacilitator, ALGORAND, STELLAR, XLAYER, XLAYER_USDT0, MONAD, DEFAULT_MONAD_FACILITATOR, DEFAULT_ALGORAND_FACILITATOR, EXTRA_EVM, EXTRA_EVM_NAMES, extraEvmPayTo, extraEvmAccepts, CELO, CELO_USDT, DEFAULT_CELO_FACILITATOR, celoPayTo, celoAccepts, celoFacilitator };
