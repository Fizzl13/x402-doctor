// Fizzl Pay's public numbers (lib/buy/pay-stats.js): per day from the usage log, own payers apart, refunds counted.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPayStats } = require('../lib/buy/pay-stats');
const { createBuyApp } = require('../buy-server');

const ev = (o) => JSON.stringify({ service: 'buy', route: 'pay', ...o });
const files = {
  'events/buy/2026-11-29.jsonl': [
    ev({ status: 200, paid: true, usd: 0.05, network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', payer: '4qqrSf3Ca8SnbsxGDQSVritpBULxGPPRzB6bVFB3KNzLkeoVoq', result: { delivered: true, seller_usd: 0.01, fee_usd: 0.002 } }),
    ev({ status: 400, paid: false, result: { error: 'url: not a valid URL' } }),
    JSON.stringify({ service: 'buy', route: 'buy', status: 200, paid: true, usd: 0.02 }),
  ].join('\n'),
  'events/buy/2026-11-30/16.jsonl': [
    ev({ status: 200, paid: true, usd: 0.0525, network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', payer: '34Uio9iqyCsCVXeHwwQxnfx8cnZBwtL4qynm5mH7cypUn8xz86', result: { delivered: true, seller_usd: 0.01, fee_usd: 0.002 } }),
    ev({ status: 200, paid: true, usd: 0.012, network: 'xrpl:0', payer: 'r4w68TArDZjivtcFMNL7PvKf7uPg14Vev8', result: { delivered: true, seller_usd: 0.01, fee_usd: 0.002 } }),
    ev({ status: 502, paid: false, result: { error: 'did not deliver', ccd_refund: { refunded: true, payment_tx: 'ab', refund_tx: 'cd' } } }),
  ].join('\n'),
};
const fakeGitHub = async (url) => {
  const path = decodeURIComponent(new URL(url).pathname.replace('/repos/Fizzl13/usage-log/contents/', ''));
  if (path === 'events/buy/2026-11-30') return Response.json([{ name: '16.jsonl' }]);
  if (files[path] !== undefined) return new Response(files[path]);
  return new Response('nf', { status: 404 });
};

test('per day and in total: paid calls, outside calls, dollars per network, sellers, fees, margin, refunds', async () => {
  const s = createPayStats({ env: { USAGE_LOG_TOKEN: 't' }, fetch: fakeGitHub, now: () => Date.parse('2026-11-30T18:00:00Z'), days: 3 });
  const out = await s.get();
  assert.deepEqual(out.period, { from: '2026-11-28', to: '2026-11-30', days: 3 });
  assert.equal(out.days.length, 2);
  assert.equal(out.total.paid_calls, 3);
  assert.equal(out.total.outside_calls, 2, 'the Fizzl test payer 4qqr… is own');
  assert.equal(out.total.received_usd, 0.1145);
  assert.equal(out.total.sellers_usd, 0.03);
  assert.equal(out.total.fees_usd, 0.006);
  assert.equal(out.total.margin_usd, 0.0845);
  assert.equal(out.total.ccd_refunds, 1);
  assert.deepEqual(out.total.by_network, { 'ccd:9dd9ca4d19e9393877d2c44b70f89acb': 0.1025, 'xrpl:0': 0.012 });
});

test("Fizzl's own buying agents are not outside use", () => {
  const { isOwn } = createPayStats({ env: { USAGE_LOG_TOKEN: 't' } });
  assert.equal(isOwn('3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G'), true, 'the Concordium procurement agent');
  assert.equal(isOwn('FPhKw8XE4qk6RcCYfydqGGyb1Qj7xdD13xRxFZ5ZAn7W'), true, 'the Metaplex agent');
  assert.equal(isOwn('34Uio9iqyCsCVXeHwwQxnfx8cnZBwtL4qynm5mH7cypUn8xz86'), false);
});

test('GET /v1/pay-stats: open to any page; 503 without the usage log', async () => {
  const noLog = { middleware: () => (_q, _s, n) => n() };
  const base = { sanctions: null, trustIndex: null, lure: null, wallet: null, usageLog: noLog, signer: null };
  const on = createBuyApp({ env: { AGENT_PAYOUT_WALLET: '0x1111111111111111111111111111111111111111' }, deps: { ...base, payStats: { enabled: true, get: async () => ({ total: { paid_calls: 1 } }) } } });
  const off = createBuyApp({ env: { AGENT_PAYOUT_WALLET: '0x1111111111111111111111111111111111111111' }, deps: { ...base, payStats: { enabled: false } } });
  for (const [app, status] of [[on, 200], [off, 503]]) {
    const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    try {
      const res = await fetch(`http://127.0.0.1:${s.address().port}/v1/pay-stats`);
      assert.equal(res.status, status);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
    } finally { s.close(); }
  }
});
