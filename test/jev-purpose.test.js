'use strict';
// The purpose check (lib/jev-purpose.js): does a purchase fit what the agent may spend on?
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPurposeCheck, purposeReason, cleanPurpose, MAX_PURPOSE } = require('../lib/jev-purpose');

const quiet = { warn() {} };
const jev = (within, status = 200) => {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization }); return { ok: status === 200, status, json: async () => ({ answers: { within: { noul: within } } }) }; };
  return { fetch, calls };
};

test('cleanPurpose: trims, empty is none, wrong type or too long is refused', () => {
  assert.equal(cleanPurpose('  market data  '), 'market data');
  assert.equal(cleanPurpose(''), null);
  assert.equal(cleanPurpose(undefined), null);
  assert.throws(() => cleanPurpose(5), /short text/);
  assert.throws(() => cleanPurpose('x'.repeat(MAX_PURPOSE + 1)), /at most/);
});

test('purposeReason: thresholds as in the wallet (0.3 outside, 0.7 inside), always a caution, never no_go', () => {
  assert.equal(purposeReason('p', { within: 0.7 }), null);
  assert.equal(purposeReason('p', { within: 0.95 }), null);
  assert.equal(purposeReason('p', { within: 0.3 }).code, 'outside_purpose');
  assert.match(purposeReason('p', { within: 0.1 }).message, /90% sure/);
  assert.equal(purposeReason('p', { within: 0.5 }).code, 'purpose_unsure');
  assert.equal(purposeReason('p', { within: 0.5 }).level, 'caution');
  assert.equal(purposeReason(null, { within: 0.1 }), null);
  assert.equal(purposeReason('p', null), null);
});

test('check: asks Jev one noul question with the purpose and the purchase, caches it, and skips on failure', async () => {
  const j = jev(0.123);
  const c = createPurposeCheck({ apiKey: 'k', fetch: j.fetch, log: quiet });
  const purchase = { host: 'api.example.com', url: 'https://api.example.com/x', description: 'BTC candles' };
  assert.deepEqual(await c.check('crypto market data', purchase), { within: 0.12 });
  assert.deepEqual(await c.check('crypto market data', purchase), { within: 0.12 });
  assert.equal(j.calls.length, 1, 'cached');
  const sent = j.calls[0].body;
  assert.deepEqual(sent.state, { purpose: 'crypto market data', purchase: { what: 'BTC candles', seller: 'api.example.com', url: 'https://api.example.com/x' } });
  assert.equal(sent.questions.within.type, 'noul');
  assert.equal(j.calls[0].auth, 'Bearer k');

  assert.equal(await createPurposeCheck({ apiKey: 'k', fetch: jev(0.5, 402).fetch, log: quiet }).check('p', purchase), null);
  assert.equal(await createPurposeCheck({ apiKey: 'k', fetch: async () => { throw new Error('down'); }, log: quiet }).check('p', purchase), null);
  assert.equal(await createPurposeCheck({ apiKey: 'k', fetch: jev('nope').fetch, log: quiet }).check('p', purchase), null);
  const off = createPurposeCheck({ apiKey: '', fetch: j.fetch, log: quiet });
  assert.equal(off.enabled, false);
  assert.equal(await off.check('p', purchase), null);
  assert.equal(await c.check('p', {}), null, 'nothing to judge');
});
