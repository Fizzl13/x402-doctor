// Delivery proof per payment (Q53): what a paid seller sent back, as a record a buyer can check later without
// trusting us.
//
// For each payment that delivers through us (Fizzl Pay relays the seller's answer; a facilitator that serves its own
// demo seller sees it too) we keep ONE record: the payment (network, tx, and the receipt fingerprint "x402r:…" when
// there is one), the salted SHA-256 of the resource's URL (a record can be looked up by its public payment tx, so it
// must not say what a payer bought; the buyer holds the salt and the URL and checks the hash), the HTTP status and the SHA-256
// of the answer's bytes, never the answer itself. Next to
// the hash goes TypeSafe Jev's verdict "is this answer what was paid for" (lib/jev-answer.js, the delivered question),
// when Jev answered; jev is null otherwise, and the hash proof stands on its own. Jev never blocks or delays anything.
//
// Once a day the records of that day become one Merkle tree whose root is registered on Concordium mainnet by the
// anchor account, next to the Trust Index line: {"FZDL":1,"index":"Fizzl deliveries","day":…,"records":…,
// "root":…,"verify":"fizzl.eu/concordium"}. A buyer then asks for its record by key and checks three things itself:
// sha256(its own copy of the answer) == record.body_sha256; the leaf and path lead to the root; that root is the one
// on chain for that day.
//
// The tree is the Trust Index anchor's (lib/trust-proof.js, tools/trust-anchor): leaf sha256(0x00 || utf8(JSON
// [key, record])), records sorted by key (code-unit order), node sha256(0x01 || left || right), an odd node at the end
// of a level moves up unchanged. One scheme for both anchors, so one verifier checks both.
'use strict';

const crypto = require('node:crypto');
const { levelsOf, pathOf, verifyPath } = require('./trust-proof');

const VERSION = 1;
// The question the verdict answers, versioned so a later change of wording shows in the record (and in the leaf).
const JEV_QUESTION = 'delivered/v1';
const LEAF = Buffer.from([0]);

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const HEX64 = /^[0-9a-f]{64}$/;

// Jev's delivered answer (lib/jev-answer.js check(): { delivered: { verdict: 'yes'|'no'|'unsure', p, decidedBy } })
// as the record keeps it; null when there is none.
function jevOf(check) {
  const d = check?.delivered;
  if (!d || !['yes', 'no', 'unsure'].includes(d.verdict)) return null;
  const verdict = d.verdict === 'yes' ? 'delivered' : d.verdict === 'no' ? 'not_what_was_paid_for' : 'unclear';
  return { verdict, p: typeof d.p === 'number' ? Math.round(d.p * 100) / 100 : null, by: String(d.decidedBy ?? 'jev'), q: JEV_QUESTION };
}

// One delivery record. body: the answer's bytes (Buffer or string), hashed here and then dropped; or bodySha256 when
// the caller hashed it already. at: ms since epoch. Throws on a record that could never be checked.
// The endpoint's URL as the record keeps it. With a salt (Fizzl Pay gives one only to the buyer, in its reply, and keeps
// none) nobody who reads the record can find the URL by hashing a list of known endpoints; sha256(salt ":" url).
function resourceHash(resource, salt = null) {
  const url = String(resource ?? '');
  return sha256Hex(Buffer.from(salt ? `${salt}:${url}` : url, 'utf8'));
}

function deliveryRecord({ network, tx = null, sellerTx = null, fingerprint = null, resource, resourceSalt = null, status, body, bodySha256, jev = null, at = Date.now() }) {
  if (!network || typeof network !== 'string') throw new Error('delivery record: network');
  if (!tx && !fingerprint) throw new Error('delivery record: tx or fingerprint');
  const hash = bodySha256 ?? (body === undefined || body === null ? null : sha256Hex(Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')));
  if (!HEX64.test(String(hash ?? ''))) throw new Error('delivery record: body hash');
  const time = new Date(at);
  if (Number.isNaN(time.getTime())) throw new Error('delivery record: at');
  return {
    v: VERSION,
    day: time.toISOString().slice(0, 10),
    at: time.toISOString(),
    network,
    tx: tx ? String(tx) : null,
    // Only when Fizzl Pay paid a seller on its own network for this answer (absent otherwise, so older records and
    // test vectors keep their leaves).
    ...(sellerTx ? { seller_tx: String(sellerTx) } : {}),
    fingerprint: fingerprint ? String(fingerprint) : null,
    resource_sha256: resourceHash(resource, resourceSalt),
    status: Number.isInteger(status) ? status : null,
    body_sha256: hash,
    jev: jev ?? null,
  };
}

// The record's key in the day's tree: the receipt fingerprint when there is one (what a buyer has in hand), else
// network:tx.
const keyOf = (record) => record.fingerprint || `${record.network}:${record.tx}`;
const leafJson = (key, record) => JSON.stringify([key, record]);
const leafOf = (key, record) => crypto.createHash('sha256').update(LEAF).update(Buffer.from(leafJson(key, record), 'utf8')).digest();

// The day's tree over its records (one per key; a later record for the same key replaces the earlier one). Returns
// { day, count, root, keys, records, levels }.
function buildDay(day, records) {
  const byKey = new Map();
  for (const r of records) if (r && r.day === day) byKey.set(keyOf(r), r);
  const keys = [...byKey.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (!keys.length) return { day, count: 0, root: null, keys, records: byKey, levels: [] };
  const leaves = Buffer.concat(keys.map((k) => leafOf(k, byKey.get(k))));
  const levels = levelsOf(leaves);
  return { day, count: keys.length, root: levels[levels.length - 1].toString('hex'), keys, records: byKey, levels };
}

// The proof for one key: { key, record, leaf, path, root, day, count } or null when the day has no such record.
function proofOf(tree, key) {
  const i = tree.keys.indexOf(key);
  if (i < 0) return null;
  const record = tree.records.get(key);
  return { key, record, leaf: leafOf(key, record).toString('hex'), path: pathOf(tree.levels, i), root: tree.root, day: tree.day, count: tree.count };
}

// What a buyer checks: the record is in the tree under root, and (when it passes its own copy of the answer) the
// answer's hash is the one recorded. Returns { ok, inTree, bodyMatches } (bodyMatches null without a body).
function verifyDelivery(proof, body) {
  if (!proof?.record || !Array.isArray(proof.path) || !HEX64.test(String(proof.root ?? ''))) return { ok: false, inTree: false, bodyMatches: null };
  const inTree = verifyPath(leafJson(proof.key, proof.record), proof.path, proof.root);
  const bodyMatches = body === undefined || body === null ? null : sha256Hex(Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')) === proof.record.body_sha256;
  return { ok: inTree && bodyMatches !== false, inTree, bodyMatches };
}

// The text registered on chain for a day (one CBOR text string, like the Trust Index's version 3 line).
const anchorText = ({ day, count, root }) => JSON.stringify({ FZDL: VERSION, index: 'Fizzl deliveries', day, records: count, root, verify: 'fizzl.eu/concordium' });

// Version 2 of the line (PQ step 2b, written by the daily anchor in concordium-next, never by this server): version 1
// plus "pq" = sha256(root || ML-DSA-65 signature) before "verify" (lib/pq-cosign.js pqBinding).
const anchorTextV2 = ({ day, count, root, pq }) => JSON.stringify({ FZDL: 2, index: 'Fizzl deliveries', day, records: count, root, pq, verify: 'fizzl.eu/concordium' });

// The day's root back out of a registered line (version 1 or 2); null for anything else (an FZTI line, a malformed one).
function parseAnchorText(text) {
  let o;
  try { o = JSON.parse(String(text)); } catch { return null; }
  if (!o || (o.FZDL !== 1 && o.FZDL !== 2) || !/^\d{4}-\d{2}-\d{2}$/.test(String(o.day)) || !HEX64.test(String(o.root)) || !Number.isInteger(o.records)) return null;
  if (o.FZDL === 2) return HEX64.test(String(o.pq)) ? { version: 2, day: o.day, root: o.root, count: o.records, pq: o.pq } : null;
  return { version: 1, day: o.day, root: o.root, count: o.records };
}

// The bytes registered on chain: the line as one CBOR text string (0x78, length, UTF-8), as the Trust Index does, so
// CCDScan shows it as JSON. The line is about 150 bytes; RegisterData takes up to 256.
function anchorBytes(tree) {
  const text = Buffer.from(anchorText(tree), 'utf8');
  if (text.length > 253) throw new Error('anchor line too long');
  return Buffer.concat([Buffer.from([0x78, text.length]), text]);
}
function parseAnchorHex(hex) {
  if (typeof hex !== 'string' || !/^([0-9a-f]{2})+$/i.test(hex)) return null;
  const b = Buffer.from(hex, 'hex');
  if (b.length < 3 || b[0] !== 0x78 || b[1] !== b.length - 2) return null;
  const text = b.subarray(2).toString('utf8');
  const a = parseAnchorText(text);
  // Only the exact line we write counts (same keys, same order), never a look-alike.
  if (!a) return null;
  return (a.version === 2 ? anchorTextV2(a) : anchorText(a)) === text ? a : null;
}

// The FZDL anchors the anchor account registered, read through Concordium's wallet proxy: Map day -> { day, root,
// count, tx, time }. One per day; if a day was registered twice, the first counts. The account also registers the
// Trust Index line (FZTI) every day; those are skipped here.
const ANCHOR_ACCOUNT = '3t4YnWTTYwqLNQHcrYvE5bQWtgkfx8gMNwwm1dRbi61ofFURpp';
const WALLET_PROXY = 'https://wallet-proxy.mainnet.concordium.software';
async function chainDeliveryAnchors({ fetchImpl = fetch, account = ANCHOR_ACCOUNT, walletProxy = WALLET_PROXY, limit = 100 } = {}) {
  const res = await fetchImpl(`${walletProxy}/v1/accTransactions/${account}?order=d&limit=${limit}`, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Concordium's wallet proxy answered ${res.status}`);
  const body = await res.json();
  const found = [];
  for (const t of body?.transactions || []) {
    const d = t?.details;
    if (d?.type !== 'registerData' || d.outcome !== 'success' || t.origin?.type !== 'self') continue;
    const a = parseAnchorHex(d.registeredData);
    if (a) found.push({ ...a, tx: t.transactionHash, time: typeof t.blockTime === 'number' ? new Date(t.blockTime * 1000).toISOString() : null });
  }
  const byDay = new Map();
  for (const a of found.reverse()) if (!byDay.has(a.day)) byDay.set(a.day, a);
  return byDay;
}

module.exports = {
  resourceHash, VERSION, JEV_QUESTION, jevOf, deliveryRecord, keyOf, leafOf, buildDay, proofOf, verifyDelivery, anchorText, anchorTextV2, parseAnchorText, anchorBytes, parseAnchorHex, chainDeliveryAnchors, ANCHOR_ACCOUNT, sha256Hex };
