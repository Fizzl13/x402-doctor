'use strict';

// A second, post-quantum signature under every version of the live seller list on Solana (GET /api/v1/seller-list/signature).
// The robot puts the list's root on chain with an Ed25519 key. Whoever can break elliptic curves could put another list there.
// This says, with ML-DSA-65 (lib/pq-cosign.js), which root was Fizzl's: one signature per sequence number.
//
// Signed is only what this server made up itself from the daily scan's newest file: the file adds up, its scan is of today
// or yesterday, and its root and number of sellers are those on chain (toSign in lib/seller-proof.js). Never just what the
// chain says: a thief with the robot's key would get a signature under the thief's own list. The program on Solana does not
// look at this signature; it stops no payment. It is evidence, for people and for agents that check it.
//
// A version is signed when somebody asks while it is on chain; the robot's workflow does that after every publish.
// The first signature under a sequence number is kept, so everybody gets the same one, and older versions can be asked for.
const { verifyPqCosignature, sha256Hex, keyId } = require('./pq-cosign');
const { normalizeRedisUrl, within } = require('./fizzl-vault');

const TYPE = 'fizzl-seller-list/1';
const FIELDS = ['type', 'signer', 'cluster', 'program', 'list', 'sequence', 'root', 'total', 'published'];
const VERSION = ['cluster', 'program', 'list', 'sequence', 'root', 'total'];
const KEPT_S = 400 * 86400;

// One line of JSON with the fields in this order: what the digest is of.
const messageOf = (v, signer) => JSON.stringify(Object.fromEntries(FIELDS.map((f) => [f, { type: TYPE, signer }[f] ?? v[f]])));

// Where the signatures are kept, as text. put writes when there is nothing yet, or when what is there is still `over` (text that
// is of no use), and says what is there afterwards. So with two servers at once, both get the one that was written first.
function memoryListSignatures({ max = 30 } = {}) {
  const kept = new Map();
  return {
    durable: false,
    async get(key) { return kept.get(key) ?? null; },
    async put(key, text, over = null) {
      const there = kept.get(key) ?? null;
      if (there !== null && there !== over) return there;
      kept.set(key, text);
      while (kept.size > max) kept.delete(kept.keys().next().value);
      return text;
    },
  };
}

// The Redis of the credit packs (CREDITS_REDIS_URL): about 8 kB for each version, for 400 days.
const PUT = `local v = redis.call('GET', KEYS[1])
if v and not (ARGV[3] == '1' and v == ARGV[4]) then return v end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return ARGV[1]`;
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
  return {
    durable: true,
    get ready() { return Boolean(client) && client.isReady !== false; },
    get: (key) => ask((c) => c.get(`${prefix}:${key}`)),
    put: (key, text, over = null) => ask((c) => c.eval(PUT, { keys: [`${prefix}:${key}`], arguments: [text, String(KEPT_S), over === null ? '0' : '1', over ?? ''] })),
  };
}

// pq: the ML-DSA-65 signer of lib/pq-cosign.js (null without PQ_SIGNER_SEED). proofs: lib/seller-proof.js. retired: the ids of
// keys that signed here before; without them the older versions can't be asked for after a change of key.
function createSellerListPq({ pq, proofs, store = memoryListSignatures(), retired = [], signer = 'x402-doctor.fizzl.eu', log = console } = {}) {
  let last = null; // { key, record, kept }: what was given for the list on chain, so that the store isn't asked every time
  const signing = new Map();

  // What the store holds is checked like anything else that comes in: signed, by us, and under the version asked for.
  const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
  const signed = (r, trustedKeyIds) => { try { return verifyPqCosignature(r.pq_cosignature, sha256Hex(Buffer.from(r.message, 'utf8')), { trustedKeyIds }).valid; } catch { return false; } };
  const under = (r, v) => { const s = parse(r?.message); return Boolean(s) && s.type === TYPE && s.signer === signer && VERSION.every((f) => v[f] === undefined || s[f] === v[f]); };
  const good = (r, v) => signed(r, [pq.keyId, ...retired]) && under(r, v);

  async function sign(v) {
    const s = await proofs.toSign();
    if (s.why) return { why: s.why };
    if (s.sequence !== v.sequence || s.root !== v.root) return { why: 'The list on chain changed just now. Ask again.' };
    const message = messageOf(s, signer);
    return { record: { message, pq_cosignature: pq.cosign(sha256Hex(Buffer.from(message, 'utf8'))) } };
  }
  // found: the text in the store now, null for nothing. It is written over when it is of no use, but never when it is a sound
  // signature under this version with a key that isn't known here: that is evidence, and somebody has to look (kept: false).
  async function keep(key, v, record, found) {
    const there = parse(found);
    if (there && signed(there, null) && under(there, v)) { log.warn(`[seller-list-pq] ${key}: signed before with a key that is not known here`); return { record, kept: false }; }
    try {
      const now = parse(await store.put(key, JSON.stringify(record), found));
      if (good(now, v)) return { record: now, kept: store.durable };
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
      'statement.sequence, root and total are those of the list account on Solana (it holds the last version only: for an older one, the transaction that published it)',
    ],
    not: 'The program on Solana does not read this signature: it stops no payment. It shows which list was Fizzl\'s if elliptic curve keys can be broken.',
  });
  const given = ({ record, kept }, v) => answer(record, { current: v.current, ...(kept ? {} : { kept: false }) });

  // The list on chain now. An answer without a signature says why.
  async function now() {
    const v = await proofs.version();
    const key = `${v.cluster}:${v.list}:${v.sequence}`;
    const mine = () => (last?.key === key && under(last.record, v) ? last : null);
    if (mine()?.kept) return given(mine(), v);
    let found = null;
    try { found = await store.get(key); } catch (err) { log.warn(`[seller-list-pq] ${key}: ${err.message}`); }
    const there = parse(found);
    if (good(there, v)) { last = { key, record: there, kept: store.durable }; return given(last, v); }
    const no = (reason) => ({ signed: false, current: v.current, reason, on_chain: Object.fromEntries([...VERSION, 'published'].map((f) => [f, v[f]])) });
    if (!v.current && !mine()) return no(v.why_not_current);
    // Many ask at once: signed once, and written down once. Whoever waited for the store gets what was signed meanwhile (mine).
    if (!signing.has(key)) {
      signing.set(key, (async () => {
        const made = mine() ?? await sign(v);
        if (made.why) return made;
        last = { key, ...(await keep(key, v, made.record, found)) };
        return last;
      })().finally(() => signing.delete(key)));
    }
    const made = await signing.get(key);
    return made.why ? no(made.why) : given(made, v);
  }
  // An older version, by its sequence number: null when none is kept.
  async function at(sequence) {
    const v = { ...proofs.where(), sequence };
    const r = parse(await store.get(`${v.cluster}:${v.list}:${sequence}`));
    return good(r, v) ? answer(r, store.durable ? {} : { kept: false }) : null;
  }
  return { enabled: Boolean(pq), now, at };
}

module.exports = { createSellerListPq, memoryListSignatures, redisListSignatures, messageOf, TYPE };
