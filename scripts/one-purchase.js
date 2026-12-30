// One purchase at one x402 endpoint, once, on the terms that were agreed beforehand: this URL, this payout address, this
// price. For when a seller and we agreed on a single real payment, to see their paid route work end to end.
// Used by .github/workflows/one-purchase.yml, started by hand; nothing is signed without --pay.
//
//   node scripts/one-purchase.js --url https://seller.example/paid --pay-to 0x… --units 10000          reads the 402
//   node scripts/one-purchase.js --url … --pay-to 0x… --units 10000 --pay                              pays, once
//
// --units is the price in the smallest unit of USDC (10000 = $0.01), at most MAX_UNITS. When the 402 names another
// address, token, network or price, also a lower one, nothing is signed. At most one payment is signed and sent, and it is
// never sent again: after a lost answer it can still have landed. So what happened is read on Base, by the payment's nonce.
'use strict';

const fs = require('node:fs');
const { createSafeFetch } = require('../lib/safe-fetch');
const { createSpotWallet, onlyPay, withPayment, pickRequirement } = require('../lib/spot-wallet');
const { authorizationOf, findPayment, USDC } = require('../lib/buy/base-payment');
const { createSanctions } = require('../lib/sanctions');
const { NETWORKS } = require('../lib/networks');

const MAX_UNITS = 100000; // $0.10
const MAX_VALID_S = 900; // a payment that can land for longer than this isn't signed
const userAgent = 'x402-doctor-one-purchase/1.0 (+https://x402-doctor.fizzl.eu)';
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
// GitHub reads a line that starts with :: as a command, and ##[ anywhere in it. What a seller said is neither.
const oneLine = (v, max = 1000) => String(v ?? '').replace(/[^\x20-\x7e\u00a0-\uffff]+/g, ' ').replaceAll('##[', '## [').replaceAll('::', ': :').slice(0, max);
const decode = (v) => { try { return JSON.parse(Buffer.from(String(v), 'base64').toString('utf8')); } catch { return null; } };

function terms(argv, { allowHttp = false } = {}) {
  const arg = (name) => { const i = argv.indexOf(`--${name}`); return i > 0 ? argv[i + 1] : undefined; };
  const url = URL.canParse(arg('url') ?? '') ? new URL(arg('url')) : null, payTo = arg('pay-to') ?? '', units = arg('units') ?? '';
  if (!url || !(url.protocol === 'https:' || (allowHttp && url.protocol === 'http:'))) throw new Error('--url must be an https URL');
  if (url.username || url.password) throw new Error('--url must not carry a name or password');
  if (!/^0x[0-9a-fA-F]{40}$/.test(payTo)) throw new Error('--pay-to must be an address: 0x and 40 characters');
  if (!/^[1-9]\d{0,8}$/.test(units) || Number(units) > MAX_UNITS) throw new Error(`--units must be a whole number from 1 to ${MAX_UNITS} ($${MAX_UNITS / 1e6})`);
  return { url: url.href, payTo, units };
}

// What is wrong with the 402, or null when it asks exactly what was agreed.
function mismatch(res, { payTo, units }) {
  if (res.status !== 402) return `it answers ${res.status}, not 402`;
  let body = null;
  try { body = JSON.parse(res.text); } catch { /* the header may have it */ }
  const header = decode(res.headers['payment-required'] ?? res.headers.get?.('payment-required'));
  // The client reads the header when there is one, and else the body: both must ask the same.
  const said = [header, body].filter((o) => Array.isArray(o?.accepts));
  if (!said.length) return 'its 402 has no payment options';
  for (const o of said) {
    const a = pickRequirement(o.accepts, { eip3009Only: true });
    if (!a) return 'its 402 has no "exact" option on Base with a signed USDC transfer';
    const prices = [a.amount, a.maxAmountRequired].filter((v) => v !== undefined);
    if (!prices.length || prices.some((v) => String(v) !== units)) return `it asks ${prices.join(' and ') || 'no price'}, agreed is ${units}`;
    if (!same(a.payTo, payTo)) return `it wants the money at ${a.payTo}, agreed is ${payTo}`;
    if (!same(a.asset, USDC)) return `it wants another token than USDC: ${a.asset}`;
    if (!(Number(a.maxTimeoutSeconds) > 0 && Number(a.maxTimeoutSeconds) <= MAX_VALID_S)) return `its payment would stay valid for ${a.maxTimeoutSeconds} seconds, at most ${MAX_VALID_S} is allowed`;
  }
  return null;
}

// Gives true when all is well. The last arguments are for the tests.
async function main({ argv = process.argv, env = process.env, log = console.log, allowPrivate = false, walletOf = createSpotWallet, find = findPayment, sanctions = createSanctions(), timeoutMs = 120000 } = {}) {
  const say = (line) => log(oneLine(line, 1400)), agreed = terms(argv, { allowHttp: allowPrivate }), paying = argv.includes('--pay'), key = env.SPOT_BUY_KEY;
  if (paying && !key) throw new Error('--pay needs SPOT_BUY_KEY');
  // "Re-run" in GitHub would buy it a second time.
  if (paying && Number(env.GITHUB_RUN_ATTEMPT ?? 1) > 1) throw new Error('this is a re-run: it could pay a second time. Look what the first one did, and start a new run if it is really meant');
  say(`agreed    $${Number(agreed.units) / 1e6} in USDC on Base to ${agreed.payTo}, for ${agreed.url}`);
  const asked = await createSafeFetch({ allowPrivate, timeoutMs: 20000 })(agreed.url, { headers: { 'user-agent': userAgent } });
  const wrong = asked.redirects?.length ? 'it redirects to another address' : mismatch(asked, agreed);
  if (wrong) { say(`WRONG     ${wrong}. Nothing was signed or paid`); return false; }
  say('good      the 402 asks exactly that');
  if (!(await sanctions.ready({ waitMs: 30000 }))) throw new Error('the OFAC list is not available: not paying without that screen');
  if (sanctions.check(agreed.payTo).listed) { say('WRONG     that address is on the OFAC list. Nothing was signed or paid'); return false; }
  if (!paying) { say('done      a dry run: nothing was signed or paid'); return true; }

  const wallet = walletOf({ key, capUsd: Number(agreed.units) / 1e6, rpc: env.BASE_RPC_URL || NETWORKS['eip155:8453'].rpc, eip3009Only: true, allowPrivate });
  say(`wallet    ${wallet.address}: $${(await wallet.balance()) / 1e6} in USDC on Base`);
  let payment = null, status = null, receipt = null, text = '';
  try {
    const bought = await onlyPay({ amount: agreed.units, asset: USDC, pay_to: agreed.payTo }, () => withPayment(async () => {
      const res = await wallet.payFetch(agreed.url, { headers: { 'user-agent': userAgent }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      status = res.status;
      receipt = decode(res.headers.get('payment-response') ?? res.headers.get('x-payment-response'));
      text = (await res.text()).slice(0, 4000);
    }));
    payment = bought.payment;
  } catch (err) {
    payment = err.payment ?? null;
    say(`no answer ${err.message}`);
  }
  const signed = payment && authorizationOf(payment);
  if (!signed) { say('WRONG     nothing was signed, so nothing was paid'); return false; }
  say(`signed    one payment, nonce ${signed.nonce}, can land until ${new Date(signed.validBefore * 1000).toISOString()}`);
  say(`answer    HTTP ${status ?? 'none'}: ${text.slice(0, 1000)}`);
  say(`receipt   ${receipt ? JSON.stringify(receipt) : 'none'}`);
  let tx;
  try { tx = await find(signed.from, signed.nonce, { validBefore: signed.validBefore }); } catch (err) { say(`not known Base could not be read (${err.message}). Look the nonce up before paying again`); }
  if (tx) say(`on Base   paid once: https://basescan.org/tx/${tx}`);
  if (tx === null) say('on Base   this payment did not land');
  const ok = Boolean(tx) && status >= 200 && status < 300;
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `## One purchase\n\n- Paid on Base: ${tx ? `https://basescan.org/tx/${tx}` : tx === null ? 'no' : 'not known'}\n- Nonce: \`${signed.nonce}\`\n- Answer: HTTP ${status ?? 'none'}\n`);
  say(ok ? 'good      paid once, and answered' : 'WRONG     not both paid and answered. Do not run this again before it is clear why');
  return ok;
}

if (require.main === module) main().then((ok) => process.exit(ok ? 0 : 1), (err) => { console.error(oneLine(err.message)); process.exit(1); });

module.exports = { main, terms, mismatch, MAX_UNITS };
