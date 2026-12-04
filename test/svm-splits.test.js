// Solana splits (x402 scheme_exact_svm §5, @x402/svm 2.33.0): one payment to up to 8 more recipients. Doctor lists
// who gets what, cautions when most of the money goes past payTo, and marks options that break a split rule unpayable.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { paymentLegs, splitShare, SplitsError } = require('../lib/svm-splits');
const { createSafeFetch } = require('../lib/safe-fetch');
const { preflight } = require('../lib/preflight');

const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SELLER = 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9';
const OTHER = 'HDp3B6rtQV5X9FmMgCLabGkkk4Lfzm1ncraeLFoQEV4a';
const THIRD = '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4';
const option = (amount, splits, extra = {}) => ({ scheme: 'exact', network: SOLANA, amount, asset: USDC, payTo: SELLER, maxTimeoutSeconds: 60, extra: { feePayer: THIRD, ...(splits ? { splits } : {}), ...extra } });

test('legs: payTo keeps the remainder, then one leg per split in order', () => {
  const legs = paymentLegs(option('10000', [{ payTo: OTHER, amount: '1000' }, { payTo: THIRD, amount: '500', memo: 'royalty' }]));
  assert.deepEqual(legs.map((l) => [l.owner, l.amount, l.primary]), [[SELLER, 8500n, true], [OTHER, 1000n, false], [THIRD, 500n, false]]);
  assert.equal(splitShare(legs), 0.15);
  assert.equal(paymentLegs(option('10000')).length, 1, 'no splits: one leg');
});

test('legs: the reference rules (at most 8, distinct valid addresses, whole positive amounts, a remainder for payTo)', () => {
  const bad = (splits, extra) => assert.throws(() => paymentLegs(option('10000', splits, extra)), SplitsError);
  bad([{ payTo: SELLER, amount: '1' }]); // duplicates payTo
  bad([{ payTo: OTHER, amount: '1' }, { payTo: OTHER, amount: '1' }]);
  bad([{ payTo: 'not-an-address', amount: '1' }]);
  bad([{ payTo: OTHER, amount: '0' }]);
  bad([{ payTo: OTHER, amount: '1.5' }]);
  bad([{ payTo: OTHER, amount: 100 }]);
  bad([{ payTo: OTHER, amount: '10000' }]); // nothing left for payTo
  bad([{ payTo: OTHER, amount: '1', memo: 'x'.repeat(567) }]);
  bad('nope');
  bad([], { ataCreationRequired: 'yes' });
  const nine = Array.from({ length: 9 }, () => ({ payTo: OTHER, amount: '1' }));
  assert.throws(() => paymentLegs(option('10000', nine)), /at most 8/);
});

const servers = [];
const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  servers.push(server);
});
test.after(() => servers.forEach((s) => s.close()));

async function seller(accepts) {
  const origin = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/openapi.json')) return res.end(JSON.stringify({ openapi: '3.1.0', paths: {} }));
    const challenge = { x402Version: 2, error: 'Payment required', resource: { url: `${origin}/paid`, description: 'data', mimeType: 'application/json' }, accepts };
    res.statusCode = 402;
    res.setHeader('payment-required', Buffer.from(JSON.stringify(challenge)).toString('base64'));
    res.end(JSON.stringify(challenge));
  });
  return `${origin}/paid`;
}

let rpcUrl;
test.before(async () => {
  rpcUrl = await listen(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { value: [{ pubkey: 'x' }] } }));
  });
});
const run = (url) => preflight(url, { safeFetch: createSafeFetch({ allowPrivate: true }), rpcUrl, bazaarIndex: { lookup: async () => ({ resource: true, origin: true }) } });

test('preflight: a small split is an info line, and the option lists the split recipients', async () => {
  const r = await run(await seller([option('10000', [{ payTo: OTHER, amount: '1000' }])]));
  assert.equal(r.options[0].payable, true);
  assert.deepEqual(r.options[0].splits, [{ pay_to: OTHER, amount: '1000' }]);
  const info = r.reasons.find((x) => x.code === 'payment_splits');
  assert.equal(info.level, 'info');
  assert.match(info.message, new RegExp(`goes to 2 recipients: ${SELLER} 90% \\(payTo, the remainder\\); ${OTHER} 10%`));
  assert.ok(!r.reasons.some((x) => x.code === 'payment_split_majority'));
});

test('preflight: most of the money past payTo is a caution; a broken split rule makes the option unpayable', async () => {
  let r = await run(await seller([option('10000', [{ payTo: OTHER, amount: '7000' }, { payTo: THIRD, amount: '1000' }])]));
  assert.equal(r.verdict, 'caution');
  assert.match(r.reasons.find((x) => x.code === 'payment_split_majority').message, /Most of it \(80%\) goes to addresses other than payTo/);
  r = await run(await seller([option('10000', [{ payTo: OTHER, amount: '10000' }])]));
  assert.equal(r.options[0].payable, false);
  assert.match(r.options[0].problems.join(' '), /break the x402 rules: the splits take the whole amount/);
  assert.notEqual(r.verdict, 'go');
});

test('preflight: at the same price, an option without splits is recommended (older clients cannot pay splits)', async () => {
  const plain = { ...option('10000'), payTo: THIRD, extra: { feePayer: OTHER } };
  const r = await run(await seller([option('10000', [{ payTo: OTHER, amount: '100' }]), plain]));
  assert.equal(r.recommended_option, 1);
});
