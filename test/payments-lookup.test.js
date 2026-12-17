const test = require('node:test');
const assert = require('node:assert/strict');
const { createOnchainPayments } = require('../lib/onchain-payments');

// GET /api/trust/payments?network=base&pay_to=…: Base's list shows the 100 paid most; one address is looked up in all.
test('pay_to on Base finds an address past the first 100, with its rank', async () => {
  const addr = (i) => `0x${i.toString(16).padStart(40, '0')}`;
  const pay_tos = {};
  for (let i = 1; i <= 105; i++) pay_tos[addr(i)] = { since: '2026-12-04', d: { '2026-12-04': [1, (200 - i) * 10000, [`p${i}`]] } };
  const data = { version: 1, updated: '2026-12-05T05:00:00.000Z', last_block: 1, days: { '2026-12-04': { covered: 43200 } }, pay_tos };
  const payments = createOnchainPayments({ url: 'https://x/payments.json', solanaUrl: '', xrplUrl: '', xrplPayTosUrl: '', stellarUrl: '', stellarPayTosUrl: '', algorandUrl: '', algorandPayTosUrl: '', xlayerUrl: '', xlayerPayTosUrl: '', monadUrl: '', monadPayTosUrl: '', evmUrls: {}, fetchImpl: async () => ({ ok: true, json: async () => data }) });
  const { createApp } = require('../server');
  const trustIndex = { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null };
  const app = createApp({ allowPrivate: true, env: {}, trustIndex, onchainPayments: payments });
  const srv = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  const base = `http://127.0.0.1:${srv.address().port}/api/trust/payments?network=base`;
  try {
    const list = await (await fetch(base)).json();
    assert.equal(list.sellers.length, 100, 'the list itself stays at 100');
    assert.equal(list.paid, 105);
    const last = await fetch(`${base}&pay_to=${addr(105)}`);
    assert.equal(last.headers.get('access-control-allow-origin'), '*');
    const one = await last.json();
    assert.deepEqual([one.found, one.rank, one.seller.pay_to, one.paid], [true, 105, addr(105), 105]);
    assert.equal(one.sellers, undefined, 'only the one line, not the list');
  } finally { srv.close(); }
});
