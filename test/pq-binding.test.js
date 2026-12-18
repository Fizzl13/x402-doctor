// PQ step 2b: the on-chain anchor line commits to the day's ML-DSA-65 cosignature (FZTI 4, FZDL 2), and every reader
// here still reads the older lines.
const test = require('node:test');
const assert = require('node:assert/strict');
const { pqBinding, createPqSigner } = require('../lib/pq-cosign');
const { parseAnchor, anchorJsonV4 } = require('../lib/trust-proof');
const { parseAnchorHex, anchorTextV2, anchorText } = require('../lib/delivery-proof');
const { createAnchorCosignatures } = require('../lib/anchor-pq');
const real = require('./fixtures/anchor-2026-12-18.json'); // the first PQ-cosigned FZTI anchor (mainnet, 18 Dec 2026)

const cbor = (text) => { const t = Buffer.from(text, 'utf8'); return Buffer.concat([Buffer.from([0x78, t.length]), t]).toString('hex'); };
const ROOT = real.root;
const PQ = '17fe5c542ea42c63503ab1ec5996e765aca261e6a8e3b9f6ccbf1752e2463959';

test('pqBinding: sha256(root bytes || signature bytes), fixed vector from the 18 Dec 2026 anchor', () => {
  assert.equal(pqBinding(ROOT, real.pq_cosignature.signatureBase64Url), PQ);
  assert.equal(pqBinding('xyz', real.pq_cosignature.signatureBase64Url), null);
  assert.equal(pqBinding(ROOT, 'not base64url!'), null);
  assert.equal(pqBinding(ROOT, undefined), null);
});

test('FZTI: version 4 with pq parses; version 3 still does; look-alikes do not', () => {
  const v4 = anchorJsonV4('2026-12-19', ROOT, 131000, PQ);
  assert.ok(Buffer.byteLength(v4) <= 253);
  assert.deepEqual(parseAnchor(cbor(v4)), { version: 4, day: '2026-12-19', root: ROOT, count: 131000, pq: PQ });
  assert.equal(parseAnchor(real.data).version, 3, 'the real 18 Dec line (version 3) still reads');
  const o = JSON.parse(v4);
  assert.equal(parseAnchor(cbor(JSON.stringify({ ...o, pq: 'zz' }))), null, 'pq must be 64 hex');
  const { pq, ...noPq } = o;
  assert.equal(parseAnchor(cbor(JSON.stringify(noPq))), null, 'FZTI 4 without pq');
  const { verify, ...rest } = o;
  assert.equal(parseAnchor(cbor(JSON.stringify({ ...rest, verify, extra: 1 }))), null, 'extra keys');
  assert.equal(parseAnchor(cbor(JSON.stringify({ FZTI: 4, index: o.index, day: o.day, records: o.records, pq: o.pq, root: o.root, verify: o.verify }))), null, 'keys out of order');
  assert.equal(parseAnchor(cbor(JSON.stringify({ ...o, FZTI: 5 }))), null, 'unknown version');
});

test('FZDL: version 2 with pq parses; version 1 still does; an FZTI line is not a delivery anchor', () => {
  const t1 = { day: '2026-12-18', count: 2, root: ROOT };
  assert.deepEqual(parseAnchorHex(cbor(anchorText(t1))), { version: 1, ...t1 });
  const v2 = anchorTextV2({ ...t1, pq: PQ });
  assert.ok(Buffer.byteLength(v2) <= 253);
  assert.deepEqual(parseAnchorHex(cbor(v2)), { version: 2, ...t1, pq: PQ });
  const o = JSON.parse(v2);
  assert.equal(parseAnchorHex(cbor(JSON.stringify({ ...o, pq: 'nope' }))), null);
  const { pq, ...noPq } = o;
  assert.equal(parseAnchorHex(cbor(JSON.stringify(noPq))), null);
  assert.equal(parseAnchorHex(cbor(JSON.stringify({ index: o.index, FZDL: 2, day: o.day, records: o.records, root: o.root, pq: o.pq, verify: o.verify }))), null, 'keys out of order');
  assert.equal(parseAnchorHex(cbor(anchorJsonV4('2026-12-18', ROOT, 2, PQ))), null);
});

function gh(files) {
  return async (url) => {
    const path = new URL(url).pathname.replace('/repos/Fizzl13/concordium-next/contents/', '');
    return path in files ? new Response(JSON.stringify(files[path]), { status: 200 }) : new Response('{}', { status: 404 });
  };
}

test('anchor-pq on_chain: the real version 3 line has no binding; a version 4 line binds only the right signature', async () => {
  let pq = createAnchorCosignatures({ token: 't', fetchImpl: gh({ 'anchors/2026-12-18.json': real }) });
  let r = await pq.get('trust', '2026-12-18');
  assert.equal(r.check.valid, true);
  assert.deepEqual({ version: r.on_chain.version, pq: r.on_chain.pq, binds: r.on_chain.binds }, { version: 3, pq: null, binds: null });

  const signer = createPqSigner({ PQ_SIGNER_SEED: '22'.repeat(32) }, { label: 'fizzl-anchor' });
  const env = { ...signer.cosign(ROOT, { signedAt: '2026-12-19T01:00:00.000Z' }), keyId: signer.keyId };
  const binding = pqBinding(ROOT, env.signatureBase64Url);
  const good = { day: '2026-12-19', root: ROOT, tx: 'aa', data: cbor(anchorJsonV4('2026-12-19', ROOT, 5, binding)), pq_cosignature: env };
  const bad = { ...good, data: cbor(anchorJsonV4('2026-12-19', ROOT, 5, PQ)) };
  const delivery = { day: '2026-12-19', root: ROOT, tx: 'bb', data: cbor(anchorTextV2({ day: '2026-12-19', count: 1, root: ROOT, pq: binding })), pq_cosignature: env };
  pq = createAnchorCosignatures({ token: 't', fetchImpl: gh({ 'anchors/2026-12-19.json': good, 'anchors/2026-12-20.json': { ...bad, day: '2026-12-20' }, 'anchors/deliveries/2026-12-19.json': delivery }) });
  r = await pq.get('trust', '2026-12-19');
  assert.deepEqual(r.on_chain, { version: 4, pq: binding, binds: true });
  r = await pq.get('trust', '2026-12-20');
  assert.equal(r.on_chain.binds, false, 'a line whose pq is for another signature does not bind');
  r = await pq.get('delivery', '2026-12-19');
  assert.deepEqual(r.on_chain, { version: 2, pq: binding, binds: true });
  assert.equal(r.data, undefined, 'still only the public fields');
});
