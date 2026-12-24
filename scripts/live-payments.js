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
// It succeeds only when every step was seen to be right. One that was wrong, or that nothing is known about, makes it fail.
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
const mark = (ok) => (ok === null ? 'not known' : ok ? 'good' : 'WRONG');
// GitHub reads a line that starts with :: as a command, and ##[ anywhere in it. What a service or a node said is neither.
const oneLine = (v) => String(v).replace(/[\r\n]+/g, ' ').replaceAll('##[', '## [');

// Gives true when all is well. The other arguments are for the tests.
async function main({ argv = process.argv, env = process.env, log = console.log, sellers: all = SELLERS, chainOf = createBaseChain, walletOf = createSpotWallet, sleep, hangUpMs } = {}) {
  const at = argv.indexOf('--only'), only = argv[at + 1], key = env.SPOT_BUY_KEY;
  const sellers = all.filter((s) => at < 0 || s.name === only);
  if (!sellers.length) throw new Error(`--only takes one of: ${all.map((s) => s.name).join(', ')}`);
  const paying = argv.includes('--pay');
  if (paying && !key) throw new Error('--pay needs SPOT_BUY_KEY');
  const rows = [], print = (line) => log(oneLine(line));
  const say = (name, { step, ok, saw }) => { rows.push([name, step, ok, saw]); print(`${mark(ok).padEnd(9)} ${name}: ${WHAT[step]}: ${saw}`); };
  print(`${sellers.length} service(s), at most $${worstCase(sellers)} in all, ${paying ? 'LIVE' : 'nothing is paid'}`);

  if (!paying) {
    for (const s of sellers) {
      const { ok, wrong, offer } = await offersOf(s, { userAgent, sleep });
      say(s.name, { step: 'offer', ok: wrong ? ok : true, saw: wrong ?? `$${Number(offer.amount) / 1e6}` });
    }
  } else {
    const rpcs = [env.BASE_RPC_URL, ...RPCS['eip155:8453']].filter(Boolean), chain = chainOf({ rpcs });
    const wallet = walletOf({ key, capUsd: Math.max(...sellers.map((s) => s.units)) / 1e6, rpc: rpcs[0], eip3009Only: true });
    const from = await chain.latest(), startBalance = await chain.balance(wallet.address, from.number), results = [];
    print(`wallet ${wallet.address}: $${(startBalance / 1e6).toFixed(2)} in USDC on Base at block ${from.number}`);
    if (startBalance / 1e6 < worstCase(sellers)) throw new Error('the wallet holds less than this may cost');
    for (const s of sellers) {
      const onSigned = (p) => print(`signed    ${s.name}: $${p.units / 1e6} to ${p.payTo}, nonce ${p.nonce}, can land until ${new Date(p.validBefore * 1000).toISOString()}`);
      results.push(await payOnceCheck(s, { wallet, chain, onSigned, onStep: (step) => say(s.name, step), userAgent, sleep, hangUpMs }));
    }
    const bought = results.find((r) => r.name === 'Presign Guard'), next = sellers.find((s) => s.name === 'Ichimoku Signal');
    if (bought && next) say(bought.name, await elsewhere(bought, next, { userAgent, sleep, maxMs: 120_000 }));
    print('waiting until no signed payment can land any more');
    for (const step of await checkSettled(results, { wallet, chain, fromBlock: from.number, startBalance, sleep })) {
      say(step.name ?? 'All', step);
      for (const tx of step.transactions ?? []) print(`          https://basescan.org/tx/${tx}`);
    }
  }
  const count = (is) => rows.filter(([, , ok]) => ok === is).length, wrong = count(false), unknown = count(null);
  const outcome = `${wrong ? `${wrong} wrong` : 'Nothing wrong'}${unknown ? `, ${unknown} not known` : ''}`;
  print(`${outcome}.`);
  if (env.GITHUB_STEP_SUMMARY) {
    const cell = (v) => oneLine(v).replaceAll('|', ' ');
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, [
      `## Live payments (${paying ? 'live' : 'dry run, nothing paid'})`, '', '| Service | What | Result | Seen |', '|---|---|---|---|',
      ...rows.map(([name, step, ok, saw]) => `| ${name} | ${WHAT[step]} | ${mark(ok)} | ${cell(saw)} |`), '', `**${outcome}.**`, '',
    ].join('\n'));
  }
  return wrong + unknown === 0;
}

if (require.main === module) main().then((good) => { if (!good) process.exitCode = 1; }, (err) => { console.error(oneLine(err.message)); process.exitCode = 1; });

module.exports = { main };
