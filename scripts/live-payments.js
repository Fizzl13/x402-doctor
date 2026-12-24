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
// Never printed: the key, a signature or a payment id.

const fs = require('fs');
const { createSpotWallet } = require('../lib/spot-wallet');
const { SELLERS, createBaseChain, offersOf, payOnceCheck, elsewhere, checkSettled, worstCase } = require('../lib/live-check');
const { RPCS } = require('../lib/payment-rail');

const userAgent = 'x402-doctor-buy-check/1.0 (+https://x402-doctor.fizzl.eu; live payment check of our own services)';
const WHAT = {
  offer: 'The 402 asks its own price, to our own address', bought: 'A purchase', pair: 'The same payment twice at once', again: 'The same request again',
  resigned: 'A new signature with the same payment id', mismatch: 'That payment id for another request', used: 'That payment for another request',
  hang_up: 'The buyer hangs up, then asks for the answer', elsewhere: 'That payment at another service', stopped: 'Stopped halfway',
  settled: 'Base, after every signed payment ran out', not_charged: 'On Base: the second signature', charged: 'On Base: the payment', left: 'On Base: everything that left the wallet',
};
const mark = (ok) => (ok === null ? 'not tried' : ok ? 'good' : 'WRONG');

async function main() {
  const at = process.argv.indexOf('--only'), only = at > 0 ? process.argv[at + 1] : null, key = process.env.SPOT_BUY_KEY;
  const sellers = SELLERS.filter((s) => only === null || s.name === only);
  if (!sellers.length) throw new Error(`--only takes one of: ${SELLERS.map((s) => s.name).join(', ')}`);
  const pay = process.argv.includes('--pay');
  if (pay && !key) throw new Error('--pay needs SPOT_BUY_KEY');
  const rows = [];
  const say = (name, { step, ok, saw }) => { rows.push([name, step, ok, saw]); console.log(`${mark(ok).padEnd(9)} ${name}: ${WHAT[step]}: ${saw}`); };
  console.log(`${sellers.length} service(s), at most $${worstCase(sellers)} in all, ${pay ? 'LIVE' : 'nothing is paid'}`);

  if (!pay) {
    for (const s of sellers) {
      const { wrong, offer } = await offersOf(s, { fetch, userAgent });
      say(s.name, { step: 'offer', ok: !wrong, saw: wrong ?? `$${Number(offer.amount) / 1e6}` });
    }
  } else {
    const rpcs = [process.env.BASE_RPC_URL, ...RPCS['eip155:8453']].filter(Boolean), chain = createBaseChain({ rpcs });
    const wallet = createSpotWallet({ key, capUsd: Math.max(...sellers.map((s) => s.units)) / 1e6, rpc: rpcs[0], eip3009Only: true });
    const balance = await wallet.balance();
    console.log(`wallet ${wallet.address}: $${(balance / 1e6).toFixed(2)} in USDC on Base`);
    if (balance / 1e6 < worstCase(sellers)) throw new Error('the wallet holds less than this may cost');
    const from = await chain.latest(), results = [];
    for (const s of sellers) {
      const result = await payOnceCheck(s, { wallet, userAgent });
      result.steps.forEach((step) => say(s.name, step));
      results.push(result);
    }
    const bought = results.find((r) => r.name === 'Presign Guard'), next = sellers.find((s) => s.name === 'Ichimoku Signal');
    if (bought && next) say(bought.name, await elsewhere(bought, next, { userAgent }));
    console.log('waiting until no signed payment can land any more');
    for (const step of await checkSettled(results, { wallet, chain, fromBlock: from.number })) {
      say(step.name ?? 'All', step);
      for (const tx of step.transactions ?? []) console.log(`          https://basescan.org/tx/${tx}`);
    }
  }
  const wrong = rows.filter(([, , ok]) => ok === false).length;
  if (process.env.GITHUB_STEP_SUMMARY) {
    const cell = (v) => String(v).replace(/[|\r\n]+/g, ' ');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      `## Live payments (${pay ? 'live' : 'dry run, nothing paid'})`, '', '| Service | What | Result | Seen |', '|---|---|---|---|',
      ...rows.map(([name, step, ok, saw]) => `| ${name} | ${WHAT[step]} | ${mark(ok)} | ${cell(saw)} |`), '', wrong ? `**${wrong} wrong.**` : 'Nothing wrong.', '',
    ].join('\n'));
  }
  if (wrong) process.exitCode = 1;
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; });
