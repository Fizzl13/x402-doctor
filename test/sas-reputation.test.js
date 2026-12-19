'use strict';

// lib/sas-reputation.js: Fizzl's x402-purchase attestations, read from the chain and counted per seller.
const test = require('node:test');
const assert = require('node:assert/strict');
const { getAddressEncoder } = require('@solana/kit');
const { decodeAttestation, aggregate, createReputation, FIELDS } = require('../lib/sas-reputation');

const enc = getAddressEncoder();
const A = (s) => Buffer.from(enc.encode(s));
const CRED = '3WWnxsdxNMX6Y8F5wDF8xUT6uVPYDcipjfa6LNT4BVqv';
const SCHEMA = 'ANiWEHSCEHYXahUJQ4cn3RJR6nV3C2yArwMPE1r9AEfQ';
const SELLER = 'HZ2GPwd3jizEqwSVuDoizZNtJpYVwCLHVyo4PLbCHA5U';
const MINT = 'GG3iTfvbsSeVjTxYPN8mFdmrDe8HEaQtNM1vB51HUFhc';
const SIGNER = '9qusQPPPxSg49RPoRoVRQzbaTm6Df3B9xmgt6gvMDSCL';

function data(v) {
  const parts = [];
  for (const [name, type] of FIELDS) {
    const x = v[name];
    if (type === 'string') { const b = Buffer.from(x, 'utf8'); const l = Buffer.alloc(4); l.writeUInt32LE(b.length); parts.push(l, b); }
    else if (type === 'u64') { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(x)); parts.push(b); }
    else if (type === 'i64') { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(x)); parts.push(b); }
    else if (type === 'u16') { const b = Buffer.alloc(2); b.writeUInt16LE(x); parts.push(b); }
    else if (type === 'bool') parts.push(Buffer.from([x ? 1 : 0]));
  }
  return Buffer.concat(parts);
}
function account(v, { disc = 2, credential = CRED, schema = SCHEMA } = {}) {
  const d = data(v);
  const len = Buffer.alloc(4); len.writeUInt32LE(d.length);
  const exp = Buffer.alloc(8);
  return Buffer.concat([Buffer.from([disc]), A(SIGNER), A(credential), A(schema), len, d, A(SIGNER), exp, A(SIGNER)]).toString('base64');
}
const purchase = (o = {}) => ({ payment_tx: 'RSTkeZ7Y', network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', agent_wallet: SIGNER, seller: SELLER, mint: MINT, amount: '20000', resource: 'https://x402-doctor.fizzl.eu/devnet-test', delivered: true, http_status: 200, response_sha256: 'ab', checked_at: 1797145917, ...o });

test('decodes an attestation like the devnet one of 13 Dec 2026', () => {
  const a = decodeAttestation('BwAcra9CokMQ2VKYMCDUCg1ExR9E9d3JojgxRdwWPk89', account(purchase()));
  assert.equal(a.credential, CRED);
  assert.equal(a.schema, SCHEMA);
  assert.equal(a.seller, SELLER);
  assert.equal(a.amount, '20000');
  assert.equal(a.delivered, true);
  assert.equal(a.http_status, 200);
  assert.equal(a.checked_at, 1797145917);
});

test('anything that is not a well-formed attestation is skipped', () => {
  assert.equal(decodeAttestation('x', account(purchase(), { disc: 1 })), null);
  assert.equal(decodeAttestation('x', Buffer.from([2, 0, 0]).toString('base64')), null);
  const b = Buffer.from(account(purchase()), 'base64');
  b.writeUInt32LE(9999, 97); // a data length past the end
  assert.equal(decodeAttestation('x', b.toString('base64')), null);
});

test('per seller: purchases, delivered, rate, total paid, newest first', () => {
  const list = aggregate([
    { ...purchase({ payment_tx: 'p1', checked_at: 10 }), address: 'a1' },
    { ...purchase({ payment_tx: 'p2', checked_at: 30, delivered: false, http_status: 500 }), address: 'a2' },
    { ...purchase({ payment_tx: 'p3', checked_at: 20, seller: 'Other1111111111111111111111111111' }), address: 'a3' },
  ]);
  assert.equal(list[0].seller, SELLER);
  assert.equal(list[0].purchases, 2);
  assert.equal(list[0].delivered, 1);
  assert.equal(list[0].delivery_rate, 0.5);
  assert.equal(list[0].paid[MINT], '40000');
  assert.deepEqual(list[0].latest.map((p) => p.payment_tx), ['p2', 'p1']);
  assert.equal(list[1].purchases, 1);
});

test('reads through getProgramAccounts with the credential and schema filters, and caches', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body);
    return { json: async () => ({ result: [
      { pubkey: 'att1', account: { data: [account(purchase()), 'base64'] } },
      { pubkey: 'att2', account: { data: [account(purchase(), { credential: SIGNER }), 'base64'] } }, // another credential: dropped
    ] }) };
  };
  try {
    const r = createReputation({ env: {} });
    const all = await r.sellers();
    assert.equal(all.configured, true);
    assert.equal(all.cluster, 'devnet');
    assert.equal(all.attestations, 1);
    assert.equal(all.sellers[0].seller, SELLER);
    const [prog, opts] = calls[0].params;
    assert.equal(prog, '22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG');
    assert.deepEqual(opts.filters, [{ memcmp: { offset: 33, bytes: CRED } }, { memcmp: { offset: 65, bytes: SCHEMA } }]);
    // the post-quantum v2 schema is read too; a v1 account served for it does not decode as v2
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].params[1].filters[1], { memcmp: { offset: 65, bytes: 'XhRUfmKvBXLZS6MwfrB9s9f6tEunbwDJA8fYzsGxmry' } });
    assert.equal(all.source.schema_pq, 'XhRUfmKvBXLZS6MwfrB9s9f6tEunbwDJA8fYzsGxmry');
    const one = await r.seller('Nobody111111111111111111111111111');
    assert.equal(one.seller.purchases, 0);
    assert.equal(calls.length, 2); // cached
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a failed v2 read leaves the answer on v1 with pq_error; SAS_SCHEMA_PQ=off skips it', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, opts) => {
    calls += 1;
    const body = JSON.parse(opts.body);
    if (body.params[1].filters[1].memcmp.bytes !== SCHEMA) return { json: async () => ({ error: { code: 429, message: 'Too many requests' } }) };
    return { json: async () => ({ result: [{ pubkey: 'att1', account: { data: [account(purchase()), 'base64'] } }] }) };
  };
  try {
    const all = await createReputation({ env: {} }).sellers();
    assert.equal(all.attestations, 1);
    assert.equal(all.sellers[0].purchases, 1);
    assert.match(all.pq_error, /v2 not read: Too many requests/);
    calls = 0;
    const off = createReputation({ env: { SAS_SCHEMA_PQ: 'off' } });
    assert.equal(off.config.schemaPq, null);
    const v1only = await off.sellers();
    assert.equal(calls, 1);
    assert.equal(v1only.pq_error, undefined);
    assert.equal(v1only.source.schema_pq, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a partial answer (v2 not read) is kept 30 s, a whole one 5 minutes; purchases count one per payment', async () => {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let t = 1_000_000;
  Date.now = () => t;
  let calls = 0;
  let v2fails = true;
  globalThis.fetch = async (url, opts) => {
    calls += 1;
    const body = JSON.parse(opts.body);
    if (body.params[1].filters[1].memcmp.bytes !== SCHEMA && v2fails) return { json: async () => ({ error: { code: 429, message: 'Too many requests' } }) };
    return { json: async () => ({ result: body.params[1].filters[1].memcmp.bytes === SCHEMA ? [{ pubkey: 'att1', account: { data: [account(purchase()), 'base64'] } }] : [] }) };
  };
  try {
    const r = createReputation({ env: {} });
    const first = await r.sellers();
    assert.match(first.pq_error, /v2 not read/);
    assert.equal(first.purchases, 1);
    calls = 0;
    t += 20 * 1000;
    await r.sellers();
    assert.equal(calls, 0, 'within 30 s: cached');
    t += 15 * 1000;
    v2fails = false;
    const again = await r.sellers();
    assert.equal(calls, 2, 'after 30 s: read again');
    assert.equal(again.pq_error, undefined);
    calls = 0;
    t += 4 * 60 * 1000;
    await r.sellers();
    assert.equal(calls, 0, 'a whole answer stays 5 minutes');
    // A partial answer whose re-read fails altogether (v1 rate-limited too) is still served within 5 minutes.
    const r2 = createReputation({ env: {} });
    v2fails = true;
    const part = await r2.sellers();
    assert.match(part.pq_error, /v2 not read/);
    globalThis.fetch = async () => ({ json: async () => ({ error: { code: 429, message: 'Too many requests' } }) });
    t += 60 * 1000;
    assert.equal(await r2.sellers(), part, 'kept when the re-read fails');
    t += 5 * 60 * 1000;
    await assert.rejects(r2.sellers(), /Too many requests/);
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }
});

test('a cluster without a record is reported as not configured', async () => {
  const r = createReputation({ env: { SAS_CLUSTER: 'mainnet' } });
  assert.deepEqual(await r.sellers(), { configured: false, cluster: 'mainnet' });
});
