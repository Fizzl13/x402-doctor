// PQ step 2c: Doctor serves the ML-DSA-65 cosignature from concordium-next's anchor files (lib/anchor-pq.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAnchorCosignatures } = require('../lib/anchor-pq');
const { createPqSigner } = require('../lib/pq-cosign');
const { createApp } = require('../server');

const SEED = '11'.repeat(32);
const ROOT = 'bbf106e31066b067ba1e96176acce0913e121b13ea798c2398ea8c31d5a6f9b0';
const signer = createPqSigner({ PQ_SIGNER_SEED: SEED }, { label: 'fizzl-anchor' });
// As concordium-next tools/trust-anchor/pq.mjs cosignRoot writes it: the envelope plus keyId.
const cosignature = (root) => ({ ...signer.cosign(root, { signedAt: '2026-12-18T06:00:00.000Z' }), keyId: signer.keyId });

function fakeGitHub(files) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    const path = new URL(url).pathname.replace('/repos/Fizzl13/concordium-next/contents/', '');
    if (!(path in files)) return new Response('{"message":"Not Found"}', { status: 404 });
    if (files[path] === 500) return new Response('oops', { status: 500 });
    return new Response(JSON.stringify(files[path]), { status: 200 });
  };
  return { fetchImpl, calls };
}

test('anchor pq: off without a token', async () => {
  const pq = createAnchorCosignatures({ token: '' });
  assert.equal(pq.enabled, false);
  assert.equal(await pq.get('trust', '2026-12-18'), null);
});

test('anchor pq: a day with a cosignature verifies against the root in the same file', async () => {
  const gh = fakeGitHub({ 'anchors/2026-12-18.json': { version: 3, day: '2026-12-18', root: ROOT, tx: 'abc', data: 'xx', pq_cosignature: cosignature(ROOT) } });
  const pq = createAnchorCosignatures({ token: 't', fetchImpl: gh.fetchImpl });
  const r = await pq.get('trust', '2026-12-18');
  assert.equal(r.root, ROOT);
  assert.equal(r.tx, 'abc');
  assert.deepEqual(r.check, { valid: true, algorithm: 'ML-DSA-65', key_id: signer.keyId });
  assert.equal(r.pq_cosignature.keyId, signer.keyId);
  assert.equal(r.data, undefined, 'only the public fields it needs');
  assert.match(gh.calls[0].url, /contents\/anchors\/2026-12-18\.json\?ref=main$/);
  assert.equal(gh.calls[0].opts.headers.authorization, 'Bearer t');
  await pq.get('trust', '2026-12-18');
  assert.equal(gh.calls.length, 1, 'a found cosignature is cached');
});

test('anchor pq: deliveries path, missing day, unsigned day, failures', async () => {
  const gh = fakeGitHub({
    'anchors/deliveries/2026-12-17.json': { day: '2026-12-17', root: ROOT, tx: 'def', pq_cosignature: cosignature(ROOT) },
    'anchors/2026-12-16.json': { day: '2026-12-16', root: ROOT, tx: 'old' },
    'anchors/deliveries/2026-12-15.json': { day: '2026-12-15', count: 0, root: null },
    'anchors/2026-12-14.json': 500,
  });
  const pq = createAnchorCosignatures({ token: 't', fetchImpl: gh.fetchImpl, now: () => Date.parse('2026-12-19T03:00:00Z') });
  assert.equal((await pq.get('delivery', '2026-12-17')).check.valid, true);
  const missing = await pq.get('trust', '2026-12-19');
  assert.equal(missing.pq_cosignature, null);
  assert.equal(missing.reason, 'no anchor file for this day yet');
  const unsigned = await pq.get('trust', '2026-12-16');
  assert.equal(unsigned.pq_cosignature, null);
  assert.equal(unsigned.root, ROOT);
  assert.match(unsigned.reason, /without a post-quantum cosignature/);
  assert.match((await pq.get('delivery', '2026-12-15')).reason, /no root/);
  assert.equal(await pq.get('trust', '2026-12-14'), null);
  await assert.rejects(pq.get('other', '2026-12-17'), { status: 400 });
  await assert.rejects(pq.get('trust', '../secrets'), { status: 400 });
  const down = createAnchorCosignatures({ token: 't', fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(await down.get('trust', '2026-12-17'), null);
});

test('anchor pq: a cosignature over another root, a pinned key and a broken signature fail', async () => {
  const other = 'aa'.repeat(32);
  const broken = cosignature(ROOT);
  broken.signatureBase64Url = (broken.signatureBase64Url[0] === 'A' ? 'B' : 'A') + broken.signatureBase64Url.slice(1);
  const gh = fakeGitHub({
    'anchors/2026-12-18.json': { day: '2026-12-18', root: ROOT, pq_cosignature: cosignature(other) },
    'anchors/2026-12-19.json': { day: '2026-12-19', root: ROOT, pq_cosignature: cosignature(ROOT) },
    'anchors/2026-12-20.json': { day: '2026-12-20', root: ROOT, pq_cosignature: broken },
  });
  const pq = createAnchorCosignatures({ token: 't', fetchImpl: gh.fetchImpl, trustedKeyIds: [signer.keyId] });
  assert.equal((await pq.get('trust', '2026-12-18')).check.code, 'PQ_DIGEST_BINDING_MISMATCH');
  assert.equal((await pq.get('trust', '2026-12-19')).check.valid, true);
  assert.equal((await pq.get('trust', '2026-12-20')).check.code, 'PQ_COSIGNATURE_INVALID');
  const pinned = createAnchorCosignatures({ token: 't', fetchImpl: gh.fetchImpl, trustedKeyIds: ['00'.repeat(32)] });
  assert.equal((await pinned.get('trust', '2026-12-19')).check.code, 'UNTRUSTED_PQ_SIGNER');
});

test('anchor pq: "yet" only while an anchor can still come', async () => {
  let t;
  const why = async (kind, day, at) => {
    t = Date.parse(at);
    return (await createAnchorCosignatures({ token: 't', fetchImpl: fakeGitHub({}).fetchImpl, now: () => t }).get(kind, day)).reason;
  };
  const YET = 'no anchor file for this day yet';
  const NONE = 'this day has no anchor';
  assert.equal(await why('trust', '2026-12-18', '2026-12-18T00:00:00Z'), YET);
  assert.equal(await why('delivery', '2026-12-18', '2026-12-19T23:59:59Z'), YET, 'deliveries come the day after');
  assert.equal(await why('trust', '2026-12-18', '2026-12-20T00:00:00Z'), NONE);
  assert.equal(await why('delivery', '2026-12-18', '2026-12-20T00:00:00Z'), NONE);
  assert.match(await why('trust', '2026-12-21', '2026-12-20T23:59:59Z'), /still to come/);
  assert.match(await why('trust', '2026-11-10', '2026-12-20T00:00:00Z'), /the first one is of 2026-11-11/);
  assert.match(await why('delivery', '2026-12-15', '2026-12-20T00:00:00Z'), /the first one is of 2026-12-16/);
  for (const day of ['2026-13-45', '2026-11-31', '2027-02-29']) await assert.rejects(why('trust', day, '2026-12-20T00:00:00Z'), { status: 400 }, day);
  assert.match(await why('trust', '2028-02-29', '2026-12-20T00:00:00Z'), /still to come/);
});

test('anchor pq: misses are cached for 10 minutes, then asked again', async () => {
  let t = 0;
  const gh = fakeGitHub({});
  const pq = createAnchorCosignatures({ token: 't', fetchImpl: gh.fetchImpl, now: () => t });
  await pq.get('trust', '2026-12-18');
  t = 9 * 60 * 1000;
  await pq.get('trust', '2026-12-18');
  assert.equal(gh.calls.length, 1);
  t = 11 * 60 * 1000;
  await pq.get('trust', '2026-12-18');
  assert.equal(gh.calls.length, 2);
});

async function listen(app) {
  return new Promise((r) => { const srv = app.listen(0, '127.0.0.1', () => r(srv)); });
}

test('anchor pq route: 503 off, 200 signed, 404 unsigned, 400 bad input, 502 unreadable', async () => {
  const off = await listen(createApp({ env: {}, status: { snapshot: async () => ({}) } }));
  try {
    const r = await fetch(`http://127.0.0.1:${off.address().port}/api/v1/anchor-pq?day=2026-12-18`);
    assert.equal(r.status, 503);
  } finally { off.close(); }
  const gh = fakeGitHub({
    'anchors/2026-12-18.json': { day: '2026-12-18', root: ROOT, tx: 'abc', pq_cosignature: cosignature(ROOT) },
    'anchors/2026-12-14.json': 500,
  });
  const anchorPq = createAnchorCosignatures({ token: 't', fetchImpl: gh.fetchImpl });
  const s = await listen(createApp({ env: {}, status: { snapshot: async () => ({}) }, anchorPq }));
  try {
    const base = `http://127.0.0.1:${s.address().port}/api/v1/anchor-pq`;
    const ok = await fetch(`${base}?kind=trust&day=2026-12-18`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('access-control-allow-origin'), '*');
    const body = await ok.json();
    assert.equal(body.check.valid, true);
    assert.equal(body.root, ROOT);
    assert.match(body.how, /ML-DSA-65/);
    assert.equal((await fetch(`${base}?day=2026-12-17`)).status, 404);
    assert.equal((await fetch(`${base}?kind=x&day=2026-12-18`)).status, 400);
    assert.equal((await fetch(`${base}?day=yesterday`)).status, 400);
    assert.equal((await fetch(`${base}?day=2026-12-14`)).status, 502);
  } finally { s.close(); }
});

test('trust proof carries anchor_pq when the day has a matching cosignature', async () => {
  const gh = fakeGitHub({
    'anchors/2026-12-18.json': { day: '2026-12-18', root: ROOT, pq_cosignature: cosignature(ROOT) },
    'anchors/2026-12-17.json': { day: '2026-12-17', root: 'cc'.repeat(32), pq_cosignature: cosignature('cc'.repeat(32)) },
  });
  const anchorPq = createAnchorCosignatures({ token: 't', fetchImpl: gh.fetchImpl });
  const answers = {
    'https://a.example/x': { found: true, day: '2026-12-18', root: ROOT },
    'https://b.example/y': { found: true, day: '2026-12-17', root: ROOT },
  };
  const trustProof = { proof: async (url) => answers[url] };
  const s = await listen(createApp({ env: {}, status: { snapshot: async () => ({}) }, trustProof, anchorPq }));
  try {
    const base = `http://127.0.0.1:${s.address().port}/api/trust/proof?url=`;
    const a = await (await fetch(base + encodeURIComponent('https://a.example/x'))).json();
    assert.equal(a.anchor_pq.check.valid, true);
    assert.equal(a.anchor_pq.pq_cosignature.classicalPayloadDigest, ROOT);
    const b = await (await fetch(base + encodeURIComponent('https://b.example/y'))).json();
    assert.equal(b.anchor_pq, undefined, 'another root that day: no cosignature attached');
  } finally { s.close(); }
});
