'use strict';

// Seller reputation read from the chain: Fizzl's x402-purchase attestations on the Solana Attestation Service.
//
// Every attestation is one purchase that was paid, read back from the chain and checked for delivery
// (scripts/metaplex-devnet/sas.mjs writes them). They live under one credential ("Fizzl") and one schema
// ("x402-purchase" v1), so anyone can list them with one getProgramAccounts call and count, per seller, how often a
// paid call was delivered. This module does exactly that, without our database: the chain is the source.
//
// Account layout (sas-lib 1.0.10, generated/accounts/attestation.js): u8 discriminator (2), nonce, credential, schema
// (32 bytes each), data (u32 length + bytes), signer (32), expiry (i64), tokenAccount (32). The data is borsh in the
// schema's field order (FIELDS below, the same as sas.mjs).
const crypto = require('node:crypto');
const { getAddressDecoder } = require('@solana/kit');
const { FIELDS_V2 } = require('./sas-pq');

const SAS_PROGRAM = '22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG';
const ATTESTATION_DISCRIMINATOR = 2;
// The Fizzl credential and its x402-purchase schema per cluster. Devnet: written 13 Dec 2026 (x402-doctor#746).
// Mainnet is empty until Frits creates the issuer there; then SAS_CREDENTIAL / SAS_SCHEMA name it.
const CLUSTERS = {
  devnet: {
    rpcUrl: 'https://api.devnet.solana.com',
    credential: '3WWnxsdxNMX6Y8F5wDF8xUT6uVPYDcipjfa6LNT4BVqv',
    schema: 'ANiWEHSCEHYXahUJQ4cn3RJR6nV3C2yArwMPE1r9AEfQ',
    // x402-purchase v2 (post-quantum binding, lib/sas-pq.js), made 18 Dec 2026 from v1 (SAS ChangeSchemaVersion).
    schemaPq: 'XhRUfmKvBXLZS6MwfrB9s9f6tEunbwDJA8fYzsGxmry',
  },
};
// [name, type]: the schema's fields in order (sas.mjs FIELDS, SAS layout codes 12 String, 3 u64, 10 bool, 1 u16, 8 i64).
const FIELDS = [
  ['payment_tx', 'string'], ['network', 'string'], ['agent_wallet', 'string'], ['seller', 'string'], ['mint', 'string'],
  ['amount', 'u64'], ['resource', 'string'], ['delivered', 'bool'], ['http_status', 'u16'], ['response_sha256', 'string'],
  ['checked_at', 'i64'],
];

const addressDecoder = getAddressDecoder();
const addr = (buf) => addressDecoder.decode(buf);

// Decode one attestation account (base64 data). Returns null for anything that isn't a well-formed attestation.
function decodeAttestation(pubkey, base64, fields = FIELDS) {
  const b = Buffer.from(base64, 'base64');
  if (b.length < 1 + 96 + 4 || b[0] !== ATTESTATION_DISCRIMINATOR) return null;
  let o = 1;
  const nonce = addr(b.subarray(o, o + 32)); o += 32;
  const credential = addr(b.subarray(o, o + 32)); o += 32;
  const schema = addr(b.subarray(o, o + 32)); o += 32;
  const len = b.readUInt32LE(o); o += 4;
  if (o + len + 32 + 8 > b.length) return null;
  const data = b.subarray(o, o + len); o += len;
  const signer = addr(b.subarray(o, o + 32)); o += 32;
  const expiry = Number(b.readBigInt64LE(o));
  const values = decodeData(data, fields);
  if (!values) return null;
  return { address: pubkey, nonce, credential, schema, signer, expiry, ...values };
}

function decodeData(d, fields = FIELDS) {
  const out = {};
  let o = 0;
  try {
    for (const [name, type] of fields) {
      if (type === 'string') {
        const n = d.readUInt32LE(o); o += 4;
        if (o + n > d.length) return null;
        out[name] = d.subarray(o, o + n).toString('utf8'); o += n;
      } else if (type === 'u64') { out[name] = d.readBigUInt64LE(o).toString(); o += 8; }
      else if (type === 'i64') { out[name] = Number(d.readBigInt64LE(o)); o += 8; }
      else if (type === 'u16') { out[name] = d.readUInt16LE(o); o += 2; }
      else if (type === 'bool') { out[name] = d[o] === 1; o += 1; }
    }
  } catch {
    return null;
  }
  return o === d.length ? out : null;
}

async function rpcCall(rpcUrl, method, params) {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json();
  if (body.error) throw new Error(body.error.message || JSON.stringify(body.error));
  return body.result;
}

// All attestations under the credential + schema, decoded. Only the credential's own schema can hold them, and only
// the credential's authorized signers can write there, so a listing filtered on both is the issuer's record.
async function readAttestations({ rpcUrl, credential, schema, fields = FIELDS }) {
  const accounts = await rpcCall(rpcUrl, 'getProgramAccounts', [SAS_PROGRAM, {
    encoding: 'base64',
    filters: [{ memcmp: { offset: 33, bytes: credential } }, { memcmp: { offset: 65, bytes: schema } }],
  }]);
  return (accounts || []).map((a) => decodeAttestation(a.pubkey, a.account.data[0], fields)).filter((x) => x && x.credential === credential && x.schema === schema);
}

// The nonce of a payment's attestation: sha256(payment tx) as an address, so a payment's record is findable and can
// exist only once per schema (lib/sas-attester.js writes with it).
const nonceFor = (paymentTx) => addressDecoder.decode(crypto.createHash('sha256').update(String(paymentTx)).digest());

// One row per payment. A v2 record is the same purchase as its v1 record plus a post-quantum binding, so it replaces
// the v1 row instead of counting twice. A record whose nonce is not nonceFor(payment_tx) was not written the way the
// attester writes, so it never displaces one that was (only the issuer can write here, but copies under other nonces
// must not inflate a seller's count).
function onePerPayment(attestations) {
  const rank = (a) => (a.nonce === nonceFor(a.payment_tx) ? 2 : 0) + (a.pq ? 1 : 0);
  const best = new Map();
  for (const a of attestations) {
    const have = best.get(a.payment_tx);
    if (!have || rank(a) > rank(have)) best.set(a.payment_tx, a);
  }
  return [...best.values()];
}

// Per seller: purchases, delivered, total paid (base units per mint), first and last check, the latest purchases.
function aggregate(attestations) {
  const bySeller = new Map();
  for (const a of onePerPayment(attestations)) {
    const s = bySeller.get(a.seller) || { seller: a.seller, purchases: 0, delivered: 0, paid: {}, first_checked: null, last_checked: null, latest: [] };
    s.purchases += 1;
    if (a.delivered) s.delivered += 1;
    // The newest paid purchase without delivery (unix seconds): Fizzl Buy holds a seller back on it (lib/buy/onchain-record.js).
    else s.last_failed = Math.max(s.last_failed ?? a.checked_at, a.checked_at);
    // The same per network the purchase was paid on (Fizzl Buy counts only its own Base purchases).
    const n = (s.networks ||= {})[a.network] ||= { purchases: 0, delivered: 0 };
    n.purchases += 1;
    if (a.delivered) n.delivered += 1;
    else n.last_failed = Math.max(n.last_failed ?? a.checked_at, a.checked_at);
    s.paid[a.mint] = (BigInt(s.paid[a.mint] || 0) + BigInt(a.amount)).toString();
    s.first_checked = s.first_checked === null ? a.checked_at : Math.min(s.first_checked, a.checked_at);
    s.last_checked = s.last_checked === null ? a.checked_at : Math.max(s.last_checked, a.checked_at);
    // A record that carries a post-quantum binding. Not verified here: the envelope is published next to the record
    // (lib/sas-pq.js verifyPqRecord checks it), so this counts claims, not checked signatures.
    if (a.pq) s.pq_claimed = (s.pq_claimed || 0) + 1;
    s.latest.push({ payment_tx: a.payment_tx, attestation: a.address, network: a.network, resource: a.resource, delivered: a.delivered, http_status: a.http_status, amount: a.amount, mint: a.mint, checked_at: a.checked_at, ...(a.pq ? { pq_key_id: a.pq_key_id, pq: a.pq } : {}) });
    bySeller.set(a.seller, s);
  }
  return [...bySeller.values()].map((s) => {
    s.latest = s.latest.sort((x, y) => y.checked_at - x.checked_at).slice(0, 5);
    s.delivery_rate = s.purchases ? s.delivered / s.purchases : null;
    return s;
  }).sort((x, y) => y.purchases - x.purchases);
}

// The service: one cluster, cached for a few minutes (getProgramAccounts is heavy on public RPCs).
function createReputation({ env = process.env, cacheMs = 5 * 60 * 1000, partialCacheMs = 30 * 1000 } = {}) {
  const cluster = env.SAS_CLUSTER || 'devnet';
  const base = CLUSTERS[cluster] || {};
  const cfg = {
    cluster,
    rpcUrl: env.SAS_RPC_URL || base.rpcUrl,
    credential: env.SAS_CREDENTIAL || base.credential,
    schema: env.SAS_SCHEMA || base.schema,
    // x402-purchase v2: the same record plus a post-quantum binding (lib/sas-pq.js). Read next to v1.
    // SAS_SCHEMA_PQ=off skips it.
    schemaPq: env.SAS_SCHEMA_PQ === 'off' ? null : env.SAS_SCHEMA_PQ || base.schemaPq || null,
  };
  let cache = { at: 0, value: null };
  async function sellers() {
    if (!cfg.rpcUrl || !cfg.credential || !cfg.schema) return { configured: false, cluster };
    // A partial answer (v2 not read, often a rate limit on the public RPC) is kept only partialCacheMs.
    if (cache.value && Date.now() - cache.at < (cache.value.pq_error ? partialCacheMs : cacheMs)) return cache.value;
    // v1 is the record; a failed v2 read leaves the answer on v1 alone (said in pq_error) instead of failing it.
    let v1, v2;
    try {
      [v1, v2] = await Promise.all([
        readAttestations(cfg),
        cfg.schemaPq ? readAttestations({ ...cfg, schema: cfg.schemaPq, fields: FIELDS_V2 }).catch((e) => ({ error: e.message || String(e) })) : [],
      ]);
    } catch (err) {
      // A partial answer is re-read after 30 s; when that read fails (a rate limit on v1 too), the last answer is kept
      // for the normal 5 minutes instead of failing the request.
      if (cache.value && Date.now() - cache.at < cacheMs) return cache.value;
      throw err;
    }
    const atts = [...v1, ...(Array.isArray(v2) ? v2 : [])];
    const value = {
      configured: true,
      cluster,
      source: { program: SAS_PROGRAM, credential: cfg.credential, schema: cfg.schema, ...(cfg.schemaPq ? { schema_pq: cfg.schemaPq } : {}) },
      attestations: atts.length,
      // Purchases: one per payment (a v2 record and its v1 record are one purchase).
      purchases: 0,
      ...(Array.isArray(v2) ? {} : { pq_error: `x402-purchase v2 not read: ${v2.error}` }),
      sellers: aggregate(atts),
      read_at: new Date().toISOString(),
    };
    value.purchases = value.sellers.reduce((n, s) => n + s.purchases, 0);
    cache = { at: Date.now(), value };
    return value;
  }
  async function seller(address) {
    const all = await sellers();
    if (!all.configured) return all;
    const { sellers: list, ...rest } = all;
    return { ...rest, seller: list.find((s) => s.seller === address) || { seller: address, purchases: 0, delivered: 0, delivery_rate: null, latest: [] } };
  }
  return { sellers, seller, config: cfg };
}

module.exports = { createReputation, readAttestations, decodeAttestation, decodeData, aggregate, onePerPayment, nonceFor, FIELDS, SAS_PROGRAM, CLUSTERS };
