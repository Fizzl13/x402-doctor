const express = require('express');
const http = require('node:http');
const { poppyRoute } = require('./lib/poppy');
const { bazaarAliases } = require('./lib/bazaar-aliases');
// Search-word paths for the Bazaar: each answers exactly as the route it names (lib/bazaar-aliases.js).
const DOCTOR_ALIASES = { '/api/v1/x402-preflight': '/api/v1/preflight', '/api/v1/seller-check': '/api/v1/preflight' };
// Every async route handler's rejection goes to next(err), so one failing request can't stop the server.
const { catchAsyncRoutes } = require('./lib/async-routes');
catchAsyncRoutes(express);
const zlib = require('node:zlib');
const fs = require('fs');
const path = require('path');
const { buildFixes } = require('./lib/recipes');
const { createPassVerifier, limitKeyOf } = require('./lib/fizzl-pass');
const { createFacilitatorService, solanaCoreFromEnv } = require('./lib/facilitator-service');
const { createExecutiveSigner } = require('./lib/executive-signer');
const { createMetaplexPayments } = require('./lib/metaplex-payments');
const { createReputation } = require('./lib/sas-reputation');
const { createLimitsReader } = require('./lib/limits-policy');
const { createRobAgent } = require('./lib/rob-agent');
const { createGameScores, memoryScoreStore, redisScoreStore } = require('./lib/game-scores');
const { createSellerProof, ListError } = require('./lib/seller-proof');
const { createSellerListPq, redisListSignatures, memoryListSignatures } = require('./lib/seller-list-pq');
const { createVaultList, VaultListError } = require('./lib/vault-list');
const { createVaultAfuel, LinkError } = require('./lib/vault-afuel');
const { createVaultSend, SendError } = require('./lib/vault-send');
const { createNearFacilitator, nearConfig } = require('./lib/near-facilitator');
const { facilitatorOf, summarizeFacilitator } = require('./lib/facilitator-usage');
const PAYEE_DELEGATIONS = require('./lib/payee-delegations.json');
const { x402TrustTxtRoute } = require('./lib/x402-trust-txt');
const { ALGORITHM, verifyReceipt, AUTHORITY, SERVICE } = require('./lib/receipt');
const { didDocument } = require('./lib/offer-receipt');
const { securityHeaders } = require('./lib/security-headers');
const { servePayAgain } = require('./lib/pay-again');
const { securityTxtRoute } = require('./lib/security-txt');
const { headGuard } = require('./lib/head-guard');
const { nohumansClaim } = require('./lib/nohumans-claim');
const { siteOf } = require('./lib/site');
const { fizzlCors } = require('./lib/fizzl-cors');
const { createSafeFetch, isPrivateIp } = require('./lib/safe-fetch');
const { noApiRoute } = require('./lib/no-route');
const diagnoseLib = require('./lib/diagnose');
const { concordiumSeller, cleanAccepts, cleanNetworks } = require('./lib/concordium-seller');
const { concordiumDestinations } = require('./lib/concordium-destinations');
const { createTrustProof } = require('./lib/trust-proof');
const { createAnchorCosignatures } = require('./lib/anchor-pq');
const { lookupBadge } = require('./lib/concordium-agent');
const { receiptCheckAnswer, receiptBacksReport, decodeReceiptParam } = require('./lib/concordium-receipt');
const { normaliseBody } = require('./lib/request-body');
const { createBazaarIndex } = require('./lib/bazaar-index');
const { createCdpValidator } = require('./lib/cdp-validate');
const { createExamForward } = require('./lib/exam-forward');
const { createPayerCluster, RPC_MIN_GAP_MS, RPC_TIMEOUT_MS, validateQuery: validatePayerQuery } = require('./lib/payer-cluster');
const { createSanctions } = require('./lib/sanctions');
const { createPaidApi, ROUTE: PAID_ROUTE, PREFLIGHT_ROUTE, FIX_ROUTE, BATCH_ROUTE, DEEP_ROUTE, DELIVERY_ROUTE, CLUSTER_ROUTE, REPORT_SCHEMA, FIX_SCHEMA, DEEP_SCHEMA } = require('./lib/paid-api');
const { DELIVERY_EXAMPLE } = require('./lib/delivery-checks');
const { PAY_ONCE_ROUTE, LOOK_ROUTE } = require('./lib/pay-once-orders');
const { BATCH_SCHEMA } = require('./lib/preflight-plus');
const { STACKS } = require('./lib/stack');
const { PREFLIGHT_SCHEMA, preflight } = require('./lib/preflight');
const { createTrustReader } = require('./lib/trust-reader');
const { networkViewFor } = require('./lib/trust-index');
const { createAgentReviews } = require('./lib/agent-reviews');
const { Readable } = require('node:stream');
const { createTrustSubmissions, createRouteDiscovery } = require('./lib/trust-submissions');
const { createOnchainPayments } = require('./lib/onchain-payments');
const { OLD_PRINT } = require('./lib/payee-history');
const { KEYS: EVM_KEYS, CHAINS: EVM_CHAINS } = require('./lib/onchain-payments-evm');
const { createDemand } = require('./lib/jev-demand');
const { createSpotResults } = require('./lib/spot-results');
const { createDeliveryElsewhere } = require('./lib/delivery-elsewhere');
const { createDeliveryResults } = require('./lib/delivery-results');
const { latestDelivery } = require('./lib/delivery-evidence');
const { canonicalHost } = require('./lib/canonical-host');
const { onHostingAddress } = require('./lib/public-host');
const { createMediaCache } = require('./lib/media');
const { createCardStore, createCardRoutes } = require('./lib/concordium-cards');
const crypto = require('crypto');
const { createUsageLog, mcpToolCall, mcpPayment, agentOf, visitorOf } = require('./lib/usage-log');
const { NETWORKS, isSolanaAddress } = require('./lib/networks');
const { languageOf, createAgentKinds, createDownloads } = require('./lib/usage-insights');
const { createFeedback } = require('./lib/feedback');
const { createOutcomes } = require('./lib/outcomes');
const { createRefunds } = require('./lib/concordium-refund');
const { createErrorReporter } = require('./lib/error-report');
const { createRefusalRoutes, PATH: REFUSAL_PATH } = require('./lib/refusal');
const { createRefusalLog } = require('./lib/refusal-log');
const REFUSAL_LOG = 'refusals'; // the usage log service the counted refusal reports are kept in (events/refusals/)
const { createUsageReader } = require('./lib/usage-reader');
const { createPublicStats, statsCors } = require('./lib/public-stats');
const { slimAtlas } = require('./lib/atlas-slim');
const { marketSummary } = require('./lib/market-summary');
const { setupsFunnel } = require('./lib/usage-funnel');
const { paidOf, parseKnown, summarizePayments } = require('./lib/usage-payments');
const { productsOf, productCalls } = require('./lib/usage-products');
const { payOnceOf, summarizePayOnce } = require('./lib/usage-pay-once');
const priceFunnel = require('./lib/price-funnel');
const { checkSettlement } = require('./lib/settlement');
const { createStatus } = require('./lib/status');
const { createFacilitatorStatus } = require('./lib/facilitators');
const { renderBadge, badgeFor } = require('./lib/badge');
const { addMppOffers } = require('./lib/mpp-pay');
const { createOutreachHook, recheckFindings } = require('./lib/outreach-hook');
const { createPageMeta, trustDescription, trustFill, networkFill, countFill, homeFill, withCount } = require('./lib/page-meta');
const { createTriage } = require('./lib/jev-triage');
const { createDescribe } = require('./lib/jev-describe');
const { createPriceCheck } = require('./lib/jev-price');
const { createPoisonCheck } = require('./lib/jev-poison');
const { onrampRoute } = require('./lib/onramp');
const { createQuantumCheck, quantumCheckRoute } = require('./lib/quantum-check');

const PORT = process.env.PORT || 3001;
// Payout addresses shown by /demo/broken (it never settles, so nothing is paid).
const DEMO_PAY_TO_BASE = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const DEMO_PAY_TO_SOLANA = 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9';
const RATE_LIMIT = { windowMs: 60 * 1000, max: 10 };
// The free quantum check reads at most nine chains a time (lib/quantum-check.js).
const QUANTUM_CHECKS_PER_VISITOR = 10;
const QUANTUM_CHECKS_PER_DAY = 1000;

// Tiny per-IP limiter: every diagnosis makes several outbound requests, so
// the public instance must not become a free scanner.
// A Fizzl Pass (X-Fizzl-Pass header, lib/fizzl-pass.js) counts per pass, with the tier's higher limit.
// A per-visitor allowance per rolling day (the free payer check). take() reserves a slot before the work starts, so
// parallel requests can't all see the same "left"; give() hands it back when the work fails.
function createDailyQuota({ perDay, dayMs = 24 * 3600 * 1000, now = () => Date.now(), maxKeys = 50_000 }) {
  const hits = new Map();
  const recent = (key) => (hits.get(key) || []).filter((t) => now() - t < dayMs);
  const sweep = () => {
    for (const [k, list] of hits) { if (!list.some((t) => now() - t < dayMs)) hits.delete(k); }
    // Still full: drop the oldest keys down to 90%, never everyone's count at once (and not a sweep per request).
    for (const k of hits.keys()) { if (hits.size <= maxKeys * 0.9) break; hits.delete(k); }
  };
  return {
    perDay,
    left: (key) => Math.max(0, perDay - recent(key).length),
    take(key) {
      const r = recent(key);
      if (r.length >= perDay) return null;
      const ticket = now();
      r.push(ticket);
      hits.delete(key);
      hits.set(key, r);
      if (hits.size > maxKeys) sweep();
      return ticket;
    },
    give(key, ticket) {
      const r = hits.get(key);
      const i = r ? r.indexOf(ticket) : -1;
      if (i >= 0) r.splice(i, 1);
    },
    retryAfterSeconds: (key) => { const r = recent(key); return r.length ? Math.max(1, Math.ceil((r[0] + dayMs - now()) / 1000)) : 1; },
  };
}

// The free payer check counts per visitor; an IPv6 visitor usually holds a whole /64, so it counts per /64.
function visitorKeyOf(ip) {
  const a = String(ip || '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  if (!a.includes(':')) return a;
  const [head, tail = ''] = a.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = a.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':')}::/64`;
}

// keyOf: visitorKeyOf counts an IPv6 visitor per /64. said: the refusal in words of its own.
function rateLimit({ windowMs, max, what = 'diagnoses', said = null, keyOf = (k) => k }, pass = null) {
  const hits = new Map();
  return async (req, res, next) => {
    const now = Date.now();
    const { key: from, factor } = await limitKeyOf(pass, req);
    const key = keyOf(from);
    const limit = max * factor;
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) {
      res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
      return res.status(429).json(said ? { error: 'too_many', message: said } : { error: `Too many ${what}; try again in a minute (limit ${limit}/min).` });
    }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 10_000) hits.clear();
    next();
  };
}

// allowPrivate is only for tests and local CLI use; the web service never
// diagnoses internal addresses.
// Which payment protocol a diagnosed endpoint speaks, for the usage log: x402, mpp, l402, both (x402 + MPP),
// a "+"-list for other combinations, or none.
// The payment networks a checked endpoint offers, by name ("Base, Solana"; MPP methods as "MPP evm"/"MPP tempo"),
// so the usage log shows which networks the checked traffic is about.
function networksOf(b) {
  if (!b || typeof b !== 'object') return undefined;
  const names = new Set();
  const accepts = b.challenge && Array.isArray(b.challenge.accepts) ? b.challenge.accepts : [];
  for (const a of accepts) {
    const n = a && a.network;
    if (n) names.add((NETWORKS[n] && NETWORKS[n].name) || String(n).slice(0, 40));
  }
  if (Array.isArray(b.mpp)) for (const m of b.mpp) if (m && m.method) names.add(`MPP ${String(m.method).slice(0, 20)}`);
  return names.size ? [...names].slice(0, 8).join(', ') : undefined;
}

function protocolOf(b) {
  if (!b || typeof b !== 'object' || (!b.checks && !b.overall)) return undefined;
  const mpp = Array.isArray(b.mpp) && b.mpp.length;
  const l402 = Array.isArray(b.l402) && b.l402.length;
  if (l402) return [b.challenge && 'x402', mpp && 'mpp', 'l402'].filter(Boolean).join('+');
  if (mpp && b.challenge) return 'both';
  if (mpp) return 'mpp';
  return b.challenge ? 'x402' : 'none';
}
const mppMethods = (b) => (b && Array.isArray(b.mpp) && b.mpp.length ? [...new Set(b.mpp.map((c) => c && c.method).filter(Boolean))].join(', ') : undefined);
// Why a preflight said caution or no_go, for the usage log: its non-info reason codes ("caution:price_high"). On 22 Oct
// a paying seller got caution on its own endpoint and the log had only the verdict, so the reason couldn't be found.
const whyOf = (b) => {
  const codes = b && Array.isArray(b.reasons) ? b.reasons.filter((r) => r && (r.level === 'caution' || r.level === 'no_go')).map((r) => `${r.level}:${String(r.code).slice(0, 40)}`) : [];
  return codes.length ? [...new Set(codes)].slice(0, 8).join(', ') : undefined;
};

// What each Doctor call was about, for the usage log (null = not logged).
const hostOf = (u) => { try { return new URL(String(u)).host; } catch { return null; } };

// The Agent Card as published (its bytes are hashed on chain; see the route).
const AGENT_CARD = fs.readFileSync(path.join(__dirname, 'lib', 'agent-card.json'));

function describeDoctorCall(req, _res, body) {
  // Who reads the EIP-8004 registration (e.g. agent registries such as Metaplex).
  if (req.method === 'GET' && req.path === '/.well-known/agent-registration.json') return { route: 'agent registration', via: 'discovery', input: {}, result: { status: _res.statusCode } };
  // Who reads the A2A Agent Card (Concordium badge checks, A2A clients).
  if (req.method === 'GET' && req.path === '/.well-known/agent-card.json') return { route: 'agent card', via: 'discovery', input: {}, result: { status: _res.statusCode } };
  // Who reads the MCP server card (directories such as Smithery).
  if (req.method === 'GET' && req.path === '/.well-known/mcp/server-card.json') return { route: 'mcp server card', via: 'discovery', input: {}, result: { status: _res.statusCode } };
  const b = body || {};
  // A vault's owner had something sent: which kind and which vault, never the amount or where it goes.
  if (req.method === 'POST' && req.path === '/api/v1/vault/send') return { route: 'vault send', via: 'api', input: { vault: b.vault, sent: b.sent }, result: { status: _res.statusCode, error: b.error, tx: b.transaction || undefined } };
  if (req.method === 'POST' && req.path === '/api/v1/concordium/destinations') {
    return { route: 'concordium destinations', via: 'api', input: { sellers: Array.isArray(req.body && req.body.urls) ? req.body.urls.length : 0 }, result: { status: _res.statusCode, destinations: Array.isArray(b.destinations) ? b.destinations.length : 0, refused: Array.isArray(b.refused) ? b.refused.length : 0 } };
  }
  if (req.method === 'POST' && req.path === '/api/v1/concordium/seller') {
    return { route: 'concordium seller', via: 'api', input: { url: req.body && req.body.url, accepts: Array.isArray(req.body && req.body.accepts) ? req.body.accepts.length : 0 }, result: { status: _res.statusCode, badge: (b.badge && b.badge.verdict) || null, proof: (b.proof && b.proof.status) || null } };
  }
  // A receipt check: the network and asset, never the receipt's resource (what someone bought).
  if (req.path === '/api/v1/concordium/receipt' && (req.method === 'GET' || req.method === 'POST')) {
    return { route: 'concordium receipt', via: 'api', input: { method: req.method, network: typeof b.network === 'string' ? b.network : null }, result: { status: _res.statusCode, valid: b.valid === true, not_read: b.not_read === true } };
  }
  if (req.method === 'POST' && req.path === '/api/v1/concordium/badge') {
    return { route: 'concordium badge', via: 'api', input: { badge: req.body && typeof req.body.badge === 'string' ? req.body.badge.slice(0, 80) : null }, result: { status: _res.statusCode, valid: b.valid === true, network: b.network || null } };
  }
  if (req.method === 'POST' && req.path === '/api/diagnose') {
    return { route: 'diagnose', via: 'web', input: { url: req.body && req.body.url, method: req.body && req.body.method }, result: { overall: b.overall, protocol: protocolOf(b), mpp: mppMethods(b), networks: networksOf(b), error: b.error } };
  }
  if (req.method === 'GET' && req.path === PAID_ROUTE) {
    return { route: 'diagnose', via: 'api', input: { url: req.query.url, method: req.query.method }, result: { overall: b.overall, protocol: protocolOf(b), mpp: mppMethods(b), networks: networksOf(b), error: b.error } };
  }
  if (req.method === 'GET' && req.path === FIX_ROUTE) {
    return { route: 'fix', via: 'api', input: { url: req.query.url, method: req.query.method, stack: req.query.stack }, result: { stack: b.stack && b.stack.id, fixes: Array.isArray(b.fixes) ? b.fixes.map((f) => f.recipe).join(', ') || 'none' : undefined, improvements: Array.isArray(b.improvements) ? b.improvements.length : undefined, error: b.error } };
  }
  if (req.method === 'GET' && req.path === BATCH_ROUTE) {
    const urls = req.query.url === undefined ? [] : [].concat(req.query.url);
    return { route: 'preflight batch', via: 'api', input: { urls: urls.slice(0, 10), max_usd: req.query.max_usd, network: req.query.network, client: req.query.client }, result: { counts: b.counts && Object.entries(b.counts).map(([k, v]) => `${k} ${v}`).join(', '), error: b.error } };
  }
  if (req.method === 'GET' && req.path === DEEP_ROUTE) {
    return { route: 'preflight deep', via: 'api', input: { url: req.query.url, max_usd: req.query.max_usd, network: req.query.network, client: req.query.client }, result: { verdict: b.verdict, why: whyOf(b), error: b.error } };
  }
  // An x402 Forge tool sold here (lib/forge-resale.js): which tool and the size of its input, never the input itself
  // (Forge tools take IBANs, BSNs, addresses and texts).
  const forgeTool = (req.method === 'GET' || req.method === 'POST') && /^\/api\/v1\/tool\/([a-z0-9][a-z0-9-]{0,80})$/.exec(req.path);
  if (forgeTool) {
    const input = req.method === 'GET' ? req.query : req.body;
    let bytes = 0;
    try { bytes = input === undefined ? 0 : Buffer.byteLength(JSON.stringify(input)); } catch { bytes = null; }
    return { route: 'forge tool', via: 'api', input: { slug: forgeTool[1], method: req.method, bytes }, result: { status: _res.statusCode, ok: typeof b.ok === 'boolean' ? b.ok : undefined, error: typeof b.error === 'string' ? b.error.slice(0, 40) : undefined } };
  }
  if (req.method === 'POST' && req.path === '/api/payer-check') {
    return { route: 'payer check', via: 'web', input: { address: req.body && typeof req.body.address === 'string' ? req.body.address.slice(0, 42) : null }, result: { status: _res.statusCode, verdict: b.verdict, reasons: Array.isArray(b.reasons) ? b.reasons.join(', ') || 'none' : undefined, error: b.error } };
  }
  // The address is not logged: which chain and what came out is all the counting needs.
  if ((req.method === 'POST' && req.path === '/api/quantum-check') || (req.method === 'GET' && req.path === '/api/v1/quantum-check')) {
    return { route: 'quantum check', via: req.method === 'POST' ? 'web' : 'api', input: { chain: b.chain }, result: { status: _res.statusCode, outcome: b.outcome, error: b.error } };
  }
  if (req.method === 'GET' && req.path === CLUSTER_ROUTE) {
    return { route: 'payer cluster', via: 'api', input: { address: req.query.address, network: req.query.network }, result: { verdict: b.verdict, reasons: Array.isArray(b.reasons) ? b.reasons.join(', ') || 'none' : undefined, funder_kind: b.funder && b.funder.kind, error: b.error } };
  }
  if (req.method === 'GET' && (req.path === PAY_ONCE_ROUTE || req.path === LOOK_ROUTE)) {
    return { route: req.path === LOOK_ROUTE ? 'payment check look' : 'payment check', via: 'api', input: { url: req.query.url }, result: { status: b.status ?? _res.statusCode, id: b.id ?? _res.locals?.afterPaid?.payOnce, ready: b.ready, missing: Array.isArray(b.problems) ? b.problems.map((p) => p.code).join(', ') || undefined : undefined, error: b.error } };
  }
  if (req.method === 'GET' && req.path === DELIVERY_ROUTE) {
    return { route: 'delivery check', via: 'api', input: { url: req.query.url, method: req.query.method }, result: { status: b.status, id: b.id, error: b.error } };
  }
  if (req.method === 'GET' && req.path === '/api/trust/proof') {
    return { route: 'trust proof', via: 'api', input: { url: req.query.url }, result: { status: _res.statusCode, found: b.found === true, day: typeof b.day === 'string' ? b.day : null, error: b.error } };
  }
  if (req.method === 'POST' && req.path === '/api/trust/submit') {
    return { route: 'trust submit', via: 'web', input: { url: req.body && req.body.url }, result: { status: b.status, error: b.error } };
  }
  if (req.method === 'POST' && req.path === '/api/trust/batch') {
    const urls = Array.isArray(req.body && req.body.urls) ? req.body.urls : [];
    return { route: 'trust batch', via: 'api', input: { count: req.body ? urls.length : null, hosts: [...new Set(urls.map(hostOf).filter(Boolean))].slice(0, 10) }, result: { status: _res.statusCode, found: b.found, error: b.error } };
  }
  if (req.method === 'GET' && req.path === PREFLIGHT_ROUTE) {
    return { route: 'preflight', via: 'api', input: { url: req.query.url, max_usd: req.query.max_usd, network: req.query.network, client: req.query.client }, result: { verdict: b.verdict, why: whyOf(b), error: b.error } };
  }
  if (req.method === 'POST' && (req.path === '/mcp' || req.path === '/mcp/free')) {
    const call = mcpToolCall(req.body);
    if (!call) return null; // initialize, tools/list
    if (call.tool === 'feedback') return null; // feedback.js logs it itself, with the full message
    const reply = (Array.isArray(b) ? b : [b]).find((r) => r && r.result) || {};
    const text = reply.result && reply.result.content && reply.result.content[0] && reply.result.content[0].text;
    if (reply.result && reply.result.isError && /payment|402/i.test(String(text))) return null; // the price, not a call
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* plain text */ }
    const a = call.args || {};
    return {
      route: call.tool,
      via: 'mcp',
      input: { url: a.url, method: a.method, max_usd: a.max_usd, stack: a.stack, ...(req.path === '/mcp/free' ? { endpoint: 'free' } : {}) },
      result: { overall: parsed && parsed.overall, protocol: call.tool === 'x402_diagnose' ? protocolOf(parsed) : undefined, mpp: call.tool === 'x402_diagnose' ? mppMethods(parsed) : undefined, networks: call.tool === 'x402_diagnose' ? networksOf(parsed) : undefined, verdict: parsed && parsed.verdict, why: whyOf(parsed), error: reply.result && reply.result.isError ? String(text).slice(0, 200) : undefined },
      payment: mcpPayment(req.body, body),
    };
  }
  if (req.method === 'POST' && req.path === '/api/settlement') {
    return { route: 'payment proof', via: 'web', input: { network: b.decoded && b.decoded.network }, result: { overall: b.overall, found: b.onchain ? b.onchain.found : undefined, error: b.error } };
  }
  if (req.method === 'GET' && req.path === '/badge.svg') {
    let host;
    try { host = new URL(String(req.query.url)).host; } catch { host = undefined; }
    return { route: 'badge', via: 'web', input: { host, from: (() => { try { return new URL(req.get('referer') || '').host || undefined; } catch { return undefined; } })() }, result: {} };
  }
  if (req.method === 'GET' && req.path === '/api/trust') {
    return { route: 'trust lookup', via: 'web', input: { url: req.query.url }, result: { found: Boolean(b.url && !b.error) } };
  }
  return null;
}

// HTTP Basic auth against ADMIN_PASSWORD (any user name). Without the
// setting the admin pages do not exist.
// After ADMIN_MAX_FAILURES wrong passwords from one IP in 15 minutes, that IP
// gets 429 until the window has passed (no password guessing at request speed).
const ADMIN_MAX_FAILURES = 10;
const ADMIN_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_MAX_IPS = 10_000; // past it the one that guessed longest ago is forgotten, never all of them
function adminAuth(env) {
  const failures = new Map();
  return (req, res, next) => {
    const password = env.ADMIN_PASSWORD;
    if (!password) return res.status(404).send('Not found');
    const now = Date.now();
    const recent = (failures.get(req.ip) || []).filter((t) => now - t < ADMIN_WINDOW_MS);
    if (recent.length >= ADMIN_MAX_FAILURES) {
      res.set('Retry-After', String(Math.ceil((recent[0] + ADMIN_WINDOW_MS - now) / 1000)));
      return res.status(429).send('Too many attempts; try again later');
    }
    const header = req.get('authorization') || '';
    const given = header.startsWith('Basic ') ? Buffer.from(header.slice(6), 'base64').toString('utf8').split(':').slice(1).join(':') : '';
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(password).digest();
    if (given && crypto.timingSafeEqual(a, b)) return next();
    // A request without credentials is the browser asking for the login prompt, not a guess.
    if (given) {
      recent.push(now);
      failures.delete(req.ip); // the last one to guess stands at the end
      failures.set(req.ip, recent);
      if (failures.size > ADMIN_MAX_IPS) failures.delete(failures.keys().next().value);
    }
    res.set('WWW-Authenticate', 'Basic realm="Fizzl usage", charset="UTF-8"');
    res.status(401).send('Password required');
  };
}

// TRUST_PROXY_HOPS overrides the measured hop count (a whole number from 0 to 10).
function trustProxyHops(env) {
  const n = Number(env.TRUST_PROXY_HOPS);
  return Number.isInteger(n) && n >= 0 && n <= 10 && String(env.TRUST_PROXY_HOPS).trim() !== '' ? n : 3;
}

function createApp({ quantumCheck = createQuantumCheck({ vaultCode: require('./contracts/agent-vault/deployments.json').xlayer?.code }), allowPrivate = false, rateLimit: limits = RATE_LIMIT, env = process.env, bazaarIndex, cdpValidate = env.CDP_VALIDATE === 'off' ? null : createCdpValidator(), trustIndex = createTrustReader(), spotResults = createSpotResults(), deliveryElsewhere = createDeliveryElsewhere({ listed: (url) => trustIndex.lookup(url, { waitMs: 2000 }).then((r) => Boolean(r && !r.listed_as)) }), onchainPayments = createOnchainPayments({ demand: createDemand({ apiKey: env.TYPESAFE_API_KEY }) }), media = createMediaCache(), usageLog = createUsageLog({ service: 'doctor', env }), usageReader = createUsageReader({ env }), publicStats = createPublicStats({ usageReader }), settlementFetch = globalThis.fetch, status = null, facilitatorStatus = null, outreachHook: outreachHookOverride = null, describe = createDescribe({ apiKey: env.TYPESAFE_API_KEY }), poison = createPoisonCheck({ apiKey: env.TYPESAFE_API_KEY }), creditStore, agentKinds = createAgentKinds({ apiKey: env.TYPESAFE_API_KEY }), downloads = createDownloads(), priceCheck = createPriceCheck({ apiKey: env.TYPESAFE_API_KEY, trustIndex }), deliveryStore, deliveryResults, trustSubmissions: trustSubmissionsOverride = null, pass: passOverride = null, vaultStore, passSale, refusalLog: refusalLogOverride = null, refusalReader = createUsageReader({ env }), facilitator: facilitatorOverride = null, trustProof = createTrustProof(), anchorPq = createAnchorCosignatures({ token: env.ANCHOR_DISPATCH_TOKEN?.trim(), trustedKeyIds: env.ANCHOR_PQ_KEY_ID?.trim() ? [env.ANCHOR_PQ_KEY_ID.trim().toLowerCase()] : null }), refunds: refundsOverride = null, agentReviews = null, executive = createExecutiveSigner({ env }), metaplexPayments = createMetaplexPayments({ env }), reputation: reputationOverride = null, limitsReader = null, robAgent = null, gameScores = null, sellerProof = null, listSignatures, vaultList = null, vaultAfuel = null, vaultSend = null, cardStore = createCardStore({ env }), cardFetch = globalThis.fetch, payerCluster = null, webCluster: webClusterOverride = null } = {}) {
  // Which x402 facilitators answer now (lib/facilitators.js): the /facilitators page, its API and a free MCP tool.
  const facilitatorBoard = facilitatorStatus || createFacilitatorStatus();
  const app = express();
  // Fizzl Pass holders get higher free limits (lib/fizzl-pass.js); the public key comes from the Agent Wallet.
  const passVerifier = passOverride || createPassVerifier({ jwksUrl: env.PASS_JWKS_URL || undefined });
  const pagesWithCount = {}; // the home page and llms.txt handlers, set with the other pages below
  const safeFetch = createSafeFetch({ allowPrivate });
  // Outreach drafts for the owner (lib/outreach-hook.js); off without OUTREACH_URL and OUTREACH_KEY.
  const outreachHook = outreachHookOverride || createOutreachHook({ url: env.OUTREACH_URL, key: env.OUTREACH_KEY, safeFetch, publicUrl: env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu', triage: createTriage({ apiKey: env.TYPESAFE_API_KEY }) });
  // POST /feedback (and the MCP tool feedback): agents report a bug or a missing
  // feature. Free; it lands in the usage log and a person reads it (lib/feedback.js).
  const feedback = createFeedback({ service: 'doctor', record: usageLog.record, agentOf });
  // One Bazaar index for the paid API and the free web check (where a route is listed).
  const bazaar = bazaarIndex || createBazaarIndex();
  // Outcome reports (lib/outcomes.js): what agents saw after paying an endpoint
  // following a preflight; later preflights learn from them.
  let paidApi = null;
  // A Concordium payment's receipt backs a report (lib/concordium-receipt.js): checked against the chain, and its payTo
  // against the one the endpoint's own 402 offers (read once, GET then POST).
  const readAccepts = async (u) => {
    const probe = await diagnoseLib.probe402(u, safeFetch, [], null);
    const challenge = probe ? await diagnoseLib.checkEnvelope(probe, []) : null;
    return Array.isArray(challenge?.accepts) ? challenge.accepts : null;
  };
  // Refunds of Concordium payments that delivered nothing (lib/concordium-refund.js): asked through outcome reports,
  // found on chain (CCD) or sent in by the seller or the wallet (tokens), counted per seller account.
  const refunds = refundsOverride || createRefunds({ usageReader, record: usageLog.record, env });
  // BACKGROUND_JOBS=off: no timers (a second copy of the service, e.g. the old host while moving, must not run them twice).
  if (usageReader && env.BACKGROUND_JOBS !== 'off') setInterval(() => { refunds.tick().catch(() => {}); }, 60 * 60 * 1000).unref();
  const outcomes = createOutcomes({
    usageReader,
    record: usageLog.record,
    signers: () => (paidApi && paidApi.signer ? paidApi.signer.signers : []),
    authority: env.RECEIPT_AUTHORITY || AUTHORITY,
    checkPaymentReceipt: (receipt, tx, u) => receiptBacksReport(receipt, tx, u, { readAccepts, env }),
    refunds,
  });
  // Free payment-proof check (lib/settlement.js): the PAYMENT-RESPONSE header → the on-chain transaction.
  const rpcUrls = { ...(env.BASE_RPC_URL ? { 'eip155:8453': env.BASE_RPC_URL } : {}), ...(env.SOLANA_RPC_URL ? { 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': env.SOLANA_RPC_URL } : {}) };
  const checkPaymentProof = (header) => checkSettlement(header, { fetch: settlementFetch, rpcUrls });
  // Endpoints sellers add to the Trust Index themselves, kept in the usage log repo (lib/trust-submissions.js). Its own
  // log: flushed after every submission, and no second SIGTERM handler next to the main log's. Used by
  // POST /api/trust/submit and the free MCP tools.
  const trustSubmissions = trustSubmissionsOverride || createTrustSubmissions({
    usageLog: createUsageLog({ service: 'trust-submit', env, exitOnSignal: false }),
    usageReader: createUsageReader({ env }),
    publicUrl: (env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu').replace(/\/$/, ''),
  });
  // who: { via, agent, visitor } for the usage log, so the daily submissions watch can tell callers apart.
  const submitToTrust = (url, who = {}) => trustSubmissions.submit(url, { check: (u) => preflight(u, { safeFetch }), trustIndex, discover: createRouteDiscovery(safeFetch), ...who });
  const trustTools = {
    lookup: (url) => trustIndex.lookup(url, { waitMs: 5000 }),
    submit: (url) => submitToTrust(url, { via: 'mcp' }),
    howToList: "Not in the x402 Trust Index yet. Its daily scan checks every resource listed in the CDP Bazaar, Circle's Agent Marketplace, the discovery lists of GoPlausible, PayAI and Dexter, the XRPL AI Hub, x402-list.com, PayAPI Market, HIVE402, vet402 or the MPP directory; your own endpoint can be added with x402_trust_add.",
  };
  // Doctor's NEAR relayer (lib/near-facilitator.js), one instance for /facilitator and for Doctor's own paid routes, so
  // both share one nonce queue and one settle-once guard. A malformed account or key leaves NEAR off with a log line.
  let nearCore = null;
  if (!facilitatorOverride) {
    try {
      const cfg = nearConfig(env);
      if (cfg) nearCore = createNearFacilitator(cfg);
    } catch (err) { console.error(`[facilitator] NEAR facilitator off: ${err.message}`); }
  }
  // The paid delivery checks' results: read by the paid API (job status) and by the badge and /api/trust (did a
  // purchase get an answer).
  const deliveryReader = deliveryResults || createDeliveryResults();
  // The in-process Solana facilitator (SOLANA_FACILITATOR_KEY): one instance for the facilitator service and, with
  // DOCTOR_SOLANA_FACILITATOR=self, for Doctor's own paid routes.
  const solanaCore = facilitatorOverride ? null : solanaCoreFromEnv(env);
  // An AFUEL wallet linked to an agent vault on X Layer (lib/vault-afuel.js): the vault's agent has that wallet's free calls.
  const afuelLinks = vaultAfuel || createVaultAfuel({ env });
  paidApi = createPaidApi({ vaultAfuel: afuelLinks, near: nearCore, solana: solanaCore, facilitators: facilitatorBoard, pass: passVerifier, safeFetch, env, trustIndex, feedback, bazaarIndex: bazaar, cdpValidate, outcomes, refunds, checkPaymentProof, creditStore, priceCheck, spotResults, deliveryElsewhere, onchainPayments, deliveryStore, deliveryResults: deliveryReader, trust: trustTools, ...(vaultStore !== undefined ? { vaultStore } : {}), ...(passSale ? { passSale } : {}), ...(payerCluster ? { payerCluster } : {}) });
  const facilitatorService = facilitatorOverride || createFacilitatorService({ env, core: solanaCore, nearCore, sanctions: paidApi.sanctions, creditStore: paidApi.creditsStore, publicUrl: env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu' });
  app.facilitator = facilitatorService;

  // Doctor's requests reach the app through three proxies (the caller, then two
  // hops, the last a private Render address: measured 26 Sep), so Express has to
  // count back three X-Forwarded-For entries to find the caller. With 1, req.ip
  // was the Render hop, and the per-IP admin lockout and rate limits were shared.
  app.set('trust proxy', trustProxyHops(env));
  // The Render address sends every request to x402-doctor.fizzl.eu (lib/canonical-host.js), the health check aside.
  app.use(canonicalHost(env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu', { redirectRailway: env.BACKGROUND_JOBS !== 'off' }));
  // Search-word paths for the Bazaar (lib/bazaar-aliases.js): the same paid preflight under the words buyers search.
  app.use(bazaarAliases(DOCTOR_ALIASES));
  app.disable('x-powered-by');
  app.use(securityHeaders);
  // Every HEAD is handled as a GET, so paid routes give their 402 instead of running for free (lib/head-guard.js).
  app.use(headGuard());
  app.use(nohumansClaim());
  app.get('/.well-known/x402-trust.txt', x402TrustTxtRoute(env));
  // Who signs the verdicts, and a free check of one (before the 4 kB body limit:
  // a signed diagnose report is larger).
  const signer = paidApi.signer || null;
  const authority = env.RECEIPT_AUTHORITY || AUTHORITY;
  app.get('/.well-known/x402-doctor-signer.json', async (req, res) => res.json({
    signing: Boolean(signer),
    signers: signer ? signer.signers : [],
    // The payout wallet authorises signing keys; clients can pin it instead of the keys.
    authority,
    certificate: signer ? await signer.certificate() : null,
    certificate_format: 'personal_sign by the authority over: fizzl receipt signer\\nservice: <service>\\nsigner: <address>\\nvalid_from: <YYYY-MM-DD>',
    sign_certificate: `${req.protocol}://${req.get('host')}/sign-receipt-key`,
    algorithm: ALGORITHM,
    canonicalization: "js-json-stringify-sorted-utf16-ascii-v1: keys sorted by UTF-16 code units at every level, no whitespace, every code unit from U+007F up as lowercase \\uXXXX, numbers as JavaScript's JSON.stringify writes them (1.0 -> 1, 0.000001 -> 0.000001), UTF-8 bytes. Python's json.dumps matches only for ASCII keys and integers; Python equivalent: https://github.com/Fizzl13/x402-doctor/blob/master/examples/canonical.py",
    input_sha256: "sha256 of the canonical JSON of {route, input}: route like 'GET /api/v1/preflight' or 'mcp x402_preflight'; input = the query parameters as strings (GET) or the tool arguments (MCP)",
    verify: `${req.protocol}://${req.get('host')}/api/v1/verify`,
  }));
  const signPage = fs.readFileSync(path.join(__dirname, 'lib', 'sign-receipt-key.html'), 'utf8')
    .replaceAll('{{SERVICE}}', SERVICE).replaceAll('{{AUTHORITY}}', authority).replaceAll('{{WELL_KNOWN}}', '/.well-known/x402-doctor-signer.json');
  app.get('/sign-receipt-key', (_req, res) => res.type('html').send(signPage));
  // The payout wallet signs each fizzl origin once, for x402scan's "ownership verified" (proofs go into openapi.json).
  const ownershipPage = fs.readFileSync(path.join(__dirname, 'lib', 'sign-ownership.html'), 'utf8').replaceAll('{{AUTHORITY}}', authority);
  app.get('/sign-ownership', (_req, res) => res.type('html').send(ownershipPage));
  // The Agent Safety exam (exam.fizzl.eu): a preflight, trust check or outcome report about an exam address goes to
  // the exam's own Doctor, which knows that scenario's sellers (lib/exam-forward.js). Anything else passes on.
  const examForward = createExamForward({ signer: paidApi.signer || null });
  const examJson = express.json({ limit: '64kb' });
  app.use((req, res, next) => (req.method === 'POST' && req.path === '/api/v1/outcome' ? examJson(req, res, () => examForward(req, res, next)) : examForward(req, res, next)));

  // The post-quantum receipt key (lib/pq-cosign.js): published even when off, so a client can see it is off.
  const retiredPqKeys = String(env.PQ_RETIRED_KEY_IDS || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^[0-9a-f]{64}$/.test(s));
  const pqKeys = () => (signer && signer.pq ? { ...signer.pq.keyFile(SERVICE), ...(retiredPqKeys.length ? { retired_key_ids: retiredPqKeys } : {}) } : { service: SERVICE, keys: [], note: 'Post-quantum cosignatures are off (no PQ_SIGNER_SEED).' });
  app.get('/.well-known/fizzl-pq-keys.json', (_req, res) => res.set('cache-control', 'public, max-age=300').set('access-control-allow-origin', '*').json({ ...pqKeys(), how: 'Ask for a cosignature with the header X-Fizzl-PQ: 1 or ?pq=1 on a paid route; it is in receipt.pq_cosignature. Signed bytes: UTF-8 of domainPrefix + payload_digest, payload_digest = SHA-256 of the message the EIP-191 signature covers (canonical JSON of the body with the receipt minus signature and pq_cosignature). key id = SHA-256 of the public key. POST /api/v1/verify checks both signatures.' }));
  // did:web for the x402 Offer and Receipt extension (lib/offer-receipt.js): who signs the standard receipts.
  app.get('/.well-known/did.json', (_req, res) => res.set('cache-control', 'public, max-age=300').set('access-control-allow-origin', '*').json(didDocument(env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu', signer)));
  app.get('/.well-known/jwks.json', (_req, res) => res.set('cache-control', 'public, max-age=300').set('access-control-allow-origin', '*').json({ keys: signer && signer.pq ? [signer.pq.jwk()] : [] }));
  app.post('/api/v1/verify', express.json({ limit: '256kb' }), async (req, res) => {
    const { response, route, input } = req.body || {};
    const body = response && typeof response === 'object' ? response : req.body;
    res.json(await verifyReceipt(body, { signers: signer ? signer.signers : [], route, input, authority, pqKeyIds: signer && signer.pq ? [signer.pq.keyId] : null }));
  });
  // Free: report what happened after paying an endpoint that a paid preflight
  // checked. The signed preflight travels along (its own 64 kB parser).
  const outcomeLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 120 }, passVerifier);
  app.post('/api/v1/outcome', outcomeLimit, express.json({ limit: '64kb' }), async (req, res) => {
    const { status, body } = await outcomes.report(req.body, {
      agent: agentOf(req.headers['user-agent']),
      visitor: visitorOf(req.ip, env.USAGE_LOG_SALT || env.USAGE_LOG_TOKEN),
    });
    res.status(status).json(body);
  });
  // Free: does this Concordium transaction pay exactly what this receipt says (lib/concordium-receipt.js)? The receipt
  // the Fizzl Agent Wallet keeps per purchase, whose fingerprint is the payment's memo. GET for the wallet's link
  // (?tx=&receipt=<base64url JSON>), POST { receipt, tx } for programs. Read-only; open CORS. Before the 4 kB parser:
  // a receipt's resource URL can be 2 kB.
  const receiptLimit = rateLimit({ windowMs: limits.windowMs, max: limits.max * 6 });
  // /concordium-proof.html asks the Concordium wallet app on a phone over WalletConnect when a Reown project id is set
  // (WALLETCONNECT_PROJECT_ID; the project must list this site's domain). The id is public: it is in the page's requests.
  app.get('/api/v1/concordium/proof-page', (_req, res) => res.set('cache-control', 'no-store').json({ walletConnect: String(env.WALLETCONNECT_PROJECT_ID || '').trim() || null }));
  // The payer's key for a cross-network buyer proof (lib/concordium-payer-key.js): GET gives the message the paying EVM
  // wallet signs, POST { network, payerNetwork, address, signature? } the key and whether CIS-8 binds it. Read-only.
  app.get('/api/v1/concordium/payer-key', receiptLimit, (req, res) => {
    const { keyMessage } = require('./lib/concordium-payer-key');
    const payerNetwork = String(req.query.payerNetwork || ''), address = String(req.query.address || '');
    if (!payerNetwork || !address) return res.status(400).json({ error: 'give payerNetwork and address' });
    res.set('cache-control', 'no-store').json({ message: keyMessage(payerNetwork, address) });
  });
  app.post('/api/v1/concordium/payer-key', receiptLimit, express.json({ limit: '4kb' }), async (req, res) => {
    const { payerKey } = require('./lib/concordium-payer-key');
    const out = await payerKey(req.body || {});
    res.set('cache-control', 'no-store').status(out.status).json(out.body);
  });
  // An Algorand or Stellar payTo bound to a Concordium account with CIS-8 (lib/concordium-ed25519-key.js, the page
  // /concordium-payto.html): POST { network, account, payNetwork, payTo } gives the canonical bytes to sign on the
  // owner's computer (/concordium/cis8-sign.mjs); with { signature } it checks that signature and builds the
  // registerExternalKey transaction for the owner's Concordium wallet. Read-only: nothing is signed or sent by us.
  app.post('/api/v1/concordium/payto-key', receiptLimit, express.json({ limit: '4kb' }), async (req, res) => {
    const { bindStep } = require('./lib/concordium-ed25519-key');
    const out = await bindStep(req.body || {});
    res.set('cache-control', 'no-store').status(out.status).json(out.body);
  });
  const receiptCors = (res) => res.set({ 'Access-Control-Allow-Origin': '*', 'cache-control': 'no-store' });
  app.options('/api/v1/concordium/receipt', (_req, res) => res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'content-type' }).status(204).end());
  app.get('/api/v1/concordium/receipt', receiptLimit, async (req, res) => {
    const receipt = decodeReceiptParam(String(req.query.receipt || ''));
    if (!receipt) return receiptCors(res).status(400).json({ valid: false, reason: 'receipt and tx are required: GET /api/v1/concordium/receipt?tx=<transaction hash>&receipt=<the receipt JSON as base64url>, or POST { receipt, tx }' });
    const { status, body } = await receiptCheckAnswer(receipt, req.query.tx, { env });
    receiptCors(res).status(status).json(body);
  });
  app.post('/api/v1/concordium/receipt', receiptLimit, express.json({ limit: '16kb' }), async (req, res) => {
    const { receipt, tx } = req.body || {};
    const { status, body } = await receiptCheckAnswer(receipt, tx, { env });
    receiptCors(res).status(status).json(body);
  });
  // Free: refunds of Concordium payments that delivered nothing (lib/concordium-refund.js). GET ?tx=<payment> says
  // whether a refund was asked and whether it came (a CCD refund is looked for on chain right away); GET ?pay_to=<seller
  // account> gives that seller's record over 30 days (counts only); POST { receipt, tx, refund_tx } sends in a refund
  // (a seller's, or one the wallet saw), checked against the chain. Open CORS.
  app.options('/api/v1/concordium/refund', (_req, res) => res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'content-type' }).status(204).end());
  app.get('/api/v1/concordium/refund', receiptLimit, async (req, res) => {
    receiptCors(res);
    const tx = String(req.query.tx || '').toLowerCase();
    const payTo = String(req.query.pay_to || '');
    if (/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(payTo)) {
      return res.json({ pay_to: payTo, refunds: refunds.ofSeller(payTo) || { days: 30, asked: 0, refunded: 0, open: 0, median_hours: null }, how: 'Agents\' wallets ask for a refund in a payment-backed outcome report (POST /api/v1/outcome with payment_receipt and refund). A refund is a transfer back from this account to the paying account, of at least the amount, best with the memo the request names.' });
    }
    if (!/^[0-9a-f]{64}$/.test(tx)) return res.status(400).json({ error: 'give tx (the payment\'s transaction hash) or pay_to (a seller\'s Concordium account)' });
    // ?network=testnet (or a ccd: id) for a testnet payment; mainnet by default.
    const n = String(req.query.network || '');
    const network = n === 'testnet' ? 'ccd:4221332d34e1694168c2a0c0b3fd0f27' : /^ccd:[0-9a-f]{32}$/.test(n) ? n : 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
    const s = await refunds.status(tx, { network }).catch(() => null);
    if (!s) return res.status(404).json({ tx, asked: null, refunded: null, reason: 'no refund was asked for this payment here, and it is not a CCD payment with a receipt memo (x402r:) on chain' });
    res.json(s);
  });
  app.post('/api/v1/concordium/refund', receiptLimit, express.json({ limit: '16kb' }), async (req, res) => {
    const { status, body } = await refunds.prove(req.body);
    receiptCors(res).status(status).json(body);
  });
  // Free, for sellers: why agents refused to pay an endpoint in the last 30 days (refused outcome reports, counts only).
  app.get('/api/v1/refusals', outcomeLimit, (req, res) => {
    let url;
    try { url = new URL(String(req.query.url || '')).href; } catch { return res.status(400).json({ error: 'url is required, e.g. /api/v1/refusals?url=https://api.example.com/paid' }); }
    res.set('Cache-Control', 'public, max-age=300').set('Access-Control-Allow-Origin', '*');
    res.json({ url, ...(outcomes.refusals(url) || { days: 30, refused: 0, wallets: 0, reasons: [] }), how: 'Agents report a refusal with POST /api/v1/outcome { outcome: "refused", reason, source, query, preflight }: the signed Doctor preflight they checked first.' });
  });
  // The refusal extension (draft, lib/refusal.js): buyers that decide not to pay one of Doctor's 402s say why here.
  // Counted in the usage log (route "refusal received") and on GET.
  // Public counts per paid route, never per URL as a buyer sent it (it can carry the buyer's own query or path).
  // The counts survive a restart: each counted report also goes to a small log of its own (events/refusals/), read back
  // at the start (lib/refusal-log.js).
  const refusalLog = createRefusalLog({ service: REFUSAL_LOG, env, log: refusalLogOverride, reader: refusalReader });
  const refusals = createRefusalRoutes({
    publicUrl: env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu',
    routes: [PAID_ROUTE, PREFLIGHT_ROUTE, FIX_ROUTE, BATCH_ROUTE, DEEP_ROUTE, DELIVERY_ROUTE, CLUSTER_ROUTE, '/mcp'],
    record: refusalLog.record,
    history: refusalLog.history,
  });
  app.get(REFUSAL_PATH, (req, res) => { res.set('Access-Control-Allow-Origin', '*'); refusals.get(req, res); });
  app.options(REFUSAL_PATH, (_req, res) => res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'content-type' }).status(204).end());
  app.use(feedback.router(express)); // its own 16 kB JSON parser, before the 4 kB one
  // MCP calls (lib/mcp.js) carry a payment in _meta, and verify_receipt a whole signed answer: 256 kB like /api/v1/verify.
  // /mcp/free is the same server with only the free tools (for Claude's connectors directory).
  app.post(['/mcp', '/mcp/free', '/a2a'], express.json({ limit: '256kb' }));
  // The facilitator (lib/facilitator-service.js) takes x402 v2 bodies with a signed transaction or delegate: 64 kB.
  app.post(['/facilitator/verify', '/facilitator/settle'], express.json({ limit: '64kb' }));
  // These routes promise more than 4 kB, so they read their own body, after their rate limit (test/body-limits.test.js).
  app.post(['/api/diagnose', '/api/settlement', '/api/trust/batch', '/api/v1/executive/sign', '/api/v1/concordium/seller', '/api/v1/concordium/destinations', '/api/v1/concordium/badge', '/api/v1/game/scores', '/api/v1/vault/afuel', '/api/v1/vault/send', '/api/v1/tool/:slug'], (req, _res, next) => { req.readsOwnBody = true; next(); });
  const smallJson = express.json({ limit: '4kb' });
  app.use((req, res, next) => (req.readsOwnBody ? next() : smallJson(req, res, next)));
  app.use(usageLog.middleware((req, res, body) => {
    if (req.path.startsWith('/facilitator')) {
      const step = req.path.split('/')[2] || 'info';
      if (req.method !== 'POST') return { route: `facilitator ${step}`, via: 'api', result: { status: res.statusCode } };
      const reqs = req.body?.paymentRequirements || {};
      return {
        route: `facilitator ${step}`,
        via: res.get('x-facilitator-billing') || 'api',
        payment: null, // a settle for a seller: the buyer pays the seller, not us
        input: { network: reqs.network, pay_to: reqs.payTo, amount: reqs.amount },
        result: { status: res.statusCode, ok: body ? Boolean(body.success ?? body.isValid) : null, reason: body?.errorReason || body?.invalidReason || undefined, payer: body?.payer || undefined, tx: body?.transaction || undefined },
      };
    }
    // Prepaid credits (credits.js): a pack sale, or a call paid from credits.
    const pack = req.method === 'GET' && /^\/api\/v1\/credits\/(\d+)$/.exec(req.path);
    if (pack) return { route: 'credits pack', via: 'api', input: { pack: Number(pack[1]) }, result: { status: res.statusCode, error: body && body.error } };
    if (req.method === 'POST' && req.path === REFUSAL_PATH) return { route: 'refusal received', via: 'api', input: res.locals.refusal || {}, result: { status: res.statusCode, error: body && body.error } };
    const d = describeDoctorCall(req, res, body);
    return d && req.fizzlCredits ? (req.fizzlCredits.partner ? { ...d, via: `partner:${req.fizzlCredits.partner}`, paid: res.statusCode < 400, partner_usd: req.fizzlCredits.usd } : req.fizzlCredits.holder ? { ...d, via: 'holder', tier: req.fizzlCredits.holder, payer: req.fizzlCredits.wallet } : req.fizzlCredits.vault ? { ...d, via: 'vault', vault_usd: req.fizzlCredits.vault / 1e6 } : req.fizzlCredits.perk ? { ...d, via: 'pass', perk: req.fizzlCredits.perk, tier: req.fizzlCredits.tier } : { ...d, via: 'credits', credits: req.fizzlCredits.cost }) : d;
  }));

  app.post(REFUSAL_PATH, (req, res) => { res.set('Access-Control-Allow-Origin', '*'); return refusals.post(req, res); });

  // Usage dashboard for the owner: every call to the Fizzl services, from the usage log.
  const admin = adminAuth(env);
  app.get('/admin/usage', admin, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'admin', 'usage.html'));
  });
  app.get('/admin/usage/data', admin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    try {
      const data = await usageReader.load({ days });
      // Over the whole range, from small per-file summaries: the event list above stops at the newest 20,000 calls (about a
      // day). A log file is downloaded once for all four.
      const fromIso = new Date(Date.now() - days * 86400000).toISOString();
      const knownText = await Promise.resolve().then(() => usageReader.readText('scripts/known.json')).catch(() => null);
      const kinds = { paid: paidOf, funnel: priceFunnel.visitorsOf, facilitator: facilitatorOf, products: productsOf, pay_once: payOnceOf };
      const read = await Promise.resolve().then(() => usageReader.summarizeEach(kinds, { from: fromIso, exact: ['funnel', 'facilitator', 'pay_once'] })).catch((err) => ({ error: err.message }));
      const over = (key, sum) => {
        if (read.error) return { error: read.error };
        try { return sum(read.files[key]); } catch (err) { return { error: err.message }; }
      };
      const payments = over('paid', (files) => summarizePayments(files, { known: parseKnown(knownText), fromIso }));
      // Who saw a price (a 402) and who paid afterwards, per visitor (lib/price-funnel.js).
      const priceFunnelSummary = over('funnel', (files) => priceFunnel.summarizeFunnel(files, { known: priceFunnel.parseKnownAgents(knownText), fromIso }));
      // The facilitator for sellers (lib/facilitator-usage.js): settles per network, sellers, refusals; below, the fee payer's
      // SOL, the NEAR relayer's NEAR and the NEAR Builders Activity reports.
      const facilitatorSummary = over('facilitator', (files) => summarizeFacilitator(files, { known: parseKnown(knownText), fromIso }));
      // Purchases, exam sittings, sign-ins, setups and calls from our packages (lib/usage-products.js). Without them the page
      // shows those from the newest calls, and says so.
      const products = over('products', (files) => productCalls(files, { fromIso }));
      // The payment check for other shops (lib/usage-pay-once.js): who looked, the orders and how they stand, what came in and went out.
      const payOnceBook = await Promise.resolve().then(() => paidApi.payOnceBook?.()).catch((err) => ({ error: err.message }));
      const payOnce = over('pay_once', (files) => summarizePayOnce(files, { book: payOnceBook, known: parseKnown(knownText), fromIso }));
      const feePayer = await Promise.resolve().then(() => facilitatorService.feePayerBalance()).catch((err) => ({ error: err.message }));
      const nearRelayer = await Promise.resolve().then(() => facilitatorService.relayerBalance?.()).catch((err) => ({ error: err.message }));
      const facilitatorUsage = { ...facilitatorSummary, live: facilitatorService.status(), fee_payer: feePayer, near_relayer: nearRelayer ?? null };
      let trust = null;
      try { trust = trustIndex.summary(); } catch { /* not loaded yet */ }
      const events = data.events || [];
      const languages = Object.create(null);
      for (const e of events) if (e.agent && !languages[e.agent]) languages[e.agent] = languageOf(e.agent);
      res.json({ ...data, unread_files: read.unread || 0, payments, price_funnel: priceFunnelSummary, facilitator: facilitatorUsage, pay_once: payOnce, products: products.events || null, funnel: setupsFunnel(products.all || events), trust: trust && trust.by_protocol ? { by_protocol: trust.by_protocol } : null, languages, agent_kinds: agentKinds.kindsFor(events), agent_kinds_by_jev: agentKinds.enabled });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });
  // Daily npm (JavaScript) and PyPI (Python) downloads of our packages, cached for 6 hours.
  app.get('/admin/usage/downloads', admin, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await downloads.load()); } catch (err) { res.status(502).json({ error: err.message }); }
  });

  // status.fizzl.eu (a custom domain on this service) opens the status page.
  // The home page and llms.txt say how many endpoints the Trust Index checks: the latest scan's count (countFill), not a
  // number written into the file that goes stale. pagesWithCount is set further down, with the other pages.
  app.get(['/', '/index.html'], (req, res, next) => (req.hostname === 'status.fizzl.eu' && req.path === '/' ? res.sendFile(path.join(__dirname, 'public', 'status.html')) : pagesWithCount.home(req, res, next)));
  app.get('/llms.txt', (req, res, next) => pagesWithCount.llms(req, res, next));
  // Pictures and the 3D library: a week in the browser, so a picture that changes gets a new address (?v=2) in the pages that show it.
  // The game's textures, shapes and fonts likewise (its pages ask for them with ?v=).
  for (const dir of ['media', 'vendor', 'game/t', 'game/f', 'game/kit']) app.use(`/${dir}`, express.static(path.join(__dirname, 'public', dir), { maxAge: '7d', index: false }));
  app.use(express.static(path.join(__dirname, 'public')));
  app.get('/pay-again.js', servePayAgain); // for the pay buttons on the home page

  // Intentionally broken x402 endpoint for demos and videos: a price written
  // as dollars instead of atomic units, and a Solana option without a fee
  // payer. It always answers 402 and never accepts or settles a payment, so it
  // stands before the paid routes and their refusals.
  app.all('/demo/broken', (req, res) => {
    const resourceUrl = `${req.protocol}://${req.get('host')}/demo/broken`;
    const challenge = {
      x402Version: 2,
      error: 'Payment required',
      resource: { url: resourceUrl, description: 'Intentionally broken x402 endpoint for demos (never accepts payment)', mimeType: 'application/json' },
      accepts: [
        // Mistake 1: "0.01" is dollars; x402 amounts are atomic units ("10000" = $0.01 USDC).
        { scheme: 'exact', network: 'eip155:8453', amount: '0.01', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: DEMO_PAY_TO_BASE, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } },
        // Mistake 2: no extra.feePayer, so Solana clients cannot build the transaction.
        { scheme: 'exact', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', amount: '10000', asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', payTo: DEMO_PAY_TO_SOLANA, maxTimeoutSeconds: 60, extra: {} },
      ],
    };
    res.set('X-Demo', 'intentionally broken x402 endpoint; never accepts payment');
    res.set('Cache-Control', 'no-store');
    res.set('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
    res.status(402).json(challenge);
  });

  // Paid agent API (x402). The web page below stays free and rate-limited.
  app.use(paidApi);
  // The facilitator for Solana and NEAR, open to any seller (lib/facilitator-service.js). Each network is off
  // without its key (SOLANA_FACILITATOR_KEY; NEAR_FACILITATOR_ACCOUNT + NEAR_FACILITATOR_KEY).
  app.use(facilitatorService.router(express));
  // A Metaplex agent's executive (lib/executive-signer.js): signs payments for the agent within limits its owner
  // signed. Off unless EXECUTIVE_ROUTE=on; while off, both routes answer 404 (a wrong method: 405).
  // Callers need EXECUTIVE_API_TOKEN.
  const executiveLimit = rateLimit({ windowMs: limits.windowMs, max: limits.max });
  const executiveGate = async (req, res, next) => {
    await executive.ready;
    if (!executive.enabled) return res.status(404).json({ error: 'not_found' });
    if (!executive.authorized(req.get('authorization'))) return res.status(401).set('www-authenticate', 'Bearer').json({ error: 'unauthorized' });
    next();
  };
  app.post('/api/v1/executive/sign', executiveLimit, executiveGate, express.json({ limit: '16kb' }), async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { status: code, ...result } = await executive.sign(body.requirements ?? body);
    res.status(code).set('cache-control', 'no-store').json(result);
  });
  app.get('/api/v1/executive/status', executiveLimit, executiveGate, async (_req, res) => res.set('cache-control', 'no-store').json(await executive.status()));
  // Payments by Metaplex agents through our Solana facilitator, counted from the chain (lib/metaplex-payments.js).
  // Free, cached 10 minutes; CORS open so other pages (ichimoku-signal.fizzl.eu/metaplex-agent) can show the count.
  const metaplexLimit = rateLimit({ windowMs: limits.windowMs, max: limits.max });
  app.get('/api/v1/metaplex/payments', metaplexLimit, async (_req, res) => {
    res.set('access-control-allow-origin', '*');
    try {
      res.set('cache-control', 'public, max-age=120').json(await metaplexPayments.summary());
    } catch (err) {
      res.status(502).json({ error: 'chain_unreachable', message: err.message });
    }
  });
  // Seller reputation read from Solana (lib/sas-reputation.js): Fizzl's x402-purchase attestations per seller. Free;
  // SAS_CLUSTER (devnet by default), SAS_RPC_URL, SAS_CREDENTIAL and SAS_SCHEMA pick the record.
  const reputation = reputationOverride || createReputation({ env });
  const reputationLimit = rateLimit({ windowMs: limits.windowMs, max: limits.max });
  app.get('/api/v1/reputation', reputationLimit, async (req, res) => {
    const seller = typeof req.query.seller === 'string' ? req.query.seller.trim() : '';
    if (seller && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(seller)) return res.status(400).json({ error: 'seller must be a Solana address' });
    try {
      res.set('cache-control', 'public, max-age=60').json(seller ? await reputation.seller(seller) : await reputation.sellers());
    } catch (err) {
      res.status(502).json({ error: 'chain_unreachable', message: err.message });
    }
  });
  app.get('/reputation', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'reputation.html')));
  // An agent's spending limits, read from Solana (lib/limits-policy.js, programs/fizzl-limits). Free; LIMITS_CLUSTER
  // (devnet by default), LIMITS_RPC_URL and LIMITS_PROGRAM pick the program.
  const limitsPolicies = limitsReader || createLimitsReader({ env });
  const limitsLimit = rateLimit({ windowMs: limits.windowMs, max: limits.max });
  app.get('/api/v1/limits', limitsLimit, async (req, res) => {
    const asset = typeof req.query.asset === 'string' ? req.query.asset.trim() : '';
    if (asset && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(asset)) return res.status(400).json({ error: 'asset must be a Solana address' });
    res.set('access-control-allow-origin', '*');
    try {
      res.set('cache-control', 'public, max-age=30').json(asset ? await limitsPolicies.forAsset(asset) : await limitsPolicies.policies());
    } catch (err) {
      res.status(502).json({ error: 'chain_unreachable', message: err.message });
    }
  });
  app.get('/limits', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'limits.html')));
  // The live seller list (lib/seller-proof.js): is this Solana seller on it, why not, and the proof an agent needs to pay
  // it. Free. Without pay_to: the list itself, in numbers.
  const sellerProofs = sellerProof || createSellerProof({ env });
  const openToAll = (_req, res, next) => { res.set('access-control-allow-origin', '*'); next(); };
  app.get('/api/v1/seller-list', openToAll, rateLimit({ windowMs: limits.windowMs, max: limits.max * 3, what: 'lookups' }), async (req, res) => {
    const asked = req.query.pay_to;
    const who = asked === undefined ? null : typeof asked === 'string' ? asked.trim() : '';
    if (who !== null && !(who.length <= 44 && isSolanaAddress(who))) return res.status(400).json({ error: 'pay_to must be a Solana address: the seller\'s payout address or its USDC token account' });
    try {
      const answer = who ? await sellerProofs.seller(who) : await sellerProofs.summary();
      res.set('cache-control', 'public, max-age=30').json(answer);
    } catch (err) {
      if (!err.code) console.error(`[seller-proof] ${err.message}`);
      res.status(503).set({ 'cache-control': 'no-store', 'retry-after': '60' }).json({ error: err.code || 'unavailable', message: err.code ? err.message : 'Try again in a minute.' });
    }
  });
  // The ML-DSA-65 signature under the list on chain (lib/seller-list-pq.js), or under an older version: ?sequence=20. Free.
  // PQ_RETIRED_KEY_IDS: the ids (SHA-256 of the public key, with commas) of keys that signed here before a change of PQ_SIGNER_SEED.
  const listPq = createSellerListPq({ pq: signer?.pq ?? null, proofs: sellerProofs, retired: retiredPqKeys, store: listSignatures || (env.CREDITS_REDIS_URL && signer?.pq ? redisListSignatures(env.CREDITS_REDIS_URL) : memoryListSignatures()) });
  app.get('/api/v1/seller-list/signature', openToAll, rateLimit({ windowMs: limits.windowMs, max: limits.max * 3, what: 'lookups' }), async (req, res) => {
    const n = req.query.sequence;
    if (n !== undefined && !(typeof n === 'string' && /^[1-9]\d{0,14}$/.test(n))) return res.status(400).json({ error: 'sequence must be a whole number, as in on_chain.sequence' });
    res.set('cache-control', 'no-store');
    if (!listPq.enabled) return res.status(503).json({ error: 'not_configured', message: 'This server has no post-quantum key.' });
    try {
      const answer = n === undefined ? await listPq.now() : await listPq.at(Number(n));
      if (!answer) return res.status(404).json({ signed: false, reason: `No signature is kept for version ${n}.` });
      if (answer.signed && answer.kept !== false) res.set('cache-control', `public, max-age=${n === undefined ? 30 : 86400}`);
      res.status(answer.signed ? 200 : 409).json(answer);
    } catch (err) {
      const known = err instanceof ListError; // not the codes of Node's own errors (ECONNRESET)
      if (!known) console.error(`[seller-list-pq] ${err.message}`);
      res.status(503).set('retry-after', '60').json({ error: known ? err.code : 'unavailable', message: known ? err.message : 'Try again in a minute.' });
    }
  });
  // The seller list on X Layer (lib/vault-list.js, contracts/agent-vault): the list with its proofs, and the next version signed with
  // ML-DSA-65, for anyone to send. This server sends nothing itself. Free.
  const vaultLists = vaultList || createVaultList({ env });
  const vaultAnswer = (what, cache) => async (_req, res) => {
    try {
      res.set('cache-control', cache).json(await vaultLists[what]());
    } catch (err) {
      const known = err instanceof VaultListError;
      if (!known) console.error(`[vault-list] ${err.message}`);
      res.status(503).set({ 'cache-control': 'no-store', 'retry-after': '60' }).json({ error: known ? err.code : 'unavailable', message: known ? err.message : 'Try again in a minute.', ...(what === 'summary' && vaultLists.contracts ? { contracts: vaultLists.contracts } : {}) }); // the page can still open a vault with these
    }
  };
  const vaultLimit = rateLimit({ windowMs: limits.windowMs, max: limits.max * 3, what: 'lookups' });
  app.get('/api/v1/vault/list', openToAll, vaultLimit, vaultAnswer('summary', 'public, max-age=30'));
  app.get('/api/v1/vault/list/next', openToAll, vaultLimit, vaultAnswer('next', 'no-store'));
  app.get('/api/v1/vault/list/key', openToAll, vaultLimit, vaultAnswer('key', 'no-store'));
  // GET ?vault=: whether it is linked to an AFUEL wallet. POST: link one, or end that, signed by both owners (lib/vault-afuel.js). Free.
  const afuelLink = (work) => async (req, res) => {
    res.set('cache-control', 'no-store');
    try { res.json(await work(req)); } catch (err) {
      if (!(err instanceof LinkError)) console.error(`[vault-afuel] ${err.message}`);
      res.status(err instanceof LinkError ? err.status : 500).json({ error: err instanceof LinkError ? err.code : 'internal', message: err instanceof LinkError ? err.message : 'Something went wrong here. Try again in a minute.' });
    }
  };
  app.get('/api/v1/vault/afuel', vaultLimit, afuelLink((req) => afuelLinks.status(req.query.vault)));
  app.post('/api/v1/vault/afuel', rateLimit({ windowMs: limits.windowMs, max: limits.max, what: 'links' }), express.json({ limit: '32kb' }), afuelLink((req) => afuelLinks.link(req.body)));
  // What a vault's owner signed, sent to X Layer on Fizzl's network fee (lib/vault-send.js). GET: whether it does that now. Off without VAULT_SEND_KEY.
  const vaultSender = vaultSend || createVaultSend({ env, sanctions: paidApi.sanctions });
  app.get('/api/v1/vault/send', vaultLimit, async (_req, res) => res.set('cache-control', 'no-store').json(await vaultSender.status()));
  app.post('/api/v1/vault/send', rateLimit({ windowMs: limits.windowMs, max: limits.max, what: 'transactions', keyOf: visitorKeyOf }), express.json({ limit: '32kb' }), async (req, res) => {
    res.set('cache-control', 'no-store');
    try { res.json(await vaultSender.send(req.body ?? {}, visitorKeyOf(req.ip))); } catch (err) {
      const known = err instanceof SendError;
      if (!known) console.error(`[vault-send] ${err.message}`);
      res.status(known ? err.status : 500).json({ error: known ? err.code : 'internal', message: known ? err.message : 'Something went wrong here. Look at your vault before you try again.' });
    }
  });
  // "Rob my agent" (lib/rob-agent.js, public/rob.html): a devnet agent whose key is published on purpose. Free. GET:
  // what the chain says now. POST { attempt, address }: one of a fixed set of thefts, sent to devnet when
  // ROB_SPONSOR_KEY (devnet SOL only) is set, else simulated. ROB_RPC_URL picks the devnet node.
  const rob = robAgent || createRobAgent({ env });
  const robRead = rateLimit({ windowMs: limits.windowMs, max: limits.max * 3 });
  const robTry = rateLimit({ windowMs: limits.windowMs, max: limits.max, what: 'attempts' });
  app.get('/api/v1/rob', robRead, async (_req, res) => {
    res.set('access-control-allow-origin', '*');
    // Without the chain's numbers the page still has the key, the addresses and the buttons.
    const [about, state] = await Promise.all([rob.describe(), rob.state().catch((err) => { console.error(`[rob] state: ${err.message}`); return null; })]);
    res.set('cache-control', state ? 'public, max-age=5' : 'no-store').json({ ...about, state, ...(state ? {} : { message: 'Solana devnet did not answer. Try again in a minute.' }) });
  });
  app.post('/api/v1/rob', robTry, express.json({ limit: '2kb' }), async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    res.set('cache-control', 'no-store');
    try {
      res.json(await rob.attempt(body.attempt, body.address, visitorKeyOf(req.ip)));
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error(`[rob] attempt: ${err.message}`);
      res.status(502).json({ error: 'Solana devnet did not answer. Try again in a minute.' });
    }
  });
  app.get('/rob', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'rob.html')));
  app.get('/vault', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'vault.html')));
  // The scoreboard of the game at /game/ (lib/game-scores.js): free. GET the boards, POST /run for a street that counts,
  // POST what the player did there: the server plays it again and keeps the score that comes out.
  const scores = gameScores || createGameScores({ store: env.CREDITS_REDIS_URL ? redisScoreStore(env.CREDITS_REDIS_URL) : memoryScoreStore() });
  const gameLimit = (windowMs, max, said) => rateLimit({ windowMs, max, said, keyOf: visitorKeyOf });
  const gameRead = gameLimit(limits.windowMs, limits.max * 6, 'That is a lot at once. Try again in a minute.');
  const gameSave = gameLimit(limits.windowMs, limits.max, 'That is a lot of scores at once. Try again in a minute.');
  // a day's worth for one visitor, so that one visitor can't fill the board in an hour
  const gameDay = gameLimit(86_400_000, limits.max * 6, 'That is a lot of scores for one day. Come back tomorrow.');
  const gameAnswer = (work, cache = 'no-store') => async (req, res) => {
    try {
      res.set('cache-control', cache).json(await work(req));
    } catch (err) {
      res.set('cache-control', 'no-store');
      if (err.status) return res.status(err.status).json({ error: err.code, message: err.message });
      console.error(`[game] ${err.message}`);
      res.status(503).json({ error: 'scoreboard_away', message: 'The scoreboard does not answer now. Try again in a minute.' });
    }
  };
  app.get('/api/v1/game/scores', gameRead, gameAnswer(() => scores.list(), 'public, max-age=5'));
  app.post('/api/v1/game/run', gameRead, gameAnswer(() => scores.start()));
  app.post('/api/v1/game/scores', gameSave, gameDay, express.json({ limit: '64kb' }), gameAnswer((req) => scores.save(req.body)));
  // The payer cluster check for people (public/payer-check.html, a 3D swarm): free, PAYER_CHECK_FREE_PER_DAY looked-up
  // wallets a day per visitor (each lookup is ~30 chain reads); more through GET /api/v1/payer-cluster ($0.005).
  app.get('/payer-check', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'payer-check.html')));
  // A number of free checks per visitor a day; "0" switches them off, anything that is not a number keeps the default.
  const freeRaw = String(env.PAYER_CHECK_FREE_PER_DAY ?? '').trim();
  const freePerDay = /^\d+$/.test(freeRaw) ? Number(freeRaw) : 3;
  const freeChecks = createDailyQuota({ perDay: freePerDay });
  // And for everyone together, so many addresses (an IPv6 /48 holds 65,536 /64s) can't turn it into a free scanner.
  const freeTotalRaw = String(env.PAYER_CHECK_FREE_TOTAL_PER_DAY ?? '').trim();
  const freeTotal = createDailyQuota({ perDay: /^\d+$/.test(freeTotalRaw) ? Number(freeTotalRaw) : 500 });
  // Its own instance: free checks never take the paid route's lookup slots, and never move the paid route's cluster
  // counts (three free checks of one funder's wallets would otherwise make every paid answer for them say caution).
  const webCluster = webClusterOverride || createPayerCluster({ rpcUrl: env.BASE_RPC_URL || process.env.BASE_RPC_URL, rpcUrls: env.PAYER_CLUSTER_RPC_URLS || process.env.PAYER_CLUSTER_RPC_URLS, minGapMs: RPC_MIN_GAP_MS, timeoutMs: RPC_TIMEOUT_MS, sharedNodes: true, sanctions: paidApi.sanctions || createSanctions({ env }) });
  const WEB_RUNNING_MAX = 2; // free lookups at once; more get 503 busy straight away
  let webRunning = 0;
  const visitorOf = async (req) => visitorKeyOf((await limitKeyOf(null, req)).key);
  app.get('/api/payer-check', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    // What this visitor can really get: their own allowance, but never more than is left for everyone.
    res.json({ free_per_day: freeChecks.perDay, free_left: Math.min(freeChecks.left(await visitorOf(req)), freeTotal.left('all')), paid_api: '/api/v1/payer-cluster' });
  });
  app.post('/api/payer-check', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const checked = validatePayerQuery({ address: req.body && req.body.address, network: req.body && req.body.network });
    if (checked.error) return res.status(400).json({ error: checked.error });
    const key = await visitorOf(req);
    // The slot is taken before the lookup (parallel requests can't share one) and given back when it fails:
    // a chain outage costs the visitor nothing.
    const paidHint = 'Agents and apps can use GET /api/v1/payer-cluster ($0.005 per check, paid over x402).';
    if (freeChecks.perDay === 0 || freeTotal.perDay === 0) return res.status(429).json({ error: 'free_off', message: `Free checks are off here. ${paidHint}`, paid_api: '/api/v1/payer-cluster', free_left: 0 });
    const ticket = freeChecks.take(key);
    if (ticket === null) {
      res.set('Retry-After', String(freeChecks.retryAfterSeconds(key)));
      return res.status(429).json({ error: 'free_limit', message: `That's the ${freeChecks.perDay} free checks for today. ${paidHint}`, paid_api: '/api/v1/payer-cluster', free_left: 0 });
    }
    const all = freeTotal.take('all');
    if (all === null) {
      freeChecks.give(key, ticket);
      res.set('Retry-After', String(freeTotal.retryAfterSeconds('all')));
      return res.status(429).json({ error: 'free_limit_all', message: `The free checks for today are used up, for everyone. ${paidHint}`, paid_api: '/api/v1/payer-cluster', free_left: freeChecks.left(key) });
    }
    const giveBack = () => { freeChecks.give(key, ticket); freeTotal.give('all', all); };
    if (webRunning >= WEB_RUNNING_MAX) {
      giveBack();
      res.set('Retry-After', '10');
      return res.status(503).json({ error: 'busy', message: 'Too many free checks are running right now. Try again in a few seconds.' });
    }
    webRunning++;
    try {
      const out = await webCluster.lookup(checked.address, { network: checked.network });
      // This page keeps its own count (its own payer-cluster instance), not the paid API's.
      if (out && out.cluster) out.cluster = { ...out.cluster, scope: 'wallets checked on x402 Doctor\'s free page (/payer-check) since its last restart' };
      res.json({ ...out, free_left: freeChecks.left(key) });
    } catch (err) {
      giveBack();
      res.status(err.statusCode || 502).json({ error: err.code || 'payer_check_failed', message: err.message });
    } finally {
      webRunning--;
    }
  });
  // The quantum check (lib/quantum-check.js): is a wallet's public key already visible on chain? Free, only reads.
  app.get('/quantum-check', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'quantum-check.html')));
  const quantumRoute = quantumCheckRoute({
    check: (address) => quantumCheck.check(address), visitorOf, perMinute: quantumCheck.perMinute,
    perVisitor: createDailyQuota({ perDay: QUANTUM_CHECKS_PER_VISITOR }), perDay: createDailyQuota({ perDay: QUANTUM_CHECKS_PER_DAY }),
  });
  app.post('/api/quantum-check', quantumRoute);
  app.get('/api/v1/quantum-check', quantumRoute);
  // Instructions an AI agent can read and follow ("Connect to x402-doctor.fizzl.eu/skill.md").
  app.get('/skill.md', (_req, res) => res.set('cache-control', 'public, max-age=300').type('text/markdown; charset=utf-8').sendFile(path.join(__dirname, 'public', 'skill.md')));
  app.get('/openapi.json', (req, res) => res.json(openApi(`${req.protocol}://${req.get('host')}`, paidApi.paymentInfo)));
  // Indexers (CDP Bazaar, nsgoods, x402scan) keep the URLs they are given. The
  // old onrender.com address still works, but discovery always names the
  // fizzl.eu address; any other host (a local run, a test) lists itself.
  const publicUrl = (env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu').replace(/\/$/, '');
  const DISCOVERY_RESOURCES = [
    [PAID_ROUTE, 'Endpoint diagnosis', 'Why is an x402 endpoint broken? Every check (402 challenge, payment options, discovery, settlement) with pass/warn/fail and a fix hint.'],
    [PREFLIGHT_ROUTE, 'Pre-payment check', 'Is this x402 endpoint safe to pay? go / caution / no_go with the recommended payment option and the reasons. Never pays the endpoint.'],
    [BATCH_ROUTE, 'Pre-payment check (batch)', 'The pre-payment check for up to 10 x402 endpoints in one call: go / caution / no_go per endpoint.'],
    [DEEP_ROUTE, 'Deep pre-payment check', 'Before an expensive call: the pre-payment check plus the full diagnosis, the daily history and the seller\'s other endpoints.'],
    [FIX_ROUTE, 'Fix code', 'Diagnoses an x402 endpoint, then returns per problem the concrete code change for your stack, filled in with your own values.'],
    [CLUSTER_ROUTE, 'Payer cluster check', 'Is this Base wallet one of many run by one operator? Who funded it with USDC (ordinary wallet, contract or mint), how busy that funder is, OFAC screen of wallet and funder: go / caution / no_go.'],
    [DELIVERY_ROUTE, 'Paid delivery check', 'Did the seller deliver after payment? Doctor buys the endpoint once (if it costs at most $0.10) and reports status, response and settlement.'],
    [PAY_ONCE_ROUTE, 'Payment check for your own shop', 'Does your shop charge a buyer once, whatever happens? Doctor buys once, sends that payment again in the ways that could charge it twice, and reads Base. Your host has to allow it.'],
  ];
  // Where to report a security problem (RFC 9116).
  for (const p of ['/.well-known/security.txt', '/security.txt']) app.get(p, securityTxtRoute(env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu'));
  // The same list under both names: many directories ask for x402.json.
  app.get(['/.well-known/x402', '/.well-known/x402.json'], (req, res) => {
    const origin = onHostingAddress(req.hostname) ? publicUrl : `${req.protocol}://${req.get('host')}`;
    res.json({
      version: 1, // of this file's format; the protocol's is x402Version
      x402Version: 2,
      // Objects with a short name and description: the XRPL AI Hub lists each
      // resource by those (without them it shows the long 402 text).
      resources: paidApi.paymentInfo ? DISCOVERY_RESOURCES.filter(([route]) => route !== PAY_ONCE_ROUTE || paidApi.paymentInfo.pay_once.open).map(([route, name, description]) => ({ url: `${origin}${route}`, method: 'GET', name, description })) : [],
      name: 'x402 Doctor',
      serviceName: 'x402 Doctor',
      category: 'developer-tools',
      iconUrl: `${origin}/icon.png`,
      tags: ['x402', 'developer-tools', 'diagnostics', 'payments', 'safety', 'pre-payment'],
      description: 'Checks x402 endpoints: a $0.001 pre-payment check for buyers (go / caution / no_go, payout address screened against OFAC), a $0.01 full diagnosis with a fix hint per check and a $0.25 paid delivery check. Pay in USDC on Base, Solana, Monad, Polygon, Arbitrum, Avalanche, Algorand, Stellar or NEAR, or RLUSD on the XRP Ledger.',
      openapi: `${origin}/openapi.json`,
      // The Forge tools have an address each; this free list names them with their price.
      ...(paidApi.paymentInfo?.forge ? { tools: `${origin}${paidApi.paymentInfo.forge.list}` } : {}),
      signer: `${origin}/.well-known/x402-doctor-signer.json`,
    });
  });

  // Agent Card (A2A + ERC-8004) with the Concordium badge of agent #993 in Concordium's Agent Registry (testnet). Its
  // SHA-256 is pinned on chain as the agent's metadata_hash, so it is served byte for byte from lib/agent-card.json:
  // any change to that file must be followed by a new setAgentURI (public/concordium-agent.html) or the badge breaks.
  app.get('/.well-known/agent-card.json', (req, res) => res.set('cache-control', 'public, max-age=300').set('access-control-allow-origin', '*').type('application/json').send(AGENT_CARD));

  // Agent registration (ERC-8004 format) for the Metaplex Agent Registry on Solana:
  // the document the registered agent points to. registrations gets the asset
  // address once the agent is minted.
  // Personal Agent Protocol ("Poppy") discovery: personal agents find the APIs here (lib/poppy.js).
  app.get('/.well-known/poppy.json', poppyRoute(publicUrl, (base) => ({
    name: 'x402 Doctor',
    logoUri: `${base}/icon.png`,
    apis: [
      { type: 'openapi', url: `${base}/openapi.json`, description: 'Check an x402 paid API before paying it (preflight: go, caution or no_go) or before shipping it (diagnosis with a fix per check). Paid per call over x402.' },
      { type: 'mcp', url: `${base}/mcp`, description: 'The same checks as MCP tools: the free quick check, payee check and facilitator status, and the paid preflight and diagnosis. /mcp/free has only the free tools.' },
    ],
  })));

  app.get('/.well-known/agent-registration.json', (req, res) => res.json({
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: 'x402 Doctor',
    description: 'Checks x402 and MPP paid APIs before an agent pays and before a seller ships: a $0.001 preflight (go / caution / no_go, plus the cheapest option that will settle), batch and deep preflight, a $0.01 full diagnosis with a fix hint per check, and the fix code for $0.05. Paid per call over x402 (USDC on Base, Solana, Monad, Polygon, Arbitrum, Avalanche, Algorand, Stellar or NEAR, RLUSD on the XRP Ledger) or MPP (USDC on Base); the web check is free.',
    image: `${publicUrl}/og.jpg`,
    services: [
      { name: 'web', endpoint: `${publicUrl}/` },
      { name: 'MCP', endpoint: `${publicUrl}/mcp`, version: '2025-06-18' },
      // The payees that aren't the agent wallet, each with the payee delegation the agent wallet (0x6B0F…5F25) signed
      // on 30 Oct 2026 for a year (draft ERC "x402 Payee Verification for ERC-8004 Agents", ethereum/ERCs#2132).
      { name: 'x402', endpoint: `${publicUrl}/api/v1/preflight`, payees: PAYEE_DELEGATIONS },
    ],
    active: true,
    x402Support: true,
    registrations: [
      { agentId: 'CLgJCXbmpJeL4v8KeXb6UGLHcVG4AkNDXKBWQjm1dupj', agentRegistry: 'solana:101:metaplex' },
      // ERC-8004 Identity Registry on Base (registered 4 Oct 2026; tokenURI = this file)
      { agentId: 97519, agentRegistry: 'eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432' },
    ],
    supportedTrust: [],
  }));

  // x402 Trust Index (free): the 30-day track record of a scanned resource,
  // from the daily scan. Sellers can look up their own.
  const trustLimit = rateLimit({ windowMs: 60 * 1000, max: 30 }, passVerifier);
  app.get('/api/trust', trustLimit, async (req, res) => {
    const target = req.query.url;
    let parsed;
    try {
      parsed = new URL(String(target));
    } catch {
      return res.status(400).json({ error: 'url is required, e.g. /api/trust?url=https://api.example.com/paid' });
    }
    const record = await trustIndex.lookup(parsed.href, { waitMs: 5000 });
    // Mostly sellers looking up their own endpoint: say where a listing comes from, how to add it, and offer the free
    // check meanwhile. Added but not scanned yet: say so.
    if (!record) {
      const added = await trustSubmissions.find(parsed.href).catch(() => null);
      return res.status(404).json({
        url: parsed.href,
        error: 'not in the trust index yet',
        ...(added ? { submitted_at: added.t, message: 'Added: the next daily scan checks it.' } : {}),
        how_to_list: "The daily scan checks every resource listed in the CDP Bazaar, Circle's Agent Marketplace, the discovery lists of GoPlausible, PayAI and Dexter, the XRPL AI Hub, x402-list.com, PayAPI Market, HIVE402, vet402 or the MPP directory, and endpoints their sellers add here (POST /api/trust/submit with {\"url\": \"…\"}). The next scan picks it up.",
        check: `${publicUrl}/?url=${encodeURIComponent(parsed.href)}`,
        index: trustIndex.summary(),
      });
    }
    // Bought in the latest weekly spot-buy sample, or by nohumans.directory or PayAPI Market: what actually happened after paying.
    const { spot, elsewhere, delivery } = await deliveryFor(parsed.href);
    res.json({ url: parsed.href, ...record, ...(spot ? { spot_buy: spot } : {}), ...(elsewhere ? { delivered_elsewhere: elsewhere } : {}), ...(delivery ? { delivery } : {}) });
  });
  // Sellers add their own endpoint (free): Doctor checks that it answers 402 with a payment challenge, and the next
  // daily scan picks it up from /api/trust/submitted (lib/trust-submissions.js). Each one costs a live check of the
  // endpoint, so 10 an hour per IP.
  const submitLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 10 }, passVerifier);
  app.post('/api/trust/submit', submitLimit, async (req, res) => {
    try {
      const out = await submitToTrust(req.body && req.body.url, { via: 'web', agent: agentOf(req.headers['user-agent']), visitor: visitorOf(req.ip, env.USAGE_LOG_SALT || env.USAGE_LOG_TOKEN) });
      res.status(out.status).json(out.body);
    } catch (err) {
      // Never let one submission take the server down (Express 4 leaves async errors unhandled).
      res.status(err && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500).json({ error: (err && err.message) || 'submission failed' });
    }
  });
  app.get('/api/trust/submitted', trustLimit, async (_req, res) => {
    res.json({ submissions: await trustSubmissions.list() });
  });
  // Many track records at once, for directories and indexers that re-test their own lists (free): up to 100 URLs per
  // call. The index's days and date come once at the top instead of in every record.
  const BATCH_MAX = 100;
  const trustBatchLimit = rateLimit({ windowMs: 60 * 1000, max: 10 }, passVerifier);
  app.post('/api/trust/batch', trustBatchLimit, express.json({ limit: '64kb' }), async (req, res) => {
    const urls = req.body && req.body.urls;
    if (!Array.isArray(urls) || urls.length === 0 || urls.length > BATCH_MAX) {
      return res.status(400).json({ error: `send {"urls": [...]} with 1 to ${BATCH_MAX} resource URLs` });
    }
    let days = null;
    let updated = null;
    const results = await Promise.all(urls.map(async (target) => {
      if (typeof target !== 'string') return { url: null, error: 'not a valid URL' };
      let href;
      try {
        href = new URL(target).href;
      } catch {
        return { url: target.slice(0, 300), error: 'not a valid URL' };
      }
      const record = await trustIndex.lookup(href, { waitMs: 5000 });
      if (!record) return { url: href, found: false };
      const { days: d, updated: u, ...rest } = record;
      days = days || d;
      updated = updated || u;
      const { spot, elsewhere, delivery } = await deliveryFor(href, { live: false });
      return { url: href, found: true, ...rest, ...(spot ? { spot_buy: spot } : {}), ...(elsewhere ? { delivered_elsewhere: elsewhere } : {}), ...(delivery ? { delivery } : {}) };
    }));
    res.json({ updated, days, found: results.filter((r) => r.found).length, results });
  });

  // What real purchases of one endpoint showed: the spot-buy and other buyers (shown as they are), plus the newest
  // purchase of the last 30 days from those and our own paid delivery checks, as one line (lib/delivery-evidence.js).
  async function deliveryFor(href, { live = true } = {}) {
    const [spot, elsewhere, own] = await Promise.all([
      spotResults.forUrl(href, { waitMs: 2000 }).catch(() => null),
      deliveryElsewhere.forUrl(href, { waitMs: 2000, live }).catch(() => null),
      Promise.resolve().then(() => deliveryReader.forUrl(href, { waitMs: 2000 })).catch(() => null),
    ]);
    return { spot, elsewhere, delivery: latestDelivery({ own, spot, elsewhere }) };
  }
  // The latest spot-buy sample (lib/spot-buy.js): random "go" endpoints actually bought once a week, and what came
  // back. The scan reads the 402; this checks that "looks payable" turns into "paid and delivered".
  app.get('/api/trust/spot', trustLimit, async (_req, res) => {
    const latest = await spotResults.latest({ waitMs: 5000 }).catch(() => null);
    if (!latest) return res.status(503).json({ error: 'no spot-buy results loaded yet, try again shortly' });
    res.set('Cache-Control', 'public, max-age=600').set('Access-Control-Allow-Origin', '*').json(latest);
  });
  // A "payable" badge for sellers' READMEs and sites (lib/badge.js): one resource, or a whole origin.
  app.get('/badge.svg', async (req, res) => {
    let parsed;
    try {
      parsed = new URL(String(req.query.url));
      if (!/^https?:$/.test(parsed.protocol)) throw new Error('not http');
    } catch {
      return res.status(400).type('image/svg+xml').send(renderBadge({ message: 'add ?url=…', color: 'grey' }));
    }
    let face;
    try {
      const wholeOrigin = parsed.pathname === '/' || parsed.pathname === '';
      const record = wholeOrigin ? null : await trustIndex.lookup(parsed.href, { waitMs: 5000 });
      const seller = record ? null : await trustIndex.seller(parsed.href, { waitMs: 5000 });
      const delivery = record ? (await deliveryFor(parsed.href)).delivery : null;
      face = badgeFor({ record, seller, delivery });
    } catch {
      face = { message: 'unknown', color: 'grey' };
    }
    res.set('Cache-Control', 'public, max-age=3600, s-maxage=3600').set('Access-Control-Allow-Origin', '*').type('image/svg+xml').send(renderBadge(face));
  });
  // The pages, with link previews for X, LinkedIn and chat apps (lib/page-meta.js); /trust and the network pages
  // carry today's numbers in the HTML, for crawlers that don't run the page's script.
  const pageMeta = createPageMeta();
  const page = (file, pagePath, description, fill) => (_req, res, next) => {
    (fill ? Promise.resolve().then(fill).catch(() => []) : Promise.resolve([]))
      .then((filled) => res.type('html').send(pageMeta.render(path.join(__dirname, 'public', file), { path: pagePath, description: typeof description === 'function' ? description() : description, fill: filled })))
      .catch(next);
  };
  const liveTrust = () => { try { return trustDescription(trustIndex.summary()); } catch { return null; } };
  // summary() and byNetwork() walk the whole index: once per index update, not per page view.
  const pageNumbers = new Map();
  const onceper = (key, make) => async () => {
    const updated = trustIndex.updated ? trustIndex.updated() : null;
    const hit = pageNumbers.get(key);
    if (hit && updated && hit.updated === updated) return hit.fill;
    const fill = await make();
    if (updated && fill.length) pageNumbers.set(key, { updated, fill });
    return fill;
  };
  const scanCount = onceper('count', () => countFill(trustIndex.summary()));
  app.get('/trust', page('trust.html', '/trust', liveTrust, onceper('trust', () => { const summary = trustIndex.summary(); return [...trustFill(summary), ...countFill(summary)]; })));
  // The Trust Index as a 3D canal city, built in the browser from /api/trust/town (public/town.html, public/town/). The older city of
  // towers (public/trust-city.js, from /api/trust/atlas) stays: the page opens it when there is no town map yet or no WebGL 2.
  app.get(['/trust/city', '/city'], page('town.html', '/trust/city'));
  app.get('/trust/towers', page('trust-city.html', '/trust/towers'));
  const llmsFile = path.join(__dirname, 'public', 'llms.txt');
  let llmsText = null;
  pagesWithCount.home = page('index.html', '/', undefined, onceper('home', () => { const summary = trustIndex.summary(); return [...homeFill(summary), ...countFill(summary)]; }));
  pagesWithCount.llms = (_req, res, next) => Promise.resolve().then(scanCount).catch(() => [])
    .then((fill) => { llmsText ??= fs.readFileSync(llmsFile, 'utf8'); res.type('text/plain; charset=utf-8').send(withCount(llmsText, fill)); })
    .catch(next);
  // Per-network view of the Trust Index (free): every scanned x402 endpoint that offers a network, payable today
  // or not and why. The /xrpl, /algorand, /stellar and /xlayer pages read it.
  app.get('/api/trust/network', trustLimit, async (req, res) => {
    const { key: network, unlisted, family } = networkViewFor(req.query.network) || {};
    if (!network) return res.status(400).json({ error: 'network is required, e.g. /api/trust/network?network=xrpl (a family) or xrpl:0' });
    const noView = () => res.status(400).json({ error: `no list for this network${family ? ` alone; ask for its family, /api/trust/network?network=${family}, where every endpoint names its networks` : ''}` });
    res.set('Cache-Control', 'public, max-age=600').set('Access-Control-Allow-Origin', '*');
    // The precomputed view file is passed through as it is (Base's was ~22 MB on 25 Oct 2026, in parts): never parsed
    // in Doctor's memory.
    const opened = trustIndex.openNetwork ? await trustIndex.openNetwork(network).catch(() => null) : null;
    if (opened?.empty) return unlisted ? noView() : res.json(opened.empty);
    if (opened?.res?.body) {
      res.type('application/json');
      return Readable.fromWeb(opened.res.body).on('error', () => res.destroy()).pipe(res);
    }
    if (opened?.stream) {
      res.type('application/json');
      return Readable.from(opened.stream).on('error', () => res.destroy()).pipe(res);
    }
    const view = await trustIndex.byNetwork(network, { waitMs: 8000 });
    if (!view) return res.status(503).json({ error: 'trust index loading, try again shortly' });
    if (unlisted && !view.endpoints) return noView();
    res.json(view);
  });
  const networkPage = (network) => page(`${network}.html`, `/${network}`, undefined, onceper(network, async () => networkFill(await trustIndex.byNetwork(network))));
  app.get('/xrpl', networkPage('xrpl'));
  app.get('/algorand', networkPage('algorand'));
  app.get('/stellar', networkPage('stellar'));
  // X Layer has no family name of its own (it is one EVM chain), so its page reads the chain id.
  app.get('/xlayer', page('xlayer.html', '/xlayer', undefined, onceper('xlayer', async () => networkFill(await trustIndex.byNetwork('eip155:196')))));
  app.get('/settlement', page('settlement.html', '/settlement'));
  // Public status of the Fizzl services (lib/status.js); also the home page of status.fizzl.eu when that domain points here.
  const statusBoard = status || createStatus({ trustIndex });
  app.get('/status', page('status.html', '/status'));
  app.get('/sellers', page('sellers.html', '/sellers'));
  // x402 Forge's tools sold here (lib/forge-resale.js), for people: the page reads GET /api/v1/tools.
  app.get('/tools', page('tools.html', '/tools'));
  // The repair recipes as public pages, made from lib/recipes.js (lib/recipe-book.js, lib/recipe-pages/).
  const recipePages = require('./lib/recipe-pages');
  const recipePage = (res, file, pagePath, fill) => res.type('html').send(pageMeta.render(path.join(__dirname, 'lib', 'recipe-pages', file), { path: pagePath, fill }));
  app.get('/recipes', (_req, res) => recipePage(res, 'list.html', '/recipes', recipePages.listFill()));
  app.get('/recipes.json', (_req, res) => res.set('Access-Control-Allow-Origin', '*').json(recipePages.recipesJson()));
  app.get('/recipes/:slug', (req, res) => {
    const fill = recipePages.recipeFill(req.params.slug);
    if (!fill) return recipePage(res.status(404), 'list.html', '/recipes', recipePages.listFill({ missing: true }));
    return recipePage(res, 'recipe.html', `/recipes/${req.params.slug}`, fill);
  });
  // Which x402 facilitators answer right now, and which networks they settle (lib/facilitators.js). Free, read-only.
  app.get('/facilitators', page('facilitators.html', '/facilitators'));
  // ERC-8478 walletSetAt for a payee delegation: the block in which an ERC-8004 agent's current agent wallet was set
  // (lib/wallet-events.js). Used by agent-wallet.html before it asks the agent wallet to sign. Free, read-only.
  const SET_AT_LAG_BLOCKS = 5;
  // Per IP like a diagnosis: every ask is several node calls (a binary search over eth_call), and a first ask for an
  // agent can start a long read of its history (lib/wallet-events.js bounds how many run at a time).
  const setAtLimit = rateLimit({ windowMs: limits.windowMs, max: limits.max });
  app.get('/api/v1/agent-wallet-set-at', setAtLimit, async (req, res) => {
    const rawId = String(req.query.agentId || '');
    const agentId = /^\d{1,30}$/.test(rawId) ? BigInt(rawId).toString() : ''; // "097522" is agent 97522
    const registry = String(req.query.registry || 'eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432');
    const m = /^eip155:(\d{1,12}):(0x[0-9a-fA-F]{40})$/.exec(registry);
    if (!agentId || !m) return res.status(400).json({ error: 'agentId (a number) and registry (eip155:<chain>:<address>) are needed' });
    const network = `eip155:${m[1]}`;
    const rpcUrl = NETWORKS[network]?.rpc;
    if (!rpcUrl) return res.status(400).json({ error: `no node for ${network}` });
    const rpc = async (method, params) => {
      const r = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15000) });
      const body = await r.json();
      if (body.error) throw new Error(body.error.message || 'rpc error');
      return body.result;
    };
    try {
      // A few blocks behind the head: the node is load balanced, and a backend that is a block or two behind answers
      // "block not found" for the newest block another backend just reported (seen 18 Dec 2026, 0x44b4ca6).
      const block = parseInt(await rpc('eth_blockNumber', []), 16) - SET_AT_LAG_BLOCKS;
      const word = await rpc('eth_call', [{ to: m[2], data: `0x00339509${BigInt(agentId).toString(16).padStart(64, '0')}` }, `0x${block.toString(16)}`]);
      const agentWallet = `0x${String(word).slice(-40)}`;
      if (/^0x0{40}$/.test(agentWallet)) return res.status(404).json({ error: `agent #${agentId} has no agent wallet` });
      const identity = { network, chainId: Number(m[1]), registry: m[2], agentId, agentWallet, block };
      const walletSetAt = await diagnoseLib.walletEvents.walletSetAt(identity);
      res.set('Cache-Control', 'no-store').json({ registry, agentId, agentWallet, walletSetAt: String(walletSetAt), block: String(block) });
    } catch (err) {
      const pending = /still reading/.test(String(err?.message));
      if (/^busy:/.test(String(err?.message))) return res.set('Retry-After', '300').status(503).json({ error: 'other agent wallets\' histories are being read; try again in a few minutes' });
      res.status(pending ? 202 : 502).json({ error: pending ? 'reading the agent wallet\'s history; try again in a few minutes' : `could not read the registry: ${String(err?.message || err).slice(0, 120)}` });
    }
  });
  app.get('/api/v1/facilitators', async (req, res) => {
    const network = req.query.network === undefined ? null : String(req.query.network).trim();
    if (network !== null && !/^[a-z0-9-]{2,32}(:[-_a-zA-Z0-9/+=]{1,64})?$/.test(network)) return res.status(400).json({ error: 'network must be a CAIP-2 id (e.g. eip155:8453) or an x402 v1 name (e.g. base)' });
    try {
      res.set('Cache-Control', 'public, max-age=60').set('Access-Control-Allow-Origin', '*');
      res.json(await facilitatorBoard.snapshot({ network }));
    } catch (err) {
      res.status(503).json({ error: 'facilitator status unavailable, try again shortly' });
    }
  });
  // What agents say about Fizzl's services: ERC-8004 reviews on Base, as stars (lib/agent-reviews.js). Free, read-only.
  const reviewBoard = agentReviews || createAgentReviews();
  app.get('/api/v1/reviews', async (req, res) => {
    const wanted = req.query.service === undefined ? null : String(req.query.service).trim();
    if (wanted !== null && !reviewBoard.SERVICES.some((s) => s.service === wanted)) return res.status(400).json({ error: `service must be one of ${reviewBoard.SERVICES.map((s) => s.service).join(', ')}` });
    try {
      const all = await reviewBoard.all();
      res.set('Cache-Control', 'public, max-age=300').set('Access-Control-Allow-Origin', '*');
      res.json(wanted ? { updated: all.updated, how: all.how, ...all.services.find((s) => s.service === wanted) } : all);
    } catch (err) {
      res.status(503).json({ error: 'reviews unavailable, try again shortly' });
    }
  });
  app.use('/api/status', fizzlCors);
  app.get('/api/status', async (_req, res) => {
    try {
      res.set('Cache-Control', 'public, max-age=60');
      res.json(await statusBoard.snapshot());
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });
  app.use('/api/settlement', fizzlCors);
  app.post('/api/settlement', rateLimit(limits, passVerifier), express.json({ limit: '32kb' }), async (req, res) => {
    const b = req.body || {};
    const header = typeof b.transaction === 'string' && typeof b.network === 'string' ? { transaction: b.transaction, network: b.network, payer: b.payer } : (b.header ?? b.payment_response);
    if (!(header && typeof header === 'object') && (typeof header !== 'string' || !header.trim())) return res.status(400).json({ error: 'Send { "header": "<the PAYMENT-RESPONSE header value>" }, or { "transaction": "…", "network": "eip155:8453" }.' });
    try {
      res.json(await checkPaymentProof(header));
    } catch (err) {
      res.status(err.statusCode || 502).json({ error: err.message });
    }
  });
  // Explainer and paid-fix videos, posters and subtitles (see lib/media.js).
  app.get('/media/:name', media.handler);
  app.media = media;
  app.trustIndex = trustIndex;

  // The Trust Index as a star map for atlas.fizzl.eu (free, public data): ~2 MB of JSON, ~0.15 MB gzipped. Built
  // once per scan and kept only gzipped.
  // Each seller also carries the settled calls the CDP Bazaar counted for it over 30 days (quality.l30DaysTotalCalls;
  // 0 when unlisted or unknown) and, when the Bazaar gives lastCalledAt, the part of those on routes still paid (a
  // settled payment in the last 3 days): seller[6] and seller[7]. They drive the gold comets to other sellers, so a
  // campaign that stopped no longer lights the map; rebuilt when either source changes.
  // The same build gives the market summary on lab.fizzl.eu (lib/market-summary.js), served with /api/stats.
  let atlasCache = null; // { key, gz, market }
  function atlasState() {
    const paid = bazaar.siteCalls?.() || null;
    const key = `${trustIndex.updated()}|${paid?.at ?? 0}`;
    if (atlasCache && atlasCache.key === key) return atlasCache;
    const map = trustIndex.atlas();
    if (!map) return atlasCache;
    const source = paid ? { source: 'CDP Bazaar quality.l30DaysTotalCalls', read_at: new Date(paid.at).toISOString() } : null;
    const market = paid ? marketSummary(map, paid.calls, { active: paid.active, payers: paid.payers }) : null;
    for (const s of map.sellers) s.push(paid?.calls.get(s[0]) || 0, ...(paid?.active ? [paid.active.get(s[0]) || 0] : []));
    map.paid_30d = source && (paid.active ? { ...source, active_days: 3 } : source);
    // The map goes out lighter (lib/atlas-slim.js: at most 1,000 dust particles per seller, exact counts beside them);
    // the market summary above counted every endpoint.
    atlasCache = { key, gz: zlib.gzipSync(JSON.stringify(slimAtlas(map))), market: market && { ...market, ...source } };
    return atlasCache;
  }
  // Proof that an endpoint's record in the Trust Index of a day is in the Merkle root registered on Concordium that day
  // (lib/trust-proof.js): the record, its path to the root, and the anchor transaction, from public data only. The
  // caller checks it without trusting us (fizzl.eu/concordium does it in the browser). Free, read-only, open CORS.
  app.get('/api/trust/proof', trustLimit, async (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    try {
      const body = await trustProof.proof(req.query.url);
      // The day's ML-DSA-65 cosignature over this root (lib/anchor-pq.js), when the anchor has one and it matches.
      const pq = body.day && body.root && anchorPq?.enabled ? await anchorPq.get('trust', body.day).catch(() => null) : null;
      if (pq?.pq_cosignature && pq.root === body.root) body.anchor_pq = { pq_cosignature: pq.pq_cosignature, check: pq.check };
      res.set('Cache-Control', 'public, max-age=600').status(body.found ? 200 : 404).json(body);
    } catch (err) {
      res.set('Cache-Control', 'no-store').status(err.status || 502).json({ error: err.status ? err.message : `could not build the proof: ${err.message}` });
    }
  });
  // The post-quantum cosignature over a day's anchored root, Trust Index or deliveries (lib/anchor-pq.js): the file's
  // root, its Concordium transaction, the envelope and Doctor's own check. Free, read-only, open CORS.
  app.get('/api/v1/anchor-pq', trustLimit, async (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    if (!anchorPq?.enabled) return res.set('Cache-Control', 'no-store').status(503).json({ error: 'not configured on this server' });
    const kind = req.query.kind === undefined ? 'trust' : String(req.query.kind);
    try {
      const body = await anchorPq.get(kind, String(req.query.day ?? ''));
      if (!body) return res.set('Cache-Control', 'no-store').status(502).json({ error: 'the anchor files could not be read right now' });
      res.set('Cache-Control', 'public, max-age=600').status(body.pq_cosignature ? 200 : 404).json({
        ...body,
        how: 'pq_cosignature is Agent OS pq-hybrid-v1 (ML-DSA-65, NIST FIPS 204) over the UTF-8 bytes of domainPrefix + root, so classicalPayloadDigest equals root. key id = SHA-256 of the public key. The root is the one registered on Concordium in tx (FZTI for kind=trust, FZDL for kind=delivery). on_chain: from FZTI 4 / FZDL 2 the registered line also carries pq = sha256(root (32 bytes) || ML-DSA-65 signature bytes); binds is true when it matches this cosignature.',
      });
    } catch (err) {
      res.set('Cache-Control', 'no-store').status(err.status || 500).json({ error: err.status ? err.message : 'failed' });
    }
  });
  // The map of Trust City (lib/trust-town.js, written by the daily scan): per network every seller with its number of endpoints and how many
  // can be paid now. Kept gzipped as it came; free, public data.
  app.get('/api/trust/town', trustLimit, (req, res) => {
    const town = trustIndex.town?.();
    // Right after a start the scan's files are still coming in: the page then waits instead of opening the older city.
    if (!town) return res.status(503).json(!(trustIndex.townPending?.() ?? !trustIndex.updated?.()) ? { code: 'not_yet', error: 'the map of the city comes with the next daily scan; try again later' } : { code: 'loading', error: 'the scan is loading; try again in a few seconds' });
    res.set({ 'Cache-Control': 'public, max-age=1800', 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', Vary: 'Accept-Encoding' });
    if (/\bgzip\b/.test(req.get('accept-encoding') || '')) return res.set('Content-Encoding', 'gzip').send(town.gz);
    res.send(zlib.gunzipSync(town.gz));
  });
  app.get('/api/trust/atlas', trustLimit, (req, res) => {
    if (!atlasState()) return res.status(503).json({ error: 'trust index loading, try again shortly' });
    res.set({ 'Cache-Control': 'public, max-age=1800', 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', Vary: 'Accept-Encoding' });
    if (/\bgzip\b/.test(req.get('accept-encoding') || '')) return res.set('Content-Encoding', 'gzip').send(atlasCache.gz);
    res.send(zlib.gunzipSync(atlasCache.gz));
  });
  // Whether the CDP Bazaar lists a seller (free, read-only): ?host=example.com, or any of its hosts, by the same site
  // rule as /api/trust/seller (subdomains count as the site; on shared hosting the full host name). The exam's register
  // (exam.fizzl.eu/register) lists only agents whose website is a seller in the Bazaar.
  app.get('/api/bazaar/site', trustLimit, async (req, res) => {
    let host;
    try { host = new URL(/^https?:\/\//i.test(String(req.query.host || '')) ? String(req.query.host) : `https://${req.query.host}`).hostname.toLowerCase(); } catch { host = ''; }
    if (!host || !host.includes('.')) return res.status(400).json({ error: 'host is required, e.g. /api/bazaar/site?host=fizzl.eu' });
    const out = typeof bazaar.siteListing === 'function' ? await bazaar.siteListing(host, { waitMs: 5000 }).catch(() => null) : null;
    if (!out) return res.status(503).json({ error: 'the Bazaar list is loading, try again shortly' });
    res.set('Cache-Control', 'public, max-age=1800').set('Access-Control-Allow-Origin', '*');
    res.json({ site: out.site, listed: out.listed, routes: out.routes, source: 'CDP Bazaar (x402 discovery, api.cdp.coinbase.com)', read_at: new Date(out.at).toISOString() });
  });
  // One seller's endpoints for the atlas card (atlas.fizzl.eu): ?host=api.example.com or example.com, any subdomain
  // counts as the same seller, as on the map. Free, read-only.
  app.get('/api/trust/seller', trustLimit, async (req, res) => {
    let host;
    try { host = new URL(/^https?:\/\//i.test(String(req.query.host || '')) ? String(req.query.host) : `https://${req.query.host}`).hostname.toLowerCase(); } catch { host = ''; }
    if (!host || !host.includes('.')) return res.status(400).json({ error: 'host is required, e.g. /api/trust/seller?host=fizzl.eu' });
    let data = null;
    try { data = await trustIndex.sellerEndpoints?.(siteOf(host), { waitMs: 5000 }); } catch (err) { console.error('[trust] seller endpoints:', err.message); }
    if (!data) return res.status(503).json({ error: 'trust index loading, try again shortly' });
    if (data.unavailable) return res.status(503).json({ error: 'seller lists are published with the next daily scan; try again later' });
    res.set('Cache-Control', 'public, max-age=1800').set('Access-Control-Allow-Origin', '*');
    if (!data.total) return res.status(404).json({ ...data, error: 'no scanned endpoints for this seller' });
    // Who paid this seller on-chain in the last 7 days, and whether that looks like broad demand or a few operators
    // (lib/jev-demand.js), from the payout fingerprints on its endpoints; at most 5 payout addresses per seller.
    // One address can be there twice, with its longer fingerprint and with the one from before January 2027: the longer.
    const prints = new Map(), start = (network, fp) => `${network}|${fp.slice(0, OLD_PRINT)}`;
    for (const e of data.endpoints || []) for (const [network, fp] of Object.entries(e.payto || {})) prints.set(`${network}|${fp}`, [network, fp]);
    const longer = new Set([...prints.values()].filter(([, fp]) => fp.length > OLD_PRINT).map(([network, fp]) => start(network, fp)));
    for (const [key, [network, fp]] of prints) if (fp.length === OLD_PRINT && longer.has(start(network, fp))) prints.delete(key);
    const onchain = [];
    for (const [network, fp] of [...prints.values()].slice(0, 5)) {
      const w = typeof onchainPayments.byFingerprint === 'function' ? await onchainPayments.byFingerprint(network, fp, { waitMs: 1500 }).catch(() => null) : null;
      if (!w?.payments) continue;
      const judged = w.demand && onchainPayments.judgeDemand ? await onchainPayments.judgeDemand(w).catch(() => null) : null;
      onchain.push({ network: w.network, days: w.days, payments: w.payments, payers: w.payers, usd: w.usd, ...(w.payers_wide ? { payers_wide: w.payers_wide } : {}), ...(w.closed_loop ? { closed_loop: true } : {}), ...(w.demand ? { demand: { ...w.demand, ...(judged ? { judged } : {}) } } : {}), ...(w.returning ? { returning: w.returning } : {}) });
    }
    res.json({ ...data, ...(onchain.length ? { onchain_payments: onchain } : {}), check: `${publicUrl}/?url=` });
  });
  app.get('/api/trust/summary', trustLimit, async (_req, res) => {
    // Public totals: pages on other Fizzl sites (ai.fizzl.eu) read them in the browser.
    res.set('Access-Control-Allow-Origin', '*');
    const summary = trustIndex.summary();
    if (!summary) {
      trustIndex.refresh();
      return res.status(503).json({ error: 'trust index loading, try again shortly' });
    }
    // Signed USDC payments on Base to the payout addresses in the index over the last 7 days (null until collected).
    const [onchain, onchainSolana, onchainXrpl, onchainStellar, onchainAlgorand, onchainXlayer, onchainMonad] = await Promise.all([
      onchainPayments.totals({ waitMs: 1500 }).catch(() => null),
      typeof onchainPayments.totalsSolana === 'function' ? onchainPayments.totalsSolana().catch(() => null) : null,
      typeof onchainPayments.totalsXrpl === 'function' ? onchainPayments.totalsXrpl().catch(() => null) : null,
      typeof onchainPayments.totalsStellar === 'function' ? onchainPayments.totalsStellar().catch(() => null) : null,
      typeof onchainPayments.totalsAlgorand === 'function' ? onchainPayments.totalsAlgorand().catch(() => null) : null,
      typeof onchainPayments.totalsXlayer === 'function' ? onchainPayments.totalsXlayer().catch(() => null) : null,
      typeof onchainPayments.totalsMonad === 'function' ? onchainPayments.totalsMonad().catch(() => null) : null,
    ]);
    // Polygon, Arbitrum, Avalanche and Optimism (lib/onchain-payments-evm.js): onchain_payments_<key>.
    const evmTotals = typeof onchainPayments.totalsEvm === 'function' ? await Promise.all(EVM_KEYS.map((k) => onchainPayments.totalsEvm(k).catch(() => null))) : [];
    const evmPart = Object.fromEntries(EVM_KEYS.map((k, i) => [`onchain_payments_${k}`, evmTotals[i]]).filter(([, v]) => v));
    res.json({ ...summary, onchain_payments: onchain, ...(onchainSolana ? { onchain_payments_solana: onchainSolana } : {}), ...(onchainXrpl ? { onchain_payments_xrpl: onchainXrpl } : {}), ...(onchainStellar ? { onchain_payments_stellar: onchainStellar } : {}), ...(onchainAlgorand ? { onchain_payments_algorand: onchainAlgorand } : {}), ...(onchainXlayer ? { onchain_payments_xlayer: onchainXlayer } : {}), ...(onchainMonad ? { onchain_payments_monad: onchainMonad } : {}) , ...evmPart });
  });
  // Who gets paid on the XRP Ledger, Stellar, Algorand, X Layer, Monad, Polygon, Arbitrum, Avalanche or Optimism (free, public data): every watched payout address that received
  // x402 payments in the last 7 complete days (Base and Solana: the 100 paid most), with its XRPL AI Hub name or its endpoints' hosts, and
  // how many of its payers pay ten or more sellers (fleets, checkers). The /xrpl, /stellar and /algorand pages read it.
  const SELLER_LISTS = {
    base: { fn: 'sellersBase', limit: 100, none: 'Base payments are not loaded yet; try again in a minute' },
    solana: { fn: 'sellersSolana', limit: 100, none: 'no complete day of Solana payments yet; try again later' },
    xrpl: { fn: 'sellersXrpl', none: 'no complete day of XRP Ledger payments yet (counting started on 25 Oct 2026); try again later' },
    stellar: { fn: 'sellersStellar', none: 'no complete day of Stellar payments yet (counting starts the day after the next Trust Index scan); try again later' },
    algorand: { fn: 'sellersAlgorand', none: 'no complete day of Algorand payments yet (counting started on 27 Oct 2026); try again later' },
    xlayer: { fn: 'sellersXlayer', none: 'no complete day of X Layer payments yet (counting starts the day after the next Trust Index scan); try again later' },
    monad: { fn: 'sellersMonad', none: 'no complete day of Monad payments yet (counting starts the day after the next Trust Index scan); try again later' },
    ...Object.fromEntries(EVM_KEYS.map((k) => [k, { evm: k, none: `no complete day of ${EVM_CHAINS[k].name} payments yet (counting starts the day after the next Trust Index scan); try again later` }])),
  };
  app.get('/api/trust/payments', trustLimit, async (req, res) => {
    const network = String(req.query.network || '').trim().toLowerCase();
    const which = Object.hasOwn(SELLER_LISTS, network) ? SELLER_LISTS[network] : null;
    if (!which) return res.status(400).json({ error: `network is required; supported: ${Object.keys(SELLER_LISTS).join(', ')} (/api/trust/payments?network=xrpl)` });
    res.set('Cache-Control', 'public, max-age=600').set('Access-Control-Allow-Origin', '*');
    const list = which.evm
      ? (typeof onchainPayments.sellersEvm === 'function' ? await onchainPayments.sellersEvm(which.evm, { waitMs: 3000 }).catch(() => null) : null)
      : typeof onchainPayments[which.fn] === 'function' ? await onchainPayments[which.fn]({ waitMs: 3000, ...(which.limit ? { limit: which.limit } : {}) }).catch(() => null) : null;
    if (!list) return res.status(503).json({ error: which.none });
    // One payout address (?pay_to=…): its line in the full list (not only the first 100), with its rank, so anyone can
    // look up an address the map groups under "other addresses". EVM addresses compare in lower case.
    if (req.query.pay_to !== undefined) {
      const want = String(req.query.pay_to).trim();
      if (!/^[A-Za-z0-9.:_-]{20,100}$/.test(want)) return res.status(400).json({ error: 'pay_to must be a payout address (20 to 100 letters, digits, . : _ -)' });
      const same = /^0x/i.test(want) ? (a) => String(a).toLowerCase() === want.toLowerCase() : (a) => a === want;
      const full = which.evm
        ? await onchainPayments.sellersEvm(which.evm, { waitMs: 3000, limit: Infinity }).catch(() => null)
        : await onchainPayments[which.fn]({ waitMs: 3000, limit: Infinity }).catch(() => null);
      const all = full?.sellers || list.sellers;
      const i = all.findIndex((r) => same(r.pay_to));
      return res.json({ network: list.network, days: list.days, as_of: list.as_of, paid: list.paid, pay_to: want, found: i >= 0, ...(i >= 0 ? { rank: i + 1, seller: all[i] } : {}) });
    }
    res.json(list);
  });

  // Verified by Concordium for one seller (lib/concordium-seller.js): what the Fizzl Agent Wallet shows next to a
  // seller in its search and on a receipt, and checks right before an agent pays (with the payTo it is about to pay).
  // Free and read-only: the seller's Agent Card, the registry and a served proof, nothing else (no 402 probe when
  // accepts are given, no outreach draft). Six times the free check's rate, since a wallet asks per seller.
  // Agent Cards for ccd-agent-kit agents, made from a badge and spending rules and hosted here, for owners without a
  // website (lib/concordium-cards.js; the setup page /concordium-kit.html). Ten new cards an hour per address.
  const cardRoutes = createCardRoutes({ store: cardStore, publicUrl: env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu', fetchImpl: cardFetch });
  app.post('/api/v1/concordium/cards', rateLimit({ windowMs: 60 * 60 * 1000, max: limits.max }), cardRoutes.make);
  app.get('/concordium/cards/:id.json', rateLimit({ windowMs: 60 * 1000, max: 120 }), cardRoutes.serve);

  app.post('/api/v1/concordium/seller', rateLimit({ windowMs: limits.windowMs, max: limits.max * 6 }), express.json({ limit: '16kb' }), async (req, res) => {
    const { url: targetUrl } = req.body || {};
    let accepts, networks;
    try {
      if (typeof targetUrl !== 'string' || !/^https?:\/\//i.test(targetUrl) || targetUrl.length > 2000) return res.status(400).json({ error: 'url (http or https) is required' });
      new URL(targetUrl);
      accepts = cleanAccepts(req.body.accepts);
      networks = cleanNetworks(req.body.networks);
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.status ? err.message : 'Not a valid URL.' });
    }
    try {
      const seller = await concordiumSeller(targetUrl, { accepts, networks, safeFetch });
      // Refunds asked of this seller's Concordium accounts, and how many came (lib/concordium-refund.js); counts only.
      const payTos = [...new Set([...(accepts || []), ...(seller?.badge?.payees || [])].filter((a) => String(a?.network || '').startsWith('ccd:')).map((a) => a.payTo))];
      const asked = payTos.map((payTo) => ({ payTo, ...refunds.ofSeller(payTo) })).filter((r) => r.days);
      res.set('cache-control', 'no-store').json(asked.length ? { ...seller, refunds: asked } : seller);
    } catch (err) {
      res.status(502).json({ error: `could not check: ${err.message}` });
    }
  });

  // Lock destinations (lib/concordium-destinations.js): for up to 10 sellers an agent may pay, the payout addresses
  // Concordium vouches for, as an allow-list per network. What Protocol-Level Locks ring-fence an agent's funds to, or a
  // wallet's spend rules allow today. Free and read-only; the base free rate, since one call checks up to 10 sellers.
  app.post('/api/v1/concordium/destinations', rateLimit({ windowMs: limits.windowMs, max: limits.max }), express.json({ limit: '32kb' }), async (req, res) => {
    try {
      res.set('cache-control', 'no-store').json(await concordiumDestinations(req.body && req.body.urls, { safeFetch }));
    } catch (err) {
      res.status(err.status || 502).json({ error: err.status ? err.message : `could not check: ${err.message}` });
    }
  });

  // One Concordium badge on its own (lib/concordium-agent.js lookupBadge, the same as the free MCP tool
  // concordium_badge_check): its agent in the registry, the owner account, the anchored card and the key it binds.
  // The Fizzl Agent Wallet asks this before it links an agent's badge to an owner whose Concordium ID it checked: the
  // badge counts only when the registry names that same account as the agent's owner. Free and read-only.
  app.post('/api/v1/concordium/badge', rateLimit({ windowMs: limits.windowMs, max: limits.max * 6 }), express.json({ limit: '16kb' }), async (req, res) => {
    const badge = req.body && req.body.badge;
    if (typeof badge !== 'string' || !badge.trim() || badge.length > 200) return res.status(400).json({ error: 'badge (the badge or Agent ID, a string) is required' });
    try {
      // An x402-mandate/1 envelope the agent showed, to hold against the spending rules its owner pinned (optional).
      const mandate = req.body && req.body.mandate && typeof req.body.mandate === 'object' && JSON.stringify(req.body.mandate).length <= 8192 ? req.body.mandate : null;
      res.set('cache-control', 'no-store').json(await lookupBadge(badge, { safeFetch, mandate }));
    } catch (err) {
      res.status(502).json({ error: `could not check: ${err.message}` });
    }
  });

  // The free check may also be called from the live demo on fizzl.eu (browser, CORS).
  app.use('/api/diagnose', fizzlCors);
  app.post('/api/diagnose', rateLimit(limits, passVerifier), express.json({ limit: '64kb' }), async (req, res) => {
    const { url: targetUrl, body: rawBody } = req.body || {};
    let { method } = req.body || {};
    if (!targetUrl || typeof targetUrl !== 'string') return res.status(400).json({ error: 'url is required' });
    if (method !== undefined && !['GET', 'POST'].includes(method)) return res.status(400).json({ error: 'method must be GET or POST' });
    // An example request body for a POST route that checks its input before the 402 (JSON, at most 16 KB).
    const { body, error: bodyError } = normaliseBody(rawBody);
    if (bodyError) return res.status(400).json({ error: bodyError });
    if (body !== undefined && method === 'GET') return res.status(400).json({ error: 'body goes with POST' });
    if (body !== undefined) method = 'POST';
    try {
      new URL(targetUrl);
    } catch {
      return res.status(400).json({ error: 'Not a valid URL.' });
    }
    if (/^https?:\/\/[^/?#]*https?:/i.test(targetUrl)) return res.status(400).json({ error: 'This looks like two URLs pasted into each other; send only the endpoint URL.' });
    try {
      const report = await diagnoseLib.diagnose(targetUrl, { safeFetch, method, body, bazaarIndex: bazaar, cdpValidate, describe, poison, price: priceCheck, payments: onchainPayments, refusals: (u) => outcomes.refusals(u) });
      // A broken endpoint with a published contact: a draft for the owner's outreach (never sent from here).
      outreachHook.maybeDraft(targetUrl, report, { agent: req.get('user-agent') }).catch(() => {});
      // The page's own share link, for callers that only see JSON (curl, scripts):
      // opening it runs the same check again in the browser.
      const share = new URLSearchParams({ url: targetUrl, ...(method ? { method } : {}), ...(body !== undefined && body.length <= 2000 ? { body } : {}) });
      // The improvements for its info checks, with code (lib/recipes.js): free on the web page. Fixes for warnings and
      // failures stay the paid /api/v1/fix.
      let improvements = [];
      try { improvements = buildFixes(report).improvements; } catch { /* the page works without them */ }
      res.json({ ...report, improvements, share_url: `${req.protocol}://${req.get('host')}/?${share}` });
    } catch (err) {
      res.status(err.statusCode || 502).json({ error: err.message, checks: [] });
    }
  });

  // The wallet server, right before it mails an outreach draft: which of its findings are still there? Only with the
  // OUTREACH_KEY Doctor uses to hand in drafts (it runs the paid preflight's checks, so it isn't public).
  const recheckKey = env.OUTREACH_KEY ? crypto.createHash('sha256').update(env.OUTREACH_KEY).digest() : null;
  app.post('/api/outreach/recheck', async (req, res) => {
    if (!recheckKey) return res.status(404).json({ error: 'not_found' });
    const header = req.get('authorization') || '';
    const given = crypto.createHash('sha256').update(header.startsWith('Bearer ') ? header.slice(7) : '').digest();
    if (!crypto.timingSafeEqual(given, recheckKey)) return res.status(401).json({ error: 'unauthorized' });
    const { url, ids } = req.body || {};
    try { if (typeof url !== 'string' || !/^https?:$/.test(new URL(url).protocol)) throw new Error(); } catch { return res.status(400).json({ error: 'url is required' }); }
    if (!Array.isArray(ids) || !ids.length || ids.length > 12 || !ids.every((id) => typeof id === 'string' && id.length <= 60)) return res.status(400).json({ error: 'ids: 1 to 12 finding ids' });
    try {
      res.json(await recheckFindings({ url, ids, diagnose: (u) => diagnoseLib.diagnose(u, { safeFetch, bazaarIndex: bazaar }), preflight: (u) => preflight(u, { safeFetch }) }));
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Live numbers for fizzl.eu and its subdomains: totals only (lib/public-stats.js), plus where the money in the
  // x402 market goes (market, from the atlas build above).
  app.get('/api/stats', statsCors, async (_req, res) => {
    try {
      res.set('Cache-Control', 'public, max-age=60');
      res.json({ ...(await publicStats.get()), market: atlasState()?.market ?? null });
    } catch {
      res.status(503).json({ error: 'stats not available right now' });
    }
  });

  // Buy USDC on Base with a card, delivered to one wallet (Coinbase Onramp, lib/onramp.js): only for the Agent Wallet,
  // with ONRAMP_KEY, which checks who asks first. Coinbase takes the payment and sends the USDC; Fizzl holds nothing.
  app.get('/api/onramp', rateLimit({ windowMs: 60 * 1000, max: 30 }), onrampRoute({ env }));

  // Memory and uptime let the monitor see a leak coming before Render's 512 MB limit restarts the instance,
  // and an uptime that drops without a deploy is a crash.
  app.get('/api/health', (_req, res) => {
    const { rss, heapUsed, heapTotal, external } = process.memoryUsage();
    const mb = (n) => Math.round(n / 1048576);
    // heap_limit_mb is where V8 stops with "heap out of memory" (exit 134), which can sit well below Render's 512 MB.
    const memory = { rss_mb: mb(rss), heap_mb: mb(heapUsed), heap_total_mb: mb(heapTotal), heap_limit_mb: mb(require('node:v8').getHeapStatistics().heap_size_limit), external_mb: mb(external), cache_entries: require('./lib/ttl-sweep').cacheSizes() };
    res.json({ ok: true, paid: paidApi.paymentInfo, sanctions: paidApi.sanctions?.status() ?? null, payment_verdicts: paidApi.paymentVerdicts?.() ?? null, afuel: paidApi.afuel?.status() ?? null, ccd: paidApi.ccd?.status() ?? null, afuel_holders: paidApi.holders?.status() ?? null, memory, uptime_s: Math.round(process.uptime()), facilitator: facilitatorService.status() });
  });
  app.use(noApiRoute(app)); // after every route: JSON, and 405 with Allow for a wrong method
  // Last: a 5xx is answered as JSON and reported to Sentry when SENTRY_DSN is set (lib/error-report.js).
  app.errorReporter = createErrorReporter({ dsn: env.SENTRY_DSN, service: 'x402-doctor', release: require('./package.json').version });
  app.use(app.errorReporter.expressHandler());
  return app;
}

// Signed verdicts (lib/receipt.js): present when a signer is configured.
const RECEIPT_SCHEMA = {
  type: 'object',
  description: 'Signature over this whole answer (without receipt.signature), so the verdict can be verified later: EIP-191 personal_sign over canonical JSON (sorted keys, compact, ASCII-escaped). Signer addresses: /.well-known/x402-doctor-signer.json; free check: POST /api/v1/verify.',
  properties: {
    request_id: { type: 'string' },
    route: { type: 'string' },
    input_sha256: { type: 'string', description: 'sha256 of canonical JSON {route, input}: your query parameters as strings' },
    payment: {
      type: 'object',
      description: 'The payment behind this answer, from your x402 payment payload. EVM: payer + EIP-3009 nonce; find the settlement as AuthorizationUsed(payer, nonce) on the asset contract. Solana: payer + sha256 of the signed transaction you sent.',
      properties: {
        network: { type: 'string' }, asset: { type: 'string' }, amount: { type: 'string' }, pay_to: { type: 'string' },
        payer: { type: 'string' }, nonce: { type: 'string' }, transaction_sha256: { type: 'string' },
        proof: { type: 'string', enum: ['eip3009', 'svm-transaction'] },
      },
    },
    cert: {
      type: 'object',
      description: "The payout wallet's certificate for this signing key: personal_sign by authority over 'fizzl receipt signer\\nservice: <service>\\nsigner: <signer>\\nvalid_from: <date>'. Pin the payout wallet and a rotated key still verifies.",
      properties: { service: { type: 'string' }, signer: { type: 'string' }, valid_from: { type: 'string' }, authority: { type: 'string' }, signature: { type: 'string' } },
    },
    signed_at: { type: 'string' },
    signer: { type: 'string' },
    algorithm: { type: 'string', enum: ['eip191-canonical-json-v1'] },
    signature: { type: 'string' },
  },
  required: ['request_id', 'route', 'input_sha256', 'signed_at', 'signer', 'algorithm', 'signature'],
};
const withReceipt = (schema) => (schema && schema.properties ? { ...schema, properties: { ...schema.properties, receipt: RECEIPT_SCHEMA } } : schema);

const CONTACT = { name: 'Fizzl', url: 'https://fizzl.eu', email: 'Fizzl13@protonmail.com' };
// x402scan and AgentCash: the payout wallet's personal_sign of "https://x402-doctor.fizzl.eu" (signed 13 Oct 2026 on
// /sign-ownership, verified with x402scan's verifyOwnership), so the origin shows as ownership verified.
const OWNERSHIP_PROOFS = ['0x9965f72e5451dd9c70e8fd24a5b15dc42978be04998630bcdf8387b6651c63db4e5e3fa4d206fa09d777260a45964ac6bd412b5a53c9d82d58f841c855df7e271b'];

function openApi(origin, payment) {
  // An example request body, for a POST route that checks its input before the 402 (not for the batch).
  const bodyParam = { name: 'body', in: 'query', required: false, schema: { type: 'string' }, description: 'Example JSON request body (URL-encoded) for a POST endpoint that checks its input before the 402; implies POST. Without it, {} is sent and the requestBody example in the endpoint\'s /openapi.json is tried.' };
  const spec = {
    openapi: '3.1.0',
    info: {
      title: 'x402 Doctor',
      version: '2.5.0',
      termsOfService: 'https://fizzl.eu/terms/',
      description: "Diagnoses why an x402, MPP or L402 payment endpoint is broken, without a funded wallet: challenge format (x402, MPP and L402 / Lightning), accepts[], resource URL, Solana settlement readiness, discovery and browser paywall.",
      'x-guidance': 'Before paying an unknown x402 endpoint, call GET /api/v1/preflight?url=<endpoint>&max_usd=<budget> ($0.001): it answers go, caution or no_go with the recommended payment option and the reasons. Checking several endpoints at once: GET /api/v1/preflight/batch?url=<a>&url=<b> (up to 10, $0.005). Before an expensive call: GET /api/v1/preflight/deep?url=<endpoint> ($0.01) adds the full diagnosis, the daily history, the other endpoints of the same seller and domain moves. To debug your own endpoint, call GET /api/v1/diagnose?url=<endpoint> ($0.01): every check with pass/warn/fail and a fix hint. To get the code that fixes it, call GET /api/v1/fix?url=<endpoint> ($0.05): per problem the concrete change for your stack, filled in with your own values. None of them ever pays the endpoint. Every paid answer carries a signed receipt: keep it to prove later which verdict you got (for example why you paid an endpoint); the signer is at /.well-known/x402-doctor-signer.json and POST /api/v1/verify checks one for free.',
    },
    servers: [{ url: origin }],
    paths: {},
    'x-agentcash-provenance': { ownershipProofs: OWNERSHIP_PROOFS },
  };
  // The e-mail lets directories such as x402scan link the origin to its owner.
  spec.info.contact = CONTACT;
  if (!payment) return spec;
  spec.paths[PAID_ROUTE] = {
    get: {
      operationId: 'diagnoseX402Endpoint',
      summary: 'Check an x402 endpoint for payment problems',
      tags: ['x402', 'developer-tools'],
      'x-payment-info': {
        protocols: ['x402'],
        price: { mode: 'fixed', currency: 'USD', amount: payment.price.replace(/^\$/, '') },
        networks: payment.networks,
        asset: 'USDC',
      },
      parameters: [
        { name: 'url', in: 'query', required: true, example: 'https://ichimoku-signal.fizzl.eu/signal/BTC-USDT', schema: { type: 'string', format: 'uri' }, description: 'The x402 endpoint to diagnose' },
        { name: 'method', in: 'query', required: false, schema: { type: 'string', enum: ['GET', 'POST'] }, description: 'Endpoint method; default tries GET then POST' },
        bodyParam,
      ],
      responses: {
        200: { description: 'Diagnosis report', content: { 'application/json': { schema: withReceipt(REPORT_SCHEMA) } } },
        400: { description: 'Invalid input (rejected before payment)' },
        402: { description: 'Payment required (x402 challenge in the PAYMENT-REQUIRED header, mirrored in the body)' },
      },
    },
  };
  spec.paths[PREFLIGHT_ROUTE] = {
    get: {
      operationId: 'preflightX402Payment',
      summary: 'Check an x402 endpoint before paying it',
      tags: ['x402', 'payments'],
      'x-payment-info': {
        protocols: ['x402'],
        price: { mode: 'fixed', currency: 'USD', amount: payment.preflight.price.replace(/^\$/, '') },
        networks: payment.networks,
        asset: 'USDC',
      },
      parameters: [
        { name: 'url', in: 'query', required: true, example: 'https://ichimoku-signal.fizzl.eu/signal/BTC-USDT', schema: { type: 'string', format: 'uri' }, description: 'The x402 endpoint you are about to pay' },
        { name: 'method', in: 'query', required: false, schema: { type: 'string', enum: ['GET', 'POST'] }, description: 'Method you will call it with; default tries GET then POST' },
        bodyParam,
        { name: 'max_usd', in: 'query', required: false, example: '0.05', schema: { type: 'string' }, description: 'Your budget per call in USD; above it the verdict is no_go' },
        { name: 'network', in: 'query', required: false, schema: { type: 'string' }, description: 'CAIP-2 network you want to pay on, e.g. eip155:8453' },
        { name: 'client', in: 'query', required: false, schema: { type: 'string', enum: ['gateway'] }, description: "Set to gateway when your agent pays with Circle's Gateway client (@circle-fin/x402-batching) from a Gateway balance: Gateway-only endpoints are then not a caution, and Gateway options are recommended first." },
        { name: 'pay_to', in: 'query', required: false, schema: { type: 'string' }, description: 'The payout address (payTo) your agent was asked to pay, from the 402 it got. x402 Doctor screens that address too (OFAC SDN) and says caution (payto_not_shown) when the seller showed x402 Doctor another one: a seller can show a checker one 402 and buyers another.' },
      ],
      responses: {
        200: { description: 'Verdict (go / caution / no_go), recommended option and reasons', content: { 'application/json': { schema: withReceipt(PREFLIGHT_SCHEMA) } } },
        400: { description: 'Invalid input (rejected before payment)' },
        402: { description: 'Payment required (x402 challenge in the PAYMENT-REQUIRED header, mirrored in the body)' },
      },
    },
  };
  const buyerParams = [
    { name: 'method', in: 'query', required: false, schema: { type: 'string', enum: ['GET', 'POST'] }, description: 'Method you will call it with; default tries GET then POST' },
    { name: 'max_usd', in: 'query', required: false, example: '0.05', schema: { type: 'string' }, description: 'Your budget per call in USD; above it the verdict is no_go' },
    { name: 'network', in: 'query', required: false, schema: { type: 'string' }, description: 'CAIP-2 network you want to pay on, e.g. eip155:8453' },
        { name: 'client', in: 'query', required: false, schema: { type: 'string', enum: ['gateway'] }, description: "Set to gateway when your agent pays with Circle's Gateway client (@circle-fin/x402-batching) from a Gateway balance: Gateway-only endpoints are then not a caution, and Gateway options are recommended first." },
  ];
  const paidResponses = (description, schema) => ({
    200: { description, content: { 'application/json': { schema: withReceipt(schema) } } },
    400: { description: 'Invalid input (rejected before payment)' },
    402: { description: 'Payment required (x402 challenge in the PAYMENT-REQUIRED header, mirrored in the body)' },
  });
  const paymentInfo = (price) => ({ protocols: ['x402'], price: { mode: 'fixed', currency: 'USD', amount: price.replace(/^\$/, '') }, networks: payment.networks, asset: 'USDC' });
  if (payment.batch) {
    spec.paths[BATCH_ROUTE] = {
      get: {
        operationId: 'preflightX402Batch',
        summary: `Check up to ${payment.batch.max_urls} x402 endpoints before paying them`,
        tags: ['x402', 'payments'],
        'x-payment-info': paymentInfo(payment.batch.price),
        parameters: [
          { name: 'url', in: 'query', required: true, style: 'form', explode: true, example: ['https://ichimoku-signal.fizzl.eu/signal/BTC-USDT', 'https://presign-guard.fizzl.eu/v1/token'], schema: { type: 'array', maxItems: payment.batch.max_urls, items: { type: 'string', format: 'uri' } }, description: `The x402 endpoints, one url parameter each (?url=a&url=b), at most ${payment.batch.max_urls}` },
          ...buyerParams,
        ],
        responses: paidResponses('Per endpoint go / caution / no_go (or unknown), the recommended option and reasons, plus totals', BATCH_SCHEMA),
      },
    };
  }
  if (payment.deep) {
    spec.paths[DEEP_ROUTE] = {
      get: {
        operationId: 'preflightX402Deep',
        summary: 'Deep check of an x402 endpoint before an expensive payment',
        tags: ['x402', 'payments'],
        'x-payment-info': paymentInfo(payment.deep.price),
        parameters: [
          { name: 'url', in: 'query', required: true, example: 'https://ichimoku-signal.fizzl.eu/setups', schema: { type: 'string', format: 'uri' }, description: 'The x402 endpoint you are about to pay' },
          ...buyerParams,
          bodyParam,
        ],
        responses: paidResponses('The preflight verdict plus the full diagnosis, daily history, seller reliability and domain-move checks', DEEP_SCHEMA),
      },
    };
  }
  if (payment.cluster) {
    spec.paths[CLUSTER_ROUTE] = {
      get: {
        operationId: 'payerClusterCheck',
        summary: 'Is this Base wallet one of many run by one operator?',
        description: 'Finds the USDC transfer that funded the wallet (an archive read of past balances), whether the funder is a contract, a mint (bridged USDC) or an ordinary wallet, how many transactions that funder sent (10,000+: caution funder_very_busy, an exchange hot wallet or a large factory) and how many other wallets x402 Doctor was asked about came from the same ordinary wallet, and screens wallet and funder against the OFAC SDN list. no_go only for a sanctioned wallet or funder; caution never proves abuse (testers and directories use fresh wallets too). Only ordinary wallets are counted as funders: an operator that funds through its own contract is not seen this way. A failed chain read is a 503 and is not charged.',
        tags: ['x402', 'payments'],
        'x-payment-info': paymentInfo(payment.cluster.price),
        parameters: [
          { name: 'address', in: 'query', required: true, example: '0x3A5dB87d8fCF46ccA13bd7155982A32e2e24b2b0', schema: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' }, description: 'The payer wallet on Base' },
          { name: 'network', in: 'query', required: false, schema: { type: 'string', enum: ['base', 'eip155:8453'] }, description: 'Base only for now (default)' },
        ],
        responses: {
          200: { description: 'go / caution / no_go with reason codes, the funder and the cluster count', content: { 'application/json': { schema: withReceipt({ type: 'object', properties: { address: { type: 'string' }, network: { type: 'string' }, verdict: { type: 'string', enum: ['go', 'caution', 'no_go'] }, reasons: { type: 'array', items: { type: 'string', enum: ['payer_sanctioned', 'funder_sanctioned', 'sanctions_unavailable', 'funder_is_contract', 'funder_is_mint', 'funder_very_busy', 'funder_shared', 'small_funding_from_busy_wallet', 'wallet_new', 'funding_unknown'] } }, funder: { type: ['object', 'null'] }, wallet: { type: ['object', 'null'] }, cluster: { type: ['object', 'null'] }, sanctions_screen: { type: 'string', enum: ['done', 'unavailable', 'off'] }, sanctions_list: { type: 'object', description: 'Only when the OFAC list is old', properties: { stale: { type: 'boolean' }, checked_at: { type: 'string', description: 'When its source was last heard' } } } } }) } } },
          400: { description: 'Not a 0x address, or not Base (rejected before payment)' },
          402: { description: 'Payment required (x402 challenge in the PAYMENT-REQUIRED header, mirrored in the body)' },
          503: { description: 'Not charged: Base RPC unreachable or too slow (error chain_unavailable), or too many lookups waiting (error busy)' },
        },
      },
    };
  }
  if (payment.forge) {
    // x402 Forge's tools sold here (lib/forge-resale.js): one route for all, the price per tool in /api/v1/tools.
    const forgeInfo = { protocols: ['x402'], price: { mode: 'dynamic', currency: 'USD', min: '0.000001', max: '0.05' }, networks: payment.forge.networks, asset: 'USDC' };
    const slugParam = { name: 'slug', in: 'path', required: true, example: 'iban-nl', schema: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,80}$' }, description: 'The x402 Forge tool, as GET /api/v1/tools lists it' };
    const forgeResponses = {
      200: { description: "The tool's answer, as x402 Forge gives it, with x402 Doctor's signed receipt", content: { 'application/json': { schema: withReceipt({ type: 'object', properties: { ok: { type: 'boolean' }, result: {}, warnings: { type: 'array', items: { type: 'string' } } } }) } } },
      400: { description: 'Not charged: the input does not fit the tool' },
      402: { description: "Payment required: the tool's own price (at most $0.05) on every network x402 Doctor takes, with the tool's Bazaar input schema and an example, and its output schema when that fits" },
      404: { description: 'No such tool for sale (before payment)' },
      422: { description: 'Not charged: the tool could not answer this input' },
      502: { description: 'Not charged: x402 Forge did not run the tool' },
      503: { description: "Not charged: x402 Forge's tool list can't be read now (before payment)" },
    };
    const forgeDescription = "An x402 Forge tool (forge.fizzl.eu): small offline tools for agents (IBAN, VAT and phone checks, dates, amounts, and more). The tool runs at Forge; x402 Doctor sells it at Forge's own price, on Doctor's networks, with Doctor's signed receipt. Only an answer that succeeded is charged.";
    spec.paths[`${payment.forge.list}`] = {
      get: { operationId: 'listForgeTools', summary: 'x402 Forge tools sold by x402 Doctor (free)', tags: ['x402'], responses: { 200: { description: 'Every tool: slug, name, the question it answers, category, description, price, input names and url (its 402 has the input schema and an example, and the output schema when that fits)' }, 503: { description: "x402 Forge's tool list can't be read now" } } },
    };
    spec.paths['/api/v1/tool/{slug}'] = {
      get: { operationId: 'runForgeTool', summary: 'Run an x402 Forge tool, paid to x402 Doctor', description: `${forgeDescription} Parameters as query parameters.`, tags: ['x402', 'tools'], 'x-payment-info': forgeInfo, parameters: [slugParam], responses: forgeResponses },
      post: { operationId: 'runForgeToolWithBody', summary: 'Run an x402 Forge tool with a JSON body, paid to x402 Doctor', description: `${forgeDescription} Parameters as one JSON object (at most 64 KB).`, tags: ['x402', 'tools'], 'x-payment-info': forgeInfo, parameters: [slugParam], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } }, responses: forgeResponses },
    };
  }
  if (payment.delivery) {
    spec.paths[DELIVERY_ROUTE] = {
      get: {
        operationId: 'deliveryCheckX402Endpoint',
        summary: 'Have an x402 endpoint bought once: paid and delivered?',
        description: `x402 Doctor buys the endpoint once with the example input its listing declares (at most $${payment.delivery.cap_usd}, USDC on Base, from a dedicated wallet in GitHub Actions), checks the answer against the declared output schema, has TypeSafe's Jev judge whether it is what was paid for, and measures the charge on chain. Answers with a job id at once; GET ${DELIVERY_ROUTE}/{id} gives the status and, usually within 30 minutes, the result.`,
        tags: ['x402', 'payments'],
        'x-payment-info': paymentInfo(payment.delivery.price),
        parameters: [
          { name: 'url', in: 'query', required: true, example: DELIVERY_EXAMPLE, schema: { type: 'string', format: 'uri' }, description: `The x402 endpoint to buy once: https, a "go" from the pre-payment check, payable in USDC on Base, at most $${payment.delivery.cap_usd}` },
          { name: 'method', in: 'query', required: false, schema: { type: 'string', enum: ['GET', 'POST'] }, description: 'Endpoint method; default: the one its 402 answers to' },
        ],
        responses: {
          200: { description: 'The queued job: id, status and status_url', content: { 'application/json': { schema: withReceipt({ type: 'object', properties: { id: { type: 'string' }, url: { type: 'string' }, status: { type: 'string', enum: ['queued', 'awaiting_payment', 'done'] }, status_url: { type: 'string' }, queued_at: { type: 'string' }, endpoint_price_usd: { type: 'number' } } }) } } },
          400: { description: 'The endpoint cannot be bought this way (rejected before payment)' },
          402: { description: 'Payment required (x402 challenge in the PAYMENT-REQUIRED header, mirrored in the body)' },
          503: { description: 'Delivery checks unavailable or today\'s are taken (before payment)' },
        },
      },
    };
    spec.paths[`${DELIVERY_ROUTE}/{id}`] = {
      get: {
        operationId: 'deliveryCheckStatus',
        summary: 'Status and result of a delivery check (free)',
        tags: ['x402'],
        // Free on purpose: directories that probe every path (x402scan) list it as public instead of skipping it.
        security: [],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[a-z0-9]{10}$' } }],
        responses: { 200: { description: 'queued, awaiting_payment or done (with the result: delivered, off_schema, empty, charged_not_delivered, payment_rejected, error_not_charged, or a step that stopped it before paying)' }, 404: { description: 'Unknown id' } },
      },
    };
  }
  if (payment.pay_once) {
    const urlParam = { name: 'url', in: 'query', required: true, example: 'https://api.example.com/paid', schema: { type: 'string', format: 'uri' }, description: `Your paid endpoint: https, USDC on Base, at most $${payment.pay_once.cap_usd.toFixed(2)}` };
    spec.paths[LOOK_ROUTE] = {
      get: {
        operationId: 'payOnceLook',
        summary: 'What stands in the way of a payment check of this shop (free)',
        description: 'Reads the 402 and /.well-known/x402-pay-once.json on the same host, and pays nothing: is a payment id offered, what is asked, may this shop be checked, and what is missing. At most 20 an hour per caller.',
        tags: ['x402'],
        security: [],
        parameters: [urlParam, { name: 'method', in: 'query', required: false, schema: { type: 'string', enum: ['GET', 'POST'] }, description: 'Only used while there is no file; default GET' }],
        responses: { 200: { description: 'ready, payment_id (required, offered, not_offered or not_known), price_usd, file and problems' }, 400: { description: 'Not a public https url' }, 429: { description: 'Too many this hour' } },
      },
    };
    if (payment.pay_once.open) spec.paths[PAY_ONCE_ROUTE] = {
      get: {
        operationId: 'payOnceCheck',
        summary: 'Does your shop charge a buyer once, whatever happens?',
        description: `For the owner of the shop: its host must allow the check in /.well-known/x402-pay-once.json. x402 Doctor buys once on Base, sends that payment again (twice at once, after the answer, with a new signature, for another request, from a stranger with the same payment id) and then reads from the chain what was charged. $1 plus the shop's own price. Answers with a job id; GET ${PAY_ONCE_ROUTE}/{id} gives the public result, usually within an hour.`,
        tags: ['x402', 'payments'],
        'x-payment-info': { ...paymentInfo(payment.pay_once.price), price: { mode: 'dynamic', currency: 'USD', min: '1.00', max: (1 + payment.pay_once.cap_usd).toFixed(2) }, networks: payment.pay_once.networks },
        parameters: [urlParam],
        responses: {
          200: { description: 'The queued job: id, status and status_url', content: { 'application/json': { schema: withReceipt({ type: 'object', properties: { id: { type: 'string' }, url: { type: 'string' }, status: { type: 'string', enum: ['queued', 'awaiting_payment', 'done'] }, status_url: { type: 'string' }, queued_at: { type: 'string' } } }) } } },
          400: { description: 'The shop is not ready for it, with what is missing (before payment)' },
          402: { description: 'Payment required (x402 challenge in the PAYMENT-REQUIRED header, mirrored in the body)' },
          503: { description: 'Not available, or today\'s are taken (before payment)' },
        },
      },
    };
    spec.paths[`${PAY_ONCE_ROUTE}/{id}`] = {
      get: {
        operationId: 'payOnceStatus',
        summary: 'Status and result of a payment check (free)',
        tags: ['x402'],
        security: [],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[a-z0-9]{10}$' } }],
        responses: { 200: { description: 'queued, awaiting_payment or done, with the result (pass, fail, incomplete or not_run), each step and the transactions' }, 404: { description: 'Unknown id' } },
      },
    };
  }
  spec.paths['/api/v1/verify'] = {
    post: {
      operationId: 'verifyReceipt',
      summary: 'Check the signed receipt of a paid answer (free)',
      tags: ['x402'],
      security: [],
      description: 'Send the whole answer of a paid route as it came back. Add route and input to check as well that the receipt is for that request.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { response: { type: 'object', description: 'The whole paid answer, with its receipt (or send the answer itself as the body)' }, route: { type: 'string' }, input: { type: 'object', description: 'Your query parameters' } } } } } },
      responses: { 200: { description: 'valid true or false; with false, the reason', content: { 'application/json': { schema: { type: 'object', properties: { valid: { type: 'boolean' }, reason: { type: 'string' } }, required: ['valid'] } } } } },
    },
  };
  spec.paths[FIX_ROUTE] = {
    get: {
      operationId: 'fixX402Endpoint',
      summary: 'Get the code that fixes an x402 endpoint',
      tags: ['x402', 'developer-tools'],
      'x-payment-info': {
        protocols: ['x402'],
        price: { mode: 'fixed', currency: 'USD', amount: payment.fix.price.replace(/^\$/, '') },
        networks: payment.networks,
        asset: 'USDC',
      },
      parameters: [
        { name: 'url', in: 'query', required: true, example: 'https://x402-doctor.fizzl.eu/demo/broken', schema: { type: 'string', format: 'uri' }, description: 'Your x402 endpoint' },
        { name: 'method', in: 'query', required: false, schema: { type: 'string', enum: ['GET', 'POST'] }, description: 'Endpoint method; default tries GET then POST' },
        bodyParam,
        { name: 'stack', in: 'query', required: false, schema: { type: 'string', enum: Object.keys(STACKS) }, description: 'Your stack, if detection from the response headers is wrong' },
      ],
      responses: {
        200: { description: 'Per problem: why, steps and code for your stack', content: { 'application/json': { schema: withReceipt(FIX_SCHEMA) } } },
        400: { description: 'Invalid input (rejected before payment)' },
        402: { description: 'Payment required (x402 challenge in the PAYMENT-REQUIRED header, mirrored in the body)' },
      },
    },
  };
  // MPP discovery for MPPScan (mpp-pay.js): the evm (and tempo) offer next to the x402 fields.
  if (payment.mpp) addMppOffers(spec, { categories: ['payments', 'developer-tools', 'security'], docs: { homepage: origin, apiReference: `${origin}/openapi.json`, llms: `${origin}/skill.md` }, contact: CONTACT, tempo: payment.mpp.tempo });
  return spec;
}

const app = createApp();

if (require.main === module) {
  app.errorReporter.installProcessHooks();
  // All headers of a request together. Node stops at 16 KB (431), and a payment with post-quantum signatures can be larger.
  http.createServer({ maxHeaderSize: 32 * 1024 }, app).listen(PORT, () => {
    console.log(`x402 Doctor running on port ${PORT}`);
    app.media.warm();
    // BACKGROUND_JOBS=off: this copy answers requests but starts none of the timers below (IndexNow, workflow dispatches,
    // the anchor watch), so a second copy of the service (the old host while moving) doesn't run them twice.
    const jobsOff = process.env.BACKGROUND_JOBS === 'off';
    if (jobsOff) console.log('[jobs] BACKGROUND_JOBS=off: no IndexNow, refund scan, workflow dispatches or anchor watch in this copy');
    // Tell Bing (and so ChatGPT search and Copilot) about the pages (lib/indexnow.js).
    const { scheduleIndexNow, sitemapUrls } = require('./lib/indexnow');
    const origin = 'https://x402-doctor.fizzl.eu';
    if (!jobsOff) scheduleIndexNow({
      host: new URL(origin).host,
      urls: () => [...sitemapUrls(fs.readFileSync(path.join(__dirname, 'public', 'sitemap.xml'), 'utf8')), ...['/llms.txt', '/skill.md', '/openapi.json'].map((p) => origin + p)],
    });
    // The hourly on-chain payment count (onchain-payments.yml): GitHub ran its schedule only every 3.5 to 6.5 hours on
    // 19 Oct, and the public Base node serves about the last 5 hours of logs, so every longer gap lost blocks (coverage
    // 0.68). Doctor starts it every hour itself, with the token it has for the delivery check (Actions access to this
    // repository); the schedule stays as the fallback. First start 5 minutes after boot, so a restart loop starts few.
    const dispatchToken = process.env.DELIVERY_DISPATCH_TOKEN?.trim();
    if (dispatchToken && !jobsOff) {
      const { createDispatcher } = require('./lib/delivery-dispatch');
      const onchain = createDispatcher({ token: dispatchToken, workflow: 'onchain-payments.yml', waits: 'the hourly schedule is the fallback' });
      setTimeout(() => {
        onchain.dispatch();
        setInterval(() => onchain.dispatch(), 60 * 60 * 1000).unref();
      }, 5 * 60 * 1000).unref();
      // The day's Trust Index scan when GitHub dropped its scheduled run (lib/scan-watch.js), checked every half hour.
      const { createScanWatch } = require('./lib/scan-watch');
      const scanWatch = createScanWatch({
        dispatcher: createDispatcher({ token: dispatchToken, workflow: 'trust-scan.yml', inputs: { only_if_missing: 'true' }, waits: 'the next scheduled run scans' }),
        trustIndex: app.trustIndex,
      });
      setInterval(() => { scanWatch.tick().catch(() => {}); }, 30 * 60 * 1000).unref();
      // The Monday dependency audit and weekly report when GitHub dropped their scheduled runs (lib/weekly-watch.js).
      const { createWeeklyWatch } = require('./lib/weekly-watch');
      const weekly = createWeeklyWatch({
        token: dispatchToken,
        dispatch: (workflow) => createDispatcher({ token: dispatchToken, workflow, waits: 'next Monday\'s schedule is the fallback' }).dispatch(),
      });
      setInterval(() => { weekly.tick().catch(() => {}); }, 30 * 60 * 1000).unref();
    }
    // The day's Trust Index anchor on Concordium when GitHub dropped its scheduled runs (lib/anchor-watch.js): every half
    // hour once today's scan is served. ANCHOR_DISPATCH_TOKEN: a fine-grained token for Fizzl13/concordium-next only.
    const anchorToken = process.env.ANCHOR_DISPATCH_TOKEN?.trim();
    if (anchorToken && !jobsOff) {
      const { createDispatcher } = require('./lib/delivery-dispatch');
      const { createAnchorWatch, createAnchorLookup } = require('./lib/anchor-watch');
      const anchorWatch = createAnchorWatch({
        dispatcher: createDispatcher({ token: anchorToken, repo: 'Fizzl13/concordium-next', workflow: 'trust-anchor.yml', ref: 'main', waits: 'the hourly schedule is the fallback' }),
        anchored: createAnchorLookup({ token: anchorToken }),
        trustIndex: app.trustIndex,
      });
      setTimeout(() => {
        anchorWatch.tick().catch(() => {});
        setInterval(() => { anchorWatch.tick().catch(() => {}); }, 30 * 60 * 1000).unref();
      }, 10 * 60 * 1000).unref();
    }
  });
}

// checks and helpers stay importable from server.js for existing callers/tests
module.exports = {
  app,
  createApp,
  adminAuth,
  describeDoctorCall,
  isPrivateIp,
  protocolOf,
  networksOf,
  whyOf,
  createDailyQuota,
  visitorKeyOf,
  PORT,
  decodeChallengeValue: diagnoseLib.decodeChallengeValue,
  checkEnvelope: diagnoseLib.checkEnvelope,
  checkAccepts: diagnoseLib.checkAccepts,
  diagnose: diagnoseLib.diagnose,
};
