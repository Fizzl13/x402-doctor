'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { jevOf, deliveryRecord, keyOf, leafOf, buildDay, proofOf, verifyDelivery, anchorText, parseAnchorText, sha256Hex, JEV_QUESTION } = require('../lib/delivery-proof');

const AT = Date.parse('2026-12-12T09:30:00Z');
const rec = (n, extra = {}) => deliveryRecord({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', tx: `tx${n}`, fingerprint: `x402r:${String(n).repeat(64).slice(0, 64)}`, resource: `https://seller.example/api/${n}`, status: 200, body: `answer ${n}`, at: AT, ...extra });
const sha = (...parts) => { const h = crypto.createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };

test('a record keeps the hash of the answer, never the answer', () => {
  const r = rec(1);
  assert.equal(r.body_sha256, sha256Hex(Buffer.from('answer 1')));
  assert.equal(r.day, '2026-12-12');
  assert.equal(r.v, 1);
  assert.equal(r.jev, null);
  assert.ok(!JSON.stringify(r).includes('answer 1'));
});

test('a record without a payment id or a body hash is refused', () => {
  assert.throws(() => deliveryRecord({ network: 'n', resource: 'r', status: 200, body: 'x', at: AT }), /tx or fingerprint/);
  assert.throws(() => deliveryRecord({ network: 'n', tx: 't', resource: 'r', status: 200, at: AT }), /body hash/);
  assert.throws(() => deliveryRecord({ network: 'n', tx: 't', resource: 'r', status: 200, bodySha256: 'nothex', at: AT }), /body hash/);
});

test('the key is the receipt fingerprint, else network:tx', () => {
  assert.match(keyOf(rec(1)), /^x402r:/);
  assert.equal(keyOf(rec(2, { fingerprint: null })), 'ccd:9dd9ca4d19e9393877d2c44b70f89acb:tx2');
});

test("Jev's delivered answer maps to a verdict with its question version", () => {
  assert.deepEqual(jevOf({ delivered: { verdict: 'yes', p: 0.934, decidedBy: 'jev' } }), { verdict: 'delivered', p: 0.93, by: 'jev', q: JEV_QUESTION });
  assert.equal(jevOf({ delivered: { verdict: 'no', p: 0.1, decidedBy: 'jev+claude' } }).verdict, 'not_what_was_paid_for');
  assert.equal(jevOf({ delivered: { verdict: 'unsure', p: 0.5 } }).verdict, 'unclear');
  assert.equal(jevOf(null), null);
  assert.equal(jevOf({ injection: { flagged: false } }), null);
});

test('the tree is the Trust Index scheme: leaves 0x00, nodes 0x01, sorted keys, odd node moves up', () => {
  const rs = [rec(3), rec(1), rec(2)];
  const tree = buildDay('2026-12-12', rs);
  assert.equal(tree.count, 3);
  const sorted = rs.map((r) => [keyOf(r), r]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const [l0, l1, l2] = sorted.map(([k, r]) => sha(Buffer.from([0]), Buffer.from(JSON.stringify([k, r]), 'utf8')));
  const expected = sha(Buffer.from([1]), sha(Buffer.from([1]), l0, l1), l2).toString('hex');
  assert.equal(tree.root, expected);
  assert.equal(leafOf(sorted[0][0], sorted[0][1]).toString('hex'), l0.toString('hex'));
});

test('a later record for the same key replaces the earlier one; other days are left out', () => {
  const a = rec(1);
  const b = rec(1, { body: 'answer 1, second try' });
  const other = rec(9, { at: Date.parse('2026-12-11T23:59:59Z') });
  const tree = buildDay('2026-12-12', [a, b, other]);
  assert.equal(tree.count, 1);
  assert.equal(tree.records.get(keyOf(a)).body_sha256, sha256Hex('answer 1, second try'));
});

test('a proof checks with the buyer own copy of the answer, and fails with another answer or a changed record', () => {
  const rs = [1, 2, 3, 4, 5].map((n) => rec(n));
  const tree = buildDay('2026-12-12', rs);
  for (const r of rs) {
    const p = proofOf(tree, keyOf(r));
    assert.deepEqual(verifyDelivery(p, `answer ${r.tx.slice(2)}`), { ok: true, inTree: true, bodyMatches: true });
  }
  const p = proofOf(tree, keyOf(rs[2]));
  assert.deepEqual(verifyDelivery(p, 'something else'), { ok: false, inTree: true, bodyMatches: false });
  assert.equal(verifyDelivery(p).ok, true); // without a body: only that the record is in the tree
  const changed = { ...p, record: { ...p.record, status: 500 } };
  assert.equal(verifyDelivery(changed).inTree, false);
  const otherRoot = { ...p, root: 'f'.repeat(64) };
  assert.equal(verifyDelivery(otherRoot).ok, false);
  assert.equal(proofOf(tree, 'x402r:none'), null);
});

test("Jev's verdict is inside the leaf: changing it breaks the proof", () => {
  const r = rec(1, { jev: jevOf({ delivered: { verdict: 'yes', p: 0.9, decidedBy: 'jev' } }) });
  const tree = buildDay('2026-12-12', [r, rec(2)]);
  const p = proofOf(tree, keyOf(r));
  assert.equal(verifyDelivery(p, 'answer 1').ok, true);
  const flipped = { ...p, record: { ...p.record, jev: { ...p.record.jev, verdict: 'not_what_was_paid_for' } } };
  assert.equal(verifyDelivery(flipped, 'answer 1').ok, false);
});

test('one record: its leaf is the root, the path is empty', () => {
  const tree = buildDay('2026-12-12', [rec(7)]);
  const p = proofOf(tree, keyOf(rec(7)));
  assert.deepEqual(p.path, []);
  assert.equal(p.root, p.leaf);
  assert.equal(verifyDelivery(p, 'answer 7').ok, true);
});

test('an empty day has no root', () => {
  assert.deepEqual({ ...buildDay('2026-12-12', []), records: null, levels: null }, { day: '2026-12-12', count: 0, root: null, keys: [], records: null, levels: null });
});

test('the anchor line round-trips and refuses other lines', () => {
  const tree = buildDay('2026-12-12', [rec(1), rec(2)]);
  const text = anchorText(tree);
  assert.deepEqual(JSON.parse(text), { FZDL: 1, index: 'Fizzl deliveries', day: '2026-12-12', records: 2, root: tree.root, verify: 'fizzl.eu/concordium' });
  assert.deepEqual(parseAnchorText(text), { version: 1, day: '2026-12-12', root: tree.root, count: 2 });
  assert.equal(parseAnchorText(JSON.stringify({ FZTI: 3, day: '2026-12-12', records: 2, root: tree.root })), null);
  assert.equal(parseAnchorText('not json'), null);
});

test('the anchor bytes are one CBOR text string; only our exact line parses back', () => {
  const { anchorBytes, parseAnchorHex } = require('../lib/delivery-proof');
  const tree = buildDay('2026-12-12', [rec(1), rec(2)]);
  const b = anchorBytes(tree);
  assert.equal(b[0], 0x78);
  assert.equal(b[1], b.length - 2);
  assert.ok(b.length <= 256, 'RegisterData takes at most 256 bytes');
  assert.deepEqual(parseAnchorHex(b.toString('hex')), { version: 1, day: '2026-12-12', root: tree.root, count: 2 });
  const fzti = Buffer.from(JSON.stringify({ FZTI: 3, index: 'x402 Trust Index', day: '2026-12-12', records: 2, root: tree.root, verify: 'fizzl.eu/concordium' }));
  assert.equal(parseAnchorHex(Buffer.concat([Buffer.from([0x78, fzti.length]), fzti]).toString('hex')), null);
  const reordered = Buffer.from(JSON.stringify({ index: 'Fizzl deliveries', FZDL: 1, day: '2026-12-12', records: 2, root: tree.root, verify: 'fizzl.eu/concordium' }));
  assert.equal(parseAnchorHex(Buffer.concat([Buffer.from([0x78, reordered.length]), reordered]).toString('hex')), null);
});

test('the chain anchors: FZDL lines of the anchor account, FZTI lines and failed or foreign ones skipped, first per day counts', async () => {
  const { anchorBytes, chainDeliveryAnchors } = require('../lib/delivery-proof');
  const t1 = buildDay('2026-12-12', [rec(1)]);
  const t2 = buildDay('2026-12-12', [rec(2)]);
  const fzti = Buffer.from(JSON.stringify({ FZTI: 3, index: 'x402 Trust Index', day: '2026-12-12', records: 9, root: t1.root, verify: 'fizzl.eu/concordium' }));
  const tx = (hash, data, extra = {}) => ({ transactionHash: hash, blockTime: 1797000000, origin: { type: 'self' }, details: { type: 'registerData', outcome: 'success', registeredData: data }, ...extra });
  const body = { transactions: [
    tx('later', anchorBytes(t2).toString('hex')), // newest first: the second registration of the same day
    tx('fzti', Buffer.concat([Buffer.from([0x78, fzti.length]), fzti]).toString('hex')),
    tx('failed', anchorBytes(t2).toString('hex'), { details: { type: 'registerData', outcome: 'reject', registeredData: anchorBytes(t2).toString('hex') } }),
    tx('first', anchorBytes(t1).toString('hex')),
  ] };
  const byDay = await chainDeliveryAnchors({ fetchImpl: async () => ({ ok: true, json: async () => body }) });
  assert.equal(byDay.size, 1);
  assert.equal(byDay.get('2026-12-12').tx, 'first');
  assert.equal(byDay.get('2026-12-12').root, t1.root);
});
