// One purchase at one x402 endpoint, once, on the terms that were agreed beforehand: this URL, this payout address, this
// price. For when a seller and we agreed on a single real payment, to see their paid route work end to end.
// Used by .github/workflows/one-purchase.yml, started by hand; nothing is signed without --pay.
//
//   node scripts/one-purchase.js --url https://seller.example/paid --pay-to 0x… --units 10000          reads the 402
//   node scripts/one-purchase.js --url … --pay-to 0x… --units 10000 --pay                              pays, once
//
// --units is the price in the smallest unit of USDC (10000 = $0.01), at most MAX_UNITS. When the 402 names another
// address, token, network or price, also a lower one, nothing is signed. The option that was checked is the one that is signed,
// so a seller can't change it in between. One payment is signed, and this script sends it once: after a lost answer it can still
// land. What became of it is read on Base by its nonce, and "did not land" is said only once it can't land any more.
'use strict';

const fs = require('node:fs');
const { createSafeFetch, createGuardedDispatcher, readCapped } = require('../lib/safe-fetch');
const { createSpotWallet, onlyPay, pickRequirement } = require('../lib/spot-wallet');
const { authorizationOf, findPayment, USDC } = require('../lib/buy/base-payment');
const { createBaseChain } = require('../lib/live-check');
const { RPCS } = require('../lib/payment-rail');
const { createSanctions } = require('../lib/sanctions');

const MAX_UNITS = 100000; // $0.10
const MAX_VALID_S = 900; // a payment that can land for longer than this isn't signed
const MAX_402 = 8000; // a v2 payment says back what the 402 said, in one header
const LAG_S = 60; // so far past its end, by the clock of Base, a payment didn't land
const BASE = 'eip155:8453';
const userAgent = 'x402-doctor-one-purchase/1.0 (+https://x402-doctor.fizzl.eu)';
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
// GitHub reads a line that starts with :: as a command, and ##[ anywhere in it. What a seller said is neither.
const oneLine = (v, max = 1000) => String(v ?? '').replace(/[^\x20-\x7e\u00a0-\uffff]+/g, ' ').replaceAll('##[', '## [').replaceAll('::', ': :').slice(0, max);
const decode = (v) => { try { return JSON.parse(Buffer.from(String(v), 'base64').toString('utf8')); } catch { return null; } };

// The text with every copy of a secret taken out, in capitals or not. No pattern: a payment can be long, and is full of signs that mean something in one.
function without(text, secret) {
  const low = text.toLowerCase(), find = secret.toLowerCase(), out = [];
  let from = 0;
  for (let at; (at = low.indexOf(find, from)) >= 0; from = at + find.length) out.push(text.slice(from, at), '(the signed payment)');
  return out.join('') + text.slice(from);
}

function terms(argv, { allowHttp = false } = {}) {
  const arg = (name) => { const i = argv.indexOf(`--${name}`); return i > 0 ? argv[i + 1] : undefined; };
  const url = URL.canParse(arg('url') ?? '') ? new URL(arg('url')) : null, payTo = arg('pay-to') ?? '', units = arg('units') ?? '';
  if (!url || !(url.protocol === 'https:' || (allowHttp && url.protocol === 'http:'))) throw new Error('--url must be an https URL');
  if (url.username || url.password) throw new Error('--url must not carry a name or password');
  if (!/^0x[0-9a-fA-F]{40}$/.test(payTo)) throw new Error('--pay-to must be an address: 0x and 40 characters');
  if (!/^[1-9]\d{0,8}$/.test(units) || Number(units) > MAX_UNITS) throw new Error(`--units must be a whole number from 1 to ${MAX_UNITS} ($${MAX_UNITS / 1e6})`);
  return { url: url.href, payTo, units };
}

// { wrong }: what is wrong with the 402. Or { required }: it asks exactly what was agreed, and this is what may be signed.
function checked(res, { payTo, units }) {
  if (res.status !== 402) return { wrong: `it answers ${res.status}, not 402` };
  let body = null;
  try { body = JSON.parse(res.text); } catch { /* the header may have it */ }
  const header = decode(res.headers['payment-required'] ?? res.headers.get?.('payment-required'));
  // The client reads the header when there is one, and else the body: both must ask the same.
  const said = [header, body].filter((o) => Array.isArray(o?.accepts));
  if (!said.length) return { wrong: 'its 402 has no payment options' };
  let required = null;
  if (said.some((o) => ![1, 2].includes(o.x402Version))) return { wrong: 'its 402 does not say x402 version 1 or 2' };
  if (res.text.length > MAX_402 || String(res.headers['payment-required'] ?? res.headers.get?.('payment-required') ?? '').length > MAX_402) return { wrong: 'its 402 is too long to send a payment back for' };
  for (const o of said) {
    const a = pickRequirement(o.accepts, { eip3009Only: true });
    if (a && a.network !== (o.x402Version === 1 ? 'base' : BASE)) return { wrong: `it calls the network ${a.network} in x402 version ${o.x402Version}` };
    if (!a) return { wrong: 'its 402 has no "exact" option on Base with a signed USDC transfer' };
    const prices = [a.amount, a.maxAmountRequired].filter((v) => v !== undefined);
    if (!prices.length || prices.some((v) => v !== units)) return { wrong: `it asks ${prices.map((v) => JSON.stringify(v)).join(' and ') || 'no price'}, agreed is "${units}"` };
    if (!same(a.payTo, payTo)) return { wrong: `it wants the money at ${a.payTo}, agreed is ${payTo}` };
    if (!same(a.asset, USDC)) return { wrong: `it wants another token than USDC: ${a.asset}` };
    // A number, not text: the client adds it to the time, and "300" would then stick to the end of it.
    if (!(Number.isInteger(a.maxTimeoutSeconds) && a.maxTimeoutSeconds > 0 && a.maxTimeoutSeconds <= MAX_VALID_S)) return { wrong: `its payment would stay valid for ${JSON.stringify(a.maxTimeoutSeconds)} seconds, a whole number up to ${MAX_VALID_S} is allowed` };
    required ??= { ...o, accepts: [a] };
  }
  return { required };
}

// Whether the payment landed: true, or false once Base is past the time it could land until, or null when that isn't known.
// USDC keeps every used nonce, so this doesn't depend on what the seller or an old log says.
async function landed(chain, { from, nonce, validBefore }, { sleep, now = Date.now }) {
  const until = (validBefore + LAG_S + 300) * 1000;
  for (;;) {
    try {
      const block = await chain.latest();
      if (await chain.used(from, nonce, block.number)) return true;
      if (block.time > validBefore + LAG_S) return false;
    } catch { /* asked again until it is over */ }
    if (now() > until) return null;
    await sleep(10000);
  }
}

// Gives true when all is well. The other arguments are for the tests.
async function main({ argv = process.argv, env = process.env, log = console.log, allowPrivate = false, walletOf = createSpotWallet, chainOf = createBaseChain, find = findPayment, sanctions = createSanctions(), timeoutMs = 120000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now } = {}) {
  let secrets = [];
  const clean = (v) => secrets.reduce(without, String(v ?? ''));
  const say = (line) => log(oneLine(clean(line), 1400)), agreed = terms(argv, { allowHttp: allowPrivate }), paying = argv.includes('--pay'), key = env.SPOT_BUY_KEY;
  if (paying && !key) throw new Error('--pay needs SPOT_BUY_KEY');
  // "Re-run" in GitHub would buy it a second time.
  if (paying && Number(env.GITHUB_RUN_ATTEMPT ?? 1) > 1) throw new Error('this is a re-run: it could pay a second time. Look what the first one did, and start a new run if it is really meant');
  say(`agreed    $${Number(agreed.units) / 1e6} in USDC on Base to ${agreed.payTo}, for ${agreed.url}`);
  const asked = await createSafeFetch({ allowPrivate, timeoutMs: 20000 })(agreed.url, { headers: { 'user-agent': userAgent } });
  const { wrong, required } = asked.redirects?.length ? { wrong: 'it redirects to another address' } : checked(asked, agreed);
  if (wrong) { say(`WRONG     ${wrong}. Nothing was signed or paid`); return false; }
  say('good      the 402 asks exactly that');
  if (!(await sanctions.ready({ waitMs: 30000 }))) throw new Error('the OFAC list is not available: not paying without that screen');
  if (sanctions.check(agreed.payTo).listed) { say('WRONG     that address is on the OFAC list. Nothing was signed or paid'); return false; }
  if (!paying) { say('done      a dry run: nothing was signed or paid'); return true; }

  const rpcs = [env.BASE_RPC_URL, ...RPCS[BASE]].filter(Boolean), chain = chainOf({ rpcs });
  const wallet = walletOf({ key, capUsd: Number(agreed.units) / 1e6, rpc: rpcs[0], eip3009Only: true, allowPrivate });
  say(`wallet    ${wallet.address}: $${(await wallet.balance()) / 1e6} in USDC on Base`);
  const payment = await onlyPay({ amount: agreed.units, asset: USDC, pay_to: agreed.payTo }, () => wallet.createPayment(required));
  const header = Buffer.from(JSON.stringify(payment)).toString('base64'), signed = authorizationOf(header), latest = Math.floor(Date.now() / 1000) + MAX_VALID_S + 60;
  if (!signed || signed.value !== agreed.units || !same(signed.to, agreed.payTo) || !same(signed.from, wallet.address) || !(signed.validBefore <= latest)) { say('WRONG     the wallet signed something else than agreed. It was not sent, so nothing was paid'); return false; }
  const hex = String(payment.payload.signature).replace(/^0x/, '');
  secrets = [header.replace(/=+$/, ''), hex, hex.slice(0, 64), hex.slice(64, 128)];
  say(`signed    one payment, nonce ${signed.nonce}, can land until ${new Date(signed.validBefore * 1000).toISOString()}`);

  let status = null, receipt = null, text = '', whole = false;
  try {
    const dispatcher = allowPrivate ? undefined : createGuardedDispatcher();
    const res = await fetch(agreed.url, { headers: { 'user-agent': userAgent, [required.x402Version === 1 ? 'x-payment' : 'payment-signature']: header }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs), dispatcher });
    status = res.status;
    receipt = decode(res.headers.get('payment-response') ?? res.headers.get('x-payment-response'));
    text = (await readCapped(res, 1e6)).text;
    whole = true;
  } catch (err) { say(`no answer ${status === null ? '' : 'in full '}(${err.cause?.message ?? err.message})`); }
  say(`answer    HTTP ${status ?? 'none'}: ${clean(text).slice(0, 1000)}`);
  say(`receipt   ${receipt ? JSON.stringify(receipt) : 'none'}`);
  const paid = await landed(chain, signed, { sleep, now });
  let tx = null;
  if (paid) try { tx = await find(signed.from, signed.nonce, { waits: [0, 5000, 20000], maxWait: 0 }); } catch { /* it is paid all the same */ }
  const outcome = paid ? `paid once${tx ? `: https://basescan.org/tx/${tx}` : ', the transaction could not be looked up'}` : paid === null ? 'NOT KNOWN: Base could not be read. Look the nonce up before paying again' : 'this payment did not land, and it can\'t any more';
  say(`on Base   ${outcome}`);
  const ok = paid === true && whole && status >= 200 && status < 300;
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `## One purchase\n\n- On Base: ${outcome}\n- Nonce: \`${signed.nonce}\`\n- Answer: HTTP ${status ?? 'none'}${whole ? '' : ', not in full'}\n`);
  say(ok ? 'good      paid once, and answered' : 'WRONG     not both paid and answered. Do not run this again before it is clear why');
  return ok;
}

if (require.main === module) main().then((ok) => process.exit(ok ? 0 : 1), (err) => { console.error(oneLine(err.message)); process.exit(1); });

module.exports = { main, terms, checked, landed, MAX_UNITS, MAX_VALID_S };
