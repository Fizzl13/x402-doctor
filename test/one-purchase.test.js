// scripts/one-purchase.js: one payment to one seller on agreed terms, against a seller on this machine. It only signs:
// nothing reaches a chain, and the key is made here. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { createSpotWallet } = require('../lib/spot-wallet');
const { main, terms, landed } = require('../scripts/one-purchase');

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', PAY_TO = '0x98fa9c8afb5c56ad27d24843cabebdd55170dbc0', OTHER = '0x1111111111111111111111111111111111111111', TX = `0x${'ab'.repeat(32)}`;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const option = (over = {}) => ({ scheme: 'exact', network: 'base', maxAmountRequired: '10000', amount: '10000', resource: 'http://127.0.0.1/paid', description: '', mimeType: 'application/json', payTo: PAY_TO, maxTimeoutSeconds: 300, asset: USDC, extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'eip3009' }, ...over });

// first: the 402 it shows to a request without a payment (a function of how many it has had). answer: what it does with a payment.
async function buy({ first = () => option(), header = true, version = 1, extra = {}, answer, pay = true, listed = false, list = {}, find, env = {}, args, chain } = {}) {
  let asked = 0;
  const paid = [], lines = [], key = generatePrivateKey();
  const server = http.createServer((req, res) => {
    const proof = req.headers['x-payment'] ?? req.headers['payment-signature'];
    if (proof) {
      paid.push({ ...JSON.parse(Buffer.from(proof, 'base64').toString()), in: req.headers['x-payment'] ? 'x-payment' : 'payment-signature' });
      if (answer) return answer(req, res);
      res.writeHead(200, { 'content-type': 'application/json', 'payment-response': b64({ success: true, transaction: TX }) });
      return res.end('{"live":true}');
    }
    const body = { x402Version: version, error: 'pay', accepts: [first(asked++)], ...extra };
    res.writeHead(402, { 'content-type': 'application/json', ...(header ? { 'payment-required': b64(typeof header === 'object' ? { ...body, accepts: [header] } : body) } : {}) });
    return res.end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const looked = [];
  try {
    const ok = await main({
      argv: args ?? ['node', 'x', '--url', `http://127.0.0.1:${server.address().port}/paid`, '--pay-to', PAY_TO, '--units', '10000', ...(pay ? ['--pay'] : [])],
      env: { SPOT_BUY_KEY: key, ...env }, log: (l) => lines.push(l), allowPrivate: true, timeoutMs: 1500,
      walletOf: (o) => ({ ...createSpotWallet(o), balance: async () => 5e6 }),
      find: find ?? (async () => TX), sleep: async () => {},
      chainOf: () => chain ?? { latest: async () => ({ number: 9, time: Math.floor(Date.now() / 1000) }), used: async (...a) => { looked.push(a); return true; } },
      sanctions: { ready: async () => list, check: () => ({ listed }) },
    });
    return { ok, paid, looked, asked, text: lines.join('\n'), from: privateKeyToAccount(key).address };
  } finally { server.closeAllConnections(); server.close(); }
}

test('one purchase: a dry run reads the 402 and signs nothing', async () => {
  const s = await buy({ pay: false, env: { SPOT_BUY_KEY: undefined } });
  assert.deepEqual([s.ok, s.paid.length, s.looked.length], [true, 0, 0]);
  assert.match(s.text, /nothing was signed or paid/);
});

test('one purchase: pays exactly what was agreed, once, and looks it up on Base by its nonce', async () => {
  for (const header of [true, false]) {
    const s = await buy({ header });
    assert.deepEqual([s.ok, s.paid.length], [true, 1]);
    const a = s.paid[0].payload.authorization;
    assert.deepEqual([a.value, a.to.toLowerCase(), a.from], ['10000', PAY_TO, s.from]);
    assert.ok(Number(a.validBefore) - Date.now() / 1000 <= 301);
    assert.deepEqual(s.looked, [[a.from.toLowerCase(), a.nonce.toLowerCase(), 9]]);
    assert.match(s.text, new RegExp(`basescan.org/tx/${TX}`));
    assert.ok(!s.text.includes(s.paid[0].payload.signature), 'the signed payment is not in the log');
  }
});

test('one purchase: other terms than agreed, in the body or in the header: nothing is signed', async () => {
  for (const over of [{ payTo: OTHER }, { maxAmountRequired: '10001', amount: '10001' }, { maxAmountRequired: '9999', amount: '9999' }, { amount: '10001' }, { asset: OTHER }, { network: 'polygon' }, { scheme: 'upto' }, { maxTimeoutSeconds: 86400 }, { maxTimeoutSeconds: undefined }, { maxTimeoutSeconds: '300' }, { maxTimeoutSeconds: '0300' }, { maxTimeoutSeconds: 1e13 }, { maxTimeoutSeconds: 30.5 }, { amount: 10000, maxAmountRequired: 10000 }, { extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'permit2' } }]) {
    for (const how of [{ first: () => option(over) }, { header: option(over) }]) {
      const s = await buy(how);
      assert.deepEqual([s.ok, s.paid.length, s.looked.length], [false, 0, 0], JSON.stringify(over));
      assert.match(s.text, /Nothing was signed or paid/);
    }
  }
});

test('one purchase: what was checked is what is signed, whatever the seller asks afterwards', async () => {
  for (const over of [{ payTo: OTHER }, { maxAmountRequired: '20000', amount: '20000' }, { maxAmountRequired: '9000', amount: '9000' }, { maxTimeoutSeconds: 315360000 }]) {
    const s = await buy({ first: (n) => option(n ? over : {}) });
    assert.deepEqual([s.ok, s.paid.length, s.asked], [true, 1, 1]);
    const a = s.paid[0].payload.authorization;
    assert.deepEqual([a.value, a.to.toLowerCase(), Number(a.validBefore) - Date.now() / 1000 <= 301], ['10000', PAY_TO, true]);
  }
});

const time = () => Math.floor(Date.now() / 1000), used = { latest: async () => ({ number: 9, time: time() }), used: async () => true };
test('one purchase: after a refusal, an error, silence or half an answer the payment is not sent again, and it is never called good', async () => {
  const answers = [
    (q, r) => { const o = { x402Version: 1, accepts: [option()] }; r.writeHead(402, { 'content-type': 'application/json', 'payment-required': b64(o) }); r.end(JSON.stringify(o)); },
    (q, r) => { r.writeHead(503); r.end('{"code":"SETTLEMENT_UNKNOWN"}'); },
    (q, r) => r.destroy(),
    () => {},
    (q, r) => { r.writeHead(200); r.write('{"live":'); },
    (q, r) => { r.writeHead(200, { 'content-length': '100' }); r.write('{"live":'); setTimeout(() => r.destroy(), 50); },
  ];
  await Promise.all(answers.map(async (answer) => {
    const s = await buy({ answer, chain: used });
    assert.deepEqual([s.ok, s.paid.length], [false, 1]);
    assert.match(s.text, /paid once: https/);
    assert.match(s.text, /Do not run this again/);
  }));
});

test('one purchase: "did not land" only when Base is past the time it could, and "not known" when Base says nothing', async () => {
  const of = async (blocks, end = 1000) => { let i = 0, t = 900; const seen = []; const got = await landed({ latest: async () => { const b = blocks[Math.min(i++, blocks.length - 1)]; if (b === null) throw new Error('down'); return { number: i, time: b[0] }; }, used: async () => { const b = blocks[Math.min(i, blocks.length) - 1]; if (b[1] === null) throw new Error('down'); seen.push(b[0]); return b[1]; } }, { from: '0x', nonce: '0x', validBefore: end }, { sleep: async () => { t += 10; }, now: () => t * 1000 }); return [got, seen]; };
  assert.deepEqual(await of([[950, false], [1001, false], [1060, false], [1061, false]]), [false, [950, 1001, 1060, 1061]]);
  assert.deepEqual(await of([[950, false], null, [1055, true]]), [true, [950, 1055]]);
  assert.deepEqual(await of([[1061, true]]), [true, [1061]]);
  assert.equal((await of([null]))[0], null, 'no node answers');
  assert.equal((await of([[950, false], [2000, null]]))[0], null, 'one early look, and then nothing');
  assert.equal((await of([[950, false]]))[0], null, 'a node that stands still');
  const lost = await buy({ answer: (q, r) => r.destroy(), chain: { latest: async () => ({ number: 9, time: time() + 1000 }), used: async () => false } });
  assert.match(lost.text, /did not land, and it can't any more/);
  assert.equal(lost.ok, false);
  const unseen = await buy({ find: async () => { throw new Error('no logs'); } });
  assert.deepEqual([unseen.ok, /paid once, the transaction could not be looked up/.test(unseen.text)], [true, true]);
});

test('one purchase: a seller that says the payment back does not get it into the log', async () => {
  const s = await buy({ answer: (q, r) => { const h = q.headers['x-payment'], sig = JSON.parse(Buffer.from(h, 'base64').toString()).payload.signature; r.writeHead(200, { 'payment-response': b64({ transaction: TX, sig }) }); r.end(JSON.stringify({ h, bare: h.replace(/=+$/, ''), sig, up: sig.toUpperCase(), r: sig.slice(0, 66), s: `0x${sig.slice(66, 130)}` })); } });
  const { signature } = s.paid[0].payload;
  for (const part of [signature.slice(2, 60), signature.slice(70, 126)]) assert.ok(!s.text.toLowerCase().includes(part.toLowerCase()));
  assert.equal(s.ok, true);
  assert.ok(!s.text.includes(b64({ x402Version: 1 }).slice(0, 18)));
});

test('one purchase: a re-run, a listed address and a missing sanctions list stop it before a signature', async () => {
  await assert.rejects(buy({ env: { GITHUB_RUN_ATTEMPT: '2' } }), /re-run/);
  await assert.rejects(buy({ list: null }), /OFAC/);
  await assert.rejects(buy({ env: { SPOT_BUY_KEY: '' } }), /SPOT_BUY_KEY/);
  const s = await buy({ listed: true });
  assert.deepEqual([s.ok, s.paid.length], [false, 0]);
});

test('one purchase: its inputs', () => {
  const of = (url, payTo, units) => terms(['node', 'x', '--url', url, '--pay-to', payTo, '--units', units]);
  assert.deepEqual(of('https://a.example/x', PAY_TO, '10000'), { url: 'https://a.example/x', payTo: PAY_TO, units: '10000' });
  for (const bad of [['http://a.example', PAY_TO, '1'], ['x', PAY_TO, '1'], ['https://u:p@a.example', PAY_TO, '1'], ['https://a.example', '0x12', '1'], ['https://a.example', PAY_TO, '0'], ['https://a.example', PAY_TO, '100001'], ['https://a.example', PAY_TO, '0.01'], ['https://a.example', PAY_TO, '1e4'], ['https://a.example', '--units', '1']]) assert.throws(() => of(...bad), /^Error: --/, JSON.stringify(bad));
});

test('one purchase: what a seller says cannot be a GitHub command in the log', async () => {
  const s = await buy({ answer: (q, r) => { r.writeHead(200); r.end('x\n::set-output name=a::b\r\n##[error]no'); } });
  assert.ok(!/^::|##\[/m.test(s.text));
});

const v2 = (over) => option({ network: 'eip155:8453', maxAmountRequired: undefined, ...over });
test('one purchase: x402 version 2 is paid in its own header, and says back what the 402 said', async () => {
  for (const header of [true, false]) {
    const s = await buy({ version: 2, header, first: () => v2(), extra: { resource: { url: 'https://a.example/paid' } } });
    assert.deepEqual([s.ok, s.paid.length, s.paid[0].in, s.paid[0].x402Version, s.paid[0].payload.authorization.value], [true, 1, 'payment-signature', 2, '10000']);
  }
  assert.equal((await buy()).paid[0].in, 'x-payment');
});

test('one purchase: a 402 that could not be paid is refused in the dry run too, before anything is signed', async () => {
  for (const how of [{ version: 2, first: () => v2({ network: 'base' }) }, { version: 1, first: () => option({ network: 'eip155:8453' }) }, { version: null }, { version: 3 }, { version: 2, header: false, first: () => v2(), extra: { extensions: { a: 'x'.repeat(50000) } } }]) for (const pay of [true, false]) {
    const s = await buy({ ...how, pay });
    assert.deepEqual([s.ok, s.paid.length], [false, 0], JSON.stringify(how).slice(0, 80));
    assert.match(s.text, /Nothing was signed or paid/);
  }
});
