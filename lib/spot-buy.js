// Spot-buy sample: does "looks payable" turn into "paid and delivered"?
//
// The Trust Index only reads the 402 challenge; it never pays. Once a week this buys a small random sample of
// endpoints the index calls "go", with a dedicated wallet and hard caps, and records what happened after paying:
// delivered, an empty or off-schema answer, a refused payment, or money taken without an answer.
//
// Only x402 "exact" in USDC on Base. One endpoint per host, never a fizzl.eu service or a test/staging host.
// Right before paying: a fresh preflight (same checks as the paid one, including the OFAC screen of the payout
// address) must say go, the price must be under the per-call cap and fit the run's budget. The request is the
// seller's own declared example (Bazaar info.input) when there is one, and only if that example answers 402.
// Whether money left the wallet is measured on chain (the wallet's USDC balance before and after), not taken
// from the seller's word; the seller's PAYMENT-RESPONSE header is checked against the chain as well.

const dns = require('dns').promises;
const { probe402, checkEnvelope, exampleRequest, schemaErrors } = require('./diagnose');
const { preflight } = require('./preflight');
const { testByAddress } = require('./jev-triage');
const { claimsOf } = require('./jev-lure');
const { isPrivateIp } = require('./safe-fetch');
const { decodeSettlement } = require('./settlement');
const { unscreened } = require('./sanctions');

const BASE = 'eip155:8453';
const USER_AGENT = 'x402-doctor-spot-buy/1.0 (+https://x402-doctor.fizzl.eu/trust; buys a small random sample of endpoints once a week)';
const DEFAULTS = { n: 30, capUsd: 0.05, budgetUsd: 2 };
// How long a purchase may take, from the first request to the paid answer (an agent waits as long), and what counts
// as slow: many agents give up after 30 to 60 seconds, and for them a slow answer is a payment without an answer.
const WAIT_MS = 90_000;
const SLOW_MS = 30_000;
const LIMITS = { n: 50, capUsd: 0.1, budgetUsd: 5, ownCapUsd: 0.5 }; // hard ceilings, whatever the settings say
// (ownCapUsd: only for a run limited to our own routes, ownRoutesOnly, whose payments go to our own payout wallets)
const OWN_HOST = /(^|\.)(fizzl|agentfuel)\.eu$/i;
// AgentFuel (api.agentfuel.eu, Fizzl's own, 2 Dec 2026): its Base option pays Fizzl's payout wallet. An indexing
// payment to an agentfuel.eu route goes ahead only when the 402 really names that wallet.
const OWN_PAY_TO = { 'agentfuel.eu': '0x6b0f4651ed42893ab58139938175e4a69f175f25' };
const requiredPayTo = (host) => Object.entries(OWN_PAY_TO).find(([d]) => host === d || host.endsWith(`.${d}`))?.[1] ?? null;
// An indexing payment (scripts/index-payment.js): one call to one of our own routes, so the CDP Bazaar lists it.
// The CDP Bazaar drops a route after 30 days without a settled payment; one indexing payment keeps it listed.
// Our paid routes, each with the most a payment to it may cost: its price (Frits approved the delivery check's $0.25
// on 12 Oct 2026, paying every route below to keep it listed on 13 Oct 2026, and adding the prompt-injection check on
// 23 Oct 2026, and Fizzl Buy, the inkoper, the same day). The payment goes to our own payout wallet, so only what the
// delivery check and the inkoper then buy (up to $0.01) is really spent.
const OWN_ROUTES = [
  ['https://x402-doctor.fizzl.eu/api/v1/diagnose', 0.01],
  ['https://x402-doctor.fizzl.eu/api/v1/preflight', 0.001],
  ['https://x402-doctor.fizzl.eu/api/v1/preflight/batch', 0.005],
  ['https://x402-doctor.fizzl.eu/api/v1/preflight/deep', 0.01],
  ['https://x402-doctor.fizzl.eu/api/v1/fix', 0.05],
  ['https://x402-doctor.fizzl.eu/api/v1/delivery-check', 0.25],
  ['https://presign-guard.fizzl.eu/v1/check', 0.01],
  ['https://presign-guard.fizzl.eu/v1/check/explain', 0.03],
  ['https://presign-guard.fizzl.eu/v1/token', 0.01],
  ['https://presign-guard.fizzl.eu/v1/approvals', 0.02],
  ['https://presign-guard.fizzl.eu/v1/screen', 0.01],
  ['https://presign-guard.fizzl.eu/v1/injection', 0.01],
  ['https://buy.fizzl.eu/v1/buy', 0.02],
  ['https://ichimoku-signal.fizzl.eu/signal/BTC-USDT', 0.02],
  ['https://ichimoku-signal.fizzl.eu/signals/BTC-USDT', 0.15],
  ['https://ichimoku-signal.fizzl.eu/levels/BTC-USDT', 0.05],
  ['https://ichimoku-signal.fizzl.eu/scan', 0.1],
  ['https://ichimoku-signal.fizzl.eu/setups', 0.5],
  ['https://ichimoku-signal.fizzl.eu/setup/BTC-USDT', 0.1],
  // The signal alert (7 days, $0.05): the browser route and the agent route. A payment makes a Telegram watch that
  // nobody links (the bazaar example sends "telegram": true); it ends by itself after 7 days.
  ['https://ichimoku-signal.fizzl.eu/alert?pair=BTC-USDT&interval=4h', 0.05],
  ['https://ichimoku-signal.fizzl.eu/watch', 0.05],
  // Search-word paths (lib/bazaar-aliases.js, presign-guard src/bazaar-aliases.js): the same routes under the words
  // buyers search for, each listed in the Bazaar by its own payment.
  ['https://x402-doctor.fizzl.eu/api/v1/x402-preflight', 0.001],
  ['https://x402-doctor.fizzl.eu/api/v1/seller-check', 0.001],
  ['https://presign-guard.fizzl.eu/v1/transaction-check', 0.01],
  ['https://presign-guard.fizzl.eu/v1/sanctions-screening', 0.01],
  ['https://presign-guard.fizzl.eu/v1/token-approval-check', 0.02],
  ['https://buy.fizzl.eu/v1/find-and-buy-api', 0.02],
  // Fizzl Pay (x402-doctor#661): a quote for our own Ichimoku signal ($0.01 + the $0.002 fee), paid on Base so the
  // CDP facilitator's settlement lists /v1/pay in the Bazaar. Fizzl Pay then pays the signal from the buy wallet:
  // every leg goes to our own wallets.
  ['https://buy.fizzl.eu/v1/pay?url=https%3A%2F%2Fichimoku-signal.fizzl.eu%2Fsignal%2FBTC-USDT', 0.012],
  // AgentFuel (Frits "Index", 2 Dec 2026): its GET routes, with the examples its well-known file lists (AFUEL's own
  // mint: wrapped SOL made the RPC refuse getTokenLargestAccounts, a 502 that was never charged). Its POST routes since
  // 3 Dec 2026, paid with AgentFuel's own Bazaar example body: safe-buy, $0.01 (the token check answers; the placeholder
  // transaction is reported as unreadable) and the watch (the example's webhook is AgentFuel's test hook since
  // agent-coin-api#94, one hour; a watch from a payment ends by itself).
  ['https://api.agentfuel.eu/v1/rugcheck/8Qj1i5Q8DJ1HJW2rEpdzED47jNi2f5XvaqwykqQQpump', 0.002],
  ['https://api.agentfuel.eu/v1/rugcheck/robinhood/0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', 0.002],
  ['https://api.agentfuel.eu/v1/launches', 0.001],
  ['https://api.agentfuel.eu/v1/launches/robinhood', 0.001],
  ['https://api.agentfuel.eu/v1/exit-check/8Qj1i5Q8DJ1HJW2rEpdzED47jNi2f5XvaqwykqQQpump', 0.005],
  ['https://api.agentfuel.eu/v1/safe-buy', 0.01],
  ['https://api.agentfuel.eu/v1/watch', 0.05],
];
const routeKey = (u) => `${u.hostname.toLowerCase()}${u.pathname}`;
const INDEX_PAYMENT = {
  capUsd: 0.01,
  routes: OWN_ROUTES.map(([url, capUsd]) => ({ url, capUsd })),
  // The most per route, by host + path; any other fizzl.eu URL stays at capUsd.
  routeCaps: Object.fromEntries(OWN_ROUTES.map(([url, capUsd]) => [routeKey(new URL(url)), capUsd])),
  staleDays: 21, // pay a route once its last settled payment is this old: well before the Bazaar's 30 days
  userAgent: 'x402-doctor-index-payment/1.0 (+https://x402-doctor.fizzl.eu; one payment to our own route so the Bazaar lists it)',
};
// The most an indexing payment may cost for this target (ownTarget): the route's own cap, else INDEX_PAYMENT.capUsd;
// a target with its own capUsd (a Forge tool's price, forgeTargets) never more than that.
function indexCapFor(target) {
  let u;
  try { u = new URL(target.url); } catch { return INDEX_PAYMENT.capUsd; }
  const cap = INDEX_PAYMENT.routeCaps[routeKey(u)] ?? INDEX_PAYMENT.capUsd;
  return typeof target.capUsd === 'number' && target.capUsd > 0 ? Math.min(target.capUsd, cap) : cap;
}

// x402 Forge (forge.fizzl.eu): its tools, from its catalog, as indexing payments. Forge charges only on a 2xx
// answer, so each request carries the tool's own example input (input_example): as query parameters when every
// value is a string, number or boolean, else as a JSON body in a POST. Only tools for sale, on Base, at most $0.01
// each, only on forge.fizzl.eu; the cap of each payment is its price. skipped: the products left out, with why.
const FORGE = { host: 'forge.fizzl.eu', catalog: 'https://forge.fizzl.eu/catalog.json', maxUsd: 0.01 };
function forgeTargets(catalog) {
  const targets = [];
  const skipped = [];
  for (const p of catalog?.products || []) {
    const skip = (why) => skipped.push({ url: p?.url ?? null, slug: p?.slug ?? null, why });
    const price = Number(String(p?.price ?? '').replace(/^\$/, ''));
    const own = typeof p?.url === 'string' ? ownTarget(p.url) : null;
    if (!own || own.host !== FORGE.host || new URL(own.url).search) { skip('not a forge.fizzl.eu route'); continue; }
    // A sold tool answers 410 and points to its owner's copy: never paid or indexed (a missing sale counts as not for sale).
    if (p.sale !== 'for-sale') { skip(`sale ${p.sale ?? 'missing'}`); continue; }
    if (p.network !== BASE) { skip(`network ${p.network}`); continue; }
    if (!(price > 0 && price <= FORGE.maxUsd)) { skip(`price ${p.price}`); continue; }
    const example = p.input_example ?? {};
    if (!example || typeof example !== 'object' || Array.isArray(example)) { skip('no usable example input'); continue; }
    const flat = Object.values(example).every((v) => ['string', 'number', 'boolean'].includes(typeof v));
    let request;
    if (flat) {
      const u = new URL(own.url);
      for (const [k, v] of Object.entries(example)) u.searchParams.set(k, String(v));
      request = { url: u.href, method: 'GET', headers: {} };
    } else {
      request = { url: own.url, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(example) };
    }
    targets.push({ ...own, method: request.method, price_usd: price, capUsd: price, slug: p.slug ?? null, request });
  }
  return { targets, skipped };
}

// The same Forge tools as x402 Doctor sells them (1 Jan 2027, Frits: "Doctor verkoopt ze"): each target moved from
// forge.fizzl.eu/p/<slug> to x402-doctor.fizzl.eu/api/v1/tool/<slug>, same method, input and price (Doctor asks the
// Forge price), kept only when Doctor's own list (GET /api/v1/tools) has the slug: it leaves out tools Forge built to
// order for a seller. The payment goes to Doctor's payout wallet, which is ours.
// payTo: Doctor's payout wallet; a 402 that names any other address is not paid (review of #932).
const DOCTOR_TOOLS = { host: 'x402-doctor.fizzl.eu', list: 'https://x402-doctor.fizzl.eu/api/v1/tools', prefix: '/api/v1/tool/', payTo: '0x6b0f4651ed42893ab58139938175e4a69f175f25' };
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
function viaDoctor(targets, doctorList) {
  const sold = new Set((doctorList?.tools || []).map((t) => t?.slug).filter((x) => typeof x === 'string' && SLUG.test(x)));
  const moved = [];
  const skipped = [];
  for (const t of targets || []) {
    if (!t?.slug || !SLUG.test(t.slug)) { skipped.push({ url: t?.url ?? null, slug: t?.slug ?? null, why: 'no slug' }); continue; }
    if (!sold.has(t.slug)) { skipped.push({ url: t.url, slug: t.slug, why: 'not in Doctor\'s list' }); continue; }
    const url = `https://${DOCTOR_TOOLS.host}${DOCTOR_TOOLS.prefix}${t.slug}`;
    const req = new URL(t.request.url);
    const reqUrl = `${url}${req.search}`;
    const { requirePayTo, ...rest } = t;
    moved.push({ ...rest, url, host: DOCTOR_TOOLS.host, requirePayTo: DOCTOR_TOOLS.payTo, request: { ...t.request, url: reqUrl } });
  }
  return { targets: moved, skipped };
}

// Which of our routes need an indexing payment now: those whose last settled payment in the CDP Bazaar (its search
// results, quality.lastCalledAt; a listed route like /signal/:pair matches /signal/BTC-USDT) is staleDays old or
// more, and those the Bazaar does not list at all. Oldest first.
function staleRoutes(listed, { routes = INDEX_PAYMENT.routes, now = Date.now(), staleDays = INDEX_PAYMENT.staleDays } = {}) {
  const patterns = (listed || []).filter((r) => r && typeof r.resource === 'string').map((r) => {
    let u;
    try { u = new URL(r.resource); } catch { return null; }
    const path = u.pathname.split('/').map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/');
    return { host: u.hostname.toLowerCase(), path: new RegExp(`^${path}$`), last: Date.parse(r.quality?.lastCalledAt || '') || null };
  }).filter(Boolean);
  return routes.map((route) => {
    const u = new URL(route.url);
    const hits = patterns.filter((p) => p.host === u.hostname.toLowerCase() && p.path.test(u.pathname));
    const last = hits.reduce((max, p) => (p.last && (!max || p.last > max) ? p.last : max), null);
    const ageDays = last ? (now - last) / 86400e3 : null;
    return { ...route, listed: hits.length > 0, last_settled: last ? new Date(last).toISOString() : null, age_days: ageDays === null ? null : Math.round(ageDays * 10) / 10 };
  }).filter((r) => !r.listed || r.age_days === null || r.age_days >= staleDays)
    .sort((a, b) => (b.age_days ?? Infinity) - (a.age_days ?? Infinity));
}
const MAX_BODY = 512 * 1024;

// Outcomes after a purchase was attempted. "Paid and delivered" = delivered + off_schema (an answer came back).
const OUTCOMES = {
  delivered: 'Paid; a 2xx answer with content (matching the declared output schema when there is one)',
  off_schema: 'Paid; a 2xx answer that does not match the declared output schema',
  empty: 'Paid; a 2xx answer without content',
  charged_not_delivered: 'USDC left the wallet, but the answer was an error',
  payment_rejected: 'The seller answered 402 again after the payment was sent',
  error_not_charged: 'An error answer after paying, and no USDC left the wallet',
  payment_failed: 'No payment could be made (no usable option, signing or network error)',
};

function seededRandom(seed) {
  let h = 1779033703 ^ String(seed).length;
  for (const ch of String(seed)) { h = Math.imul(h ^ ch.charCodeAt(0), 3432918353); h = (h << 13) | (h >>> 19); }
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

// ISO week, e.g. "2026-W42" (kept for reference; the default seed is the run's date, so two runs in one week, a
// manual one and the Sunday one, don't buy the same sample).
function isoWeek(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } };
// Both URLs on one origin (scheme, host and port): a candidate's own request never goes anywhere else.
const sameHost = (a, b) => { try { return new URL(a).origin === new URL(b).origin; } catch { return false; } };

// The target of an indexing payment: only one of our own routes (https, a fizzl.eu host, no port or credentials),
// as a candidate for runSpotBuy. null for anything else.
function ownTarget(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password || !OWN_HOST.test(u.hostname)) return null;
  const host = u.hostname.toLowerCase();
  const payTo = requiredPayTo(host);
  return { url: u.href, host, method: null, price_usd: null, ...(payTo ? { requirePayTo: payTo } : {}) };
}

// The candidates: x402 resources judged "go" in the latest scan, payable on Base, priced above 0 and at most the
// cap, on https, not ours, not a test host. One random resource per host, hosts in random order, the first n.
// The seed (default: today's date, UTC) makes the sample reproducible: anyone can redraw it from the same index.
// Resources the sample may buy, by host: x402, judged "go" in the latest scan, payable on Base, priced above 0 and at
// most the cap, on https, not ours, not a test host.
function eligibleByHost(index, capUsd) {
  const byHost = new Map();
  for (const [key, r] of Object.entries(index?.resources || {})) {
    const url = r.url || key;
    const host = hostOf(url);
    const last = r.last || {};
    if (!host || r.p === 'mpp' || !String(r.h || '').endsWith('g')) continue;
    if (!url.startsWith('https://') || OWN_HOST.test(host) || testByAddress(url)) continue;
    if (!(last.price_usd > 0 && last.price_usd <= capUsd) || !(last.networks || []).includes(BASE)) continue;
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push({ url, method: r.method || null, price_usd: last.price_usd, host });
  }
  return byHost;
}

function selectCandidates(index, { n = DEFAULTS.n, capUsd = DEFAULTS.capUsd, seed = new Date().toISOString().slice(0, 10) } = {}) {
  const byHost = eligibleByHost(index, capUsd);
  const rnd = seededRandom(seed);
  const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const hosts = shuffle([...byHost.keys()].sort());
  const picks = hosts.slice(0, n).map((h) => { const list = byHost.get(h).sort((a, b) => a.url.localeCompare(b.url)); return list[Math.floor(rnd() * list.length)]; });
  return { pool: { hosts: byHost.size, resources: [...byHost.values()].reduce((s, l) => s + l.length, 0) }, seed, picks };
}

// A blind cross-check (since 17 Dec 2026, for an outside reviewer who assesses one endpoint before we buy it): one
// endpoint is drawn before the run, from the same eligible pool, and registered as "<date> <url>" (SPOT_BUY_BLIND).
// The run buys it as well, within the same budget, and reports it apart (blind) so the sample stays random.
// drawBlind: the pre-draw. One eligible endpoint, picked at random with the seed "blind:<date>" so anyone can redraw it
// from the same index. parseBlind: the registration, valid for the run on that date and the backup run the day after.
// blindCandidate: the registered endpoint, if it is still eligible at run time (null otherwise: not bought).
function drawBlind(index, { date, capUsd = DEFAULTS.capUsd } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('drawBlind needs a date (YYYY-MM-DD)');
  const byHost = eligibleByHost(index, capUsd);
  const rnd = seededRandom(`blind:${date}`);
  const hosts = [...byHost.keys()].sort();
  if (!hosts.length) return null;
  const host = hosts[Math.floor(rnd() * hosts.length)];
  const list = byHost.get(host).sort((a, b) => a.url.localeCompare(b.url));
  return { ...list[Math.floor(rnd() * list.length)], date, seed: `blind:${date}` };
}

function parseBlind(value, runDate) {
  const m = String(value || '').trim().match(/^(\d{4}-\d{2}-\d{2})\s+(https:\/\/\S+)$/);
  if (!m) return null;
  const days = (Date.parse(`${runDate}T00:00:00Z`) - Date.parse(`${m[1]}T00:00:00Z`)) / 86400e3;
  return days >= 0 && days <= 1 ? { date: m[1], url: m[2] } : null;
}

function blindCandidate(index, blind, { capUsd = DEFAULTS.capUsd } = {}) {
  if (!blind) return null;
  const host = hostOf(blind.url);
  return (eligibleByHost(index, capUsd).get(host) || []).find((c) => c.url === blind.url) || null;
}

// Re-checks: besides the random sample, a few sellers whose last purchase went wrong on their side are bought again
// (same endpoint), to see whether they fixed it. They are reported apart from the sample, so its numbers stay a
// random sample. Wrong on the seller's side: money taken without an answer, the payment refused, an empty or
// off-schema answer, or an error to the seller's own declared example.
const RETEST = { n: 3, maxAgeDays: 56 };
function failedOnSellerSide(r) {
  if (['charged_not_delivered', 'payment_rejected', 'empty', 'off_schema'].includes(r?.result)) return true;
  return r?.result === 'error_not_charged' && r.request?.source === 'example';
}

// history: earlier run reports (results/<date>.json), any order. Per host its latest purchase counts; a host whose
// latest purchase was itself a re-check is not re-checked again (one second look per failure, no weekly loop).
// The endpoint must still be eligible now (eligibleByHost); hosts in `exclude` (this week's sample) are skipped.
// The worst failures first (money taken without an answer, then a refused payment, then the rest), the most recent
// first within each.
const RETEST_RANK = { charged_not_delivered: 0, payment_rejected: 1 };
function selectRetests(history, index, { n = RETEST.n, capUsd = DEFAULTS.capUsd, exclude = new Set(), now = Date.now(), maxAgeDays = RETEST.maxAgeDays } = {}) {
  const latest = new Map();
  const reports = (history || []).filter((h) => h && Array.isArray(h.results) && h.date).sort((a, b) => a.date.localeCompare(b.date));
  for (const rep of reports) {
    for (const r of rep.results) if (r?.host) latest.set(r.host, { ...r, date: rep.date, retest: false });
    for (const r of rep.retests?.results || []) if (r?.host) latest.set(r.host, { ...r, date: rep.date, retest: true });
  }
  const byHost = eligibleByHost(index, capUsd);
  const out = [];
  const rank = (r) => RETEST_RANK[r.result] ?? 2;
  for (const [host, r] of [...latest].sort((a, b) => rank(a[1]) - rank(b[1]) || b[1].date.localeCompare(a[1].date) || a[0].localeCompare(b[0]))) {
    if (out.length >= n) break;
    if (r.retest || !failedOnSellerSide(r) || exclude.has(host)) continue;
    if ((now - Date.parse(`${r.date}T00:00:00Z`)) / 86400e3 > maxAgeDays) continue;
    const same = (byHost.get(host) || []).find((c) => c.url === r.url);
    if (!same) continue;
    out.push({ ...same, previous: { date: r.date, result: r.result, ...(r.reason ? { reason: r.reason } : {}) } });
  }
  return out;
}

// What the re-checks found: per seller its earlier result and the new one; fixed = an answer came back now.
function summarizeRetests(results, candidates = []) {
  const before = new Map(candidates.map((c) => [c.host, c.previous?.result ?? null]));
  const paid = results.filter((r) => r.step === 'paid' || r.result === 'charged_not_delivered');
  return {
    rechecked: paid.length,
    fixed: paid.filter((r) => r.result === 'delivered').length,
    still_failing: paid.filter((r) => r.result !== 'delivered').length,
    not_bought: results.length - paid.length,
    hosts: results.map((r) => ({ host: r.host, before: r.previous?.result ?? before.get(r.host) ?? null, now: r.result })),
  };
}

// A public host only: the catalogs are public, but a listing could point anywhere.
async function publicHost(host, lookup = dns.lookup) {
  const addrs = await lookup(host, { all: true });
  return addrs.length > 0 && addrs.every((a) => !isPrivateIp(a.address));
}

// USDC the payer sent in the settlement transaction, as the chain recorded it (checkSettlement's lookup). null when the
// transaction wasn't found, failed, or moved no USDC from the payer.
function paidOnChain(proof) {
  const chain = proof?.onchain;
  if (!chain?.found || !chain.ok) return null;
  const payer = String(proof.decoded?.payer || '').toLowerCase();
  const usdc = (chain.transfers || []).filter((t) => t.token === 'USDC' && typeof t.amount === 'number' && (!payer || String(t.from).toLowerCase().split(', ').includes(payer)));
  return usdc.length ? round6(usdc.reduce((sum, t) => sum + t.amount, 0)) : null;
}

// What the seller should send back, from its declared output schema (Bazaar), if any.
function outputSchemaOf(challenge) {
  const s = challenge?.extensions?.bazaar?.schema?.properties?.output?.properties?.example;
  return s && s.properties ? s : null;
}

function classify({ status, body, outputSchema, chargedUsd }) {
  if (status >= 200 && status < 300) {
    if (!body || !String(body).trim()) return 'empty';
    if (outputSchema) {
      let json; try { json = JSON.parse(body); } catch { return 'off_schema'; }
      return schemaErrors(outputSchema, json).length ? 'off_schema' : 'delivered';
    }
    return 'delivered';
  }
  if (status === 402) return chargedUsd > 0 ? 'charged_not_delivered' : 'payment_rejected';
  return chargedUsd > 0 ? 'charged_not_delivered' : 'error_not_charged';
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;

// May a shared cache (a CDN, a proxy) store the paid answer and hand it to the next caller, who then gets it
// without paying? ("Five Attacks on x402", arXiv 2605.11781, attack III.) The x402 payment travels in its own
// header, not in Authorization, so the HTTP rule that keeps authorized answers out of shared caches does not
// apply: only Cache-Control does. "no": private or no-store (or no-cache: every reuse goes back to the seller,
// which asks for payment again); "yes": the answer says it may be stored (public, max-age, s-maxage or Expires);
// "unspecified": nothing either way, the cache decides. Only a successful GET answer counts.
function cacheRisk(res, method) {
  if (method !== 'GET' || res.status < 200 || res.status >= 300) return null;
  const control = res.headers.get('cache-control');
  const directives = String(control || '').toLowerCase().split(',').map((d) => d.trim()).filter(Boolean);
  const has = (name) => directives.some((d) => d === name || d.startsWith(`${name}=`));
  const maxAge = directives.map((d) => /^(s-maxage|max-age)=(\d+)$/.exec(d)).filter(Boolean).map((m) => Number(m[2]));
  const expires = Date.parse(res.headers.get('expires') || '');
  let sharedCache;
  if (has('no-store') || has('private') || has('no-cache')) sharedCache = 'no';
  else if (maxAge.some((n) => n > 0) || (!maxAge.length && (has('public') || expires > Date.now()))) sharedCache = 'yes';
  else sharedCache = 'unspecified';
  return { cache_control: control ? String(control).slice(0, 200) : null, shared_cache: sharedCache };
}

// What a seller said when it answered with an error: the settlement's errorReason when a PAYMENT-RESPONSE header
// reports a failed settlement (the payment was accepted, but the seller's facilitator could not settle it), else
// the x402 PaymentRequired "error" on a 402, else an error/message/detail field of a JSON body, else the start of
// the body. Short, on one line, no control characters.
function reasonOf(res, body) {
  const clean = (v) => String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  const settled = res.headers.get('payment-response') || res.headers.get('x-payment-response');
  if (settled) {
    try {
      const s = decodeSettlement(settled);
      if (s.errorReason) return clean(`settlement failed: ${s.errorReason}`);
      if (s.success === false) return 'settlement failed (no reason given)';
    } catch { /* not a settlement header */ }
  }
  const header = res.headers.get('payment-required');
  if (header) {
    try { const pr = JSON.parse(Buffer.from(header, 'base64').toString('utf8')); if (pr.error) return clean(pr.error); } catch { /* not base64 JSON */ }
  }
  try {
    const j = JSON.parse(body);
    for (const k of ['error', 'message', 'detail', 'reason']) {
      const v = j?.[k];
      if (typeof v === 'string' && v.trim()) return clean(v);
      if (v && typeof v === 'object' && typeof v.message === 'string') return clean(v.message);
    }
  } catch { /* not JSON */ }
  return body ? clean(body) : null;
}
const readBody = async (res) => { const t = await res.text(); return t.length > MAX_BODY ? t.slice(0, MAX_BODY) : t; };

// One candidate: probe, pick the request, preflight, pay (unless dry), measure.
// "Five Attacks on x402" (arXiv 2605.11781), attack II: does one payment buy a second answer? The same payment
// header, sent once more after the paid answer, must get a 402 (the facilitator refuses a used authorization).
// served: the seller answered it with a 2xx.
async function replayPayment(request, sent, userAgent) {
  try {
    const res = await fetch(request.url, { method: request.method, headers: { ...request.headers, 'user-agent': userAgent, [sent.name]: sent.value }, body: request.body, signal: AbortSignal.timeout(30_000) });
    await res.body?.cancel().catch(() => {});
    return { status: res.status, served: res.status >= 200 && res.status < 300 };
  } catch (err) {
    return { status: null, served: false, error: String(err.message).slice(0, 200) };
  }
}

async function buyOne(c, deps, state) {
  const { safeFetch, payFetch, sanctions, balance, settlement, capUsd, allowPrivate, lookup, wait, userAgent, lastPayment, answer: answerCheck } = deps;
  const out = { url: c.url, host: c.host, listed_price_usd: c.price_usd, ...(c.previous ? { previous: c.previous } : {}) };
  const probe = await probe402(c.url, safeFetch, [], c.method || null).catch(() => null);
  if (!probe) return { ...out, step: 'probe', result: 'not_402_now' };
  const challenge = await checkEnvelope(probe, []);
  if (!challenge) return { ...out, step: 'probe', result: 'no_challenge' };

  // The seller's declared example when it reaches the paywall; else the plain request the scan made.
  let request = { url: c.url, method: probe.method, headers: probe.method === 'GET' ? {} : { 'content-type': 'application/json' }, body: probe.method === 'GET' ? undefined : '{}' };
  const bazaar = challenge.extensions?.bazaar;
  // source: "example" = the seller's declared example; "plain" = no usable example (none declared, or it didn't
  // answer 402), so an error after paying most likely means the seller wants input its listing doesn't describe;
  // "given" = the candidate's own request (c.request: a Forge tool's catalog example), only on the candidate's host.
  let source = 'plain';
  const given = c.request && sameHost(c.request.url, c.url) ? c.request : null;
  const declared = given || exampleRequest(c.url, bazaar);
  if (declared) {
    const replay = await safeFetch(declared.url, { method: declared.method, headers: declared.headers, body: declared.body }).catch(() => null);
    if (replay?.status === 402) { request = { ...declared, headers: declared.headers || {} }; source = given ? 'given' : 'example'; }
  }
  out.request = { method: request.method, url: request.url, source, input_declared: Boolean(bazaar?.info?.input) };

  const pf = await preflight(request.url, { safeFetch, method: request.method, network: BASE, maxUsd: capUsd, sanctions });
  const best = pf.recommended_option === null ? null : pf.options[pf.recommended_option];
  out.preflight = { verdict: pf.verdict, codes: pf.reasons.filter((r) => r.level !== 'info').map((r) => r.code) };
  if (pf.verdict !== 'go' || !best || best.network !== BASE || best.usd === null) return { ...out, step: 'preflight', result: 'not_go_now' };
  if (unscreened(pf)) return { ...out, step: 'preflight', result: 'unscreened' };
  out.price_usd = best.usd;
  out.pay_to = best.pay_to;
  if (c.requirePayTo && String(best.pay_to || '').toLowerCase() !== c.requirePayTo) return { ...out, step: 'pay_to', result: 'not_own_pay_to' };
  if (best.usd > capUsd) return { ...out, step: 'price', result: 'over_cap' };
  if (state.spent + best.usd > state.budget + 1e-9) return { ...out, step: 'budget', result: 'over_budget' };
  if (!allowPrivate && !(await publicHost(c.host, lookup).catch(() => false))) return { ...out, step: 'host', result: 'not_public' };
  if (!payFetch) { state.spent += best.usd; return { ...out, step: 'dry_run', result: 'would_buy' }; }

  const before = await balance();
  if (before !== null && before < Math.round(best.usd * 1e6)) return { ...out, step: 'wallet', result: 'wallet_empty' };
  const sentBefore = lastPayment ? lastPayment() : null;
  const started = Date.now();
  let res;
  try {
    res = await payFetch(request.url, { method: request.method, headers: { ...request.headers, 'user-agent': userAgent }, body: request.body, signal: AbortSignal.timeout(WAIT_MS) });
  } catch (err) {
    const after = await balance().catch(() => before);
    const charged = before !== null && after !== null ? round6((before - after) / 1e6) : null;
    if (charged > 0) state.spent += charged;
    const timedOut = err?.name === 'TimeoutError' || /timeout|timed out/i.test(String(err?.message));
    return { ...out, step: 'pay', result: charged > 0 ? 'charged_not_delivered' : 'payment_failed', error: String(err.message).slice(0, 200), ...(timedOut ? { timed_out: true } : {}), charged_usd: charged, ms: Date.now() - started };
  }
  const body = await readBody(res).catch(() => '');
  const header = res.headers.get('payment-response') || res.headers.get('x-payment-response');
  // Settlement can land a moment after the answer: look a few times before concluding nothing moved.
  let after = await balance();
  for (let i = 0; i < 3 && before !== null && after === before && res.status < 500; i++) { await wait(3000); after = await balance(); }
  const proof = header ? await settlement(header).catch(() => null) : null;
  let charged = before !== null && after !== null ? round6((before - after) / 1e6) : null;
  // The balance rose: USDC came in during the purchase (a top-up), so the difference says nothing about the payment.
  // Then the settlement transaction's own USDC transfer counts, when the chain confirmed it; else the charge is unknown.
  const incoming = charged !== null && charged < 0;
  if (incoming) charged = paidOnChain(proof);
  state.spent += charged ?? best.usd;
  const result = classify({ status: res.status, body, outputSchema: outputSchemaOf(challenge), chargedUsd: charged ?? 0 });
  // The schema says whether the answer has the declared shape; TypeSafe's Jev whether it is what was paid for and
  // whether it carries instructions for the agent (lib/jev-answer.js). Only for an answer that came back.
  const answer = answerCheck?.enabled && (result === 'delivered' || result === 'off_schema')
    ? await answerCheck.check({ url: request.url, description: claimsOf(challenge)?.description ?? null, httpStatus: res.status, contentType: res.headers.get('content-type'), body }).catch(() => null)
    : null;
  const cache = cacheRisk(res, request.method);
  const sent = lastPayment ? lastPayment() : null;
  const replay = res.status >= 200 && res.status < 300 && sent && sent !== sentBefore ? await replayPayment(request, sent, userAgent) : null;
  return {
    ...out,
    step: 'paid',
    result,
    status: res.status,
    charged_usd: charged,
    ...(incoming ? { balance_note: 'USDC came into the wallet during this purchase; charged_usd is the settlement transaction\'s transfer' + (charged === null ? ' (not found on chain: unknown)' : '') } : {}),
    body_bytes: Buffer.byteLength(body || ''),
    ...(res.status >= 300 ? { reason: reasonOf(res, body) } : {}),
    ...(answer ? { answer } : {}),
    ...(cache ? { cache } : {}),
    ...(replay ? { replay } : {}),
    proof: proof ? { overall: proof.overall, transaction: proof.decoded?.transaction || null, explorer: proof.explorer || null } : null,
    ms: Date.now() - started,
  };
}

// The whole run. payFetch null = dry run: everything up to the payment, nothing paid.
// ownRoutesOnly: an indexing payment (scripts/index-payment.js); only our own routes are bought, with the higher
// ceiling LIMITS.ownCapUsd, since those payments go to our own payout wallets.
// lastPayment (the spot wallet's): replays each paid request's payment once (attack II), only on our own routes
// (ownRoutesOnly; allowPrivate is for tests against local sellers): another seller's endpoint is never replayed.
// answer: the answer check (lib/jev-answer.js createAnswerCheck); without it no answer is judged.
async function runSpotBuy(candidates, { safeFetch, payFetch = null, sanctions = null, balance = async () => null, settlement = async () => null, capUsd = DEFAULTS.capUsd, budgetUsd = DEFAULTS.budgetUsd, allowPrivate = false, lookup, wait = (ms) => new Promise((r) => setTimeout(r, ms)), userAgent = USER_AGENT, log = () => {}, ownRoutesOnly = false, lastPayment = null, answer = null } = {}) {
  capUsd = Math.min(capUsd, ownRoutesOnly ? LIMITS.ownCapUsd : LIMITS.capUsd);
  budgetUsd = Math.min(budgetUsd, LIMITS.budgetUsd);
  const state = { spent: 0, budget: budgetUsd };
  const results = [];
  for (const c of candidates.slice(0, LIMITS.n)) {
    if (state.spent >= budgetUsd) { results.push({ url: c.url, host: c.host, step: 'budget', result: 'over_budget' }); continue; }
    if (ownRoutesOnly && (!ownTarget(c.url) || (c.request && !ownTarget(c.request.url)))) { results.push({ url: c.url, host: c.host, step: 'check', result: 'not_own' }); continue; }
    let r;
    try {
      r = await buyOne(c, { safeFetch, payFetch, sanctions, balance, settlement, capUsd, allowPrivate, lookup, wait, userAgent, lastPayment: ownRoutesOnly || allowPrivate ? lastPayment : null, answer }, state);
    } catch (err) {
      r = { url: c.url, host: c.host, step: 'error', result: 'check_error', error: String(err.message).slice(0, 200) };
    }
    results.push(r);
    log(`${r.result.padEnd(22)} ${r.price_usd ?? ''} ${c.url}`);
    if (r.result === 'unscreened') { log('no current OFAC list: stopping'); break; }
    if (r.result === 'wallet_empty' || (r.result === 'payment_failed' && /insufficient|balance/i.test(r.error || ''))) { log('wallet is out of funds: stopping'); break; }
  }
  return { results, summary: summarize(results, state.spent, Boolean(payFetch)) };
}

function summarize(results, spent, live) {
  const count = (k) => results.filter((r) => r.result === k).length;
  // Bought = a payment went out (an answer came back after it, or USDC left the wallet); payment_failed is not.
  const bought = results.filter((r) => r.step === 'paid' || r.result === 'charged_not_delivered').length;
  const answered = count('delivered') + count('off_schema');
  const lost = results.filter((r) => r.result === 'charged_not_delivered');
  const errs = results.filter((r) => r.result === 'error_not_charged');
  // Answer time, from the first request to the paid answer: an answer after SLOW_MS is lost to agents that wait less.
  const answers = results.filter((r) => (r.result === 'delivered' || r.result === 'off_schema') && Number.isFinite(r.ms));
  const slow = answers.filter((r) => r.ms > SLOW_MS);
  const times = answers.map((r) => r.ms).sort((a, b) => a - b);
  const median = times.length ? (times.length % 2 ? times[(times.length - 1) / 2] : Math.round((times[times.length / 2 - 1] + times[times.length / 2]) / 2)) : null;
  // What TypeSafe's Jev said about the answers that came back (lib/jev-answer.js), when it ran.
  const judged = results.filter((r) => r.answer);
  const notPaidFor = judged.filter((r) => r.answer.delivered?.verdict === 'no');
  const injected = judged.filter((r) => r.answer.injection?.flagged);
  return {
    live,
    sampled: results.length,
    skipped_before_paying: Object.fromEntries(['not_402_now', 'no_challenge', 'not_go_now', 'over_cap', 'over_budget', 'not_public', 'not_own', 'wallet_empty', 'unscreened', 'check_error'].map((k) => [k, count(k)]).filter(([, v]) => v)),
    ...(live ? {
      bought,
      outcomes: Object.fromEntries(Object.keys(OUTCOMES).map((k) => [k, count(k)])),
      paid_and_delivered_pct: bought ? Math.round((answered / bought) * 1000) / 10 : null,
      charged_without_answer: { count: lost.length, usd: round6(lost.reduce((s, r) => s + (r.charged_usd || 0), 0)), timed_out: lost.filter((r) => r.timed_out).length },
      // Delivered within SLOW_MS, of all purchases: what an agent that waits 30 seconds gets.
      delivered_within_30s_pct: bought ? Math.round(((answers.length - slow.length) / bought) * 1000) / 10 : null,
      slow_answers: { over_s: SLOW_MS / 1000, count: slow.length, hosts: slow.map((r) => r.host) },
      answer_s_median: median === null ? null : Math.round(median / 100) / 10,
      // Errors after paying (not charged), split by request: without a usable example they most likely mean the
      // seller wants input its listing doesn't describe; with the seller's own example they are the seller's fault.
      errors_not_charged: { with_example: errs.filter((r) => r.request?.source === 'example').length, without_example: errs.filter((r) => r.request?.source === 'plain').length },
      ...(judged.length ? {
        answer_check: {
          checked: judged.length,
          not_what_was_paid_for: { count: notPaidFor.length, hosts: notPaidFor.map((r) => r.host) },
          unsure: judged.filter((r) => r.answer.delivered?.verdict === 'unsure').length,
          injection: { count: injected.length, hosts: injected.map((r) => r.host) },
        },
      } : {}),
    } : { would_buy: count('would_buy') }),
    spent_usd: round6(spent),
  };
}

module.exports = { selectCandidates, selectRetests, drawBlind, parseBlind, blindCandidate, summarizeRetests, RETEST, runSpotBuy, ownTarget, INDEX_PAYMENT, indexCapFor, staleRoutes, FORGE, forgeTargets, DOCTOR_TOOLS, viaDoctor, classify, summarize, reasonOf, cacheRisk, exampleRequest, isoWeek, seededRandom, publicHost, OUTCOMES, DEFAULTS, LIMITS, USER_AGENT, BASE, WAIT_MS, SLOW_MS };
