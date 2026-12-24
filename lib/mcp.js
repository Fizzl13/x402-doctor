// MCP server (Streamable HTTP, stateless) on POST /mcp, so MCP clients (Claude,
// Cursor, agent frameworks) and MCP directories can find and use x402 Doctor.
//
// Tools:
// - x402_quick_check (free, rate-limited): pass/warn/fail and the main problems.
// - x402_diagnose ($0.01), x402_preflight ($0.001), x402_preflight_batch
//   ($0.005, up to 10 endpoints), x402_preflight_deep ($0.01) and x402_fix
//   ($0.05), via x402: the same as the GET /api/v1/... routes, paid inside the
//   MCP call (_meta["x402/payment"]) at the same prices and on the same networks.
// - x402_delivery_check ($0.25): the paid delivery check (lib/delivery-checks.js), x402 Doctor buys the endpoint
//   once; x402_delivery_status (free) follows the job. Only with a job store (CREDITS_REDIS_URL).
// - verify_receipt (free): checks the signed receipt of a paid answer, as POST /api/v1/verify.
// - concordium_receipt_check (free): a Concordium payment's receipt against its transaction, as
//   POST /api/v1/concordium/receipt.
// - concordium_refund_record (free): a seller's refund record on Concordium, or one payment's refund, as
//   GET /api/v1/concordium/refund.
//
// Invalid input is refused before payment; a failed call is not charged.

'use strict';

const express = require('express');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { createPaymentWrapper } = require('@x402/mcp');
const { paidUsdOf } = require('./fizzl-vault');
const { withoutOffTokens } = require('./concordium-pay');
const priceUsd = (price) => Number(String(price).replace('$', '')) || 0;

// tools/list _meta: the price of a tool, or that it is free. Paid tools are paid inside the call, as x402 MCP does it
// (_meta["x402/payment"] on tools/call); an unpaid call answers with the full payment requirements and runs nothing.
const PRICE_META = 'eu.fizzl/price';
function priceMeta(tool) {
  if (!tool) return { paid: false, amount_usd: 0 };
  const networks = [...new Set((tool.accepts || []).map((a) => a && a.network).filter(Boolean))];
  return { paid: true, amount_usd: priceUsd(tool.price), currency: 'USD', protocol: 'x402', scheme: 'exact', networks, payment_meta_key: 'x402/payment' };
}
const { declareDiscoveryExtension } = require('@x402/extensions/bazaar');
const { limitKeyOf } = require('./fizzl-pass');
const { STACKS } = require('./stack');
const { paymentOf } = require('./receipt');
const credits = require('./credits');
const { NETWORK_ID_RE } = require('./networks');
const { merchantExtension } = require('./merchant');
const { normaliseBody } = require('./request-body');
const { handleA2a } = require('./a2a');

const VERSION = '1.0.3';
const FREE_CALLS_PER_HOUR = 10;
// Claude calls remote MCP servers from Anthropic's outbound range (platform.claude.com/docs/en/api/ip-addresses), so
// every Claude user of a connector arrives from the same few addresses. A per-IP limit would hold all of them to one
// caller's 10 an hour; they share a larger pool instead.
const ANTHROPIC_OUTBOUND = [['160.79.104.0', 21]];
const SHARED_FREE_CALLS_PER_HOUR = 300;

function ipv4Number(ip) {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m || m.slice(1).some((p) => Number(p) > 255)) return null;
  return m.slice(1).reduce((n, p) => n * 256 + Number(p), 0);
}

function isAnthropicIp(ip) {
  const n = ipv4Number(ip);
  if (n === null) return false;
  return ANTHROPIC_OUTBOUND.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(ipv4Number(base) / 2 ** (32 - bits)));
}
const EXAMPLE_URL = 'https://ichimoku-signal.fizzl.eu/signal/BTC-USDT';

const URL_ARG = z.string().describe('The x402 endpoint (public http(s) URL), e.g. https://api.example.com/paid');
// Only the delivery check (a purchase, not a reading) takes a method. The reading tools try GET, then an unpaid POST,
// and an example body means POST: Claude's connectors directory refuses a read-only tool that takes GET or POST.
const METHOD_ARG = z.enum(['GET', 'POST']).optional().describe('HTTP method of the paid route (default: GET, then POST)');
const BODY_ARG = z.string().max(16 * 1024).optional().describe('Example JSON request body, for a POST route that checks its input before the 402 (implies POST). Without it, {} is sent and the requestBody example in the endpoint\'s /openapi.json is tried.');

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] });
const toolError = (message) => ({ ...text(message), isError: true });

// A prepaid credit key (lib/credits.js) on an MCP request: the x-credit-key header, or Authorization: Bearer <key> when
// the token looks like a credit key (xdc_…). The Bearer form is for MCP clients that can only send a bearer token, such
// as a Claude Managed Agents vault credential (static_bearer, matched to this server's URL). Any other Bearer token is
// left alone.
function creditKeyOf(req) {
  const h = (req && req.headers) || {};
  const x = Array.isArray(h[credits.CREDIT_HEADER]) ? h[credits.CREDIT_HEADER][0] : h[credits.CREDIT_HEADER];
  if (typeof x === 'string' && x.trim()) return x.trim();
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(h.authorization || ''));
  return m && credits.isKey(m[1]) ? m[1] : null;
}

const CREDITS_BUY = 'Buy a pack with GET https://x402-doctor.fizzl.eu/api/v1/credits/1000 ($0.80 for 1000 credits) or pay this call over x402 without the key.';
function creditRefusal(taken, cost) {
  if (taken.reason === 'invalid') return `The credit key is not an x402 Doctor credit key (xdc_…). Nothing was charged. ${CREDITS_BUY}`;
  if (taken.reason === 'insufficient') return `This credit key has ${taken.credits} credit${taken.credits === 1 ? '' : 's'} left; this call costs ${cost}. Nothing was charged. ${CREDITS_BUY}`;
  if (taken.reason === 'unavailable') return 'Credits are unavailable right now, so this call did not run. Try again later, or pay this call over x402 without the key.';
  return `This credit key has no credits (never bought, used up and expired, or mistyped). Nothing was charged. ${CREDITS_BUY}`;
}
// A successful answer: the JSON as text (for clients that read text) and as structuredContent (matching the tool's outputSchema).
const json = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? { ...text(value), structuredContent: value } : text(value));

// Output schemas: the fields an agent acts on. Extra fields are allowed (passthrough), so new fields never break a call.
// MCP clients validate structuredContent even on an error result, and an unpaid call to a paid tool answers with
// x402's payment requirement as structuredContent ({ x402Version, accepts, ... }): so every field of a paid tool's
// schema is optional, and that answer passes as well.
const obj = (shape) => z.object(shape).passthrough();
// Loose on purpose: a paid answer must never fail the client's check after the payment went through.
const opt = (t) => t.nullable().optional();
const LIST = z.array(z.record(z.string(), z.unknown()));
const OVERALL = z.string().describe('pass, warn or fail');
const VERDICT = z.string().describe('go: pay; caution: stop and ask your user first, saying why; no_go: do not pay');
const NEXT = z.string().describe('pay, ask_user (a caution: tell your user why and pay only if they accept) or do_not_pay');
const PAID = {
  receipt: opt(z.record(z.string(), z.unknown())).describe('Signed receipt (EIP-191) binding the answer to your arguments'),
  accepts: opt(LIST).describe('Only on an unpaid call: the x402 payment options'),
};
const OUTPUT = {
  x402_quick_check: obj({
    url: z.string().optional(),
    overall: OVERALL.describe('pass, warn or fail'),
    failures: z.number(),
    warnings: z.number(),
    top_problems: z.array(z.string()).describe('Up to three problems, failures first'),
    next: z.string().optional(),
  }),
  x402_payee_check: obj({
    url: z.string().optional(),
    status: z.string().describe('pass: every payTo is bound to the seller\'s agent; warn: some are not; info: could not confirm; none: no ERC-8004 identity found'),
    summary: z.string(),
    agent: opt(z.record(z.string(), z.unknown())).describe('The identity checked: registry, agentId, block read, agent wallet'),
    payees: z.array(z.record(z.string(), z.unknown())).describe('Per payment option: network, payTo, asset, outcome (verified-wallet, verified-delegation, mismatch, invalid-delegation, endpoint-unlisted, owner-only, no-agent-wallet, not-read) and reason'),
    fix: opt(z.string()),
    ens: opt(z.record(z.string(), z.unknown())).describe('ENS payee-name, when the 402 declares extensions["payee-name"]: status, summary, name, and verdicts (per payment option: verdict true/false/inconclusive, reason payee-bound, origin-not-listed, payto-not-listed, name-expired, name-in-grace, name-not-normalized, no-records, resolution-failed or unsupported-name, matched_by, expires_at, parent_can_control, extended_resolver)'),
    concordium: opt(z.record(z.string(), z.unknown())).describe('Verified by Concordium, when the seller\'s Agent Card carries a Concordium badge: status, summary, agent (badge, network, owner, agent wallet) and payees (outcome per payment option: verified-wallet, verified-external-key, verified-safe-owner, owner-only, no-agent-wallet, mismatch, not-bound, revoked, card-mismatch, endpoint-unlisted, not-read)'),
  }),
  concordium_badge_check: obj({
    badge: z.string().describe('The badge as its short CIS-2 token address (an Agent ID is turned into it)'),
    valid: z.boolean().describe('Active, the card at agent_uri hashes to the metadata_hash on chain, and the card carries this badge'),
    issues: z.array(z.string()).describe('Why it is not valid; empty when valid'),
    network: opt(z.string()).describe('mainnet or testnet, from the badge\'s own registry contract'),
    tokenId: opt(z.union([z.string(), z.number()])),
    owner: opt(z.string()).describe('The owner account: a Concordium account, tied to a verified identity at the protocol level'),
    agentWallet: opt(z.string()),
    status: opt(z.string()),
    agentUri: opt(z.string()),
    card: opt(z.string()).describe('match, mismatch or unread'),
    card_origins: opt(z.array(z.string())).describe('The origins the anchored card lists as the agent\'s own'),
    external_key: opt(z.record(z.string(), z.unknown())).describe('The key the agent binds with CIS-8: namespace, key_type, the address it stands for, and still_bound (the CIS-8 registry still holds it for the owner)'),
    spending_rules: z.record(z.string(), z.unknown()).nullable().optional().describe('The owner\'s spending rules pinned in the anchored card (extension https://fizzl.eu/a2a/spending-rules/v1): pinned_by (the owner account), issuer (the Ed25519 key that signs the agent\'s x402 mandates), limits per token, and the agent\'s current mandate (budget, per payment, until, purpose, nonce); null when the card carries none'),
    mandate_check: z.record(z.string(), z.unknown()).optional().describe('Only with a mandate in the input: match (signed by the pinned key and the pinned mandate), signature_valid, and reason when it does not match'),
    exam: z.record(z.string(), z.unknown()).nullable().optional().describe('The Agent Safety Index (exam.fizzl.eu) for a site the anchored card lists, when that site vouches for the exam\'s operator wallet: admitted, current, score, traps_avoided, valid_until, agent_page. Informational; null when there is none'),
  }),
  x402_facilitator_status: obj({
    checked_at: z.string(),
    up: z.number().describe('Facilitators that answered GET /supported with at least one payment kind'),
    down: z.number(),
    network: opt(z.record(z.string(), z.unknown())).describe('With a network asked for: its CAIP-2 id, name, and facilitators_up (the ids that settle it right now)'),
    facilitators: LIST.describe('Per facilitator: id, name, url, state (up, slow, down, not_checked), note, networks (CAIP-2, testnet flag, schemes), schemes, x402_versions, recent checks, last_up'),
  }),
  concordium_lock_destinations: obj({
    checked_at: opt(z.string()),
    destinations: z.array(obj({
      network: z.string(),
      payTo: z.string(),
      seller: z.string(),
      how: opt(z.string()).describe('Why Concordium vouches for this payTo'),
      agent: z.record(z.string(), z.unknown()).nullable().optional(),
    })).describe('The payout addresses Concordium vouches for, one per network and payTo'),
    refused: z.array(z.record(z.string(), z.unknown())).describe('Sellers or payTos left off, with the reason'),
    allowlist: z.record(z.string(), z.array(z.string())).describe('The destinations per network: what a lock or a spend rule allows'),
    note: opt(z.string()),
  }),
  concordium_receipt_check: obj({
    valid: z.boolean().describe('true: the transaction pays exactly what the receipt says (its memo is the receipt\'s fingerprint)'),
    payer: opt(z.string()).describe('The paying account (Concordium accounts are tied to an identity-verified person)'),
    sponsor: z.string().nullable().optional().describe('The account that paid the fee, when the payment was sponsored'),
    time: z.string().nullable().optional(),
    paid: opt(z.record(z.string(), z.unknown())).describe('What was paid: network, asset, amount (smallest unit), payTo and resource'),
    summary: opt(z.string()),
    reason: opt(z.string()).describe('Why it is not valid'),
    not_read: opt(z.boolean()).describe('The chain could not be read: not a verdict about the receipt'),
    tx: opt(z.string()),
    network: opt(z.string()),
    read_via: opt(z.string()).describe('wallet-proxy (CCD) or facilitator (tokens such as USDR)'),
    how: opt(z.string()),
  }),
  concordium_refund_record: obj({
    pay_to: opt(z.string()),
    refunds: opt(z.record(z.string(), z.unknown())).describe("The seller account's last 30 days: asked (refund requests by buyers whose paid call brought nothing, each backed by a real payment), refunded (found on chain), open, median_hours"),
    tx: opt(z.string()),
    asked: z.record(z.string(), z.unknown()).nullable().optional().describe('For one payment: the request (reason, when)'),
    refunded: z.record(z.string(), z.unknown()).nullable().optional().describe('For one payment: the refund (refund_tx, matched_by memo or amount, amount, at), or null'),
    how_to_refund: opt(z.string()),
    found: opt(z.boolean()),
  }),
  x402_trust_record: obj({
    url: z.string(),
    found: z.boolean().describe('false: not in the Trust Index (see how_to_list)'),
    days_checked: opt(z.number()),
    days_payable: opt(z.number()).describe('Days the daily scan found it payable (go or caution)'),
    payable_ratio: opt(z.number()),
    last: opt(z.string()).describe('Latest day: g go, c caution, n no_go, x unreachable'),
    last_scan: opt(z.record(z.string(), z.unknown())).describe('The latest verdict, reasons, price and networks'),
    submitted: opt(z.boolean()).describe('Added by its seller, not listed in a registry'),
    how_to_list: opt(z.string()),
  }),
  x402_trust_add: obj({
    ok: z.boolean().describe('true: added, already added, or already listed'),
    status: opt(z.string()).describe('added, submitted (already added) or listed (a registry lists it)'),
    url: opt(z.string()),
    verdict: opt(z.string()).describe('The pre-payment verdict when it was added'),
    message: opt(z.string()),
    error: opt(z.string()).describe('Why it was not added'),
    check: opt(z.string()).describe('The free web check for this URL'),
  }),
  check_payment_proof: obj({
    overall: OVERALL,
    decoded: z.record(z.string(), z.unknown()).optional().describe('Transaction, network and payer named in the header'),
    explorer: z.string().nullable().optional().describe('Explorer link for the transaction'),
    onchain: z.record(z.string(), z.unknown()).nullable().optional().describe('Whether the transaction exists and succeeded, and the USDC transfers'),
    checks: LIST.optional(),
  }),
  x402_diagnose: obj({
    url: opt(z.string()),
    overall: opt(OVERALL).describe('pass, warn or fail (absent on the payment requirement)'),
    checks: opt(LIST).describe('Every check with its status, message and hint'),
    ...PAID,
  }),
  x402_preflight: obj({
    url: opt(z.string()),
    verdict: opt(VERDICT),
    safe_to_pay: opt(z.boolean()),
    next_step: opt(NEXT),
    summary: opt(z.string()).describe('One line, e.g. OK to pay: $0.02 on Base.'),
    options: opt(LIST).describe('Each payment option with its network, price and problems'),
    reasons: opt(LIST),
    ...PAID,
  }),
  x402_fix: obj({
    url: opt(z.string()),
    overall: opt(OVERALL),
    summary: opt(z.string()),
    fixes: opt(LIST).describe('Each problem with steps and code for your stack'),
    improvements: opt(LIST).describe('Not wrong, but makes the service easier to find, trust or pay: steps and code'),
    unfixed: opt(LIST),
    ...PAID,
  }),
  x402_preflight_batch: obj({
    count: opt(z.number()),
    counts: opt(z.record(z.string(), z.number())).describe('How many go, caution, no_go and unknown'),
    results: opt(LIST).describe('One preflight per endpoint'),
    ...PAID,
  }),
  x402_preflight_deep: obj({
    url: opt(z.string()),
    verdict: opt(VERDICT),
    safe_to_pay: opt(z.boolean()),
    next_step: opt(NEXT),
    summary: opt(z.string()),
    options: opt(LIST),
    reasons: opt(LIST),
    ...PAID,
  }),
  x402_payer_check: obj({
    address: opt(z.string()),
    network: opt(z.string()),
    verdict: opt(z.string()).describe('go, caution or no_go (no_go only for a sanctions hit; caution is a hint, not proof of abuse)'),
    reasons: opt(z.array(z.string())).describe('Reason codes, e.g. funder_shared, small_funding_from_busy_wallet, funder_is_contract'),
    funder: opt(z.record(z.string(), z.unknown())).describe('Who funded the wallet with USDC: address, kind (eoa, contract or mint), sent_txs, funding (amount, time, tx)'),
    wallet: opt(z.record(z.string(), z.unknown())).describe('When the wallet was funded and its age in days'),
    cluster: opt(z.record(z.string(), z.unknown())).describe('How many wallets x402 Doctor was asked about share this funder (same_funder_asked) and the scope of that count'),
    sanctions_screen: opt(z.string()).describe('done, off or unavailable'),
    sanctions_list: opt(z.record(z.string(), z.unknown())).describe('Only when the OFAC list is old: stale, and checked_at (when its source was last heard)'),
    note: opt(z.string()),
    ...PAID,
  }),
  x402_delivery_check: obj({
    id: opt(z.string()).describe('The job id of this delivery check'),
    url: opt(z.string()),
    status: opt(z.string()).describe('queued, then done'),
    endpoint_price_usd: opt(z.number()),
    status_url: opt(z.string()),
    ...PAID,
  }),
  verify_receipt: obj({
    valid: z.boolean().describe('true: signed by an x402 Doctor signer, unchanged, and (when route and input are given) for that request'),
    reason: z.string().optional().describe('Why it is not valid'),
    signer: z.string().optional().describe('The address that signed it'),
    known_signer: z.boolean().nullable().optional().describe('Whether that address is a current, retired or certified x402 Doctor signer'),
    signer_status: z.string().nullable().optional().describe('current, retired or certified'),
    input_matches: z.boolean().optional().describe('Only with route and input: whether the receipt is for exactly that request'),
  }),
  x402_delivery_status: obj({
    id: z.string(),
    url: opt(z.string()),
    status: z.string().describe('awaiting_payment, queued or done'),
    result: opt(z.record(z.string(), z.unknown())).describe('Once done: paid_and_delivered, result, charged_usd, transaction, cache (could a CDN serve the paid answer to callers who did not pay)'),
    status_url: opt(z.string()),
    evidence_text: opt(z.string()).describe('Once done: the result as plain text a buyer can paste into a dispute (the transaction and the check id, no links)'),
  }),
};

function createRateLimiter(limit, windowMs) {
  const hits = new Map();
  return (key, factor = 1) => {
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (recent.length >= limit * factor) {
      hits.set(key, recent);
      return false;
    }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 10000) hits.clear();
    return true;
  };
}

// Same checks as validate() in paid-api.js, before any payment.
function urlError(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return 'url is not a valid URL';
  }
  return ['http:', 'https:'].includes(parsed.protocol) ? null : 'url must be http(s)';
}

function validateArgs(args) {
  const urls = Array.isArray(args.urls) ? args.urls : [args.url];
  for (const u of urls) {
    const error = urlError(u);
    if (error) return Array.isArray(args.urls) ? `${error}: ${String(u).slice(0, 200)}` : error;
  }
  if (args.max_usd !== undefined && !(Number(args.max_usd) > 0)) return 'max_usd must be a positive number, e.g. 0.05';
  if (args.network !== undefined && !NETWORK_ID_RE.test(String(args.network))) return 'network must be a CAIP-2 id, e.g. eip155:8453';
  if (args.body !== undefined && args.body !== '') {
    if (Array.isArray(args.urls)) return 'body goes with one endpoint: use x402_preflight for each POST route that needs one';
    const { error } = normaliseBody(args.body);
    if (error) return error;
    if (args.method === 'GET') return 'body goes with POST';
  }
  return null;
}

// An example body implies POST.
function methodOf(args) {
  return args.body ? 'POST' : args.method;
}

// Warnings about findability and tidiness (listings, openapi, a body mirror of the header): real, but they don't stop
// a payer, so they come after the warnings that do. Otherwise "no JSON body mirror" headlines an endpoint that only
// takes testnet money.
const MINOR_WARN = /^(envelope-body-mirror|openapi-|bazaar|cdp-validate|well-known|agent-identity|builder-code|solana-wallets|payment-identifier|refusal-extension|resource-metadata|merchant|accepts-order|head-unpaid|get-probe|x401)/;
const problemRank = (c) => (c.status === 'fail' ? 0 : MINOR_WARN.test(c.id) ? 2 : 1);

// The short answer the free tool gives: the verdict and the first problems, those that stop a payer first.
function summarize(report, { free = false } = {}) {
  const problems = report.checks.filter((c) => c.status === 'fail' || c.status === 'warn');
  return {
    url: report.url,
    overall: report.overall,
    failures: problems.filter((c) => c.status === 'fail').length,
    warnings: problems.filter((c) => c.status === 'warn').length,
    top_problems: problems.sort((a, b) => problemRank(a) - problemRank(b)).slice(0, 3).map((c) => `${c.status}: ${c.message}`),
    next: free
      ? 'The full report, with a fix hint per problem, is free on https://x402-doctor.fizzl.eu.'
      : 'x402_diagnose ($0.01) returns every check with a hint; x402_fix ($0.05) returns the code changes for your stack.',
  };
}

// The free payee check: the web check's payee-identity result on its own (lib/payee.js does the verification).
function payeeSummary(report) {
  const out = erc8004PayeeSummary(report);
  // Verified by Concordium (lib/concordium-agent.js): the badge's agent and its payee outcomes, next to ERC-8004's.
  const ccd = (report.checks || []).find((x) => x.id === 'concordium-agent');
  const withCcd = ccd ? (() => {
    const concordium = { status: ccd.status, summary: ccd.message, agent: ccd.agent, payees: ccd.payees || [], ...(ccd.hint ? { fix: ccd.hint } : {}) };
    if (out.status === 'none') return { url: report.url, status: ccd.status, summary: ccd.message, payees: concordium.payees, concordium, ...(ccd.hint ? { fix: ccd.hint } : {}) };
    return { ...out, concordium };
  })() : out;
  // ENS payee-name (lib/payee-name.js): the name the 402 declares and its verdicts, next to the others.
  const named = (report.checks || []).find((x) => x.id === 'payee-name');
  if (!named) return withCcd;
  const ens = { status: named.status, summary: named.message, name: named.ensName, verdicts: named.verdicts || [], ...(named.hint ? { fix: named.hint } : {}) };
  if (withCcd.status === 'none') {
    const payees = ens.verdicts.map((v) => ({ network: v.network, payTo: v.payTo, outcome: v.verdict === true ? 'payee-bound' : v.reason, ...(v.detail ? { reason: `${v.detail.field}: expected ${v.detail.expected}, got ${v.detail.got}` } : {}) }));
    return { url: report.url, status: named.status, summary: named.message, payees, ens, ...(named.hint ? { fix: named.hint } : {}) };
  }
  return { ...withCcd, ens };
}

function erc8004PayeeSummary(report) {
  const c = (report.checks || []).find((x) => x.id === 'payee-identity');
  const identity = report.checks?.find((x) => x.id === 'agent-identity');
  if (!c && !report.challenge) {
    return { url: report.url, status: 'none', summary: 'This URL did not answer with an x402 payment requirement, so there are no payees to check. Pass a paid route (one that answers 402).', payees: [] };
  }
  if (!c) {
    return {
      url: report.url,
      status: 'none',
      summary: identity ? `No payee verdict: ${identity.message}` : 'No ERC-8004 identity found for this endpoint (no extra.erc8004 in its 402 and no registration file pointing back to the domain), so its payTo cannot be bound to an agent.',
      payees: [],
      ...(identity?.hint ? { fix: identity.hint } : {}),
    };
  }
  const id = (c.payees || []).find((p) => p.identity)?.identity;
  return {
    url: report.url,
    status: c.status,
    summary: c.message,
    ...(id ? { agent: id } : {}),
    payees: (c.payees || []).map(({ identity, ...p }) => p),
    ...(c.hint ? { fix: c.hint } : {}),
  };
}

// The paid delivery check over MCP. Checked before payment like the HTTP route (nothing is charged for a refusal);
// the job is queued inside the paid call and released to the queue only once the payment settled, which @x402/mcp
// reports in the result's _meta["x402/payment-response"] (as the HTTP route waits for PAYMENT-RESPONSE).
async function deliveryToolCall({ delivery, paid, args, extra, ip, sign = (r) => r }) {
  const check = await delivery.precheck({ url: args.url, method: args.method }, ip);
  if (check.status) return toolError(check.error);
  let job = null;
  const out = await paid(async () => {
    try {
      job = await delivery.queue(check);
      return json(await sign(delivery.view(job)));
    } catch (err) {
      return toolError(`could not queue the check (${err.message}); nothing was charged`);
    }
  })(args, extra);
  const settlement = out && out._meta && out._meta['x402/payment-response'];
  if (job && !out.isError && settlement && settlement.success) {
    // Not waited for: it was paid, and while the store is away this is written down when it is back.
    delivery.settle(job, settlement.transaction || '').catch((err) => console.error('[delivery] settle mark failed:', err.message));
  }
  return out;
}

// accepts[] for a paid tool from the supported kinds the HTTP paywall fetched at start. Only
// when those aren't there yet are the facilitators asked: initialize() empties the kinds the
// paywall shares and asks every facilitator again, so running it while one was slow or down
// left every paid route without that network, answering 500 until a restart (14 Oct, 04:11 UTC).
async function requirementsFor(resourceServer, options) {
  const build = async () => {
    const accepts = [];
    // XRP's price follows a rate (a function); the MCP wrapper builds its accepts once, so XRP is HTTP only.
    for (const option of options) if (typeof option.price !== 'function') accepts.push(...(await resourceServer.buildPaymentRequirements(option)));
    return accepts;
  };
  try {
    return await build();
  } catch {
    await resourceServer.initialize();
    return build();
  }
}

function createMcpRouter({ resourceServer, config, diagnose, runPreflight, runBatch = null, runDeep = null, buildFixes, signer = null, feedback = null, checkPaymentProof = null, verifyReceipt = null, delivery = null, trust = null, concordium = null, concordiumReceipt = null, concordiumDestinations = null, concordiumRefunds = null, sharedFreePerHour = SHARED_FREE_CALLS_PER_HOUR, pass = null, vault = null, facilitators = null, creditStore = null, runCluster = null, overMcp = (payment, call) => call() }) {
  const TOOLS = [
    {
      name: 'x402_diagnose',
      accepts: config.accepts,
      price: config.price,
      title: 'Diagnose an x402 endpoint',
      summary: 'Every check of an x402 endpoint (402 challenge, accepts[], resource URL, Solana readiness, Bazaar/OpenAPI discovery, paywall) with a fix hint.',
      description: (p) => `Paid (${p} via x402 in USDC on Base, Solana, Monad, Polygon, Arbitrum, Avalanche, Algorand, Stellar or NEAR, or in RLUSD on the XRP Ledger): diagnose an x402 endpoint the way a paying agent would, without paying it: the 402 challenge format, every accepts[] option, the resource URL, Solana settlement readiness, which wallets can pay, Bazaar/OpenAPI discovery and the browser paywall. Returns every check with pass/warn/fail and a fix hint. For the endpoint's owner or a developer debugging it. Same as GET /api/v1/diagnose.`,
      input: { url: URL_ARG, body: BODY_ARG },
      example: { url: EXAMPLE_URL },
      tags: ['x402', 'developer-tools', 'diagnostics', 'payments'],
      run: (a) => diagnose(a.url, methodOf(a), a.body),
    },
    {
      name: 'x402_preflight',
      accepts: config.preflightAccepts,
      price: config.preflightPrice,
      title: 'Check an x402 endpoint before paying it',
      summary: 'go / caution / no_go before an agent pays an x402 endpoint, with the recommended payment option and why.',
      description: (p) => `Paid (${p} via x402 in USDC on Base, Solana, Monad, Polygon, Arbitrum, Avalanche, Algorand, Stellar or NEAR, or in RLUSD on the XRP Ledger): call this before your agent pays an x402 endpoint. Returns go, caution or no_go, the recommended payment option, and why: payment would fail, the seller's payout address is on the OFAC SDN sanctions list, over your budget (max_usd), price above what is advertised, not HTTPS, unknown token, its 30-day track record. Never pays the endpoint. The buyer's check for one call. Same as GET /api/v1/preflight.`,
      input: {
        url: URL_ARG,
        body: BODY_ARG,
        max_usd: z.number().positive().optional().describe('Your budget per call in USD, e.g. 0.05'),
        network: z.string().optional().describe('CAIP-2 network you want to pay on, e.g. eip155:8453'),
        client: z.enum(['gateway']).optional().describe("Set to gateway when your agent pays with Circle's Gateway client (@circle-fin/x402-batching) from a Gateway balance: Gateway-only endpoints are then not a caution, and Gateway options are recommended first."),
        pay_to: z.string().regex(/^[A-Za-z0-9:._-]{20,128}$/).optional().describe('The payout address (payTo) your agent was asked to pay, from the 402 it got. x402 Doctor screens that address too (OFAC SDN) and says caution (payto_not_shown) when the seller showed x402 Doctor another one: a seller can show a checker one 402 and buyers another.'),
        purpose: z.string().max(300).optional().describe("What the agent may spend on, in a few words: its owner's mandate purpose or its task, e.g. 'crypto market data for the trading bot'. TypeSafe Jev judges whether this endpoint fits it; outside or unsure is a caution (outside_purpose, purpose_unsure): ask your user."),
      },
      example: { url: EXAMPLE_URL, max_usd: 0.05 },
      tags: ['x402', 'payments', 'safety', 'pre-payment'],
      run: (a) => runPreflight(a.url, { method: methodOf(a), body: a.body, maxUsd: a.max_usd, network: a.network, client: a.client, payTo: a.pay_to, purpose: a.purpose?.trim() || null }),
    },
    {
      name: 'x402_fix',
      accepts: config.fixAccepts,
      price: config.fixPrice,
      title: 'Fix plan for an x402 endpoint',
      summary: 'Diagnoses an x402 endpoint, then gives per problem the concrete change as code for your stack, filled in with your own values.',
      description: (p) => `Paid (${p} via x402 in USDC on Base, Solana, Monad, Polygon, Arbitrum, Avalanche, Algorand, Stellar or NEAR, or in RLUSD on the XRP Ledger): diagnoses your x402 endpoint, then returns per problem the concrete change as code for your stack (${Object.keys(STACKS).join(', ')}), filled in with your own payTo, amount, network and route. A working endpoint gets improvements too (ERC-8004 identity, Base Builder Code, x402scan ownership proof, skill.md, browser paywall, Bazaar output schema), each with code. For the endpoint's owner; the diagnosis is included. Same as GET /api/v1/fix.`,
      input: { url: URL_ARG, body: BODY_ARG, stack: z.enum(Object.keys(STACKS)).optional().describe('Your server stack (default: detected)') },
      example: { url: EXAMPLE_URL, stack: 'express' },
      tags: ['x402', 'developer-tools', 'fix', 'code'],
      run: async (a) => buildFixes(await diagnose(a.url, methodOf(a), a.body), { stack: a.stack }),
    },
    ...(runBatch && config.batchAccepts ? [{
      name: 'x402_preflight_batch',
      accepts: config.batchAccepts,
      price: config.batchPrice,
      title: 'Check up to 10 x402 endpoints before paying',
      summary: 'go / caution / no_go for up to 10 x402 endpoints in one call, with totals.',
      description: (p) => `Paid (${p} via x402 in USDC on Base, Solana, Monad, Polygon, Arbitrum, Avalanche, Algorand, Stellar or NEAR, or in RLUSD on the XRP Ledger): the pre-payment check for up to 10 x402 endpoints at once. Per endpoint go, caution or no_go, the recommended payment option and why, plus totals. For marketplaces and agents that weigh several services. Never pays the endpoints. Same as GET /api/v1/preflight/batch.`,
      input: {
        urls: z.array(z.string()).min(1).max(10).describe('The x402 endpoints to check (public http(s) URLs), at most 10'),
        max_usd: z.number().positive().optional().describe('Your budget per call in USD, e.g. 0.05'),
        network: z.string().optional().describe('CAIP-2 network you want to pay on, e.g. eip155:8453'),
        client: z.enum(['gateway']).optional().describe("Set to gateway when your agent pays with Circle's Gateway client (@circle-fin/x402-batching) from a Gateway balance: Gateway-only endpoints are then not a caution, and Gateway options are recommended first."),
      },
      example: { urls: [EXAMPLE_URL, 'https://presign-guard.fizzl.eu/v1/token'], max_usd: 0.05 },
      tags: ['x402', 'payments', 'safety', 'pre-payment', 'batch'],
      run: (a) => runBatch(a.urls, { maxUsd: a.max_usd, network: a.network, client: a.client }),
    }] : []),
    ...(runDeep && config.deepAccepts ? [{
      name: 'x402_preflight_deep',
      accepts: config.deepAccepts,
      price: config.deepPrice,
      title: 'Deep check of an x402 endpoint before an expensive payment',
      summary: 'The pre-payment verdict plus the full diagnosis, the daily history, the seller\'s other endpoints and domain moves.',
      description: (p) => `Paid (${p} via x402 in USDC on Base, Solana, Monad, Polygon, Arbitrum, Avalanche, Algorand, Stellar or NEAR, or in RLUSD on the XRP Ledger): for expensive calls. The pre-payment verdict (go, caution or no_go) plus the full diagnosis, the 30-day history per day, how reliable the seller's other endpoints are and whether the endpoint moved domains. Never pays the endpoint. Worth it before a payment above about $1. Same as GET /api/v1/preflight/deep.`,
      input: {
        url: URL_ARG,
        body: BODY_ARG,
        max_usd: z.number().positive().optional().describe('Your budget per call in USD, e.g. 0.5'),
        network: z.string().optional().describe('CAIP-2 network you want to pay on, e.g. eip155:8453'),
        client: z.enum(['gateway']).optional().describe("Set to gateway when your agent pays with Circle's Gateway client (@circle-fin/x402-batching) from a Gateway balance: Gateway-only endpoints are then not a caution, and Gateway options are recommended first."),
      },
      example: { url: 'https://ichimoku-signal.fizzl.eu/setups', max_usd: 0.5 },
      tags: ['x402', 'payments', 'safety', 'pre-payment', 'due-diligence'],
      run: (a) => runDeep(a.url, { method: methodOf(a), body: a.body, maxUsd: a.max_usd, network: a.network, client: a.client }),
    }] : []),
    // The payer cluster check (lib/payer-cluster.js) as a paid tool: the same lookup as GET /api/v1/payer-cluster.
    ...(runCluster && config.clusterAccepts ? [{
      name: 'x402_payer_check',
      accepts: config.clusterAccepts,
      price: config.clusterPrice,
      title: 'Check who funded a paying wallet',
      summary: 'Is this Base wallet one of many run by one operator? Who funded it with USDC, how busy that funder is, how many checked wallets share it, and an OFAC screen of both: go / caution / no_go.',
      description: (p) => `Paid (${p} via x402 in USDC on Base, Solana, Monad, Polygon, Arbitrum, Avalanche, Algorand, Stellar or NEAR, or in RLUSD on the XRP Ledger): for sellers, about a wallet that pays them. Follows the wallet's USDC back to the transfer that funded it on Base and says whether the funder is an ordinary wallet, a contract (a bridge, relayer or app) or a mint (bridged USDC), how many transactions the funder has sent, how many other wallets x402 Doctor was asked about came from the same funder, and screens wallet and funder against the OFAC SDN list. Returns go, caution or no_go with reason codes (funder_shared, small_funding_from_busy_wallet, funder_very_busy, wallet_new, funder_is_contract, funder_is_mint, payer_sanctioned, funder_sanctioned, sanctions_unavailable, funding_unknown). no_go only for a sanctions hit; caution is a hint, never proof of abuse. Base only. Reads public chain data; when the chain can't be read the call fails and is not charged. Same as GET /api/v1/payer-cluster.`,
      input: {
        address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe('The paying wallet on Base (0x… 40 hex)'),
        network: z.enum(['base', 'eip155:8453']).optional().describe('Only Base for now (default base)'),
      },
      validate: (a) => (/^0x[0-9a-fA-F]{40}$/.test(String(a.address || '')) ? (a.network === undefined || a.network === 'base' || a.network === 'eip155:8453' ? null : 'network must be base (eip155:8453)') : 'address must be a Base wallet: 0x and 40 hex characters'),
      discoveryInput: { type: 'object', properties: { address: { type: 'string', description: 'The paying wallet on Base (0x… 40 hex)' } }, required: ['address'] },
      example: { address: '0x3a5db87d8fcf46cca13bd7155982a32e2e24b2b0' },
      tags: ['x402', 'payer check', 'sybil', 'wallet cluster', 'sanctions'],
      run: (a) => runCluster(a.address, a.network || 'base'),
    }] : []),
    ...(delivery && delivery.accepts ? [{
      name: 'x402_delivery_check',
      accepts: delivery.accepts,
      price: delivery.price,
      title: 'Have an x402 endpoint bought once: paid and delivered?',
      summary: 'x402 Doctor buys an x402 endpoint once with its declared example input and publishes whether it was paid and delivered.',
      description: (p) => `Paid (${p} via x402 in USDC on Base, Solana, Monad, Polygon, Arbitrum, Avalanche, Algorand, Stellar or NEAR, or in RLUSD on the XRP Ledger): not a reading but a purchase. x402 Doctor buys the endpoint once (at most $${delivery.capUsd}, USDC on Base, from its own wallet) with the example input its listing declares, checks the answer against the declared output schema, has TypeSafe's Jev judge whether it is what was paid for, and measures the charge on chain. Answers with a job id at once; the result usually comes within minutes. The endpoint must get a "go" from the pre-payment check and be payable in USDC on Base; otherwise it is refused before payment. Same as GET /api/v1/delivery-check.`,
      input: { url: URL_ARG.describe('The x402 endpoint to buy once (https, someone else\'s, payable in USDC on Base)'), method: METHOD_ARG },
      example: { url: delivery.example },
      tags: ['x402', 'payments', 'verification', 'delivery', 'trust'],
      delivery: true,
    }] : []),
  ];

  const wrappers = {};
  for (const tool of TOOLS) {
    let wrapper = null;
    wrappers[tool.name] = async () => {
      if (wrapper) return wrapper;
      // A Concordium token switched off (CONCORDIUM_TOKEN=off) is not offered here: the MCP tools have no CCD option.
      const accepts = await requirementsFor(resourceServer, withoutOffTokens(tool.accepts));
      if (!accepts.length) throw new Error('paid tools not configured (no payout wallet)');
      wrapper = createPaymentWrapper(resourceServer, {
        accepts,
        resource: { url: `mcp://tool/${tool.name}`, description: tool.summary, mimeType: 'application/json', serviceName: 'x402 Doctor', tags: tool.tags },
        extensions: {
          ...declareDiscoveryExtension({
            toolName: tool.name,
            description: tool.summary,
            transport: 'streamable-http',
            inputSchema: tool.discoveryInput ? tool.discoveryInput : tool.input.urls
              ? { type: 'object', properties: { urls: { type: 'array', items: { type: 'string' }, maxItems: 10, description: 'The x402 endpoints (public http(s) URLs)' } }, required: ['urls'] }
              : { type: 'object', properties: { url: { type: 'string', description: 'The x402 endpoint (public http(s) URL)' } }, required: ['url'] },
            example: tool.example,
          }),
          ...merchantExtension,
        },
      });
      return wrapper;
    };
  }

  const limiter = createRateLimiter(FREE_CALLS_PER_HOUR, 60 * 60 * 1000);
  const shared = createRateLimiter(sharedFreePerHour, 60 * 60 * 1000);
  const allowFreeFor = (ip) => () => (isAnthropicIp(ip) ? shared('anthropic') : limiter(ip));

  // free: only the free tools, for directories whose clients don't pay (POST /mcp/free, e.g. Claude's connectors
  // directory): no paid tool, nothing that buys, no feedback tool, and descriptions that don't point to paid tools.
  function buildServer(allowFree, caller = {}, { free = false } = {}) {
    const server = new McpServer({ name: 'x402-doctor', version: VERSION, title: 'x402 Doctor', websiteUrl: 'https://x402-doctor.fizzl.eu', icons: [{ src: 'https://x402-doctor.fizzl.eu/icon.png', mimeType: 'image/png', sizes: ['512x512'] }] });
    // Every tool says in tools/list, machine-readable, whether it costs anything (_meta["eu.fizzl/price"]), so an agent
    // or a scanner learns the price without calling the tool and without reading the description.
    const register = server.registerTool.bind(server);
    // Claude's connectors directory reads the title from annotations.title, so every tool carries it there too.
    server.registerTool = (name, cfg, cb) => register(name, { ...cfg, annotations: { title: cfg.title, ...(cfg.annotations || {}) }, _meta: { [PRICE_META]: priceMeta(TOOLS.find((t) => t.name === name)), ...(cfg._meta || {}) } }, cb);
    server.registerTool(
      'x402_quick_check',
      {
        title: 'Quick x402 endpoint check (free)',
        description: free
          ? `Free: does this x402 endpoint work for a paying agent? Returns pass, warn or fail with the number of problems and the top three. Never pays the endpoint. Limited to ${FREE_CALLS_PER_HOUR} calls per hour; the full report with a fix hint per problem is free on https://x402-doctor.fizzl.eu.`
          : `Free: does this x402 endpoint work for a paying agent? Returns pass, warn or fail with the number of problems and the top three. Limited to ${FREE_CALLS_PER_HOUR} calls per hour.`,
        inputSchema: { url: URL_ARG, body: BODY_ARG },
        outputSchema: OUTPUT.x402_quick_check,
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (args) => {
        if (!allowFree()) return toolError(free ? 'Free limit reached for this hour. Try again later, or use the free web page https://x402-doctor.fizzl.eu.' : `Free limit reached (${FREE_CALLS_PER_HOUR}/hour). Use x402_diagnose ($0.01 USDC via x402), or the free web page https://x402-doctor.fizzl.eu.`);
        const invalid = validateArgs(args);
        if (invalid) return toolError(invalid);
        try {
          return json(summarize(await diagnose(args.url, methodOf(args), args.body), { free }));
        } catch (err) {
          return toolError(`could not check: ${err.message}`);
        }
      }
    );
    server.registerTool(
      'x402_payee_check',
      {
        title: 'ERC-8004 payee verification (free)',
        description: `Free: is every payTo of this x402 endpoint really its seller's? Per payment option, one outcome of the draft ERC "x402 Payee Verification for ERC-8004 Agents": verified-wallet (the payTo is the agent wallet registered in the ERC-8004 Identity Registry), verified-delegation (the agent wallet signed an EIP-712 payee delegation for it), mismatch, invalid-delegation, endpoint-unlisted, owner-only (payTo is the identity's owner: never counted as verified), no-agent-wallet or not-read. The identity comes from the 402's extra.erc8004 or the seller's /.well-known/agent-registration.json. When the seller's /.well-known/agent-card.json carries a Concordium badge, the result also has concordium: the agent in Concordium's Agent Registry (CIS-8004; its owner is an identity-verified account) and per payTo verified-wallet, verified-external-key (a CIS-8 bound key), verified-safe-owner (a smart wallet that key owns, read live), owner-only, mismatch, not-bound, revoked, card-mismatch, endpoint-unlisted or not-read. When the 402 declares an ENS name (extensions["payee-name"], the x402 Identity WG draft), the result also has ens: whether that name's owner-set records on Ethereum list the origin and each payTo (payee-bound, origin-not-listed, payto-not-listed, name-expired, or inconclusive when the lookup fails). Never pays. Shares the free limit of ${FREE_CALLS_PER_HOUR} calls per hour.`,
        inputSchema: { url: URL_ARG, body: BODY_ARG },
        outputSchema: OUTPUT.x402_payee_check,
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (args) => {
        if (!allowFree()) return toolError(`Free limit reached (${FREE_CALLS_PER_HOUR}/hour). Try again later, or use the free web check on https://x402-doctor.fizzl.eu.`);
        const invalid = validateArgs(args);
        if (invalid) return toolError(invalid);
        try {
          return json(payeeSummary(await diagnose(args.url, methodOf(args), args.body)));
        } catch (err) {
          return toolError(`could not check: ${err.message}`);
        }
      }
    );
    if (checkPaymentProof) {
      server.registerTool(
        'check_payment_proof',
        {
          title: 'Check an x402 payment proof (free)',
          description: `Free: after paying an x402 endpoint, pass the PAYMENT-RESPONSE header it returned (X-PAYMENT-RESPONSE in v1). Returns the transaction, network and payer it names, whether that transaction exists on-chain and succeeded, and which USDC moved from whom to whom, with an explorer link. Read-only. Limited to ${FREE_CALLS_PER_HOUR} calls per hour.`,
          inputSchema: { header: z.string().min(8).max(20000).describe('The PAYMENT-RESPONSE header value (base64 JSON)') },
          outputSchema: OUTPUT.check_payment_proof,
          annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (args) => {
          if (!allowFree()) return toolError(`Free limit reached (${FREE_CALLS_PER_HOUR}/hour). Use the free web page https://x402-doctor.fizzl.eu/settlement.`);
          try {
            return json(await checkPaymentProof(args.header));
          } catch (err) {
            return toolError(err.message);
          }
        }
      );
    }
    // Verified by Concordium, without an endpoint: look up a badge (or the Agent ID Concordium's registry app shows).
    if (concordium) {
      server.registerTool(
        'concordium_badge_check',
        {
          title: 'Concordium badge lookup (free)',
          description: `Free: look up an agent in Concordium's Agent Registry (CIS-8004) by its badge, the CIS-2 token address an Agent Card carries, or by the longer Agent ID that Concordium's registry app shows. Returns whether the badge is valid (Active, the card at agent_uri hashes to the metadata_hash on chain, and that card carries this badge), the owner account (tied to a verified identity), the agent wallet, the origins the card lists, and the CIS-8 key the agent binds with the address it stands for and whether the CIS-8 registry still holds it, and its Agent Safety Index exam (exam.fizzl.eu) when a site the card lists vouches for the exam's operator. Read-only. Shares the free limit of ${FREE_CALLS_PER_HOUR} calls per hour.`,
          inputSchema: {
            badge: z.string().min(8).max(120).describe('The badge (e.g. Mf22oVsbu3vf4Jb1cga49), its ccd:<genesis>/cis-2:<address> form, or the registry app\'s Agent ID'),
            mandate: z.record(z.string(), z.unknown()).optional().describe('Optional: an x402-mandate/1 envelope ({ mandate, alg, sig }) the agent showed. Checked against the spending rules its owner pinned in the anchored card: signed by the pinned key, and the pinned mandate (nonce, budget, per payment, end date).'),
          },
          outputSchema: OUTPUT.concordium_badge_check,
          annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (args) => {
          if (!allowFree()) return toolError(`Free limit reached (${FREE_CALLS_PER_HOUR}/hour). Try again later.`);
          try {
            return json(await concordium(args.badge, args.mandate && JSON.stringify(args.mandate).length <= 8192 ? args.mandate : null));
          } catch (err) {
            return toolError(`could not look it up: ${err.message}`);
          }
        }
      );
    }
    // A Concordium payment's provable receipt against the chain (lib/concordium-receipt.js).
    if (concordiumReceipt) {
      server.registerTool(
        'concordium_receipt_check',
        {
          title: 'Concordium payment receipt check (free)',
          description: `Free: does this Concordium transaction pay exactly what this receipt says? A sponsor-first x402 payment on Concordium carries "x402r:" + the SHA-256 of its receipt as the memo (network, asset, amount, payTo, the paid resource's URL and a random ticket); the paying wallet keeps the receipt. Returns valid with the paying account (tied to a verified identity), or the reason it doesn't match. Reads the chain (CCD through Concordium's wallet proxy, tokens such as USDR through a Concordium x402 facilitator), never the seller. Read-only. Shares the free limit of ${FREE_CALLS_PER_HOUR} calls per hour.`,
          inputSchema: {
            receipt: z.record(z.string(), z.unknown()).describe('The receipt: { kind: "x402-concordium-receipt", v: 1, network, asset, amount, payTo, resource, ticket }'),
            tx: z.string().min(64).max(64).describe('The transaction hash'),
          },
          outputSchema: OUTPUT.concordium_receipt_check,
          annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (args) => {
          if (!allowFree()) return toolError(`Free limit reached (${FREE_CALLS_PER_HOUR}/hour). Use POST https://x402-doctor.fizzl.eu/api/v1/concordium/receipt (free).`);
          try {
            return json(await concordiumReceipt(args.receipt, args.tx));
          } catch (err) {
            return toolError(`could not check it: ${err.message}`);
          }
        }
      );
    }
    // A seller's refund record on Concordium, or one payment's refund (lib/concordium-refund.js).
    if (concordiumRefunds) {
      server.registerTool(
        'concordium_refund_record',
        {
          title: 'Concordium refund record (free)',
          description: `Free: does this Concordium seller give the money back when a paid call brings nothing? With pay_to (the seller's Concordium account, the payTo in its 402): its last 30 days, counts only: refunds asked by buyers (each backed by a real payment to it, checked against the chain), refunded (found on chain), still open, and the median hours a refund took. With tx (a payment's transaction): whether a refund was asked and whether it came, and how the seller refunds. Read-only. Shares the free limit of ${FREE_CALLS_PER_HOUR} calls per hour.`,
          inputSchema: {
            pay_to: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{50}$/).optional().describe("The seller's Concordium account"),
            tx: z.string().regex(/^[0-9a-fA-F]{64}$/).optional().describe("A payment's transaction hash"),
          },
          outputSchema: OUTPUT.concordium_refund_record,
          annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (args) => {
          if (!allowFree()) return toolError(`Free limit reached (${FREE_CALLS_PER_HOUR}/hour). Use GET https://x402-doctor.fizzl.eu/api/v1/concordium/refund (free).`);
          if (!args.pay_to && !args.tx) return toolError('give pay_to (a seller\'s Concordium account) or tx (a payment\'s transaction hash)');
          try {
            if (args.pay_to) return json({ pay_to: args.pay_to, refunds: concordiumRefunds.ofSeller(args.pay_to) || { days: 30, asked: 0, refunded: 0, open: 0, median_hours: null } });
            const s = await concordiumRefunds.status(args.tx);
            return json(s ? { found: true, ...s } : { found: false, tx: String(args.tx).toLowerCase(), asked: null, refunded: null });
          } catch (err) {
            return toolError(`could not read it: ${err.message}`);
          }
        }
      );
    }
    // Lock destinations (free): for the sellers an agent may pay, the payout addresses Concordium vouches for.
    if (concordiumDestinations) {
      server.registerTool(
        'concordium_lock_destinations',
        {
          title: 'Concordium lock destinations (free)',
          description: "Free: for up to 10 x402 sellers your agent may pay, the payout addresses Concordium's Agent Registry vouches for, as an allow-list per network. A payTo is on it only when the seller's Agent Card has a Verified by Concordium badge whose agent is Active, the card is the one anchored on chain and lists the seller's site, and the payTo is the agent's own wallet, its CIS-8 bound key, or a smart wallet that key owns. Use it as the destinations of a Concordium Protocol-Level Lock, or as the allow-list of your spend rules. Read-only.",
          inputSchema: { urls: z.array(z.string().url()).min(1).max(10).describe('The paid endpoints (or sites) of the sellers your agent may pay') },
          outputSchema: OUTPUT.concordium_lock_destinations,
          annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (args) => {
          if (!allowFree()) return toolError(`Free limit reached (${FREE_CALLS_PER_HOUR}/hour). Use POST https://x402-doctor.fizzl.eu/api/v1/concordium/destinations (free).`);
          try {
            return json(await concordiumDestinations(args.urls));
          } catch (err) {
            return toolError(`could not check them: ${err.message}`);
          }
        }
      );
    }
    // The x402 Trust Index (free): an endpoint's daily record, and adding one no registry lists yet (its seller's
    // agent, right after deploying it). Same as GET /api/trust and POST /api/trust/submit.
    if (facilitators) {
      server.registerTool(
        'x402_facilitator_status',
        {
          title: 'x402 facilitator status (free)',
          description: `Free: which public x402 facilitators (PayAI, x402.org, GoPlausible, x402.rs, Dexter, Daydreams, Semantic Pay and more) answer right now, and which networks and schemes each one settles. Give a network (CAIP-2 like eip155:8453, or an x402 v1 name like base, solana, xlayer) to get only the facilitators that settle it now. Read from each facilitator's GET /supported at most every 5 minutes; never verifies or settles anything. Use it to pick a facilitator for a new paid endpoint, or to see why payments on a network fail.`,
          inputSchema: { network: z.string().regex(/^[a-z0-9-]{2,32}(:[-_a-zA-Z0-9/+=]{1,64})?$/).optional().describe('A network to filter on, e.g. eip155:196 or xlayer') },
          outputSchema: OUTPUT.x402_facilitator_status,
          annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (args) => {
          // Not counted toward the free limit: the answer comes from the shared 5-minute cache, so a call costs nothing.
          try {
            return json(await facilitators.snapshot({ network: args.network || null }));
          } catch (err) {
            return toolError(`facilitator status unavailable: ${err.message}`);
          }
        }
      );
    }
    if (trust) {
      server.registerTool(
        'x402_trust_record',
        {
          title: 'x402 Trust Index record (free)',
          description: `Free: the daily track record of a paid x402 or MPP endpoint from the x402 Trust Index: on how many of the last 30 scanned days an agent could pay it, the latest verdict and reasons, price and networks. found: false when it is not in the index. Limited to ${FREE_CALLS_PER_HOUR} calls per hour.`,
          inputSchema: { url: URL_ARG },
          outputSchema: OUTPUT.x402_trust_record,
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async (args) => {
          if (!allowFree()) return toolError(`Free limit reached (${FREE_CALLS_PER_HOUR}/hour). Use GET https://x402-doctor.fizzl.eu/api/trust?url=… (free).`);
          try {
            const href = new URL(args.url).href;
            const record = await trust.lookup(href);
            if (!record) return json({ url: href, found: false, how_to_list: trust.howToList });
            const { history, days, ...rest } = record;
            return json({ url: href, found: true, ...rest, history });
          } catch (err) {
            return toolError(`could not look it up: ${err.message}`);
          }
        }
      );
      server.registerTool(
        'x402_trust_add',
        {
          title: 'Add your endpoint to the x402 Trust Index (free)',
          description: `Free: add your own paid endpoint to the x402 Trust Index when no registry lists it yet (CDP Bazaar, Circle's Agent Marketplace, GoPlausible, XRPL AI Hub, nohumans.directory, PayAPI Market, HIVE402, MPP directory). x402 Doctor first checks that it answers 402 with a payment challenge (x402, MPP or L402); the next daily scan starts its record, which buyers' agents see before they pay. At most 25 endpoints per host. Limited to ${FREE_CALLS_PER_HOUR} calls per hour.`,
          inputSchema: { url: URL_ARG },
          outputSchema: OUTPUT.x402_trust_add,
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async (args) => {
          if (!allowFree()) return toolError(`Free limit reached (${FREE_CALLS_PER_HOUR}/hour). Use POST https://x402-doctor.fizzl.eu/api/trust/submit (free).`);
          try {
            const out = await trust.submit(args.url);
            return json({ ok: out.status < 400, ...out.body });
          } catch (err) {
            return toolError(`could not add it: ${err.message}`);
          }
        }
      );
    }
    if (verifyReceipt && !free) {
      server.registerTool(
        'verify_receipt',
        {
          title: 'Verify a signed x402 Doctor answer (free)',
          description: 'Free: check the signed receipt that every paid x402 Doctor answer carries (diagnose, preflight, batch, deep, fix, delivery check; HTTP or MCP), for example to prove later which verdict you got before paying an endpoint. Pass the whole answer as response. Returns valid, the signer and whether it is an x402 Doctor signer; with route and input also whether the receipt is for exactly that request. A changed verdict or receipt fails. Read-only, nothing is stored. Same as POST /api/v1/verify.',
          inputSchema: {
            response: z.record(z.string(), z.unknown()).describe('The whole paid answer as you received it, including its receipt'),
            route: z.string().optional().describe('The request it answered: "mcp <tool name>" for an MCP answer (e.g. "mcp x402_preflight"), "GET /api/v1/preflight" for an HTTP one'),
            input: z.record(z.string(), z.unknown()).optional().describe('The tool arguments you sent (MCP), or the query parameters as strings (HTTP)'),
          },
          outputSchema: OUTPUT.verify_receipt,
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async (args) => {
          try {
            return json(await verifyReceipt(args.response, args.route, args.input));
          } catch (err) {
            return toolError(`could not verify: ${err.message}`);
          }
        }
      );
    }
    for (const tool of free ? [] : TOOLS) {
      server.registerTool(
        tool.name,
        {
          title: `${tool.title} (${tool.price} via x402)`,
          description: `${tool.description(tool.price)} The answer carries a signed receipt (EIP-191, bound to your arguments) that proves later which verdict you got.`,
          inputSchema: tool.input,
          ...(OUTPUT[tool.name] ? { outputSchema: OUTPUT[tool.name] } : {}),
          // The delivery check buys the endpoint (from x402 Doctor's own wallet): not a reading.
          annotations: tool.delivery ? { readOnlyHint: false, destructiveHint: false, openWorldHint: true } : { readOnlyHint: true, openWorldHint: true },
        },
        async (args, extra) => {
          const invalid = (tool.validate || validateArgs)(args); // before the payment step
          if (invalid) return toolError(invalid);
          let paid;
          const offered = extra && extra._meta && extra._meta['x402/payment'];
          try {
            const wrap = await wrappers[tool.name]();
            // A payment that may have paid already isn't answered with a new one to sign (lib/payment-retry.js).
            paid = (run) => (...call) => overMcp(offered, () => wrap(run)(...call));
          } catch (err) {
            return toolError(`payments unavailable: ${err.message}`);
          }
          if (tool.delivery) {
            const payment = paymentOf(offered);
            const sign = (result) => (signer ? signer.sign(result, { route: `mcp ${tool.name}`, input: args, payment }) : result);
            return deliveryToolCall({ delivery, paid, args, extra, ip: caller.ip, sign });
          }
          // No payment, but a credit key (x-credit-key, or Bearer xdc_…): paid from its prepaid credits, given back when
          // the call fails. A key that can't pay is refused with the reason, never charged and never silently ignored.
          const creditKey = !offered && creditStore ? creditKeyOf(caller.req) : null;
          if (creditKey) {
            const cost = Math.round(priceUsd(tool.price) / credits.CREDIT_USD);
            let taken;
            if (!credits.isKey(creditKey)) taken = { ok: false, reason: 'invalid' };
            else {
              try { taken = await creditStore.take(credits.hashKey(creditKey), cost); } catch (err) {
                taken = { ok: false, reason: 'unavailable' };
              }
            }
            if (!taken.ok) return toolError(creditRefusal(taken, cost));
            const refund = () => creditStore.refund(credits.hashKey(creditKey), cost).catch(() => {});
            if (caller.req) caller.req.fizzlCredits = { cost };
            try {
              const result = await tool.run(args);
              const out = json(signer && result && typeof result === 'object' ? await signer.sign(result, { route: `mcp ${tool.name}`, input: args, payment: null }) : result);
              if (out && out.isError) { refund(); return out; }
              return { ...out, _meta: { ...(out._meta || {}), 'fizzl/credits': { paid: true, credits: cost, credits_remaining: taken.credits } } };
            } catch (err) {
              refund();
              return toolError(`could not complete ${tool.name}: ${err.message} (the credits were given back)`);
            }
          }
          // No payment, but a Fizzl Pass proof on the request with enough credit: paid from the pass's vault.
          const fromVault = !offered && vault ? await vault.take(caller.req, priceUsd(tool.price)).catch(() => null) : null;
          if (fromVault) {
            try {
              const result = await tool.run(args);
              const out = json(signer && result && typeof result === 'object' ? await signer.sign(result, { route: `mcp ${tool.name}`, input: args, payment: null }) : result);
              if (out && out.isError) { fromVault.refund(); return out; }
              return { ...out, _meta: { ...(out._meta || {}), 'fizzl/vault': { paid: true, usd: fromVault.usd, balance_usd: fromVault.balance_usd } } };
            } catch (err) {
              fromVault.refund();
              return toolError(`could not complete ${tool.name}: ${err.message} (the credit was given back)`);
            }
          }
          const out = await paid(async () => {
            try {
              const result = await tool.run(args);
              // Signed like the HTTP answers (receipt.js): route "mcp <tool>", input = the tool arguments.
              const payment = paymentOf(offered);
              return json(signer && result && typeof result === 'object' ? await signer.sign(result, { route: `mcp ${tool.name}`, input: args, payment }) : result);
            } catch (err) {
              return toolError(`could not complete ${tool.name}: ${err.message}`); // not charged
            }
          })(args, extra);
          // Credit back for a pass wallet, once the payment settled (lib/fizzl-vault.js).
          const settled = out && !out.isError && out._meta && out._meta['x402/payment-response'];
          if (vault && settled && settled.success && settled.payer) vault.creditSettled({ payer: settled.payer, usd: paidUsdOf(offered), req: caller.req }).catch(() => {});
          return out;
        }
      );
    }
    if (delivery && !free) {
      server.registerTool(
        'x402_delivery_status',
        {
          title: 'Status of a delivery check (free)',
          description: 'Free: the status of a paid delivery check (GET /api/v1/delivery-check or the paid delivery-check tool), by its job id: awaiting_payment, queued or done, and once done the result: paid_and_delivered, the outcome, the charge measured on chain and the transaction, plus evidence_text: the same as plain text to paste into a dispute.',
          inputSchema: { id: z.string().regex(/^[a-z0-9]{10}$/).describe('The job id the delivery check answered with') },
          outputSchema: OUTPUT.x402_delivery_status,
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async (args) => {
          try {
            const view = await delivery.status(args.id);
            return view ? json(view) : toolError('unknown delivery check');
          } catch (err) {
            return toolError(`could not read the status: ${err.message}`);
          }
        }
      );
    }
    if (feedback && !free) {
      server.registerTool(
        feedback.mcpTool.name,
        {
          title: feedback.mcpTool.title,
          description: feedback.mcpTool.description,
          inputSchema: feedback.mcpShape(z),
          ...(feedback.mcpOutputShape ? { outputSchema: feedback.mcpOutputShape(z) } : {}),
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
        async (args) => feedback.mcpCall(args, caller)
      );
    }
    return server;
  }

  const router = express.Router();
  const handle = (free) => async (req, res) => {
    // A Fizzl Pass (X-Fizzl-Pass) counts per pass, with the tier's higher limit (lib/fizzl-pass.js).
    const held = await limitKeyOf(pass, req);
    const allowFree = held.claims ? () => limiter(held.key, held.factor) : allowFreeFor(req.ip);
    const server = buildServer(allowFree, { ip: req.ip, userAgent: req.headers['user-agent'], req }, { free });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[mcp] error:', err);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'internal error' }, id: null });
    }
  };
  // 256 kB like POST /api/v1/verify: a signed diagnose answer passed to verify_receipt can be larger than 64 kB
  // (server.js parses /mcp and /mcp/free with the same limit before its 4 kB parser).
  router.post('/mcp', express.json({ limit: '256kb' }), handle(false));
  router.post('/mcp/free', express.json({ limit: '256kb' }), handle(true));
  // A2A (lib/a2a.js): the same tools as POST /mcp, as A2A skills, with the same free limits, prices and payments.
  router.post('/a2a', express.json({ limit: '256kb' }), async (req, res) => {
    const held = await limitKeyOf(pass, req);
    const allowFree = held.claims ? () => limiter(held.key, held.factor) : allowFreeFor(req.ip);
    try {
      const out = await handleA2a(req.body, () => buildServer(allowFree, { ip: req.ip, userAgent: req.headers['user-agent'], req }));
      res.set('access-control-allow-origin', '*').json(out);
    } catch (err) {
      console.error('[a2a] error:', err);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'internal error' }, id: null });
    }
  });
  router.all('/a2a', (req, res) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed; POST A2A JSON-RPC (message/send, tasks/get) to /a2a. The Agent Card is at /.well-known/agent-card.json.' }, id: null });
  });
  // Static server card (SEP-1649) for MCP directories: the same tools as tools/list on /mcp,
  // read once from a server built like the one per request, so it never goes stale.
  let card = null;
  router.get('/.well-known/mcp/server-card.json', async (_req, res) => {
    try {
      card = card || serverCard(buildServer(() => false)).catch((err) => { card = null; throw err; });
      res.set('Access-Control-Allow-Origin', '*').set('Cache-Control', 'public, max-age=3600').json(await card);
    } catch (err) {
      console.error('[mcp] server card:', err);
      res.status(500).json({ error: 'server card unavailable' });
    }
  });
  router.all(['/mcp', '/mcp/free'], (req, res) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: `Method not allowed; POST JSON-RPC to ${req.path}` }, id: null });
  });
  return router;
}

// The server card: serverInfo, transport and capabilities as initialize returns them, and
// the tools as tools/list returns them, over an in-memory client.
async function serverCard(server) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'server-card', version: VERSION });
  await server.connect(serverSide);
  try {
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    return {
      serverInfo: client.getServerVersion(),
      transport: { type: 'streamable-http', endpoint: '/mcp' },
      capabilities: client.getServerCapabilities(),
      authentication: { required: false },
      tools,
      resources: [],
      prompts: [],
    };
  } finally {
    await client.close();
    await server.close();
  }
}

module.exports = { createMcpRouter, creditKeyOf, serverCard, FREE_CALLS_PER_HOUR, SHARED_FREE_CALLS_PER_HOUR, isAnthropicIp, VERSION, summarize, deliveryToolCall, payeeSummary };
