// The routes of the payment check for other shops (lib/pay-once.js). As with the delivery check (lib/delivery-checks.js), no
// purchase runs on this server and no wallet key is here: an order is checked before it is paid, and waits in Redis for
// .github/workflows/pay-once.yml, which buys and publishes the result on the pay-once-data branch.
//
//   GET /api/v1/pay-once/look?url=    free: may this shop be checked, and what stands in the way
//   GET /api/v1/pay-once?url=         paid: $1 plus the price of the test purchase
//   GET /api/v1/pay-once/queue, /api/v1/pay-once/<id>    free
'use strict';

const { newId, isId, settledTx, placeBack } = require('./delivery-checks');
const { afterEnd } = require('./after-end');
const { look, viewOf } = require('./pay-once');

const PAY_ONCE_ROUTE = '/api/v1/pay-once';
const LOOK_ROUTE = `${PAY_ONCE_ROUTE}/look`, QUEUE_ROUTE = `${PAY_ONCE_ROUTE}/queue`;
// Orders are taken only with PAY_ONCE_ORDERS=on; without it only the free look is open, and the paid route is neither there nor listed.
const ordersOpen = (env) => String(env.PAY_ONCE_ORDERS ?? 'off').trim() === 'on';
const EXAMPLE_URL = 'https://api.example.com/paid'; // the example in the 402 and in openapi.json
const FEE_USD = 1;
const DAILY_MAX = 10; // orders per UTC day, whoever makes them
const LOOKS_PER_HOUR = 20;
const RESULTS_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/pay-once-data/index.json';

// $1 plus one purchase. When a shop charges the second signature too, which is what this looks for, that one is not in the price.
const priceOf = (shopUsd) => `$${(FEE_USD + (shopUsd ?? 0)).toFixed(6).replace(/0{1,4}$/, '')}`;

const headerOf = (req, name) => (typeof req.get === 'function' ? req.get(name) : req.headers?.[name]);
const carriesPayment = (req) => Boolean(headerOf(req, 'payment-signature') || headerOf(req, 'x-payment'));

function createPayOnceOrders({ express, store, results, safeFetch, runPreflight, publicUrl = 'https://x402-doctor.fizzl.eu', now = () => Date.now(), onSettled = null, looksPerHour = LOOKS_PER_HOUR, open = true, sanctions = null }) {
  const seen = new Map();
  const limited = (ip) => {
    const hour = Math.floor(now() / 3600e3), e = seen.get(ip), n = e?.hour === hour ? e.n + 1 : 1;
    seen.set(ip, { hour, n });
    if (seen.size > 10_000) for (const [k, v] of seen) if (v.hour !== hour) seen.delete(k);
    return n > looksPerHour;
  };
  const tooMany = (res) => res.set('Retry-After', '3600').status(429).json({ error: `at most ${looksPerHour} of these an hour; nothing was charged` });
  const problemsText = (s) => `this shop can't be checked yet: ${s.problems.map((p) => p.message).join('; ')}`;

  const jobView = (job, result) => ({
    id: job.id, url: job.url, method: job.method ?? null,
    status: result ? 'done' : job.settled === false ? 'awaiting_payment' : 'queued',
    queued_at: job.queued_at,
    ...(result ? { result } : { eta: 'usually within an hour; while the shop is not ready the order waits, for a day at most' }),
    status_url: `${publicUrl}${PAY_ONCE_ROUTE}/${job.id}`,
  });

  // Before the paywall. The price depends on the shop's, so the 402 needs a look first; a bare probe gets the 402 at $1, and so does the example, which list checkers ask for. A shop
  // that isn't ready is refused before anything is paid, with what is missing.
  async function validate(req, res, next) {
    const { url, method } = req.query;
    if (url === undefined || (typeof url === 'string' && !url.trim()) || (url === EXAMPLE_URL && !carriesPayment(req))) return next();
    if (limited(req.ip || 'unknown')) return tooMany(res);
    try {
      const s = await look({ url, method }, { safeFetch });
      if (s.error) return res.status(400).json({ error: s.error });
      if (!s.ready) return res.status(400).json({ error: `${problemsText(s)}. Nothing was charged.`, ...viewOf(s) });
      if (!store?.ready) return res.status(503).json({ error: 'payment checks are not available right now; nothing was charged' });
      if (await store.countToday() >= DAILY_MAX) return res.status(503).json({ error: `today's ${DAILY_MAX} payment checks are taken; try again tomorrow (UTC); nothing was charged` });
      if (carriesPayment(req)) {
        // This very address: the check after it asks the shop once more, and the shop can name another one there.
        if (sanctions?.enabled && (await sanctions.ready(), sanctions.check(s.here.offer.payTo))?.listed) return res.status(400).json({ error: 'the address to pay is on the OFAC list; nothing was charged' });
        // The payout address on the sanctions list, or a payment that would fail: only looked at once somebody pays.
        const pf = await runPreflight(s.url, { method: s.ask.method, body: s.ask.body, network: 'eip155:8453' });
        if (pf.verdict === 'no_go') return res.status(400).json({ error: `the pre-payment check says no_go (${pf.summary}); nothing was charged`, reasons: (pf.reasons || []).filter((r) => r.level === 'no_go').map((r) => r.code) });
      }
      req.payOnceJob = { url: s.url, method: s.ask.method, price_usd: s.usd };
      res.locals.payOnceUsd = priceOf(s.usd);
      next();
    } catch (err) {
      res.status(502).json({ error: `could not look at the shop (${err.message}); nothing was charged` });
    }
  }

  async function settle(job, tx) {
    try { await store.update(job.id, { settled: true, payment_tx: tx || null }); } catch (err) { throw new Error(`payment check ${job.id} is paid (${tx || 'no transaction named'}) but not in the queue: ${err.message}`); }
    onSettled?.(job);
  }

  async function order(req, res) {
    if (!req.payOnceJob) return res.status(400).json({ error: 'url is required, e.g. ?url=' + EXAMPLE_URL });
    const job = { id: newId(), ...req.payOnceJob, queued_at: new Date(now()).toISOString(), settled: false };
    try { await store.add(job); } catch (err) { return res.status(503).json({ error: `could not queue the check (${err.message}); the payment is not settled` }); }
    // Only a payment that settled releases the job (as in lib/delivery-checks.js).
    res.locals.afterPaid = { payOnce: job.id };
    afterEnd(res, () => {
      const tx = settledTx(res);
      if (res.statusCode === 200 && tx !== null) settle(job, tx).catch((err) => console.error('[pay-once] settle mark failed:', err.message));
      else placeBack(store, job, res);
    });
    res.json({ ...jobView(job, null), results: 'https://github.com/Fizzl13/x402-doctor/tree/pay-once-data' });
  }

  const free = express.Router();
  free.get(LOOK_ROUTE, async (req, res) => {
    res.set('Access-Control-Allow-Origin', '*').set('Cache-Control', 'no-store');
    if (limited(req.ip || 'unknown')) return tooMany(res);
    try {
      const s = await look({ url: req.query.url, method: req.query.method }, { safeFetch });
      if (s.error) return res.status(400).json({ error: s.error });
      res.json({ ...viewOf(s), ...(!open ? { full_check: null } : s.ready && { full_check: { url: `${publicUrl}${PAY_ONCE_ROUTE}?url=${encodeURIComponent(s.url)}`, price: priceOf(s.usd) } }) });
    } catch (err) { res.status(502).json({ error: err.message }); }
  });
  // Paid orders without a result, oldest first: the workflow's work list.
  free.get(QUEUE_ROUTE, async (_req, res) => {
    if (!store?.ready) return res.status(503).json({ error: 'the list of checks is not available right now' });
    try {
      const [jobs, done] = await Promise.all([store.list(), results ? results.ids({ waitMs: 5000 }) : new Set()]);
      res.set('cache-control', 'no-store').json({ jobs: jobs.filter((j) => j.settled && !done.has(j.id)).sort((a, b) => a.queued_at.localeCompare(b.queued_at)).map(({ id, url, method, queued_at, price_usd }) => ({ id, url, method, queued_at, price_usd })) });
    } catch (err) { res.status(502).json({ error: err.message }); }
  });
  free.get(`${PAY_ONCE_ROUTE}/:id`, async (req, res) => {
    const { id } = req.params;
    if (!isId(id)) return res.status(404).json({ error: 'unknown payment check' });
    let away = store && !store.off && !store.ready ? new Error('the list of checks can\'t be read right now; try again in a moment') : null;
    const [job, result] = await Promise.all([
      store?.ready ? store.get(id).catch((err) => { away = err; return null; }) : null,
      results ? results.forId(id, { waitMs: 3000 }) : null,
    ]);
    if (!job && !result) return away ? res.status(502).json({ error: away.message }) : res.status(404).json({ error: 'unknown payment check' });
    res.set('Access-Control-Allow-Origin', '*').set('cache-control', 'no-store').json(jobView(job ?? result, result));
  });

  // For the owner's usage page: every paid order that is known, newest first, and how it stands. complete: both places could be read.
  // An order that waits is for the shop while it has a time in unready, and else for us (scripts/pay-once.js): the wallet, the OFAC list
  // or Base. A run that breaks off on one of those writes nothing down, and leaves the order in the queue. since: from when it is late;
  // for the shop that is its last turn, as it ends by itself after a day of turns. unknown: the results were never read, so it may be done.
  // taken_today: the day's places as the check before payment counts them.
  async function book({ waitMs = 3000 } = {}) {
    const [jobs, index, taken] = await Promise.all([store?.ready ? store.list().catch(() => null) : null, results?.all ? results.all({ waitMs }) : null, store?.ready ? store.countToday().catch(() => null) : null]);
    const orders = new Map((index?.results ?? []).map((r) => [r.id, { id: r.id, url: r.url, queued_at: r.queued_at ?? r.date, state: 'done', result: r }]));
    for (const j of jobs ?? []) {
      if (!j.settled) continue;
      if (orders.has(j.id)) { orders.get(j.id).payment_tx = j.payment_tx ?? null; continue; }
      const own = (list) => (Object.hasOwn(list ?? {}, j.id) ? list[j.id] : null), started = own(index?.started), waiting = own(index?.waiting);
      orders.set(j.id, { id: j.id, url: j.url, queued_at: j.queued_at, payment_tx: j.payment_tx ?? null, ...(!index?.read ? { state: 'unknown' } : started ? { state: 'running', since: started } : waiting ? (own(index.unready) ? { state: 'waiting', since: waiting } : { state: 'ours' }) : { state: 'queued' }), result: null });
    }
    return { open, daily_max: DAILY_MAX, taken_today: taken, complete: Boolean(jobs && index?.read), orders: [...orders.values()].sort((a, b) => b.queued_at.localeCompare(a.queued_at)) };
  }

  return { validate, order, free, settle, book };
}

module.exports = { createPayOnceOrders, ordersOpen, priceOf, PAY_ONCE_ROUTE, LOOK_ROUTE, QUEUE_ROUTE, EXAMPLE_URL, DAILY_MAX, FEE_USD, RESULTS_URL };
