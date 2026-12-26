#!/usr/bin/env node
// Paid payment checks (run by .github/workflows/pay-once.yml). What is done at a shop: lib/pay-once.js.
//
//   node scripts/pay-once.js --claim --data <folder>    which orders can be done now; written down before anything is bought
//   node scripts/pay-once.js --buy   --data <folder>    does those, and writes the results
//
// <folder> holds index.json of the pay-once-data branch: { started: { id: time }, results: { id: … }, waiting: { id: time }, unready: { id: time } }. The
// workflow publishes it after each of the two steps. An order that was started and has no result was stopped halfway, maybe after
// paying: it is never bought a second time. An order that can't be done now (the shop's file is gone, a higher price than when it was
// ordered) lets the others go first, and ends as not_run once the shop has been like that for a day. When it is this side that can't
// (the wallet, the OFAC list or a node of Base), it only waits.
//
// It pays with the spot-buy wallet (SPOT_BUY_KEY): at most $0.10 a purchase, two purchases an order when a shop charges twice.
// Never printed: the key, a signature or a payment id.
'use strict';

const fs = require('node:fs'), path = require('node:path');
const { generatePrivateKey } = require('viem/accounts');
const { createSafeFetch } = require('../lib/safe-fetch');
const { createSanctions } = require('../lib/sanctions');
const { preflight } = require('../lib/preflight');
const { createSpotWallet } = require('../lib/spot-wallet');
const { createBaseChain, BASE } = require('../lib/live-check');
const { RPCS } = require('../lib/payment-rail');
const { isId } = require('../lib/delivery-checks');
const { DAILY_MAX, QUEUE_ROUTE } = require('../lib/pay-once-orders');
const { look, payOnce, guardedFetch, CAP_USD, USER_AGENT } = require('../lib/pay-once');

const PER_RUN = 2; // each one waits until its signatures have run out: about sixteen minutes at most, when its shop takes long
const WAITS_MS = 24 * 3600e3;
const oneLine = (v) => String(v).replace(/[\r\n]+/g, ' ').replaceAll('##[', '## [');

// The orders to do now, oldest first, and those that were started before and never ended.
function pick(queue, index, now = Date.now()) {
  const { results = {}, started = {}, waiting = {} } = index, today = new Date(now).toISOString().slice(0, 10);
  const jobs = (queue?.jobs ?? []).filter((j) => isId(j?.id) && !Object.hasOwn(results, j.id)).sort((a, b) => Object.hasOwn(waiting, a.id) - Object.hasOwn(waiting, b.id) || String(waiting[a.id] ?? a.queued_at).localeCompare(String(waiting[b.id] ?? b.queued_at)));
  const room = Math.max(0, DAILY_MAX - Object.values(started).filter((at) => String(at).startsWith(today)).length);
  return { cut: jobs.filter((j) => Object.hasOwn(started, j.id)), open: jobs.filter((j) => !Object.hasOwn(started, j.id)).slice(0, room) };
}
const recordOf = (job, more, now) => ({ id: job.id, url: job.url, method: job.method ?? null, queued_at: job.queued_at ?? null, date: new Date(now).toISOString(), ...more });

// The arguments after env are for the tests.
async function main({ argv = process.argv, env = process.env, log = console.log, now = () => Date.now(), queueOf, safeFetch = createSafeFetch({ timeoutMs: 15_000 }), sanctions = createSanctions(), goOf, walletOf = createSpotWallet, chain, fetch: shopFetch = guardedFetch(), sleep } = {}) {
  const dir = argv[argv.indexOf('--data') + 1], file = path.join(dir, 'index.json'), claimed = path.join(dir, 'claimed.json'), print = (line) => log(oneLine(line));
  const key = env.SPOT_BUY_KEY;
  if (!key) { print('no SPOT_BUY_KEY: nothing is bought'); return; }
  const index = { started: {}, results: {}, waiting: {}, unready: {}, ...(fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'))) };
  const save = () => { index.updated = new Date(now()).toISOString(); fs.writeFileSync(file, JSON.stringify(index, null, 2)); };
  const rpcs = [env.BASE_RPC_URL, ...RPCS[BASE]].filter(Boolean);
  const wallet = walletOf({ key, capUsd: CAP_USD, rpc: rpcs[0], eip3009Only: true });

  const money = async () => Number(await wallet.balance()), end = (job, more) => { index.results[job.id] = recordOf(job, more, now()); delete index.waiting[job.id]; delete index.unready[job.id]; };
  // Not now, and nothing was signed: it waits behind the others. ours: the shop was ready, and this side can't. Else the order ends
  // when the shop has not been seen ready for a day.
  const notNow = (job, why, { ours = false } = {}) => {
    print(`${job.id} not now: ${why}`);
    delete index.started[job.id];
    if (ours) delete index.unready[job.id];
    if (!ours && !(now() - Date.parse(index.unready[job.id] ??= new Date(now()).toISOString()) <= WAITS_MS)) end(job, { result: 'not_run', reason: why });
    else index.waiting[job.id] = new Date(now()).toISOString();
  };
  // The shop as it is at this moment: { s }, or { why } it can't be bought from. The address looked up is that of the 402 in s, which
  // is the one that gets signed.
  const screened = async () => { if (!(await sanctions.ready({ waitMs: 30_000 }))) throw new Error('the OFAC list is not available: nothing is bought without it'); };
  const ready = async (job) => {
    const s = await look(job, { safeFetch }).catch((err) => ({ error: err.message }));
    if (!s.ready) return { why: s.error ?? s.problems.map((p) => p.message).join('; ') };
    if (typeof job.price_usd === 'number' && s.usd > job.price_usd) return { why: `costs $${s.usd} now, and $${job.price_usd} when it was ordered` };
    const seen = sanctions.check(s.here.offer.payTo);
    if (!seen) return { why: "the OFAC list can't be asked about the address to pay", ours: true };
    return seen.listed === false ? { s } : { why: 'the address to pay is on the OFAC list' };
  };

  if (argv.includes('--claim')) {
    queueOf ??= async () => { const res = await fetch(env.PAY_ONCE_QUEUE_URL || `https://x402-doctor.fizzl.eu${QUEUE_ROUTE}`, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(30_000) }); if (!res.ok) throw new Error(`queue HTTP ${res.status}`); return res.json(); };
    goOf ??= (s) => preflight(s.url, { safeFetch, sanctions, method: s.ask.method, body: s.ask.body, network: BASE });
    const { cut, open } = pick(await queueOf(), index, now()), jobs = [];
    let news = cut.length;
    print(`to do: ${open.length}, stopped halfway earlier: ${cut.length}`);
    for (const job of cut) end(job, { result: 'incomplete', reason: 'the run was stopped halfway; it is not bought a second time' });
    if (open.length) {
      await screened();
      let have = await money();
      for (const job of open) {
        if (jobs.length >= PER_RUN) break;
        let { s, why, ours } = await ready(job);
        if (!why) { const pf = await goOf(s); if (pf.verdict === 'no_go') why = `the pre-payment check says no_go: ${pf.summary}`; }
        if (why) { notNow(job, why, { ours }); news++; continue; }
        if (have < 2 * s.usd * 1e6) { print(`${job.id} not now: the wallet holds too little`); if (index.unready[job.id]) { delete index.unready[job.id]; news++; } break; }
        have -= 2 * s.usd * 1e6;
        index.started[job.id] = new Date(now()).toISOString();
        jobs.push(job);
      }
    }
    save();
    fs.writeFileSync(claimed, JSON.stringify(jobs));
    if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `claimed=${jobs.length}\nchanged=${jobs.length + news}\n`);
    return;
  }

  chain ??= createBaseChain({ rpcs });
  // When the list is away each order is put back below: it was written down as started, and nothing was signed.
  await screened().catch((err) => print(err.message));
  for (const job of JSON.parse(fs.readFileSync(claimed, 'utf8'))) {
    const { s, why, ours } = await ready(job), have = await money().catch(() => 0);
    if (why || have < 2 * s.usd * 1e6) { notNow(job, why ?? "the wallet holds too little, or can't be read", { ours: ours ?? !why }); save(); continue; }
    print(`${job.id} ${s.ask.method} ${s.url}: $${s.usd}`);
    let graded;
    try { graded = await payOnce(s, {
      wallet, chain, fetch: shopFetch, sleep, stranger: walletOf({ key: generatePrivateKey(), capUsd: CAP_USD, eip3009Only: true }),
      onSigned: (p) => print(`signed    $${p.units / 1e6} to ${p.payTo}, nonce ${p.nonce}, can land until ${new Date(p.validBefore * 1000).toISOString()}`),
      onStep: ({ step, ok, saw }) => print(`${ok === null ? 'not known' : ok ? 'good' : 'WRONG'} ${step}: ${saw}`),
    }); } catch (err) {
      if (!err.nothingSigned) throw err;
      notNow(job, `Base can't be read: ${err.message}`, { ours: true }); save(); continue;
    }
    end(job, { price_usd: s.usd, pay_to: s.here.offer.payTo, payer: wallet.address, ...graded });
    print(`${job.id} ${graded.result}`);
    save();
  }
}

if (require.main === module) main().catch((err) => { console.error(oneLine(err.message)); process.exit(1); });
module.exports = { main, pick, PER_RUN };
