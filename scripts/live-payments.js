#!/usr/bin/env node
// Real purchases at our own four services, to see that a buyer is charged once whatever happens to the request or its answer
// (run by .github/workflows/live-payments.yml, started by hand).
//
//   node scripts/live-payments.js                          what each service asks now; nothing is signed or paid
//   node scripts/live-payments.js --pay [--only "Fizzl Pay"]
//
// What is done at each service, and how the chain has the last word: lib/live-check.js. It pays with the spot-buy wallet
// (SPOT_BUY_KEY), only at the services in SELLERS there, to our own payout addresses, for at most the price in that list. Five
// purchases come to about $0.034; $0.067 would be charged only if every second signature were charged too, which is the
// mistake this looks for. A run takes about eight minutes: the chain is read when no signed payment can land any more.
//
// Never printed: the key, a signature or a payment id. Every signed payment is printed as its nonce, with which nobody can use it:
// when a run is stopped halfway, authorizationState(wallet, nonce) of USDC on Base says whether it was charged.

const fs = require('fs');
const { createSpotWallet } = require('../lib/spot-wallet');
const { SELLERS, createBaseChain, offersOf, payOnceCheck, elsewhere, checkSettled, worstCase } = require('../lib/live-check');
const { RPCS } = require('../lib/payment-rail');

const userAgent = 'x402-doctor-buy-check/1.0 (+https://x402-doctor.fizzl.eu; live payment check of our own services)';
const WHAT = {
  offer: 'The 402 asks its own price, to our own address', bought: 'A purchase', pair: 'The same payment twice at once', again: 'The same request again',
  resigned: 'A new signature with the same payment id', mismatch: 'That payment id for another request', used: 'That payment for another request',
  hang_up: 'The buyer hangs up, then asks for the answer', elsewhere: 'That payment at another service', stopped: 'Stopped halfway',
  settled: 'On Base, after every signed payment ran out', not_charged: 'On Base: the second signature', charged: 'On Base: the payment', left: 'On Base: everything that left the wallet',
};
const mark = (step, ok) => (ok === null ? 'not tried' : ok ? 'good' : step === 'settled' ? 'NOT KNOWN' : 'WRONG');

// { outcome, failed } of rows [name, step, ok, saw]: what was not tried or not known is said, never taken for good.
function outcomeOf(rows) {
  const count = (word) => rows.filter(([, step, ok]) => mark(step, ok) === word).length;
  const wrong = count('WRONG'), unknown = count('NOT KNOWN'), untried = count('not tried');
  return { outcome: [wrong ? `${wrong} wrong` : 'Nothing wrong', unknown && `${unknown} not known`, untried && `${untried} not tried`].filter(Boolean).join(', '), failed: wrong + unknown > 0 };
}

// Gives true when all is well. The other arguments are for the tests.
async function main({ argv = process.argv, env = process.env, log = console.log, sellers: all = SELLERS, chain = null, wallet = null, sleep, hangUpMs } = {}) {
  const at = argv.indexOf('--only'), only = argv[at + 1], key = env.SPOT_BUY_KEY;
  const sellers = all.filter((s) => at < 0 || s.name === only);
  if (!sellers.length) throw new Error(`--only takes one of: ${all.map((s) => s.name).join(', ')}`);
  const pay = argv.includes('--pay');
  if (pay && !key && !wallet) throw new Error('--pay needs SPOT_BUY_KEY');
  const rows = [];
  // One line each: what a service or a node said can't start a line of its own.
  const say = (name, { step, ok, saw: raw }) => { const saw = String(raw).replace(/\s+/g, ' '); rows.push([name, step, ok, saw]); log(`${mark(step, ok).padEnd(9)} ${name}: ${WHAT[step]}: ${saw}`); };
  log(`${sellers.length} service(s), at most $${worstCase(sellers)} in all, ${pay ? 'LIVE' : 'nothing is paid'}`);

  if (!pay) {
    for (const s of sellers) {
      const { wrong, offer } = await offersOf(s, { userAgent });
      say(s.name, { step: 'offer', ok: !wrong, saw: wrong ?? `$${Number(offer.amount) / 1e6}` });
    }
  } else {
    const rpcs = [env.BASE_RPC_URL, ...RPCS['eip155:8453']].filter(Boolean);
    chain ??= createBaseChain({ rpcs });
    wallet ??= createSpotWallet({ key, capUsd: Math.max(...sellers.map((s) => s.units)) / 1e6, rpc: rpcs[0], eip3009Only: true });
    const from = await chain.latest(), startBalance = await chain.balance(wallet.address, from.number), results = [];
    log(`wallet ${wallet.address}: $${(startBalance / 1e6).toFixed(2)} in USDC on Base at block ${from.number}`);
    if (startBalance / 1e6 < worstCase(sellers)) throw new Error('the wallet holds less than this may cost');
    for (const s of sellers) {
      const onSigned = (p) => log(`signed    ${s.name}: $${p.units / 1e6} to ${p.payTo}, nonce ${p.nonce}, can land until ${new Date(p.validBefore * 1000).toISOString()}`);
      const result = await payOnceCheck(s, { wallet, chain, onSigned, userAgent, sleep, hangUpMs });
      result.steps.forEach((step) => say(s.name, step));
      results.push(result);
    }
    const bought = results.find((r) => r.name === 'Presign Guard'), next = sellers.find((s) => s.name === 'Ichimoku Signal');
    if (bought && next) say(bought.name, await elsewhere(bought, next, { userAgent, sleep }));
    log('waiting until no signed payment can land any more');
    for (const step of await checkSettled(results, { wallet, chain, fromBlock: from.number, startBalance, sleep })) {
      say(step.name ?? 'All', step);
      for (const tx of step.transactions ?? []) log(`          https://basescan.org/tx/${tx}`);
    }
  }
  const { outcome, failed } = outcomeOf(rows);
  log(`${outcome}.`);
  if (env.GITHUB_STEP_SUMMARY) {
    const cell = (v) => v.replaceAll('|', ' ');
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, [
      `## Live payments (${pay ? 'live' : 'dry run, nothing paid'})`, '', '| Service | What | Result | Seen |', '|---|---|---|---|',
      ...rows.map(([name, step, ok, saw]) => `| ${name} | ${WHAT[step]} | ${mark(step, ok)} | ${cell(saw)} |`), '', `**${outcome}.**`, '',
    ].join('\n'));
  }
  return !failed;
}

if (require.main === module) main().then((good) => { if (!good) process.exitCode = 1; }, (err) => { console.error(err.message); process.exitCode = 1; });

module.exports = { main, outcomeOf };
