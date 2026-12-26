#!/usr/bin/env node
// Paid payment checks (run by .github/workflows/pay-once.yml). What is done at a shop: lib/pay-once.js.
//
//   node scripts/pay-once.js --claim --data <folder>    which orders can be done now; written down before anything is bought
//   node scripts/pay-once.js --buy   --data <folder>    does those, and writes the results
//
// <folder> holds index.json of the pay-once-data branch: { started: { id: time }, results: { id: … } }. The workflow publishes it
// after each of the two steps. An order that was started and has no result was stopped halfway, maybe after paying: it is never
// bought a second time. An order whose shop isn't ready (its file is gone, another price) waits a day and then ends as not_run.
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

const PER_RUN = 2; // each one waits until its signatures have run out: at most eleven minutes
const WAITS_MS = 24 * 3600e3;
const oneLine = (v) => String(v).replace(/[\r\n]+/g, ' ').replaceAll('##[', '## [');

// The orders to do now, oldest first, and those that were started before and never ended.
function pick(queue, index, now = Date.now()) {
  const { results = {}, started = {} } = index, today = new Date(now).toISOString().slice(0, 10);
  const jobs = (queue?.jobs ?? []).filter((j) => isId(j?.id) && !Object.hasOwn(results, j.id)).sort((a, b) => String(a.queued_at).localeCompare(String(b.queued_at)));
  const room = Math.max(0, DAILY_MAX - Object.values(started).filter((at) => String(at).startsWith(today)).length);
  return { cut: jobs.filter((j) => Object.hasOwn(started, j.id)), open: jobs.filter((j) => !Object.hasOwn(started, j.id)).slice(0, room) };
}
const recordOf = (job, more, now) => ({ id: job.id, url: job.url, method: job.method ?? null, queued_at: job.queued_at ?? null, date: new Date(now).toISOString(), ...more });

// The arguments after env are for the tests.
async function main({ argv = process.argv, env = process.env, log = console.log, now = () => Date.now(), queueOf, safeFetch = createSafeFetch({ timeoutMs: 15_000 }), sanctions = createSanctions(), goOf, walletOf = createSpotWallet, chain, fetch: shopFetch = guardedFetch(), sleep } = {}) {
  const dir = argv[argv.indexOf('--data') + 1], file = path.join(dir, 'index.json'), claimed = path.join(dir, 'claimed.json'), print = (line) => log(oneLine(line));
  const key = env.SPOT_BUY_KEY;
  if (!key) { print('no SPOT_BUY_KEY: nothing is bought'); return; }
  const index = { started: {}, results: {}, ...(fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'))) };
  const save = () => { index.updated = new Date(now()).toISOString(); fs.writeFileSync(file, JSON.stringify(index, null, 2)); };
  const rpcs = [env.BASE_RPC_URL, ...RPCS[BASE]].filter(Boolean);
  const wallet = walletOf({ key, capUsd: CAP_USD, rpc: rpcs[0], eip3009Only: true });

  if (argv.includes('--claim')) {
    queueOf ??= async () => { const res = await fetch(env.PAY_ONCE_QUEUE_URL || `https://x402-doctor.fizzl.eu${QUEUE_ROUTE}`, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(30_000) }); if (!res.ok) throw new Error(`queue HTTP ${res.status}`); return res.json(); };
    goOf ??= (s) => preflight(s.url, { safeFetch, sanctions, method: s.ask.method, body: s.ask.body, network: BASE });
    const { cut, open } = pick(await queueOf(), index, now()), jobs = [];
    let ended = cut.length;
    print(`to do: ${open.length}, stopped halfway earlier: ${cut.length}`);
    for (const job of cut) index.results[job.id] = recordOf(job, { result: 'incomplete', reason: 'the run was stopped halfway; it is not bought a second time' }, now());
    if (open.length) {
      if (!(await sanctions.ready({ waitMs: 30_000 }))) throw new Error('the OFAC list is not available: nothing is bought without it');
      let money = await wallet.balance();
      for (const job of open) {
        if (jobs.length >= PER_RUN) break;
        const s = await look(job, { safeFetch }).catch((err) => ({ error: err.message })), late = now() - Date.parse(job.queued_at) > WAITS_MS;
        let why = s.error ?? (s.ready ? null : s.problems.map((p) => p.message).join('; '));
        if (!why) { const pf = await goOf(s); if (pf.verdict === 'no_go') why = `the pre-payment check says no_go: ${pf.summary}`; }
        if (why) { print(`${job.id} not now: ${why}`); if (late) { index.results[job.id] = recordOf(job, { result: 'not_run', reason: why }, now()); ended++; } continue; }
        if (money < 2 * s.usd * 1e6) { print(`${job.id} not now: the wallet holds too little`); break; }
        money -= 2 * s.usd * 1e6;
        index.started[job.id] = new Date(now()).toISOString();
        jobs.push(job);
      }
    }
    save();
    fs.writeFileSync(claimed, JSON.stringify(jobs));
    if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `claimed=${jobs.length}\nchanged=${jobs.length + ended}\n`);
    return;
  }

  chain ??= createBaseChain({ rpcs });
  for (const job of JSON.parse(fs.readFileSync(claimed, 'utf8'))) {
    const s = await look(job, { safeFetch }).catch((err) => ({ error: err.message }));
    if (!s.ready) { print(`${job.id} not now: ${s.error ?? s.problems.map((p) => p.message).join('; ')}`); delete index.started[job.id]; save(); continue; } // nothing was signed
    print(`${job.id} ${s.ask.method} ${s.url}: $${s.usd}`);
    const graded = await payOnce(s, {
      wallet, chain, fetch: shopFetch, sleep, stranger: walletOf({ key: generatePrivateKey(), capUsd: CAP_USD, eip3009Only: true }),
      onSigned: (p) => print(`signed    $${p.units / 1e6} to ${p.payTo}, nonce ${p.nonce}, can land until ${new Date(p.validBefore * 1000).toISOString()}`),
      onStep: ({ step, ok, saw }) => print(`${ok === null ? 'not known' : ok ? 'good' : 'WRONG'} ${step}: ${saw}`),
    });
    index.results[job.id] = recordOf(job, { price_usd: s.usd, pay_to: s.here.offer.payTo, payer: wallet.address, ...graded }, now());
    print(`${job.id} ${graded.result}`);
    save();
  }
}

if (require.main === module) main().catch((err) => { console.error(oneLine(err.message)); process.exit(1); });
module.exports = { main, pick, PER_RUN };
