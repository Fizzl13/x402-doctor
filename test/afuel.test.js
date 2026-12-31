// $AFUEL as an extra Solana payment option (lib/afuel.js): on the HTTP paywall next to USDC on Solana, discounted,
// and absent unless AFUEL_PAYMENTS=on or while there is no fresh AFUEL price.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../server');
const { AFUEL_MINT, afuelAmount, createAfuel, curvePriceSol } = require('../lib/afuel');

const BASE = 'eip155:8453';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const PAY_TO_BASE = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const PAY_TO_SOLANA = 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9';
const USDC_SOLANA = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const servers = [];
const listen = (handler) => new Promise((resolve) => {
  const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}`));
  servers.push(s);
});
test.after(() => servers.forEach((s) => s.close()));

let facilitatorUrl;
const settled = [];
test.before(async () => {
  facilitatorUrl = await listen(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/supported')) {
      return res.end(JSON.stringify({
        kinds: [{ x402Version: 2, scheme: 'exact', network: BASE }, { x402Version: 2, scheme: 'exact', network: SOLANA, extra: { feePayer: '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4' } }],
        extensions: [],
        signers: {},
      }));
    }
    let raw = '';
    for await (const c of req) raw += c;
    const { paymentRequirements } = JSON.parse(raw);
    settled.push({ path: req.url, requirements: paymentRequirements });
    if (req.url.endsWith('/verify')) return res.end(JSON.stringify({ isValid: true, payer: 'Payer111111111111111111111111111111111111111' }));
    res.end(JSON.stringify({ success: true, transaction: '5xTx', network: SOLANA, payer: 'Payer111111111111111111111111111111111111111' }));
  });
});

async function start(extraEnv) {
  const env = { AGENT_PAYOUT_WALLET: PAY_TO_BASE, AGENT_PAYOUT_WALLET_SOLANA: PAY_TO_SOLANA, FACILITATOR_URL: facilitatorUrl, DOCTOR_WARM_BAZAAR_INDEX: '0', ...extraEnv };
  const app = createApp({ allowPrivate: true, env, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) } });
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
}

const challengeOf = async (res) => JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString('utf8'));

test('afuelAmount and curvePriceSol', () => {
  assert.equal(afuelAmount(0.01, 0.00002, 25), '375000000');
  const data = Buffer.alloc(49);
  data.writeBigUInt64LE(1_000_000_000n * 10n ** 6n, 8);
  data.writeBigUInt64LE(30n * 10n ** 9n, 16);
  assert.equal(curvePriceSol(data), 30 / 1e9);
});

test('without AFUEL_PAYMENTS=on the 402 has no AFUEL option', async () => {
  const api = await start({ AFUEL_USD_PRICE: '0.00002' });
  const { accepts } = await challengeOf(await fetch(`${api}/api/v1/diagnose?url=${encodeURIComponent('https://example.com/paid')}`));
  assert.ok(accepts.length >= 2);
  assert.ok(!accepts.some((a) => a.asset === AFUEL_MINT));
});

test('with AFUEL_PAYMENTS=on every paid route offers AFUEL on Solana after USDC, discounted, and accepts it', async () => {
  const api = await start({ AFUEL_PAYMENTS: 'on', AFUEL_USD_PRICE: '0.00002' });
  const url = `${api}/api/v1/diagnose?url=${encodeURIComponent('https://example.com/paid')}`;
  const { accepts } = await challengeOf(await fetch(url));
  const usdc = accepts.find((a) => a.asset === USDC_SOLANA);
  const i = accepts.findIndex((a) => a.asset === AFUEL_MINT);
  assert.ok(i > 0, 'AFUEL offered');
  const token = accepts[i];
  assert.equal(accepts[i - 1], usdc, 'right after USDC on Solana');
  assert.equal(token.network, SOLANA);
  assert.equal(token.payTo, PAY_TO_SOLANA);
  assert.equal(token.extra.feePayer, '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4');
  // 25% off the USDC price, at $0.00002 per AFUEL (6 decimals both).
  assert.equal(token.amount, afuelAmount(Number(usdc.amount) / 1e6, 0.00002, 25));

  const preflight = await challengeOf(await fetch(`${api}/api/v1/preflight?url=${encodeURIComponent('https://example.com/paid')}`));
  assert.ok(preflight.accepts.some((a) => a.asset === AFUEL_MINT), 'preflight too');

  settled.length = 0;
  const payment = Buffer.from(JSON.stringify({ x402Version: 2, accepted: token, payload: { transaction: Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 7), Buffer.from('the message')]).toString('base64') } })).toString('base64');
  const paid = await fetch(url, { headers: { 'payment-signature': payment } });
  assert.notEqual(paid.status, 402);
  const verify = settled.find((s) => s.path.endsWith('/verify'));
  assert.equal(verify.requirements.asset, AFUEL_MINT);
  assert.equal(verify.requirements.amount, token.amount);
});

test('no AFUEL price without a live source', async () => {
  const afuel = createAfuel({ env: { AFUEL_PAYMENTS: 'on' }, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(await afuel.priceFor(0.01), null);
});

test('AFUEL goes first only when the caller asks for it, and the 402 says how and where to buy it', async () => {
  const api = await start({ AFUEL_PAYMENTS: 'on', AFUEL_USD_PRICE: '0.00002' });
  const url = `${api}/api/v1/diagnose?url=${encodeURIComponent('https://example.com/paid')}`;
  const plain = await challengeOf(await fetch(url));
  assert.notEqual(plain.accepts[0].asset, AFUEL_MINT);
  assert.match(plain.resource.description, /X-Pay-With: AFUEL/);
  // The buy link rides along only where the description stays within CDP's 500 characters (withHint test below).
  assert.ok([...plain.resource.description].length <= 500);
  const byHeader = await challengeOf(await fetch(url, { headers: { 'X-Pay-With': 'AFUEL' } }));
  assert.equal(byHeader.accepts[0].asset, AFUEL_MINT);
  assert.deepEqual(byHeader.accepts.map((a) => a.asset).sort(), plain.accepts.map((a) => a.asset).sort());
  const byQuery = await challengeOf(await fetch(`${url}&payWith=afuel`));
  assert.equal(byQuery.accepts[0].asset, AFUEL_MINT);
});

test('without AFUEL_PAYMENTS=on the 402 carries no AFUEL hint', async () => {
  const api = await start({ AFUEL_USD_PRICE: '0.00002' });
  const res = await challengeOf(await fetch(`${api}/api/v1/diagnose?url=${encodeURIComponent('https://example.com/paid')}`, { headers: { 'X-Pay-With': 'AFUEL' } }));
  assert.doesNotMatch(res.resource.description ?? '', /AFUEL/);
});

// From 2 Dec 2026 17:22 UTC every Base payment to the preflight failed at Coinbase's facilitator: the AFUEL hint made
// its description 628 characters and CDP takes at most 500 ("is invalid: must match one of [x402V2PaymentPayload ...]").
test('with AFUEL on, every paid 402 keeps resource.description within CDP\'s 500 characters, with a hint where it fits', async () => {
  const api = await start({ AFUEL_PAYMENTS: 'on', AFUEL_USD_PRICE: '0.00002' });
  const target = encodeURIComponent('https://example.com/paid');
  const routes = [`/api/v1/preflight?url=${target}`, `/api/v1/preflight/deep?url=${target}`, `/api/v1/preflight/batch?url=${target}&url=${target}`, `/api/v1/diagnose?url=${target}`, `/api/v1/fix?url=${target}`];
  for (const path of routes) {
    const c = await challengeOf(await fetch(`${api}${path}`));
    const d = c.resource.description;
    assert.ok([...d].length <= 500, `${path}: ${[...d].length} characters`);
    assert.match(d, /X-Pay-With: AFUEL/, `${path} still says how to pay in AFUEL`);
  }
  const pf = await challengeOf(await fetch(`${api}/api/v1/preflight?url=${target}`));
  assert.ok(!pf.resource.description.includes('pump.fun'), 'the long preflight description gets the short hint (no link)');
});

test('withHint: full hint when it fits, short when not, none when even that would pass 500', () => {
  const afuel = createAfuel({ env: { AFUEL_PAYMENTS: 'on', AFUEL_USD_PRICE: '0.00002' } });
  assert.match(afuel.withHint('Short.'), /pump\.fun/);
  const long = 'x'.repeat(400);
  const mid = afuel.withHint(long);
  assert.ok(mid.length <= 500 && /X-Pay-With: AFUEL\.$/.test(mid) && !mid.includes('pump.fun'));
  const tooLong = 'y'.repeat(480);
  assert.equal(afuel.withHint(tooLong), tooLong);
});

test('a failed price refresh backs off (1 min, doubling up to 10 min) instead of retrying on every request', async () => {
  let t = 1_000_000;
  let calls = 0;
  let coinbase = 0;
  let ok = false;
  const fetchImpl = async (url) => {
    if (!url.includes('jup.ag')) { if (url.includes('api.coinbase.com')) coinbase++; return { ok: false, status: 429, json: async () => ({}) }; }
    calls++;
    if (!ok) return { ok: false, status: 429, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ [AFUEL_MINT]: { usdPrice: 0.00002 }, So11111111111111111111111111111111111111112: { usdPrice: 150 } }) };
  };
  const errors = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(' '));
  try {
    const afuel = createAfuel({ env: { AFUEL_PAYMENTS: 'on' }, fetchImpl, now: () => t });
    await afuel.priceFor(0.01);
    assert.equal(calls, 1);
    for (let i = 0; i < 20; i++) await afuel.priceFor(0.01);
    assert.equal(calls, 1, 'no retry within the first minute');
    t += 60_000;
    await afuel.priceFor(0.01);
    assert.equal(calls, 2, 'one retry after a minute');
    t += 60_000;
    await afuel.priceFor(0.01);
    assert.equal(calls, 2, 'then two minutes');
    t += 60_000;
    await afuel.priceFor(0.01);
    assert.equal(calls, 3);
    t += 60 * 60_000;
    for (let i = 0; i < 10; i++) { await afuel.priceFor(0.01); t += 10 * 60_000; }
    assert.equal(calls, 13, 'never more often than every 10 minutes');
    assert.equal(logged.filter((l) => /AFUEL price refresh failed/.test(l)).length, 2, 'logged on the 1st and 10th failure only');
    assert.equal(coinbase, calls, 'the second source waits just as long');
    ok = true;
    t += 10 * 60_000;
    assert.ok(await afuel.priceFor(0.01), 'a price again once the API answers');
    const before = calls;
    await afuel.priceFor(0.01);
    assert.equal(calls, before, 'a fresh price is cached for a minute');
    // A success resets the backoff: the next failure waits 1 minute again, not 10.
    ok = false;
    t += 60_000;
    await afuel.priceFor(0.01);
    assert.equal(calls, before + 1, 'a refresh after the cached minute, which fails');
    t += 60_000;
    await afuel.priceFor(0.01);
    assert.equal(calls, before + 2, 'retried after exactly one minute: the success reset the count');
    assert.equal(logged.filter((l) => /AFUEL price refresh failed \(1 in a row\)/.test(l)).length, 2, 'the count starts again at 1');
  } finally { console.error = errors; }
});

test('the price comes from the bonding curve with one plain account read, at the address that follows from the mint', async () => {
  const CURVE = 'Cc57Gnu3MyNLh1d4PR29NMAiFHyneDcRXUEF1ZRdKDKJ'; // read on mainnet, 31 Dec 2026
  const data = Buffer.alloc(206);
  data.writeBigUInt64LE(1_000_000_000_000_000n, 8); // a billion tokens
  data.writeBigUInt64LE(32_000_000_000n, 16); // 32 SOL
  const priceWith = async (account) => {
    const asked = [];
    const fetchImpl = async (url, init) => {
      if (String(url).includes('jup.ag')) return { ok: true, status: 200, json: async () => ({ So11111111111111111111111111111111111111112: { usdPrice: 60 } }) };
      const { method, params } = JSON.parse(init.body);
      asked.push([method, params[0]]);
      if (method !== 'getAccountInfo') return { ok: false, status: 429 }; // as the public RPC does for getTokenLargestAccounts
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: { value: account } }) };
    };
    const errors = console.error;
    console.error = () => {};
    try { return { price: await createAfuel({ env: { AFUEL_PAYMENTS: 'on' }, fetchImpl }).priceFor(0.01), asked }; } finally { console.error = errors; }
  };
  const curve = { owner: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', data: [data.toString('base64'), 'base64'] };
  const good = await priceWith(curve);
  assert.deepEqual(good.asked, [['getAccountInfo', CURVE]]);
  assert.deepEqual(good.price, { asset: AFUEL_MINT, amount: afuelAmount(0.01, 32 / 1e9 * 60, 25) });
  assert.equal((await priceWith(null)).price, null, 'no such account');
  assert.equal((await priceWith({ ...curve, owner: '11111111111111111111111111111111' })).price, null, 'not an account of pump.fun');
  const done = Buffer.from(data);
  done.writeUInt8(1, 48);
  assert.equal((await priceWith({ ...curve, data: [done.toString('base64'), 'base64'] })).price, null, 'a completed curve has no price of its own');
});

test('a refresh that finds no price at all (no Jupiter price, no curve) backs off too', async () => {
  let t = 5_000_000;
  let jupiter = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes('jup.ag')) { jupiter++; return { ok: true, status: 200, json: async () => ({}) }; }
    if (String(url).includes('coinbase.com')) return { ok: true, status: 200, json: async () => ({ data: { amount: '60', base: 'SOL', currency: 'USD' } }) };
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: { value: [] } }) };
  };
  const errors = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(' '));
  try {
    const afuel = createAfuel({ env: { AFUEL_PAYMENTS: 'on' }, fetchImpl, now: () => t });
    for (let i = 0; i < 10; i++) assert.equal(await afuel.priceFor(0.01), null);
    assert.equal(jupiter, 1, 'one try, then a wait');
    t += 60_000;
    await afuel.priceFor(0.01);
    assert.equal(jupiter, 2);
    assert.ok(logged.some((l) => /no price from Jupiter; no price from the bonding curve/.test(l)), 'logged');
  } finally { console.error = errors; }
});

test('while Jupiter refuses, the SOL price comes from Coinbase and AFUEL stays on offer; Jupiter is asked again at its own pace', async () => {
  const curve = Buffer.alloc(206);
  curve.writeBigUInt64LE(1_000_000_000_000_000n, 8); // a billion tokens
  curve.writeBigUInt64LE(32_000_000_000n, 16); // 32 SOL
  let t = 1_000_000_000;
  const asked = { jupiter: 0, coinbase: 0, rpc: 0 };
  let jupiter = () => ({ ok: false, status: 429 });
  let coinbase = () => ({ ok: true, status: 200, json: async () => ({ data: { amount: '59.08', base: 'SOL', currency: 'USD' } }) });
  const fetchImpl = async (url) => {
    const { host } = new URL(url);
    if (host === 'api.jup.ag') { asked.jupiter++; return jupiter(); }
    if (host === 'api.coinbase.com') { asked.coinbase++; return coinbase(); }
    asked.rpc++;
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: { value: { owner: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', data: [curve.toString('base64'), 'base64'] } } }) };
  };
  const errors = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(' '));
  try {
    const afuel = createAfuel({ env: { AFUEL_PAYMENTS: 'on' }, fetchImpl, now: () => t });
    assert.equal(afuel.status().fresh, false, 'nothing read yet');
    const atCoinbase = { asset: AFUEL_MINT, amount: afuelAmount(0.01, 32 / 1e9 * 59.08, 25) };
    for (let minute = 0; minute <= 60; minute++) {
      assert.deepEqual(await afuel.priceFor(0.01), atCoinbase, `minute ${minute}`);
      const { fresh, source, solPriceFrom, ageMs } = afuel.status();
      assert.deepEqual({ fresh, source, solPriceFrom, ageMs }, { fresh: true, source: 'bonding-curve', solPriceFrom: 'coinbase', ageMs: 0 });
      t += 60_000;
    }
    assert.equal(asked.coinbase, 61, 'once a minute');
    assert.equal(asked.jupiter, 9, 'after 1, 2, 4, 8 and then every 10 minutes');
    assert.deepEqual(logged, [], 'a price was found each time: nothing to report');

    // Jupiter answers again: its SOL price is used, and Coinbase is left alone.
    jupiter = () => ({ ok: true, status: 200, json: async () => ({ So11111111111111111111111111111111111111112: { usdPrice: 60 } }) });
    t += 10 * 60_000;
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(await afuel.priceFor(0.01), { asset: AFUEL_MINT, amount: afuelAmount(0.01, 32 / 1e9 * 60, 25) });
      assert.equal(afuel.status().solPriceFrom, 'jupiter');
      t += 60_000;
    }
    assert.equal(asked.coinbase, 61);
    assert.equal(asked.jupiter, 12, 'each minute again');
    const answers = jupiter;
    jupiter = () => ({ ok: false, status: 429 });
    assert.deepEqual(await afuel.priceFor(0.01), atCoinbase);
    jupiter = answers;
    t += 60_000;
    assert.equal((await afuel.priceFor(0.01)).amount, afuelAmount(0.01, 32 / 1e9 * 60, 25), 'after one refusal Jupiter waits a minute, not ten');
    t += 60_000;

    // Neither answers: the last price is used for five minutes and then AFUEL is out, with both reasons in the log.
    jupiter = () => { throw new Error('Jupiter timed out'); };
    coinbase = () => ({ ok: false, status: 503 });
    for (let i = 0; i < 5; i++) { assert.ok(await afuel.priceFor(0.01), `${i + 1} minutes old`); t += 60_000; }
    assert.equal(await afuel.priceFor(0.01), null);
    assert.equal(afuel.status().fresh, false);
    assert.match(logged[0], /1 in a row\): Jupiter timed out; Coinbase price API HTTP 503/);
  } finally { console.error = errors; }
});

test('a Coinbase answer that is not a SOL price in dollars gives no AFUEL price', () => quietly(async () => {
  const good = { amount: '59', base: 'SOL', currency: 'USD' };
  const bad = [undefined, null, {}, { ...good, currency: 'EUR' }, { ...good, base: 'BTC' }, ...['0', '-1', '', 'abc', 'Infinity', '1e-300', '0.99', '100001', '1e300', 59, true, null].map((amount) => ({ ...good, amount }))];
  for (const data of [good, ...bad]) {
    const s = sources();
    s.on.jupiter = s.on.refuse;
    s.on.coinbase = () => s.on.json({ data });
    const price = await createAfuel({ env: { AFUEL_PAYMENTS: 'on' }, fetchImpl: s.fetchImpl }).priceFor(0.01);
    assert.deepEqual(price, data === good ? s.costs(59) : null, JSON.stringify(data));
    assert.deepEqual(s.asked, { jupiter: 1, coinbase: 1, curve: 1 });
  }
}));

test('what a 402 asked stays good for ten minutes, for that dollar price only, also when the price moved or is gone', async () => {
  let t = 1_000_000_000_000;
  const afuel = createAfuel({ env: { AFUEL_PAYMENTS: 'on' }, fetchImpl: async () => ({ ok: false, status: 503 }), now: () => t });
  const server = { buildPaymentRequirementsFromOptions: async (options) => options };
  afuel.attach(server);
  const SOL = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
  const { route } = afuel.withAfuel({ route: { accepts: ['$0.01', '$0.05'].map((price) => ({ scheme: 'exact', network: SOL, payTo: 'x', price })) } });
  // The amounts asked, with a payment in the request that names `amount` of `asset`.
  const asks = async (amount, asset = AFUEL_MINT) => {
    const header = amount && Buffer.from(JSON.stringify({ x402Version: 2, accepted: { asset, amount } })).toString('base64');
    const options = await server.buildPaymentRequirementsFromOptions(route.accepts, { adapter: { getHeader: (n) => (n === 'payment-signature' ? header : undefined) } });
    return options.filter((o) => o.price?.asset === AFUEL_MINT).map((o) => o.price.amount);
  };
  afuel.setPriceForTest(0.001);
  const [cent, five] = await asks();
  afuel.setPriceForTest(0.002);
  const [centNow, fiveNow] = [afuelAmount(0.01, 0.002, 25), afuelAmount(0.05, 0.002, 25)];
  assert.notEqual(centNow, cent);
  assert.deepEqual(await asks(), [centNow, fiveNow], 'without a payment: the price of now');
  assert.deepEqual(await asks(cent), [cent, fiveNow], 'the amount that was asked for one cent, and only there');
  assert.deepEqual(await asks(five), [centNow, five]);
  assert.deepEqual(await asks('1'), [centNow, fiveNow], 'an amount nobody asked');
  assert.deepEqual(await asks(cent, 'another-coin'), [centNow, fiveNow]);
  afuel.setPriceForTest(null);
  const errors = console.error;
  console.error = () => {};
  try { assert.deepEqual(await asks(cent), [cent], 'no price any more: only what was asked'); } finally { console.error = errors; }
  afuel.setPriceForTest(0.002);
  t += 10 * 60_000 - 1;
  afuel.setPriceForTest(0.002);
  assert.deepEqual(await asks(cent), [cent, fiveNow]);
  t += 1;
  assert.deepEqual(await asks(cent), [centNow, fiveNow], 'after ten minutes it is over, also for who kept asking');
});

test('a retry may name another amount of $AFUEL: the payment code, copied to services without lib/afuel.js, knows its mint', () => {
  assert.ok(require('node:fs').readFileSync(require.resolve('../lib/payment-retry'), 'utf8').includes(`"${AFUEL_MINT}"`));
});

// Sources whose answers a test can change: `on.jupiter`, `on.coinbase` and `on.curve` (32 SOL for a billion tokens).
function sources() {
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  const data = Buffer.alloc(206);
  data.writeBigUInt64LE(1_000_000_000_000_000n, 8);
  data.writeBigUInt64LE(32_000_000_000n, 16);
  const asked = { jupiter: 0, coinbase: 0, curve: 0 };
  const on = {
    refuse: () => ({ ok: false, status: 429 }),
    hang: (init) => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason))),
    jupiter: () => json({ So11111111111111111111111111111111111111112: { usdPrice: 60 } }),
    coinbase: () => json({ data: { amount: '59', base: 'SOL', currency: 'USD' } }),
    curve: () => json({ jsonrpc: '2.0', id: 1, result: { value: { owner: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', data: [data.toString('base64'), 'base64'] } } }),
    json,
  };
  const names = { 'api.jup.ag': 'jupiter', 'api.coinbase.com': 'coinbase', 'api.mainnet-beta.solana.com': 'curve' };
  const fetchImpl = async (url, init) => { const name = names[new URL(url).host]; asked[name]++; return on[name](init); };
  return { on, asked, fetchImpl, costs: (solUsd) => ({ asset: AFUEL_MINT, amount: afuelAmount(0.01, 32 / 1e9 * solUsd, 25) }) };
}
const quietly = async (run) => { const errors = console.error; console.error = () => {}; try { return await run(); } finally { console.error = errors; } };

test('Jupiter is asked before its wait is over when there is no price without it, so AFUEL is back at the next try', () => quietly(async () => {
  const s = sources();
  let t = 1_000_000_000;
  const afuel = createAfuel({ env: { AFUEL_PAYMENTS: 'on' }, fetchImpl: s.fetchImpl, now: () => t });
  s.on.jupiter = s.on.refuse;
  for (let minute = 0; minute < 32; minute++) { assert.deepEqual(await afuel.priceFor(0.01), s.costs(59)); t += 60_000; }
  assert.equal(s.asked.jupiter, 6, 'at 0, 1, 3, 7, 15 and 25 minutes: the next is at 35');
  s.on.coinbase = s.on.refuse;
  await afuel.priceFor(0.01);
  assert.equal(s.asked.jupiter, 7, 'Coinbase fails too: Jupiter is asked now');
  s.on.jupiter = sources().on.jupiter;
  t += 60_000;
  const before = s.asked.curve;
  assert.deepEqual(await afuel.priceFor(0.01), s.costs(60), 'one minute later, as after any first failure');
  assert.equal(s.asked.curve, before + 1, 'the curve is read once, for both');
  // Once the curve is complete only Jupiter has a price: a refusal doesn't keep it out for longer than the general wait.
  s.on.curve = () => s.on.json({ jsonrpc: '2.0', id: 1, result: { value: null } });
  const coinbase = s.asked.coinbase;
  t += 60_000;
  await afuel.priceFor(0.01);
  assert.equal(s.asked.coinbase, coinbase, 'without a curve a SOL price is of no use');
  s.on.jupiter = s.on.refuse;
  t += 60_000;
  await afuel.priceFor(0.01);
  s.on.jupiter = () => s.on.json({ [AFUEL_MINT]: { usdPrice: 0.00002 } });
  t += 2 * 60_000; // the second failure in a row
  assert.deepEqual(await afuel.priceFor(0.01), { asset: AFUEL_MINT, amount: afuelAmount(0.01, 0.00002, 25) });
}));

test('a price source that hangs is given up, and many requests at once ask each source once', () => quietly(async () => {
  const s = sources();
  s.on.jupiter = s.on.hang;
  const { coinbase, curve } = s.on;
  let busy = false;
  let together = false;
  s.on.coinbase = async () => { busy = true; await new Promise((r) => setTimeout(r, 10)); busy = false; return coinbase(); };
  s.on.curve = () => { together = busy; return curve(); };
  const make = () => createAfuel({ env: { AFUEL_PAYMENTS: 'on' }, fetchImpl: s.fetchImpl, priceTimeoutMs: 20 });
  const prices = await Promise.all(Array.from({ length: 50 }, ((afuel) => () => afuel.priceFor(0.01))(make())));
  assert.deepEqual(prices, Array(50).fill(s.costs(59)));
  assert.ok(together, 'the curve is asked while Coinbase is still busy');
  assert.deepEqual(s.asked, { jupiter: 1, coinbase: 1, curve: 1 });
  s.on.coinbase = s.on.hang;
  assert.equal(await make().priceFor(0.01), null);
}));

test('a price that can not be turned into an amount leaves AFUEL out, and the other options stay', () => quietly(async () => {
  const s = sources();
  s.on.jupiter = () => s.on.json({ [AFUEL_MINT]: { usdPrice: 1e-320 } });
  const afuel = createAfuel({ env: { AFUEL_PAYMENTS: 'on' }, fetchImpl: s.fetchImpl });
  const server = { buildPaymentRequirementsFromOptions: async (options) => options };
  afuel.attach(server);
  const usdc = { scheme: 'exact', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', payTo: 'x', price: '$0.01' };
  const { route } = afuel.withAfuel({ route: { accepts: [usdc] } });
  assert.equal(route.accepts.length, 2);
  assert.deepEqual(await server.buildPaymentRequirementsFromOptions(route.accepts, {}), [usdc]);
}));

test('asking for the status refreshes a price that is due, so a quiet service does not look as if it had none', async () => {
  const s = sources();
  let t = 1_000_000_000;
  const afuel = createAfuel({ env: { AFUEL_PAYMENTS: 'on' }, fetchImpl: s.fetchImpl, now: () => t });
  await afuel.ensurePrice();
  t += 6 * 60_000;
  assert.equal(afuel.status().fresh, false);
  for (let i = 0; i < 200 && !afuel.status().fresh; i++) await new Promise((r) => setTimeout(r, 5));
  const { fresh, ageMs } = afuel.status();
  assert.deepEqual({ fresh, ageMs, asked: s.asked }, { fresh: true, ageMs: 0, asked: { jupiter: 2, coinbase: 0, curve: 2 } });
  createAfuel({ env: {}, fetchImpl: () => assert.fail('off: nothing is asked') }).status();
});
