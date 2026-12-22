// x402's payment-identifier extension: the 402 declares it, the buyer's client sends an id with the payment and keeps
// it when it retries after a lost answer (a timeout, a dropped connection). A retry with an id this service already
// answered, for the same route and input and the same payer, gets that answer again and is not settled a second time.
//
// The answer is kept when the handler has ended the response, not when it reached the buyer: a buyer that hung up
// while the work was still going on gets it too. A retry that comes while the first request is still running waits for
// it, and hears the same when that one fails: only a request sent after that starts a new purchase.
//
// Kept are answers whose payment settled (a PAYMENT-RESPONSE header and a status below 400), so a failed settlement
// never leaves a free answer behind; and what a route marks with res.locals.keepForRetry (Fizzl Pay's "your CCD was
// sent back", for a payment that was on chain before the answer).
//
// What shows that a retry comes from the buyer is the id: it is the buyer's secret, so a client should pick a random one.
// The payment itself is not checked again. Where the payer can be read it must be the same too: on EVM the
// authorization's `from`. A Concordium transaction the buyer already sent (submittedTransaction) counts by its hash,
// which is public on chain: another transaction is another payment that has already moved money, never a retry.
//
// In memory, and with a store (lib/answer-store.js) also outside this process, so a restart doesn't lose them.
const { createHash } = require("node:crypto");
const { PAYMENT_IDENTIFIER, declarePaymentIdentifierExtension, extractPaymentIdentifier } = require("@x402/extensions/payment-identifier");

const paymentIdentifierExtension = { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension() };
const KEPT_HEADERS = ["content-type", "payment-response", "cache-control"];
// What a retry hears that waited for a request that failed: that same answer.
const FAILED_HEADERS = [...KEPT_HEADERS, "payment-required", "retry-after"];
const SWEEP_MS = 10 * 60_000; // expired answers leave memory within this, also when nobody comes by

function decodePayment(header) {
  try { return JSON.parse(Buffer.from(String(header), "base64").toString("utf8")); } catch { return null; }
}
// Who pays: the payer of an EVM "exact" payment, the hash of a Concordium transaction already sent. Other networks
// carry the payer inside a signed transaction, so "" there: the id alone tells the buyer apart.
const payerOf = (payment) => String(payment?.payload?.submittedTransaction?.hash ?? payment?.payload?.authorization?.from ?? "").toLowerCase();

// maxBytes: a larger answer is not kept; maxTotalBytes: over it the oldest go. waitMs: how long a retry waits for the
// first request; maxWaiting: how many may, over all buyers. stuckMs: a request that never ends stops counting as running.
function createPaymentRetry({ ttlMs = 86_400_000, max = 2000, maxBytes = 256 * 1024, maxTotalBytes = 64 * 1024 * 1024, waitMs = 60_000, maxWaiting = 200, stuckMs = 15 * 60_000, store = null, now = () => Date.now(), log = console } = {}) {
  const answers = new Map(); // key → { status, headers, body, until }, oldest first
  const running = new Map(); // key → a promise of how that request ended: its answer when it failed, else true
  let waiting = 0;
  let total = 0; // bytes of all bodies in answers

  function forget(key) {
    const a = answers.get(key);
    if (a) { total -= a.body.length; answers.delete(key); }
  }
  function prune() {
    const t = now();
    // All of them: an answer read back from the store is older than its place in the map.
    for (const [key, a] of answers) if (a.until <= t) forget(key);
    for (const key of answers.keys()) {
      if (answers.size <= max && total <= maxTotalBytes) break;
      forget(key);
    }
  }
  setInterval(prune, SWEEP_MS).unref();
  const keep = (key, answer) => { forget(key); answers.set(key, answer); total += answer.body.length; prune(); };
  const kept = (key) => { const a = answers.get(key); return a && a.until > now() ? a : null; };

  function give(res, a) {
    // The stored answer carries its PAYMENT-RESPONSE, but nothing is paid now, and this request's own header is never
    // verified: no Fizzl Pass credit for it (lib/fizzl-vault.js).
    res.locals.noVaultCredit = true;
    res.status(a.status);
    for (const [name, value] of Object.entries(a.headers)) res.setHeader(name, value);
    return res.end(a.body);
  }

  const answerOf = (res, sent, names) => {
    const headers = {};
    for (const name of names) if (res.getHeader(name) != null) headers[name] = String(res.getHeader(name));
    return { status: res.statusCode, headers, body: Buffer.isBuffer(sent) ? sent : Buffer.from(sent == null ? "" : typeof sent === "string" ? sent : JSON.stringify(sent)) };
  };

  // Waits until the running request has ended, the retry's own caller is gone, or time is up (false).
  async function waitFor(done, res, ms) {
    let timer, gone;
    waiting += 1;
    try {
      return await Promise.race([
        done,
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); gone = () => resolve(false); res.once("close", gone); }),
      ]);
    } finally { waiting -= 1; clearTimeout(timer); res.removeListener("close", gone); }
  }

  async function handle(req, res, next, key) {
    const until = now() + waitMs;
    // A loop: a request that ended without an answer to give (it hung for stuckMs) leaves the purchase to one of the
    // waiting retries, and the others wait for that one.
    for (;;) {
      const a = kept(key);
      if (a) return give(res, a);
      const first = running.get(key);
      if (!first) break;
      const left = until - now();
      const ended = left <= 0 || waiting >= maxWaiting ? false : await waitFor(first, res, left);
      if (res.destroyed || res.writableEnded) return undefined; // nobody to answer, and nothing is bought for them
      if (ended.status) return give(res, ended);
      if (!ended) {
        res.set("Retry-After", "10");
        return res.status(409).json({ error: "This purchase is still running. Send the same request again in a few seconds for its answer; it is not charged twice." });
      }
    }
    let ended;
    const done = new Promise((resolve) => { ended = resolve; });
    running.set(key, done);
    const finish = (how = true) => { clearTimeout(stuck); if (running.get(key) === done) running.delete(key); ended(how); };
    const stuck = setTimeout(() => finish(), stuckMs);
    stuck.unref?.();
    if (store) {
      const found = await store.get(key).catch((err) => { log.warn?.(`[retry] store: ${err.message}`); return null; });
      if (found && found.until > now()) { keep(key, found); finish(); return give(res, found); }
      // Hung up meanwhile: go on all the same. A CCD payment is on chain already, so stopping here would lose it.
    }
    let sent = null;
    const send = res.send.bind(res);
    res.send = (body) => { sent = body; return send(body); };
    // The paywall holds the response back until the payment has settled, and calls this end then, also when the buyer
    // is gone ("finish" never comes in that case).
    const end = res.end;
    res.end = function (...args) {
      res.end = end;
      try {
        const settled = res.statusCode < 400 && res.getHeader("payment-response");
        if (sent !== null && (settled || res.locals.keepForRetry)) {
          const answer = { ...answerOf(res, sent, KEPT_HEADERS), until: now() + ttlMs };
          if (answer.body.length <= maxBytes) {
            keep(key, answer);
            store?.put(key, answer).catch((err) => log.warn?.(`[retry] not stored: ${err.message}`));
          }
        }
      } finally { finish(res.statusCode >= 400 ? answerOf(res, sent, FAILED_HEADERS) : true); }
      return end.apply(res, args);
    };
    return next();
  }

  function middleware(req, res, next) {
    const header = req.get("payment-signature");
    const payment = header ? decodePayment(header) : null;
    const id = payment ? extractPaymentIdentifier(payment) : null;
    if (!id) return next();
    const input = req.body === undefined ? "" : createHash("sha256").update(JSON.stringify(req.body)).digest("hex");
    // A sealed answer (lib/sealed-delivery.js) only opens with the key it was sealed to: another key, or none, is
    // another answer, so the key is part of what a retry must repeat.
    const sealedKey = req.get("x-sealed-delivery");
    const sealed = sealedKey ? createHash("sha256").update(sealedKey.trim()).digest("hex") : "-";
    return handle(req, res, next, `${req.method} ${req.originalUrl} ${input} ${id} ${sealed} ${payerOf(payment)}`).catch(next);
  }

  return { middleware, size: () => answers.size };
}

module.exports = { createPaymentRetry, paymentIdentifierExtension };
