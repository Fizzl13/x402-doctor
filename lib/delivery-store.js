// Where the delivery records of lib/delivery-proof.js are kept until their day is anchored and while buyers may ask
// for a proof: one Redis hash per day ("fizzl-deliveries:<day>", field = record key, value = the record's JSON), kept
// for KEEP_DAYS. Only records (hashes of answers, Jev's verdict), never an answer itself.
//
// The same Redis as the credit packs and the vault (CREDITS_REDIS_URL). Without it, a memory store keeps the last
// days for as long as the process lives (enough for tests and a server without Redis; it says so in /health).
'use strict';

const { normalizeRedisUrl, within, owed } = require('./fizzl-vault');

const KEEP_DAYS = 120;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const k = (day) => `fizzl-deliveries:${day}`;

// { durable, put(record, key), get(day, key), day(day) -> [records], byTx(tx) -> { day, key } | null }
// byTx: the record of a payment by its transaction on the buyer's network (a CCD payment's hash), for the facilitators'
// GET /delivery/:tx.
const TX_RE = /^[0-9a-f]{64}$/;
function memoryDeliveryStore({ maxDays = 14 } = {}) {
  const days = new Map();
  const txs = new Map();
  return {
    durable: false,
    async put(record, key) {
      if (!days.has(record.day)) {
        days.set(record.day, new Map());
        while (days.size > maxDays) {
          const gone = days.keys().next().value;
          days.delete(gone);
          for (const [t, v] of txs) if (v.day === gone) txs.delete(t);
        }
      }
      days.get(record.day).set(key, record);
      if (TX_RE.test(String(record.tx ?? ''))) txs.set(record.tx, { day: record.day, key });
    },
    async byTx(tx) { return TX_RE.test(String(tx)) ? txs.get(tx) ?? null : null; },
    async get(day, key) { return days.get(day)?.get(key) ?? null; },
    async day(day) { return [...(days.get(day)?.values() ?? [])]; },
  };
}

// ready is whether the connection works now. Whoever asks for a proof waits at most answerMs. A record that must be kept isn't
// given up: it is written down when Redis is back.
function redisDeliveryStore(rawUrl, { log = console, connect = null, answerMs = 2000, againMs } = {}) {
  const url = normalizeRedisUrl(rawUrl);
  if (!url) { log.warn('[deliveries] CREDITS_REDIS_URL is not a redis:// or rediss:// URL: records kept in memory only'); return memoryDeliveryStore(); }
  let client = null;
  (async () => {
    const { createClient } = connect ? { createClient: connect } : require('redis');
    const mine = createClient({ url, socket: { reconnectStrategy: (tries) => Math.min(tries * 200, 5000) } });
    mine.on('error', (err) => log.warn(`[deliveries] redis: ${err.message}`));
    client = mine; // before it is connected: what must be kept waits for it
    await mine.connect();
  })().catch((err) => log.warn(`[deliveries] redis connect: ${err.message}`));
  const isReady = () => Boolean(client) && client.isReady !== false;
  const read = (ask) => { if (!isReady()) throw new Error('delivery store not connected'); return within(ask(client), answerMs); };
  return {
    durable: true,
    get ready() { return isReady(); },
    put: (record, key) => owed(() => client, async (c) => {
      await c.hSet(k(record.day), key, JSON.stringify(record));
      await c.expire(k(record.day), KEEP_DAYS * 86400);
      if (TX_RE.test(String(record.tx ?? ''))) await c.set(`fizzl-deliveries:tx:${record.tx}`, `${record.day}|${key}`, { EX: KEEP_DAYS * 86400 });
    }, { what: `[deliveries] record ${key}`, log, same: true, againMs }),
    async byTx(tx) {
      if (!TX_RE.test(String(tx))) return null;
      const v = await read((c) => c.get(`fizzl-deliveries:tx:${tx}`));
      if (!v) return null;
      const [day, key] = String(v).split('|');
      return DAY_RE.test(day) && key ? { day, key } : null;
    },
    async get(day, key) {
      if (!DAY_RE.test(String(day))) return null;
      const v = await read((c) => c.hGet(k(day), key));
      return v ? JSON.parse(v) : null;
    },
    async day(day) {
      if (!DAY_RE.test(String(day))) return [];
      const all = await read((c) => c.hGetAll(k(day)));
      return Object.values(all ?? {}).map((v) => JSON.parse(v));
    },
  };
}

module.exports = { memoryDeliveryStore, redisDeliveryStore, KEEP_DAYS };
