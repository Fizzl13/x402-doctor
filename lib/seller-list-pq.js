'use strict';

// A second, post-quantum signature under every version of the live seller list on Solana (GET /api/v1/seller-list/signature).
// The robot puts the list's root on chain with an Ed25519 key. Whoever can break elliptic curves could put another list there.
// This says, with ML-DSA-65 (lib/pq-cosign.js), which root was Fizzl's: one signature per sequence number.
//
// Signed is only a list that this server made up itself from the daily scan's file: the file adds up, its scan is of today
// or yesterday, and its root is the one on chain (lib/seller-proof.js version). Never just what the chain says: a thief with
// the robot's key would get a signature under the thief's own list. The program on Solana does not look at this signature;
// it stops no payment. It is evidence, for people and for agents that check it.
//
// A version is signed when somebody asks while it is on chain; the robot's workflow does that after every publish.
// The first signature under a sequence number is kept, so everybody gets the same one, and older versions can be asked for.
const { verifyPqCosignature, sha256Hex, keyId } = require('./pq-cosign');
const { normalizeRedisUrl, within } = require('./fizzl-vault');

const TYPE = 'fizzl-seller-list/1';
const FIELDS = ['type', 'signer', 'cluster', 'program', 'list', 'sequence', 'root', 'total', 'published', 'index_day'];
const KEPT_S = 400 * 86400;

// One line of JSON with the fields in this order: what the digest is of.
const messageOf = (v, signer) => JSON.stringify(Object.fromEntries(FIELDS.map((f) => [f, { type: TYPE, signer }[f] ?? v[f]])));

function memoryListSignatures({ max = 30 } = {}) {
  const kept = new Map();
  return {
    durable: false,
    async get(key) { return kept.get(key) ?? null; },
    async first(key, record) {
      if (!kept.has(key)) { kept.set(key, record); while (kept.size > max) kept.delete(kept.keys().next().value); }
      return kept.get(key);
    },
    async replace(key, record) { kept.set(key, record); return record; },
  };
}

// The Redis of the credit packs (CREDITS_REDIS_URL): about 5 kB for each version, for 400 days.
function redisListSignatures(rawUrl, { log = console, connect = null, answerMs = 2000, prefix = 'fizzl-list-pq' } = {}) {
  const url = normalizeRedisUrl(rawUrl);
  if (!url) { log.warn('[seller-list-pq] CREDITS_REDIS_URL is not a redis:// or rediss:// URL: signatures kept in memory only'); return memoryListSignatures(); }
  let client = null;
  (async () => {
    const { createClient } = connect ? { createClient: connect } : require('redis');
    const mine = createClient({ url, socket: { reconnectStrategy: (tries) => Math.min(tries * 200, 5000) } });
    mine.on('error', (err) => log.warn(`[seller-list-pq] redis: ${err.message}`));
    await mine.connect();
    client = mine;
  })().catch((err) => log.warn(`[seller-list-pq] redis connect: ${err.message}`));
  const ask = (what) => { if (!client || client.isReady === false) throw new Error('signature store not connected'); return within(what(client), answerMs); };
  const read = async (key) => { const v = await ask((c) => c.get(`${prefix}:${key}`)); return v ? JSON.parse(v) : null; };
  return {
    durable: true,
    get ready() { return Boolean(client) && client.isReady !== false; },
    get: read,
    // Two servers at once: the first one written down counts, for both.
    async first(key, record) {
      await ask((c) => c.set(`${prefix}:${key}`, JSON.stringify(record), { NX: true, EX: KEPT_S }));
      return (await read(key)) ?? record;
    },
    async replace(key, record) { await ask((c) => c.set(`${prefix}:${key}`, JSON.stringify(record), { EX: KEPT_S })); return record; },
  };
}

// pq: the ML-DSA-65 signer of lib/pq-cosign.js (null without PQ_SIGNER_SEED). proofs: lib/seller-proof.js.
function createSellerListPq({ pq, proofs, store = memoryListSignatures(), signer = 'x402-doctor.fizzl.eu', log = console } = {}) {
  let last = null; // the last record given for the list on chain, so that the store isn't asked every time
  const signing = new Map();
  // What the store holds is checked like anything else that comes in: signed, and with the key of this server.
  const holds = (r) => { try { return Boolean(r?.message) && verifyPqCosignature(r.pq_cosignature, sha256Hex(Buffer.from(r.message, 'utf8')), { trustedKeyIds: [pq.keyId] }).valid; } catch { return false; } };
  const same = (r, v) => { if (!r) return false; const s = JSON.parse(r.message); return ['cluster', 'program', 'list', 'sequence', 'root', 'total'].every((f) => s[f] === v[f]); };

  // record: one that was signed before and could not be kept. again: what is kept under this number is of no use.
  async function sign(key, v, { record = null, again }) {
    if (!record) {
      const message = messageOf(v, signer);
      record = { message, pq_cosignature: pq.cosign(sha256Hex(Buffer.from(message, 'utf8'))) };
    }
    try {
      const kept = again ? await store.replace(key, record) : await store.first(key, record);
      if (holds(kept) && same(kept, v)) return { record: kept, kept: true };
      log.warn(`[seller-list-pq] ${key}: something else was kept first`);
    } catch (err) { log.warn(`[seller-list-pq] ${key}: signed but not kept (${err.message})`); }
    return { record, kept: false };
  }

  const answer = (record, more) => ({
    signed: true, ...more, statement: JSON.parse(record.message), message: record.message,
    payload_digest: record.pq_cosignature.classicalPayloadDigest, pq_cosignature: record.pq_cosignature,
    key: { key_id: keyId(record.pq_cosignature.publicKeyBase64Url), published: `https://${signer}/.well-known/fizzl-pq-keys.json` },
    check: [
      'payload_digest is the SHA-256 of message (UTF-8, exactly as given)',
      'pq_cosignature.signatureBase64Url is an ML-DSA-65 (FIPS 204) signature over the UTF-8 text domainPrefix + payload_digest',
      'the key id, SHA-256 of the public key, is one you got from Fizzl before',
      'statement.root, sequence and total are those in the list account on Solana',
    ],
    not: 'The program on Solana does not read this signature: it stops no payment. It shows which list was Fizzl\'s if elliptic curve keys can be broken.',
  });

  // The list on chain now. An answer without a signature says why.
  async function now() {
    const v = await proofs.version();
    const key = `${v.cluster}:${v.list}:${v.sequence}`;
    const mine = last?.key === key && same(last.record, v) ? last : null;
    if (mine?.kept) return answer(mine.record, { current: v.current });
    let found = null, asked = true;
    try { found = await store.get(key); } catch (err) { asked = false; log.warn(`[seller-list-pq] ${key}: ${err.message}`); }
    if (holds(found) && same(found, v)) { last = { key, record: found, kept: true }; return answer(found, { current: v.current }); }
    if (!v.current) return { signed: false, current: false, reason: v.why_not_current, on_chain: { cluster: v.cluster, program: v.program, list: v.list, sequence: v.sequence, root: v.root, total: v.total, published: v.published } };
    // Many ask at once: signed once. A signature under this number for another root is of a list account that began again.
    if (!signing.has(key)) signing.set(key, sign(key, v, { record: mine?.record, again: asked && Boolean(found) }).finally(() => signing.delete(key)));
    const { record, kept } = await signing.get(key);
    last = { key, record, kept };
    return answer(record, { current: true, ...(kept ? {} : { kept: false }) });
  }
  // An older version, by its sequence number: null when none is kept.
  async function at(sequence) {
    const { cluster, list } = proofs.where();
    const r = await store.get(`${cluster}:${list}:${sequence}`);
    return holds(r) ? answer(r, {}) : null;
  }
  return { enabled: Boolean(pq), now, at };
}

module.exports = { createSellerListPq, memoryListSignatures, redisListSignatures, messageOf, TYPE };
