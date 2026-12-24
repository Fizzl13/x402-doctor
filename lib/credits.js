// Prepaid credit packs: an agent buys 1000 or 10000 credits in one x402 payment
// (cheaper than paying per call) and gets a credit key. Sending that key in the
// x-credit-key header then pays for calls without a new payment. A credit is a
// tenth of a cent ($0.001, the price of a preflight), so a preflight costs 1, a
// batch 5, a deep preflight or a diagnosis 10 and the fix 50. A call that fails
// (any 4xx or 5xx) gives its credits back. With no key, a wrong key or too few
// credits the normal 402 applies.
//
// Balances live in Redis (CREDITS_REDIS_URL, a persistent instance such as
// Upstash; Render only; the same instance as presign-guard is fine, the keys are
// apart). The connection is made in the background; whenever it is not up, packs
// are not sold (503), so nobody can buy credits that would vanish. Only a SHA-256
// of each key is stored, never the key itself.
'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { whenEnded, owed, outcome } = require('./fizzl-vault');

const CREDIT_HEADER = 'x-credit-key';
const CREDIT_USD = 0.001;
const PACKS = {
  1000: { credits: 1000, price: '0.80' },
  10000: { credits: 10000, price: '7.00' },
};
const CREDIT_TTL_DAYS = 365;
const PACK_ROUTE = '/api/v1/credits';
const KEY_RE = /^xdc_[A-Za-z0-9_-]{43}$/;

const hashKey = (key) => createHash('sha256').update(key).digest('hex');
const newKey = () => `xdc_${randomBytes(32).toString('base64url')}`;
const isKey = (key) => typeof key === 'string' && KEY_RE.test(key);

// What a call costs in credits: its price in tenths of a cent ("$0.005" -> 5).
function creditCosts(prices) {
  const costs = {};
  for (const [route, price] of Object.entries(prices)) {
    const n = Math.round(Number(String(price).replace('$', '')) / CREDIT_USD);
    if (Number.isInteger(n) && n > 0) costs[route] = n;
  }
  return costs;
}

// In-memory store, for tests and local runs only.
function memoryStore({ now = () => Date.now() } = {}) {
  const balances = new Map();
  const live = (h) => {
    const e = balances.get(h);
    if (e && e.expiresAt <= now()) { balances.delete(h); return null; }
    return e;
  };
  return {
    ready: true,
    async up() { return true; },
    async issue(hash, credits, ttlDays) { balances.set(hash, { credits, expiresAt: now() + ttlDays * 86400e3 }); },
    async balance(hash) { const e = live(hash); return e ? { credits: e.credits, expiresAt: e.expiresAt } : null; },
    async take(hash, n) {
      const e = live(hash);
      if (!e) return { ok: false, reason: 'unknown' };
      if (e.credits < n) return { ok: false, reason: 'insufficient', credits: e.credits };
      e.credits -= n;
      return { ok: true, credits: e.credits };
    },
    async refund(hash, n) { const e = live(hash); if (e) e.credits += n; },
  };
}

// Atomic: only take the credits when there are enough.
const TAKE = `local b = redis.call('GET', KEYS[1])
if not b then return -1 end
b = tonumber(b)
local n = tonumber(ARGV[1])
if b < n then return -2 - b end
return redis.call('DECRBY', KEYS[1], n)`;

// Forgiving about what gets pasted into the dashboard: quotes, spaces, a whole
// "redis-cli --tls -u redis://…" line, or redis:// for an Upstash host (needs TLS).
function normalizeRedisUrl(raw) {
  const m = /rediss?:\/\/[^\s"'`)]+/.exec(String(raw ?? '').trim());
  if (!m) return null;
  try {
    const u = new URL(m[0]);
    return u.protocol === 'redis:' && /\.upstash\.io$/i.test(u.hostname) ? `rediss:${m[0].slice('redis:'.length)}` : m[0];
  } catch { return null; }
}

// For logs: protocol and host only, never the password.
const describeRedisUrl = (url) => { try { const u = new URL(url); return `${u.protocol}//${u.hostname}:${u.port || 6379}`; } catch { return 'unparseable'; } };

// What a promise gives, or an error when that takes longer than ms.
const within = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('credits store did not answer')), ms); })]).finally(() => clearTimeout(timer));
};

// A Redis-backed store that connects in the background. ready is whether the
// connection works now, also after it dropped; while it doesn't, take/balance
// throw, so calls fall through to the 402. up() asks Redis itself: a connection
// can look fine for a while after the other side is gone.
function redisStore(rawUrl, { log = console, connect = null, timeoutMs = 2000, againMs, pingAgainMs = 5000 } = {}) {
  const url = normalizeRedisUrl(rawUrl);
  if (!url) { log.warn('[credits] off: CREDITS_REDIS_URL is not a redis:// or rediss:// URL'); return { ready: false, url }; }
  let client = null;
  let connected = false; // once
  const store = { get ready() { return connected && client.isReady !== false; }, url };
  const k = (hash) => `doctor-credits:${hash}`;
  const need = () => { if (!store.ready) throw new Error('credits store not connected'); return client; };
  (async () => {
    const { createClient } = connect ? { createClient: connect } : require('redis');
    client = createClient({ url, socket: { reconnectStrategy: (tries) => Math.min(tries * 200, 5000) } });
    client.on('error', (err) => log.warn(`[credits] redis: ${err.message}`));
    await client.connect();
    // Connected isn't answering: a password can be missing, or Redis is still loading its data. No packs until it does; from then on
    // that is asked at each sale (up).
    for (let told = false; !connected;) {
      try { await within(client.ping(), timeoutMs); connected = true; } catch (err) {
        if (!told) log.warn(`[credits] off until redis answers: ${err.message}`);
        told = true;
        await new Promise((go) => { setTimeout(go, pingAgainMs).unref?.(); });
      }
    }
    log.log(`[credits] on: ${describeRedisUrl(url)}`);
  })().catch((err) => log.warn(`[credits] off: ${err.message}`));
  Object.assign(store, {
    async up() { try { await within(need().ping(), timeoutMs); return true; } catch { return false; } },
    async issue(hash, credits, ttlDays) { await within(need().set(k(hash), String(credits), { EX: ttlDays * 86400 }), timeoutMs); },
    async balance(hash) {
      const c = need();
      const [credits, ttl] = await within(Promise.all([c.get(k(hash)), c.ttl(k(hash))]), timeoutMs);
      return credits === null ? null : { credits: Number(credits), expiresAt: ttl > 0 ? Date.now() + ttl * 1000 : null };
    },
    async take(hash, n) {
      const asked = need().eval(TAKE, { keys: [k(hash)], arguments: [String(n)] });
      let r;
      try { r = Number(await within(asked, timeoutMs)); } catch (err) {
        // The call goes on without them. When Redis says later that it took them after all, they are given back; when its
        // connection breaks before it says anything, nobody knows, and the log is all there is.
        asked.then((late) => { if (Number(late) >= 0) store.refund(hash, n).catch(() => {}); }, (lost) => log.warn(`[credits] ${n} of ${hash.slice(0, 12)}: taken or not is unknown (${lost.message})`));
        throw err;
      }
      if (r === -1) return { ok: false, reason: 'unknown' };
      if (r < -1) return { ok: false, reason: 'insufficient', credits: -2 - r };
      return { ok: true, credits: r };
    },
    // Not need(): this is written down when Redis is back. Nobody waits for that.
    async refund(hash, n) {
      if (!connected) throw new Error('credits store not connected');
      const what = `[credits] ${n} of ${hash.slice(0, 12)} that come back`;
      const asked = owed(() => client, (c) => c.eval("if redis.call('EXISTS', KEYS[1]) == 1 then return redis.call('INCRBY', KEYS[1], ARGV[1]) end return 0", { keys: [k(hash)], arguments: [String(n)] }), { what, log, againMs });
      asked.catch((lost) => log.warn(`${what}: ${outcome(lost)}`));
      await within(asked, timeoutMs);
    },
  });
  return store;
}

const packPath = (size) => `${PACK_ROUTE}/${size}`;

// The x402 route entries that sell the packs.
function packRoutes(acceptsFor) {
  const routes = {};
  for (const [size, pack] of Object.entries(PACKS)) {
    routes[`GET ${packPath(size)}`] = {
      accepts: acceptsFor(`$${pack.price}`),
      description: `${pack.credits} prepaid x402 Doctor credits (1 credit = $0.001: a preflight costs 1, a diagnosis 10), valid ${CREDIT_TTL_DAYS} days. Returns a credit key for the ${CREDIT_HEADER} header.`,
      mimeType: 'application/json',
    };
  }
  return routes;
}

// For who paid before the pack was made: CCD on Concordium, whose facilitator takes a transaction for 3 minutes.
const ALREADY_PAID = 'If your payment is already on chain (CCD on Concordium), send this request again within 3 minutes of that payment; if it is still refused then, write to frits@fizzl.eu with its transaction.';

// Before the paywall: no pack sale while the store is down. It is asked for each sale.
function packGate(store) {
  return async (req, res, next) => {
    if (req.method !== 'GET' || !Object.keys(PACKS).some((s) => req.path === packPath(s))) return next();
    if (!store.ready || !(await store.up())) {
      const paid = req.get('payment-signature') || req.get('x-payment');
      return res.status(503).json({ error: 'credits_unavailable', message: `Credit packs are not on sale right now; pay per call instead.${paid ? ` ${ALREADY_PAID}` : ''}` });
    }
    next();
  };
}

// Before the paywall: pay a call from credits when a valid key with enough credits
// is sent. Sets req.fizzlCredits; refunds when the call fails.
function payWithCredits({ store, costs }) {
  return async (req, res, next) => {
    const key = req.get(CREDIT_HEADER);
    const cost = costs[`${req.method} ${req.path}`];
    if (!key || !cost) return next();
    if (!isKey(key)) { res.set('x-credit-status', 'invalid'); return next(); }
    const hash = hashKey(key);
    let taken;
    try { taken = await store.take(hash, cost); } catch (err) {
      res.set('x-credit-status', 'unavailable');
      return next();
    }
    if (!taken.ok) {
      res.set('x-credit-status', taken.reason);
      if (taken.reason === 'insufficient') res.set('x-credits-remaining', String(taken.credits));
      return next(); // falls through to the normal 402
    }
    req.fizzlCredits = { cost };
    res.set('x-credit-status', 'paid');
    // A paid answer: no shared cache (CDN) may store it and serve it to a caller who did not pay.
    res.set('Cache-Control', 'private, no-store');
    res.set('x-credits-remaining', String(taken.credits));
    whenEnded(res, () => {
      if (res.statusCode >= 400) store.refund(hash, cost).catch(() => {});
    });
    next();
  };
}

// Free: prices and how many credits a key has left. Paid (after the paywall): issue a pack.
function creditsRouter(express, { store, costs, publicUrl }) {
  const router = express.Router();
  const info = () => ({
    unit_usd: CREDIT_USD,
    costs,
    header: CREDIT_HEADER,
    on_sale: Boolean(store.ready),
    packs: Object.fromEntries(Object.entries(PACKS).map(([s, p]) => [s, { credits: p.credits, price_usd: p.price, buy: `${publicUrl}${packPath(s)}` }])),
  });
  router.get(PACK_ROUTE, async (req, res) => {
    const key = req.get(CREDIT_HEADER);
    if (!key) return res.json({ ...info(), credits: null });
    if (!isKey(key)) return res.status(400).json({ error: 'invalid_key', message: `${CREDIT_HEADER} is not an x402 Doctor credit key` });
    let b;
    try { b = await store.balance(hashKey(key)); } catch { return res.status(503).json({ error: 'credits_unavailable' }); }
    if (!b) return res.status(404).json({ error: 'unknown_key', message: 'No credits for this key (never bought, used up and expired, or mistyped).' });
    res.json({ ...info(), credits: b.credits, expires_at: b.expiresAt ? new Date(b.expiresAt).toISOString() : null });
  });
  router.get(`${PACK_ROUTE}/:size`, async (req, res, next) => {
    const pack = PACKS[req.params.size];
    if (!pack) return next();
    const key = newKey();
    // An error answer isn't settled. Only a payment that was on chain before this (CCD) has moved.
    try { await store.issue(hashKey(key), pack.credits, CREDIT_TTL_DAYS); } catch (err) {
      console.error(`[credits] pack of ${pack.credits} not issued: ${err.message}`);
      return res.status(503).json({ error: 'credits_unavailable', message: `The credits could not be stored, so this pack was not sold. Pay per call instead. ${ALREADY_PAID}` });
    }
    res.json({
      credit_key: key,
      credits: pack.credits,
      expires_at: new Date(Date.now() + CREDIT_TTL_DAYS * 86400e3).toISOString(),
      how_to_use: `Send the header "${CREDIT_HEADER}: <credit_key>" with any paid call; it is paid from your credits instead of a new payment. Costs per call: ${Object.entries(costs).map(([r, c]) => `${r} ${c}`).join(', ')}. Check your balance with GET ${publicUrl}${PACK_ROUTE} and the same header.`,
      keep_it_secret: 'Anyone with this key can spend these credits. Keep it safe: it cannot be looked up later.',
    });
  });
  return router;
}

// A short "cheaper in bulk" hint on each paid route's description, only where it
// fits: the CDP facilitator rejects a resource description over 500 characters.
const CREDITS_HINT = 'Bulk: 1000 credits for $0.80 via /api/v1/credits.';
const withCreditsHint = (description) => {
  const longer = `${description.replace(/\.?$/, '.')} ${CREDITS_HINT}`;
  return [...longer].length <= 480 ? longer : description;
};

module.exports = {
  CREDIT_HEADER, CREDIT_USD, PACKS, CREDIT_TTL_DAYS, PACK_ROUTE, CREDITS_HINT,
  hashKey, newKey, isKey, creditCosts, memoryStore, redisStore, normalizeRedisUrl,
  packRoutes, packGate, payWithCredits, creditsRouter, withCreditsHint,
};
