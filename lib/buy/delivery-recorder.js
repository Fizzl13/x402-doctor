// Fizzl Pay's delivery records (Q53): after a paid answer is passed on, one record per payment (lib/delivery-proof.js)
// in the delivery store (lib/delivery-store.js), and a proof for it on request.
//
// What is hashed is what the buyer holds: the `answer` field of Fizzl Pay's reply, as the string itself when the
// seller sent text, else JSON.stringify(answer) (what JSON.parse of our reply gives back, stringified again). So a
// buyer, or Agent OS for it, checks the proof from our reply alone.
//
// Never in the way of a payment: the hash is taken at once (cheap) and returned with the answer; Jev's verdict and the
// write to the store happen after the reply is sent, and any failure there is only logged. A record whose Jev call
// failed or was off says jev: null.
'use strict';

const crypto = require('node:crypto');
const { deliveryRecord, resourceHash, jevOf, buildDay, proofOf, sha256Hex, anchorText, anchorBytes, chainDeliveryAnchors } = require('../delivery-proof');
const { keyOf: paymentKeyOf } = require('./once');

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^(fzp:[0-9a-f]{64}|x402r:[0-9a-f]{64})$/;
const TX_RE = /^[0-9a-f]{64}$/;

// The bytes the buyer can rebuild from our reply.
const answerText = (answer) => (typeof answer === 'string' ? answer : JSON.stringify(answer ?? null));

function decodePayment(header) {
  try { return JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')); } catch { return null; }
}

function createDeliveryRecorder({ store, answerCheck = null, publicUrl = 'https://buy.fizzl.eu', now = () => Date.now(), log = console, anchors = chainDeliveryAnchors } = {}) {
  const enabled = Boolean(store);
  // The anchors on chain, read at most once every 10 minutes (the proxy is public and slow).
  let anchorCache = { at: 0, byDay: null };
  async function anchorFor(day) {
    if (!anchorCache.byDay || now() - anchorCache.at > 10 * 60 * 1000) {
      const byDay = await anchors().catch((err) => { log.warn?.(`[deliveries] anchors: ${err.message}`); return null; });
      if (byDay) anchorCache = { at: now(), byDay };
    }
    return anchorCache.byDay?.get(day) ?? null;
  }

  // A finished day's tree, kept 10 minutes: proofs and the root of a finished day don't rebuild it per request. Today's
  // tree is built each time (it still grows).
  const trees = new Map(); // day -> { at, tree }
  async function treeFor(day) {
    const today = new Date(now()).toISOString().slice(0, 10);
    const c = trees.get(day);
    if (day < today && c && now() - c.at < 10 * 60 * 1000) return c.tree;
    const tree = buildDay(day, await store.day(day));
    if (day < today) {
      trees.set(day, { at: now(), tree });
      while (trees.size > 30) trees.delete(trees.keys().next().value);
    }
    return tree;
  }

  // The record's key: the buyer's x402 payment (network, payer, nonce) hashed, so it is stable for a retried payment
  // and says nothing about the payer; a call without a payment header (a pass, credits) gets a random one.
  function keyFor(req) {
    const header = req.get?.('payment-signature') || req.get?.('x-payment');
    const payment = header ? decodePayment(header) : null;
    const pk = payment ? paymentKeyOf(payment) : null;
    const network = (payment && ((payment.accepted && payment.accepted.network) || payment.network)) || 'fizzl-pass';
    // A CCD payment (sponsor-first) is on chain before the answer: its hash is the record's tx, so the facilitator that
    // settled it can serve GET /delivery/:tx. Other payments settle after the reply; their tx stays null.
    const submitted = payment?.payload?.submittedTransaction?.hash;
    const tx = /^[0-9a-f]{64}$/.test(String(submitted ?? '')) && /^ccd:/.test(String(network)) ? String(submitted) : null;
    return { key: `fzp:${pk ? sha256Hex(pk) : crypto.randomBytes(32).toString('hex')}`, network: String(network), tx };
  }

  // Called with the reply about to be sent. Returns the `delivery` block for it, or null when recording is off.
  function record(req, out) {
    if (!enabled || !out?.delivered) return null;
    const { key, network, tx } = keyFor(req);
    const text = answerText(out.answer);
    const bodySha256 = sha256Hex(Buffer.from(text, 'utf8'));
    // A sealed answer (docs/sealed-delivery.md) can't be judged here: the hash is that of the sealed bytes.
    const judged = Boolean(answerCheck?.enabled) && !out.sealed_for;
    const at = now();
    const day = new Date(at).toISOString().slice(0, 10);
    const resourceSalt = crypto.randomBytes(16).toString('hex'); // only in the reply, never stored
    // After the reply: Jev, then the store.
    setImmediate(async () => {
      try {
        const check = judged
          ? await answerCheck.check({ url: out.endpoint?.url, description: null, httpStatus: out.status, contentType: out.content_type, body: text }).catch(() => null)
          : null;
        const rec = deliveryRecord({ network, tx, sellerTx: out.paid?.seller_tx ?? null, fingerprint: key, resource: out.endpoint?.url ?? '', resourceSalt, status: out.status, bodySha256, jev: jevOf(check), at });
        await store.put(rec, key);
      } catch (err) {
        log.warn?.(`[deliveries] ${key} of ${day} is not recorded: ${err.message}`);
      }
    });
    return {
      key,
      day,
      ...(tx ? { tx } : {}),
      body_sha256: bodySha256,
      resource_salt: resourceSalt,
      resource_sha256: resourceHash(out.endpoint?.url ?? '', resourceSalt),
      hashed: 'sha256 of the answer field: the string itself, or JSON.stringify(answer)',
      jev: judged ? 'pending' : null,
      proof: `${publicUrl.replace(/\/$/, '')}/v1/delivery-proof?key=${encodeURIComponent(key)}&day=${day}`,
    };
  }

  // GET /v1/delivery-proof?key=&day=: the record, its leaf and path, and the day's root so far. A day's root is final
  // once the day is over (UTC); it is anchored on Concordium the next morning.
  // Or ?tx=<hash>: a CCD payment's transaction (what a facilitator's GET /delivery/:tx and an escrow know).
  async function proof(req, res) {
    if (!enabled) return res.status(503).json({ error: 'delivery records are off on this server' });
    res.set({ 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
    let key = String(req.query.key ?? '');
    let day = String(req.query.day ?? new Date(now()).toISOString().slice(0, 10));
    const tx = req.query.tx === undefined ? null : String(req.query.tx).toLowerCase();
    if (tx !== null && !TX_RE.test(tx)) return res.status(400).json({ error: 'tx: the payment transaction hash (64 hex)' });
    if (tx === null && !KEY_RE.test(key)) return res.status(400).json({ error: 'key: the delivery key from a Fizzl Pay reply (fzp:… or x402r:…), or tx: the CCD payment transaction' });
    if (tx === null && !DAY_RE.test(day)) return res.status(400).json({ error: 'day: YYYY-MM-DD (UTC), as in the reply' });
    try {
      if (tx !== null) {
        const at = store.byTx ? await store.byTx(tx) : null;
        if (!at) return res.status(404).json({ error: 'no delivery recorded for this transaction (only Fizzl Pay answers paid in CCD are recorded by tx; the record is written a few seconds after the reply)' });
        ({ key, day } = at);
      }
      const tree = await treeFor(day);
      const p = proofOf(tree, key);
      if (!p) return res.status(404).json({ error: 'no delivery with this key on that day (the record is written a few seconds after the reply)' });
      const today = new Date(now()).toISOString().slice(0, 10);
      const a = day < today ? await anchorFor(day) : null;
      return res.json({
        ...p,
        scheme: 'leaf sha256(0x00 || utf8(JSON.stringify([key, record]))); node sha256(0x01 || left || right); records sorted by key; an odd node moves up; path step s = side of the sibling',
        root_final: day < today,
        // The day's FZDL line on Concordium mainnet, once registered (the morning after). matches: its root is this
        // proof's root; false would mean the records changed after anchoring, and the proof must not be trusted.
        anchor: a ? { network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', tx: a.tx, time: a.time, root: a.root, records: a.count, matches: a.root === p.root, explorer: `https://ccdexplorer.io/mainnet/transaction/${a.tx}` } : null,
      });
    } catch (err) {
      log.warn?.(`[deliveries] proof: ${err.message}`);
      return res.status(502).json({ error: 'the delivery store did not answer; try again' });
    }
  }

  // GET /v1/delivery-root?day=: what the daily anchor registers for a finished day (UTC): the root over all of that
  // day's records, their count, and the exact line and bytes. Only the root leaves us, never the records.
  async function root(req, res) {
    if (!enabled) return res.status(503).json({ error: 'delivery records are off on this server' });
    const day = String(req.query.day ?? '');
    const today = new Date(now()).toISOString().slice(0, 10);
    if (!DAY_RE.test(day)) return res.status(400).json({ error: 'day: YYYY-MM-DD (UTC)' });
    if (day >= today) return res.status(409).json({ error: 'that day is not over yet (UTC); its root can still change' });
    try {
      const tree = await treeFor(day);
      res.set({ 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
      if (!tree.count) return res.json({ day, count: 0, root: null, durable: store.durable !== false });
      return res.json({ day, count: tree.count, root: tree.root, line: anchorText(tree), bytes_hex: anchorBytes(tree).toString('hex'), durable: store.durable !== false });
    } catch (err) {
      log.warn?.(`[deliveries] root: ${err.message}`);
      return res.status(502).json({ error: 'the delivery store did not answer; try again' });
    }
  }

  return { enabled, record, proof, root, answerText };
}

module.exports = { createDeliveryRecorder, answerText };
