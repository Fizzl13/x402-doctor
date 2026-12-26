'use strict';
// Correctover fixed vectors (minimal public subset) run through lib/receipt.js.
// Provenance + scope: see ./fixtures/correctover-verdict-vectors.json ("source" block).
// Provided by Guigui Wang (Correctover); adaptation only - the vectors are the
// published three-state set, upstream runs them and reports outcomes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { canonicalJson, createSigner, verifyReceipt, inputHash } = require('../lib/receipt');
const V = require('./fixtures/correctover-verdict-vectors.json');

const SECRET = 'correctover-vector-secret-long-enough-0123456789';
const { route, input } = V.canonical_input;

test('CV1 canonical-bytes: canonical JSON is byte-stable across runs (digest recompute)', () => {
  const verdict = { verdict: 'go', reasons: [], vector: 'CV1' };
  const a = canonicalJson(verdict);
  const b = canonicalJson(JSON.parse(a));
  assert.equal(a, b, 'canonicalization must be idempotent byte-for-byte');
  assert.ok(!a.includes(' '), 'compact: no whitespace');
  // Pin the bytes per Fizzl13's review: writing our own output again cannot detect a
  // key-order change; an externally pinned sha256 can. Independently recomputed on
  // our side and matched his value (both key orders hash to the same bytes).
  const { createHash } = require('node:crypto');
  const sha = v => createHash('sha256').update(canonicalJson(v)).digest('hex');
  const pinned = '427e70581c0f885da2023f82a5c23aaad9b648a5062ac5ddde17524c8e80db49';
  assert.equal(sha({ verdict: 'go', reasons: [], vector: 'CV1' }), pinned);
  assert.equal(sha({ vector: 'CV1', reasons: [], verdict: 'go' }), pinned, 'key order must not change the bytes');
});

test('CV2 verdict-flip: signed receipt, flipped verdict breaks verification (blocked)', async () => {
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: SECRET });
  const signed = await signer.sign({ verdict: 'go', reasons: [] }, { route, input });
  const flipped = { ...signed, verdict: 'no_go' };
  const r = await verifyReceipt(flipped, { signers: signer.signers, route, input });
  assert.equal(r.valid, false, 'flipping the verdict must break the signature');
});

test('CV3 input-mismatch: valid signature, different input (blocked)', async () => {
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: SECRET });
  const signed = await signer.sign({ verdict: 'go', reasons: [] }, { route, input });
  const r = await verifyReceipt(signed, { signers: signer.signers, route, input: { ...input, max_usd: '1.00' } });
  assert.equal(r.valid, false, 'a valid signature is not authorization for another request');
  assert.equal(r.input_matches, false);
});

test('CV4 stranger-signer: mathematically valid signature from unknown signer (blocked)', async () => {
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: SECRET });
  const stranger = createSigner({ RECEIPT_SIGNER_SECRET: `${SECRET}-stranger` });
  const signed = await stranger.sign({ verdict: 'go', reasons: [] }, { route, input });
  const r = await verifyReceipt(signed, { signers: signer.signers, route, input });
  assert.equal(r.valid, false, 'signature validity != signer legitimacy');
  assert.match(String(r.reason || ''), /not by an x402 Doctor signer/);
});

// Fixed per Fizzl13's review (2026-12-26): the original version caught every
// failure path and ended in assert.ok(true) - a test that cannot fail is not a
// test. The verifier's actual behavior is observed directly:
//   verifyReceipt(bare) -> { valid: false, reason: "no receipt.signature in the body" }
// The three-state discipline maps onto the two-valued result as follows:
// "undecidable" provenance IS valid:false with that reason - which is different
// from a broken signature, and the reason string is what carries the difference.
test('CV5 unsigned-verdict: no receipt means undecidable provenance (three-state discipline)', async () => {
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: SECRET });
  const signed = await signer.sign({ verdict: 'go', reasons: [] }, { route, input });
  // strip the receipt: the verdict body alone carries no proof of who produced it
  const bare = { verdict: signed.verdict, reasons: signed.reasons };
  const r = await verifyReceipt(bare, { signers: signer.signers, route, input });
  assert.equal(r.valid, false, 'an unsigned verdict must never verify as valid');
  assert.match(String(r.reason || ''), /no receipt/, 'reason must name the missing receipt, not a broken signature');
});
