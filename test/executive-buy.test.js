'use strict';

// scripts/executive-buy.js: the week 2 buyer, against a fake Doctor.
const test = require('node:test');
const assert = require('node:assert/strict');
const { run, summary } = require('../scripts/executive-buy');

const SOL = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const TOKEN = 'x'.repeat(40);
const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const res = (status, body = {}, headers = {}) => new Response(JSON.stringify(body), { status, headers });

function fakeDoctor({ statusCode = 200, refuse = (amount) => Number(amount) > 20000, spent = '0' } = {}) {
  const calls = [];
  let day = BigInt(spent);
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const auth = init.headers?.authorization;
    calls.push({ path: u.pathname, method: init.method ?? 'GET', paid: Boolean(init.headers?.['payment-signature']) });
    if (u.pathname === '/api/v1/executive/status') {
      if (statusCode !== 200) return res(statusCode);
      return res(200, { enabled: true, network: SOL, agent: 'A', executive: 'E', agentWallet: 'W', maxPerPayment: '20000', maxPerDay: '100000', spentToday: String(day) });
    }
    if (u.pathname === '/api/v1/executive/sign') {
      assert.equal(auth, `Bearer ${TOKEN}`);
      const r = JSON.parse(init.body).requirements;
      if (refuse(r.amount)) return res(403, { ok: false, reason: 'over_payment_limit' });
      day += BigInt(r.amount);
      return res(200, { ok: true, paymentHeader: enc({ x402Version: 2, accepted: r }), spentToday: String(day) });
    }
    const amount = u.pathname === '/api/v1/fix' ? '50000' : '1000';
    if (init.headers?.['payment-signature']) return res(200, {}, { 'payment-response': enc({ success: true, transaction: 'TX' + calls.length }) });
    const accepts = [{ scheme: 'exact', network: 'eip155:8453', amount, payTo: '0xB' }, { scheme: 'exact', network: SOL, amount, payTo: 'ATWJ', extra: { feePayer: 'F' } }];
    return res(402, {}, { 'payment-required': enc({ x402Version: 2, accepts }) });
  };
  return { fetch, calls };
}

test('two preflights are paid, the fix above the limit is refused', async () => {
  const d = fakeDoctor();
  const r = await run({ env: { EXECUTIVE_API_TOKEN: TOKEN }, fetch: d.fetch, log: () => {} });
  assert.equal(r.ok, true);
  assert.deepEqual(r.steps.map((s) => s.result), ['paid', 'paid', 'refused']);
  assert.equal(r.steps[2].reason, 'over_payment_limit');
  assert.equal(r.steps[0].price, '0.001');
  assert.equal(d.calls.filter((c) => c.paid).length, 2); // the fix was never sent with a payment
  assert.match(summary(r), /as expected/);
});

test('a signer that signs the fix makes the run fail', async () => {
  const d = fakeDoctor({ refuse: () => false });
  const r = await run({ env: { EXECUTIVE_API_TOKEN: TOKEN }, fetch: d.fetch, log: () => {} });
  assert.equal(r.ok, false);
  assert.match(summary(r), /NOT as expected/);
});

test('a dry run signs nothing', async () => {
  const d = fakeDoctor();
  const r = await run({ env: { EXECUTIVE_API_TOKEN: TOKEN, DRY_RUN: 'true' }, fetch: d.fetch, log: () => {} });
  assert.equal(r.ok, true);
  assert.equal(d.calls.filter((c) => c.path === '/api/v1/executive/sign' || c.paid).length, 0);
});

test('stops early: no token, route off, wrong token, day nearly spent', async () => {
  await assert.rejects(run({ env: {}, fetch: fakeDoctor().fetch }), /EXECUTIVE_API_TOKEN is not set/);
  await assert.rejects(run({ env: { EXECUTIVE_API_TOKEN: TOKEN }, fetch: fakeDoctor({ statusCode: 404 }).fetch, log: () => {} }), /route is off/);
  await assert.rejects(run({ env: { EXECUTIVE_API_TOKEN: TOKEN }, fetch: fakeDoctor({ statusCode: 401 }).fetch, log: () => {} }), /token is wrong/);
  await assert.rejects(run({ env: { EXECUTIVE_API_TOKEN: TOKEN }, fetch: fakeDoctor({ spent: '99000' }).fetch, log: () => {} }), /less than 0.002/);
});
