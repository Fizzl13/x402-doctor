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
const { deliveryRecord, jevOf, buildDay, proofOf, sha256Hex } = require('../delivery-proof');
const { keyOf: paymentKeyOf } = require('./once');

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^(fzp:[0-9a-f]{64}|x402r:[0-9a-f]{64})$/;

// The bytes the buyer can rebuild from our reply.
const answerText = (answer) => (typeof answer === 'string' ? answer : JSON.stringify(answer ?? null));

function decodePayment(header) {
  try { return JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')); } catch { return null; }
}

function createDeliveryRecorder({ store, answerCheck = null, publicUrl = 'https://buy.fizzl.eu', now = () => Date.now(), log = console } = {}) {
  const enabled = Boolean(store);

  // The record's key: the buyer's x402 payment (network, payer, nonce) hashed, so it is stable for a retried payment
  // and says nothing about the payer; a call without a payment header (a pass, credits) gets a random one.
  function keyFor(req) {
    const header = req.get?.('payment-signature') || req.get?.('x-payment');
    const payment = header ? decodePayment(header) : null;
    const pk = payment ? paymentKeyOf(payment) : null;
    const network = (payment && ((payment.accepted && payment.accepted.network) || payment.network)) || 'fizzl-pass';
    return { key: `fzp:${pk ? sha256Hex(pk) : crypto.randomBytes(32).toString('hex')}`, network: String(network) };
  }

  // Called with the reply about to be sent. Returns the `delivery` block for it, or null when recording is off.
  function record(req, out) {
    if (!enabled || !out?.delivered) return null;
    const { key, network } = keyFor(req);
    const text = answerText(out.answer);
    const bodySha256 = sha256Hex(Buffer.from(text, 'utf8'));
    const at = now();
    const day = new Date(at).toISOString().slice(0, 10);
    // After the reply: Jev, then the store.
    setImmediate(async () => {
      try {
        const check = answerCheck?.enabled
          ? await answerCheck.check({ url: out.endpoint?.url, description: null, httpStatus: out.status, contentType: out.content_type, body: text }).catch(() => null)
          : null;
        const rec = deliveryRecord({ network, tx: out.paid?.seller_tx ?? null, fingerprint: key, resource: out.endpoint?.url ?? '', status: out.status, bodySha256, jev: jevOf(check), at });
        await store.put(rec, key);
      } catch (err) {
        log.warn?.(`[deliveries] not recorded: ${err.message}`);
      }
    });
    return {
      key,
      day,
      body_sha256: bodySha256,
      hashed: 'sha256 of the answer field: the string itself, or JSON.stringify(answer)',
      jev: answerCheck?.enabled ? 'pending' : null,
      proof: `${publicUrl.replace(/\/$/, '')}/v1/delivery-proof?key=${encodeURIComponent(key)}&day=${day}`,
    };
  }

  // GET /v1/delivery-proof?key=&day=: the record, its leaf and path, and the day's root so far. A day's root is final
  // once the day is over (UTC); it is anchored on Concordium the next morning.
  async function proof(req, res) {
    if (!enabled) return res.status(503).json({ error: 'delivery records are off on this server' });
    const key = String(req.query.key ?? '');
    const day = String(req.query.day ?? new Date(now()).toISOString().slice(0, 10));
    if (!KEY_RE.test(key)) return res.status(400).json({ error: 'key: the delivery key from a Fizzl Pay reply (fzp:… or x402r:…)' });
    if (!DAY_RE.test(day)) return res.status(400).json({ error: 'day: YYYY-MM-DD (UTC), as in the reply' });
    try {
      const records = await store.day(day);
      const tree = buildDay(day, records);
      const p = proofOf(tree, key);
      if (!p) return res.status(404).json({ error: 'no delivery with this key on that day (the record is written a few seconds after the reply)' });
      const today = new Date(now()).toISOString().slice(0, 10);
      res.set('cache-control', 'no-store');
      return res.json({
        ...p,
        scheme: 'leaf sha256(0x00 || utf8(JSON.stringify([key, record]))); node sha256(0x01 || left || right); records sorted by key; an odd node moves up; path step s = side of the sibling',
        root_final: day < today,
        anchor: null, // filled in once the day's FZDL line is on Concordium (next step of Q53)
      });
    } catch (err) {
      log.warn?.(`[deliveries] proof: ${err.message}`);
      return res.status(502).json({ error: 'the delivery store did not answer; try again' });
    }
  }

  return { enabled, record, proof, answerText };
}

module.exports = { createDeliveryRecorder, answerText };
