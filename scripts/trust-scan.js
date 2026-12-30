#!/usr/bin/env node
// Daily x402 Trust Index scan (run by .github/workflows/trust-scan.yml).
//
//   node scripts/trust-scan.js --out trust-data [--limit 200]
//
// Reads the previous 30-day index from <out> (index/, or index.json from before the parts; lib/index-files.js), scans
// every resource in the CDP Bazaar (x402), the MPP directory (Stripe + Tempo), the GoPlausible facilitator's
// discovery list (x402 on Algorand), Circle's Agent Marketplace catalog, the XRPL AI Hub, PayAPI Market's
// catalogue, HIVE402's, vet402's seller list (CC BY 4.0), the PayAI and Dexter facilitators' listings and x402-list.com's directory (CC BY 4.0), and writes the
// index to <out>/index/ (and index.json while it fits) and <out>/summary.json. Every payout address is screened against the OFAC SDN list.
// Endpoints their sellers added on Doctor (/api/trust/submitted) are scanned too, into <out>/submitted.json (read
// from <out> like the index): kept apart, so the index and its numbers stay what the registries list.
//
// The workflow runs the same in three steps, so the scan itself spreads over parallel jobs: in one job it took 57
// minutes on 25 Oct 2026, twice the day before, and a job stops at 3 hours.
//   node scripts/trust-scan.js --plan plan.json --out trust-data [--limit 200]          the catalogs, read once
//   node scripts/trust-scan.js --shard 2/4 --plan plan.json --results results/2.json    one job's share of the sellers
//   node scripts/trust-scan.js --merge results --plan plan.json --out trust-data       the index from the shares
// All of a seller's endpoints are in the same share (by a hash of the host), so it still gets at most two requests at
// a time. A share that did not finish leaves its endpoints not checked that day ('-'), never marked down.

const fs = require('fs');
const path = require('path');
const { createSafeFetch } = require('../lib/safe-fetch');
const { loadCatalog, loadMppCatalog, loadGoPlausibleCatalog, loadCircleCatalog, loadPayAiCatalog, loadDexterCatalog, loadX402ListCatalog, keptResources, nextKept, loadPayApiCatalog, loadHive402Catalog, loadVet402Catalog, notListedYet, loadXrplHub, loadSubmissions, submittedResources, scan, mergeIndex, outageOf, summarize, shareOf, hostOf, withoutRetired } = require('../lib/trust-scan');
const { keyOf } = require('../lib/bazaar-index');
const { mergePayTos } = require('../lib/onchain-payments');
const { mergeSolanaPayTos } = require('../lib/onchain-payments-solana');
const { mergeXrplPayTos } = require('../lib/onchain-payments-xrpl');
const { mergeStellarPayTos } = require('../lib/onchain-payments-stellar');
const { mergeAlgorandPayTos } = require('../lib/onchain-payments-algorand');
const { mergeXlayerPayTos } = require('../lib/onchain-payments-xlayer');
const { mergeMonadPayTos } = require('../lib/onchain-payments-monad');
const { KEYS: EVM_KEYS, CHAINS: EVM_CHAINS, mergeEvmPayTos } = require('../lib/onchain-payments-evm');
const { createSanctions } = require('../lib/sanctions');
const { readIndexDir, writeIndexDir } = require('../lib/index-files');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}
const read = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};

// What to scan today: every registry's resources (an endpoint in two registries once), and the endpoints sellers
// added that no registry lists by now.
async function plan({ out, limit, keptFirst = require('../lib/kept-first.json') }) {
  const previousSubmitted = read(path.join(out, 'submitted.json'));
  let resources = await loadCatalog();
  console.log(`catalog: ${resources.length} resources`);
  // The MPP directory too (Stripe + Tempo). An endpoint already in the Bazaar is checked once, as x402.
  const mpp = await loadMppCatalog().catch((err) => (console.warn(`MPP directory: ${err.message}`), []));
  const seen = new Set(resources.map((r) => r.key));
  const mppOnly = mpp.filter((r) => !seen.has(r.key));
  console.log(`MPP directory: ${mpp.length} endpoints, ${mppOnly.length} not in the Bazaar`);
  resources = [...resources, ...mppOnly];
  // The GoPlausible facilitator's listings (mostly Algorand, not in the Bazaar); one check per endpoint.
  const goplausible = await loadGoPlausibleCatalog().catch((err) => (console.warn(`GoPlausible discovery: ${err.message}`), []));
  const known = new Set(resources.map((r) => r.key));
  const gpOnly = goplausible.filter((r) => !known.has(r.key));
  console.log(`GoPlausible discovery: ${goplausible.length} endpoints, ${gpOnly.length} new`);
  resources = [...resources, ...gpOnly];
  // Circle's Agent Marketplace catalog (Circle Gateway sellers the Bazaar mostly doesn't list); one check per endpoint.
  const circle = await loadCircleCatalog().catch((err) => (console.warn(`Circle discovery: ${err.message}`), []));
  const listed = new Set(resources.map((r) => r.key));
  const circleOnly = circle.filter((r) => !listed.has(r.key));
  console.log(`Circle Agent Marketplace: ${circle.length} endpoints, ${circleOnly.length} new`);
  resources = [...resources, ...circleOnly];
  // The XRPL AI Hub (t54's XRPL facilitator): its merchants' APIs, most in no other registry; one check per endpoint.
  // Its merchant addresses also go to the hourly XRPL payment count, listed API or not.
  const hub = await loadXrplHub().catch((err) => (console.warn(`XRPL AI Hub: ${err.message}`), { resources: [], merchants: [] }));
  const indexed = new Set(resources.map((r) => r.key));
  const hubOnly = hub.resources.filter((r) => !indexed.has(r.key));
  console.log(`XRPL AI Hub: ${hub.merchants.length} merchants, ${hub.resources.length} endpoints, ${hubOnly.length} new`);
  resources = [...resources, ...hubOnly];
  // PayAPI Market's catalogue (sellers list their x402 APIs there for free); one check per endpoint. The routes it paid
  // and got product from go to delivery-payapi.json for the preflight.
  const paidOnce = new Map();
  const payapi = await loadPayApiCatalog({ evidence: paidOnce }).catch((err) => (console.warn(`PayAPI Market: ${err.message}`), []));
  const sofar = new Set(resources.map((r) => r.key));
  const payapiOnly = payapi.filter((r) => !sofar.has(r.key));
  console.log(`PayAPI Market: ${payapi.length} endpoints, ${payapiOnly.length} new, ${paidOnce.size} paid and delivered`);
  resources = [...resources, ...payapiOnly];
  // HIVE402's catalogue (its open /.well-known/x402): mostly what the registries above list already; one check per
  // endpoint for the rest.
  const hive = await loadHive402Catalog().catch((err) => (console.warn(`HIVE402: ${err.message}`), []));
  const had = new Set(resources.map((r) => r.key));
  const hiveOnly = hive.filter((r) => !had.has(r.key));
  console.log(`HIVE402: ${hive.length} endpoints, ${hiveOnly.length} new`);
  resources = [...resources, ...hiveOnly];
  // vet402's seller list (CC BY 4.0): the endpoints it tried to buy from in the last 30 days, some in no registry above
  // (most of its Celo sellers); one check per endpoint for the rest. It lists routes with their path parameters filled
  // in, so one that a registry above lists with the parameter itself is not new.
  const vet = await loadVet402Catalog().catch((err) => (console.warn(`vet402: ${err.message}`), []));
  const vetOnly = notListedYet(vet, resources);
  console.log(`vet402: ${vet.length} endpoints, ${vetOnly.length} new`);
  resources = [...resources, ...vetOnly];
  // The listings of two more facilitators, PayAI and Dexter: what they saw a payment for in the last 30 days.
  for (const [name, load] of [['PayAI', loadPayAiCatalog], ['Dexter', loadDexterCatalog]]) {
    const list = await load().catch((err) => (console.warn(`${name} discovery: ${err.message}`), []));
    const only = notListedYet(list, resources);
    console.log(`${name} discovery: ${list.length} endpoints, ${only.length} new`);
    resources = [...resources, ...only];
  }
  // x402-list.com's directory (CC BY 4.0), last of the lists: it is asked only for what the ones above don't have.
  const x4list = await loadX402ListCatalog({ listed: resources }).catch((err) => (console.warn(`x402-list.com: ${err.message}`), []));
  const x4listOnly = notListedYet(x4list, resources);
  console.log(`x402-list.com: ${x4list.length} endpoints read, ${x4listOnly.length} new`);
  resources = [...resources, ...x4listOnly];
  // The endpoints whose list is no longer read (lib/trust-scan.js keptResources).
  const keptBefore = read(path.join(out, 'kept.json')) || keptFirst;
  const kept = withoutRetired(keptResources(keptBefore));
  const keptOnly = notListedYet(kept, resources);
  console.log(`kept from a list no longer read: ${kept.length} of ${keptBefore?.resources?.length ?? 0} endpoints, ${keptOnly.length} in no list read today`);
  resources = [...resources, ...keptOnly.map(({ history, ...r }) => r)];
  const listedAll = resources.length;
  resources = withoutRetired(resources);
  if (resources.length < listedAll) console.log(`left out: ${listedAll - resources.length} endpoints of our own retired services`);
  if (limit > 0) resources = resources.slice(0, limit);
  // Added by their sellers: yesterday's plus the new submissions, without what a registry lists by now.
  const submissions = await loadSubmissions({ ...(process.env.TRUST_SUBMISSIONS_URL ? { url: process.env.TRUST_SUBMISSIONS_URL } : {}) })
    .catch((err) => (console.warn(`submissions: ${err.message}`), []));
  const added = withoutRetired(submittedResources(previousSubmitted, submissions, new Set(resources.map((r) => r.key))));
  console.log(`added by sellers: ${submissions.length} submissions, ${added.length} to scan`);
  return { date: new Date().toISOString().slice(0, 10), resources, added, hub_merchants: hub.merchants, hub_names: hub.names || {}, kept: { updated: keptBefore?.updated ?? null, resources: kept, known: (keptBefore?.resources ?? []).map((r) => r?.[0]).filter((u) => typeof u === 'string' && u.startsWith('https://')) }, delivery_payapi: Object.fromEntries(paidOnce) };
}

function printSampled(rows) {
  if (!rows.length) return;
  console.log('hosts sampled (a share of their endpoints each day):');
  for (const r of rows) console.log(`  ${r.host}: ${r.checked} of ${r.of} endpoints today (each one every ${r.turns} days)`);
}

function printSlowHosts(rows) {
  if (!rows.length) return;
  console.log('hosts cut short (not checked today):');
  for (const r of rows) console.log(`  ${r.host}: ${r.skipped} endpoints skipped (${r.why})`);
}

// One job's share of the plan (all of it with shares 1): the results, and what its log says about the sellers.
async function scanShare(todo, { share = 0, shares = 1, sanctions = createSanctions(), safeFetch = createSafeFetch({ allowPrivate: false, timeoutMs: 10000 }) } = {}) {
  // Every payout address against the OFAC SDN list (presign-guard's open copy). Without a current list the scan clears nobody
  // and says so; who is on the last one that was read still counts as listed.
  const list = await sanctions.ready({ waitMs: 30000 });
  console.log(list ? `sanctions: ${list.count} OFAC SDN addresses (published ${list.published})` : `sanctions: no current list (${sanctions.status().lastError ?? sanctions.status().checked_at ?? 'timeout'}): nobody is cleared by it`);

  const mine = [...todo.resources, ...todo.added].filter((r) => shares === 1 || shareOf(hostOf(r), shares) === share);
  if (shares > 1) console.log(`share ${share + 1} of ${shares}: ${mine.length} endpoints on ${new Set(mine.map(hostOf)).size} hosts`);
  const started = Date.now();
  let statuses = [];
  let slowHosts = [];
  let sampled = [];
  const results = await scan(mine, {
    sanctions,
    safeFetch,
    rpcUrl: process.env.SOLANA_RPC_URL || undefined,
    day: todo.date,
    statusTop: Infinity,
    onProgress: (done, total) => console.log(`scanned ${done}/${total} (${Math.round((Date.now() - started) / 1000)} s)`),
    onSlowHosts: (rows) => { slowHosts = rows; },
    onSampled: (rows) => { sampled = rows; },
    onStatuses: (rows) => { statuses = rows; },
  });
  // Sellers cut short because they stopped answering in time or their firewall turned the scan away: not checked
  // today, never marked down.
  printSampled(sampled);
  printSlowHosts(slowHosts);
  return { share, shares, seconds: Math.round((Date.now() - started) / 1000), sanctions: list ? { list: 'OFAC SDN', published: list.published, addresses: list.count } : null, statuses, sampled, slow_hosts: slowHosts, results };
}

// The index, summary, submitted list and payout addresses from today's shares and yesterday's files in <out>.
function merge(todo, done, { out }) {
  const shares = done[0].shares;
  const missing = Array.from({ length: shares }, (_, i) => i).filter((i) => !done.some((d) => d.share === i));
  if (missing.length) console.log(`shares not finished: ${missing.map((i) => i + 1).join(', ')} of ${shares}; their endpoints count as not checked today`);
  // Why sellers came out no_go: the hosts with the most answers other than 402, by status (a host is in one share).
  const statuses = done.flatMap((d) => d.statuses).sort((a, b) => b.total - a.total).slice(0, 10);
  console.log('non-402 answers by host (top 10):');
  for (const r of statuses) console.log(`  ${r.host}: ${r.total} (${Object.entries(r.statuses).map(([k, v]) => `${k} x${v}`).join(', ')})`);
  if (shares > 1) printSampled(done.flatMap((d) => d.sampled || []));
  if (shares > 1) printSlowHosts(done.flatMap((d) => d.slow_hosts));

  const all = done.flatMap((d) => d.results);
  const addedKeys = new Set(todo.added.map((r) => r.key));
  const previous = readIndexDir(out);
  // A seller that answered 5xx on most of its endpoints that were payable at their last check: not checked today,
  // last verdict kept, once (lib/trust-scan.js outageOf).
  const outage = outageOf(previous, all.filter((r) => !addedKeys.has(r.key)));
  const results = outage.results;
  if (outage.hosts.length) {
    console.log('hosts with an outage during the scan (5xx where the last check was payable; not checked today, last verdict kept):');
    for (const h of outage.hosts) console.log(`  ${h.host}: ${h.endpoints} endpoints`);
  }
  const submittedPath = path.join(out, 'submitted.json');
  const previousSubmitted = read(submittedPath);
  const descriptions = new Map(todo.resources.map((r) => [r.key, r.description]));
  const index = mergeIndex(previous, results, { date: todo.date, descriptions });
  // An endpoint that came from a list no longer read has no description of that list's any more, only one that a list read
  // today gives it.
  for (const url of todo.kept?.known ?? []) {
    const entry = index.resources[keyOf(url)];
    if (entry) entry.d = descriptions.get(keyOf(url)) || '';
  }
  // Once, at the first scan with the kept list of 30 Dec 2026: every other endpoint loses its older text too (no list has it
  // any more, or its share didn't finish), because the index doesn't say which list wrote it.
  if (todo.kept?.updated === '2026-12-30') {
    for (const [key, entry] of Object.entries(index.resources)) entry.d = descriptions.get(key) || '';
  }
  // Only what was scanned today stays: an endpoint a registry lists now, or that stopped being payable, drops out.
  const submitted = mergeIndex(previousSubmitted, all.filter((r) => addedKeys.has(r.key)), { date: todo.date });
  submitted.resources = Object.fromEntries(Object.entries(submitted.resources).filter(([key]) => addedKeys.has(key)));
  // Which list today's payout screen used (null: the list was unavailable and the scan, or a share of it, ran
  // unscreened).
  const unscreened = done.filter((d) => !d.sanctions);
  if (unscreened.length && unscreened.length < done.length) console.log(`sanctions: no current list in share ${unscreened.map((d) => d.share + 1).join(', ')}`);
  index.sanctions = unscreened.length ? null : done[0].sanctions;
  const summary = {
    ...summarize(index),
    submitted: Object.keys(submitted.resources).length,
    scan_seconds: Math.max(...done.map((d) => d.seconds)),
    ...(shares > 1 ? { shares: { finished: done.length, of: shares } } : {}),
    ...(outage.hosts.length ? { host_outage: outage.hosts } : {}),
  };

  const written = writeIndexDir(out, index);
  console.log(`index: ${written.count} resources in ${written.parts.length} parts (${Math.round(written.bytes / 1e6)} MB)${written.single ? ', also as index.json' : '; index.json left out (too large for one file)'}`);
  fs.writeFileSync(submittedPath, JSON.stringify(submitted));
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2));
  // The payout addresses on Base, for the hourly count of real payments (scripts/onchain-payments.js).
  // Endpoints sellers added count too: the web check tells them their payments are counted once they are in.
  const payTosPath = path.join(out, 'paytos.json');
  const payTos = mergePayTos(read(payTosPath), all, todo.date);
  fs.writeFileSync(payTosPath, JSON.stringify(payTos));
  console.log(`payout addresses on Base: ${Object.keys(payTos.pay_tos).length}`);
  // The same for Solana: USDC payout addresses and the facilitators that pay their fees.
  const solPath = path.join(out, 'paytos-solana.json');
  const solPayTos = mergeSolanaPayTos(read(solPath), all, todo.date);
  fs.writeFileSync(solPath, JSON.stringify(solPayTos));
  console.log(`payout addresses on Solana: ${Object.keys(solPayTos.pay_tos).length}, facilitator fee payers: ${Object.keys(solPayTos.fee_payers).length}`);
  // And for the XRP Ledger.
  const xrplPath = path.join(out, 'paytos-xrpl.json');
  const xrplPayTos = mergeXrplPayTos(read(xrplPath), [...all, { xrpl_pay_tos: todo.hub_merchants }], todo.date, 14, todo.hub_names);
  fs.writeFileSync(xrplPath, JSON.stringify(xrplPayTos));
  console.log(`payout addresses on the XRP Ledger: ${Object.keys(xrplPayTos.pay_tos).length}, ${Object.keys(xrplPayTos.names || {}).length} with a hub name`);
  // And for Stellar: USDC payout accounts.
  const stellarPath = path.join(out, 'paytos-stellar.json');
  const stellarPayTos = mergeStellarPayTos(read(stellarPath), all, todo.date);
  fs.writeFileSync(stellarPath, JSON.stringify(stellarPayTos));
  console.log(`payout accounts on Stellar: ${Object.keys(stellarPayTos.pay_tos).length}`);
  // And for Algorand: USDC payout addresses.
  const algorandPath = path.join(out, 'paytos-algorand.json');
  const algorandPayTos = mergeAlgorandPayTos(read(algorandPath), all, todo.date);
  fs.writeFileSync(algorandPath, JSON.stringify(algorandPayTos));
  console.log(`payout addresses on Algorand: ${Object.keys(algorandPayTos.pay_tos).length}`);
  // And for X Layer: USD₮0 or USDC payout addresses.
  const xlayerPath = path.join(out, 'paytos-xlayer.json');
  const xlayerPayTos = mergeXlayerPayTos(read(xlayerPath), all, todo.date);
  fs.writeFileSync(xlayerPath, JSON.stringify(xlayerPayTos));
  console.log(`payout addresses on X Layer: ${Object.keys(xlayerPayTos.pay_tos).length}`);
  // And for Monad: USDC payout addresses.
  const monadPath = path.join(out, 'paytos-monad.json');
  const monadPayTos = mergeMonadPayTos(read(monadPath), all, todo.date);
  fs.writeFileSync(monadPath, JSON.stringify(monadPayTos));
  console.log(`payout addresses on Monad: ${Object.keys(monadPayTos.pay_tos).length}`);
  // And for Polygon, Arbitrum, Avalanche and Optimism: USDC payout addresses (lib/onchain-payments-evm.js).
  for (const key of EVM_KEYS) {
    const p = path.join(out, `paytos-${key}.json`);
    const merged = mergeEvmPayTos(key, read(p), all, todo.date);
    fs.writeFileSync(p, JSON.stringify(merged));
    console.log(`payout addresses on ${EVM_CHAINS[key].name}: ${Object.keys(merged.pay_tos).length}`);
  }
  // Delivery evidence from PayAPI Market (lib/delivery-elsewhere.js). Not read today: yesterday's file stays.
  const paid = todo.delivery_payapi || {};
  const n = Object.keys(paid).length;
  if (n) fs.writeFileSync(path.join(out, 'delivery-payapi.json'), JSON.stringify({ version: 1, source: 'https://payapi.market', updated: todo.date, endpoints: paid }));
  console.log(`delivery evidence from payapi.market: ${n} endpoints${n ? '' : ' (kept the previous file)'}`);
  // The endpoints whose list is no longer read, with today's letter: where tomorrow's plan goes on.
  if (todo.kept) fs.writeFileSync(path.join(out, 'kept.json'), JSON.stringify(nextKept(todo.kept.resources, results, { date: todo.date, updated: todo.kept.updated })));
  console.log(JSON.stringify(summary, null, 2));
}

async function main() {
  const out = arg('out', 'trust-data');
  const planPath = arg('plan', null);
  const shard = arg('shard', null);
  const mergeDir = arg('merge', null);
  fs.mkdirSync(out, { recursive: true });

  if (shard) {
    const [n, of] = shard.split('/').map(Number);
    if (!(Number.isInteger(n) && Number.isInteger(of) && n >= 1 && n <= of)) throw new Error(`--shard wants <n>/<of>, e.g. 2/4 (got ${shard})`);
    const todo = read(planPath);
    if (!todo) throw new Error(`no plan in ${planPath}`);
    const done = await scanShare(todo, { share: n - 1, shares: of });
    const file = arg('results', `results/${n}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(done));
    console.log(`share ${n} of ${of}: ${done.results.length} endpoints in ${done.seconds} s`);
    return;
  }
  if (mergeDir) {
    const todo = read(planPath);
    if (!todo) throw new Error(`no plan in ${planPath}`);
    const done = fs.existsSync(mergeDir) ? fs.readdirSync(mergeDir).filter((f) => f.endsWith('.json')).map((f) => read(path.join(mergeDir, f))).filter((d) => d?.results) : [];
    if (!done.length) throw new Error(`no finished share in ${mergeDir}`);
    merge(todo, done, { out });
    return;
  }
  const todo = await plan({ out, limit: Number(arg('limit', 0)) });
  if (planPath) {
    fs.mkdirSync(path.dirname(path.resolve(planPath)), { recursive: true });
    fs.writeFileSync(planPath, JSON.stringify(todo));
    const all = [...todo.resources, ...todo.added];
    console.log(`plan: ${all.length} endpoints on ${new Set(all.map(hostOf)).size} hosts`);
    return;
  }
  merge(todo, [await scanShare(todo)], { out });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { plan, merge, scanShare };
