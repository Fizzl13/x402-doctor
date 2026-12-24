// Fizzl Pay sends a CCD payment back when the endpoint doesn't deliver (lib/buy/ccd-refund.js): the CCD moved before
// the endpoint answered (sponsor-first), so the answer must not say "Nothing was charged"; our facilitator sends it back.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ccdPaymentOf, createCcdRefund, withRefundNote, CONCORDIUM_MAINNET } = require('../lib/buy/ccd-refund');
const { routesFor, createBuyApp } = require('../buy-server');
const { createQuotes } = require('../lib/buy/pay-url');

const HOT = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
const OWNER = '45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J';
const HASH = 'ab'.repeat(32);
const header = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const ccdPayment = (over = {}) => ({ x402Version: 2, accepted: { scheme: 'exact', network: CONCORDIUM_MAINNET, asset: 'CCD', amount: '21000000', payTo: HOT, extra: { feePayer: OWNER } }, payload: { submittedTransaction: { hash: HASH, ticket: 't'.repeat(24), resource: 'https://buy.fizzl.eu/v1/pay?url=x' } }, ...over });
const reqWith = (p) => ({ headers: { 'payment-signature': header(p) } });
const SECRET = 'refund-secret-0123456789abcdef';
const env = { FIZZL_PAY_REFUND_SECRET: SECRET, CONCORDIUM_FACILITATOR_URL: 'https://ccd.test/' };

test('only a CCD sponsor-first payment counts; a Base payment or none is not refunded here', () => {
  assert.equal(ccdPaymentOf({ headers: {} }), null);
  assert.equal(ccdPaymentOf(reqWith({ accepted: { network: 'eip155:8453', asset: 'USDC' }, payload: { authorization: {} } })), null);
  assert.equal(ccdPaymentOf(reqWith(ccdPayment({ payload: { signedTransaction: {} } }))), null, 'a spec-signed payment is only submitted when settled: nothing moved');
  assert.equal(ccdPaymentOf(reqWith(ccdPayment())).submitted.hash, HASH);
});

test('refund: asks our facilitator with the secret, and says the CCD went back; refused or unreachable: refunded by hand', async () => {
  const calls = [];
  const ok = createCcdRefund(env, { fetch: async (url, init) => { calls.push({ url, init }); return Response.json({ refunded: true, refund_tx: 'cd'.repeat(32), explorer: 'https://ccdexplorer.io/mainnet/transaction/x', to: '34Uio9…' }); }, log: {} });
  const r = await ok.refund(reqWith(ccdPayment()), 'The endpoint did not deliver (HTTP 500). Nothing was charged.', 'https://buy.fizzl.eu/v1/pay?url=x');
  assert.equal(calls[0].url, 'https://ccd.test/refund/send');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${SECRET}`);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.paymentRequirements.payTo, HOT);
  assert.equal(sent.paymentPayload.payload.submittedTransaction.hash, HASH);
  assert.equal(r.refunded, true);
  assert.equal(r.refund_tx, 'cd'.repeat(32));
  assert.equal(await ok.refund({ headers: {} }, 'x'), null, 'not paid in CCD: nothing to send back');

  const refused = createCcdRefund(env, { fetch: async () => Response.json({ refunded: false, error: 'at most 10 refunds a day' }, { status: 429 }), log: {} });
  const r2 = await refused.refund(reqWith(ccdPayment()), 'x');
  assert.equal(r2.refunded, false);
  assert.match(r2.note, /refunds it by hand/);
  assert.match(r2.note, /at most 10 refunds a day/);
  const down = createCcdRefund(env, { fetch: async () => { throw new Error('ECONNREFUSED'); }, log: {} });
  const lost = await down.refund(reqWith(ccdPayment()), 'x');
  assert.equal(lost.refunded, false);
  assert.match(lost.note, /was started, but it is not confirmed\. If the CCD do not arrive/, 'the request may have got there');
  const off = createCcdRefund({}, { fetch: async () => assert.fail('no call without the secret'), log: {} });
  assert.equal(off.enabled, false);
  assert.match((await off.refund(reqWith(ccdPayment()), 'x')).note, new RegExp(`${HASH}.*by hand`));
});

test('refund: "refunded" is said only with a transaction and the account it went to', async () => {
  const say = async (j) => createCcdRefund(env, { fetch: async () => Response.json(j), log: {} }).refund(reqWith(ccdPayment()), 'x');
  const tx = 'cd'.repeat(32);
  // A facilitator from before 22 Dec 2026, asked again after a refund that failed: "already", and no account.
  for (const j of [{ refunded: true, already: true, refund_tx: null }, { refunded: true, already: true, refund_tx: tx }, { refunded: true, to: '34Ui' }]) {
    const r = await say(j);
    assert.equal(r.refunded, false, JSON.stringify(j));
    assert.match(r.note, new RegExp(`${HASH}.*not confirmed.*by hand`));
    assert.doesNotMatch(r.note, /undefined|null|were sent back/);
  }
  // Sent and not final yet, or its sending answer lost: the transaction is named, and nobody is told it was not sent.
  const pending = await createCcdRefund(env, { fetch: async () => Response.json({ refunded: false, pending: true, refund_tx: tx, error: 'x' }, { status: 502 }), log: {} }).refund(reqWith(ccdPayment()), 'x');
  assert.deepEqual([pending.refunded, pending.refund_tx], [false, tx]);
  assert.match(pending.note, new RegExp(`${HASH}.*was started \\(${tx}\\), but it is not confirmed`));
  assert.doesNotMatch(pending.note, /could not be sent/);
  const again = await say({ refunded: true, already: true, refund_tx: tx, to: '34Ui' });
  assert.deepEqual([again.refunded, again.already, again.refund_tx], [true, true, tx]);
  assert.equal('already' in await say({ refunded: true, refund_tx: tx, to: '34Ui' }), false);
});

test('the message: "Nothing was charged" is replaced by what happened to the CCD', () => {
  const m = withRefundNote('The endpoint did not deliver (HTTP 500). Nothing was charged.', { note: 'Your 21 CCD were sent back to 34Ui: cdcd.' });
  assert.equal(m, 'The endpoint did not deliver (HTTP 500). Your 21 CCD were sent back to 34Ui: cdcd.');
  assert.equal(withRefundNote('No price. Nothing was charged.', null), 'No price. Nothing was charged.');
  const note = 'Your 21 CCD were sent back.';
  assert.equal(withRefundNote('No list. Nothing was charged; try again in a few minutes.', { note }), `No list. Try again in a few minutes. ${note}`);
  assert.equal(withRefundNote('Too big. Nothing was charged, and the answer was thrown away.', { note }), `Too big. The answer was thrown away. ${note}`);
});

test('Fizzl Pay\'s CCD option is paid into FIZZL_PAY_CCD_PAY_TO (the refund account) when set', () => {
  const quotes = createQuotes();
  const base = { AGENT_PAYOUT_WALLET: '0x1111111111111111111111111111111111111111', CONCORDIUM_PAY_TO: OWNER, CONCORDIUM_FACILITATOR_URL: 'https://ccd.test', CONCORDIUM_CCD: 'on', CONCORDIUM_TOKEN: 'off', XRPL_XRP: 'off' };
  const payTo = (e) => routesFor(e, { quotes })['POST /v1/pay'].accepts.filter((a) => a.network === CONCORDIUM_MAINNET).map((a) => a.payTo);
  assert.deepEqual(payTo(base), [OWNER]);
  assert.deepEqual(payTo({ ...base, FIZZL_PAY_CCD_PAY_TO: HOT }), [HOT]);
  assert.deepEqual(payTo({ ...base, FIZZL_PAY_CCD_PAY_TO: 'not-an-account' }), [OWNER], 'a malformed one is ignored');
  assert.deepEqual(payTo({ ...base, CONCORDIUM_PAY_TO: '', FIZZL_PAY_CCD_PAY_TO: HOT }), [], 'off without Concordium set up');
});

test('Fizzl Pay\'s 402 says the CCD is sent back, not that nothing is charged (1 Dec 2026)', () => {
  const quotes = createQuotes();
  const base = { AGENT_PAYOUT_WALLET: '0x1111111111111111111111111111111111111111', CONCORDIUM_PAY_TO: OWNER, CONCORDIUM_FACILITATOR_URL: 'https://ccd.test', CONCORDIUM_CCD: 'on', CONCORDIUM_TOKEN: 'off', XRPL_XRP: 'off' };
  const text = (e) => routesFor(e, { quotes })['POST /v1/pay'].description;
  assert.match(text(base), /your wallet sends the CCD before the endpoint answers, so when it doesn't deliver the CCD is sent back by hand\./);
  assert.match(text({ ...base, FIZZL_PAY_REFUND_SECRET: 'x'.repeat(32) }), /the CCD is sent back at once\./);
  assert.match(text(base), /at least \$0\.05 \(we pay its network fee\)/);
  assert.doesNotMatch(text({ ...base, CONCORDIUM_PAY_TO: '' }), /CCD is sent back/, 'no Concordium line without Concordium');
  // CDP refuses a resource.description over 500 characters (x402-doctor#731, 11 Dec 2026): the longest variant fits.
  for (const e of [base, { ...base, FIZZL_PAY_REFUND_SECRET: 'x'.repeat(32) }, { ...base, CONCORDIUM_MIN_USD: '0.05' }]) {
    assert.ok([...text(e)].length <= 500, `${[...text(e)].length} characters`);
  }
});

test('a CCD payment sent for an endpoint the fresh check refuses: the answer carries the refund', async () => {
  const noLog = { middleware: () => (_q, _s, n) => n() };
  const asked = [];
  const app = createBuyApp({ env: { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: '0x1111111111111111111111111111111111111111' }, deps: { sanctions: null, trustIndex: null, lure: null, wallet: null, payWallet: { address: '0xBuy', payFetch: async () => assert.fail('nothing paid'), balance: async () => 5_000_000 }, usageLog: noLog, signer: null, quotes: createQuotes(), refusals: null, ccdRefund: { refund: async (req, why) => { asked.push(why); return { refunded: true, payment_tx: HASH, refund_tx: 'cd'.repeat(32), explorer: 'https://ccdexplorer.io/mainnet/transaction/cd', note: 'Your 21 CCD were sent back to 34Ui: cdcd.' }; } } } });
  const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  try {
    const res = await fetch(`http://127.0.0.1:${s.address().port}/v1/pay?url=not-a-url`, { method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': header(ccdPayment()) }, body: '{}' });
    const j = await res.json();
    assert.equal(res.status, 400);
    assert.equal(asked.length, 1);
    assert.equal(j.refund.refunded, true);
    assert.equal(j.refund.refund_tx, 'cd'.repeat(32));
    assert.doesNotMatch(j.error, /Nothing was charged/);
    assert.match(j.error, /sent back/);
  } finally { s.close(); }
});
