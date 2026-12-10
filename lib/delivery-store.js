// Where the delivery records of lib/delivery-proof.js are kept until their day is anchored and while buyers may ask
// for a proof: one Redis hash per day ("fizzl-deliveries:<day>", field = record key, value = the record's JSON), kept
// for KEEP_DAYS. Only records (hashes of answers, Jev's verdict), never an answer itself.
//
// The same Redis as the credit packs and the vault (CREDITS_REDIS_URL). Without it, a memory store keeps the last
// days for as long as the process lives (enough for tests and a server without Redis; it says so in /health).
'use strict';

const { normalizeRedisUrl } = require('./fizzl-vault');

const KEEP_DAYS = 120;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const k = (day) => `fizzl-deliveries:${day}`;

// { durable, put(record, key), get(day, key), day(day) -> [records] }
function memoryDeliveryStore({ maxDays = 14 } = {}) {
  const days = new Map();
  return {
    durable: false,
    async put(record, key) {
      if (!days.has(record.day)) {
        days.set(record.day, new Map());
        while (days.size > maxDays) days.delete(days.keys().next().value);
      }
      days.get(record.day).set(key, record);
    },
    async get(day, key) { return days.get(day)?.get(key) ?? null; },
    async day(day) { return [...(days.get(day)?.values() ?? [])]; },
  };
}

function redisDeliveryStore(rawUrl, { log = console, connect = null } = {}) {
  const url = normalizeRedisUrl(rawUrl);
  if (!url) { log.warn('[deliveries] CREDITS_REDIS_URL is not a redis:// or rediss:// URL: records kept in memory only'); return memoryDeliveryStore(); }
  let client = null;
  let ready = false;
  (async () => {
    const { createClient } = connect ? { createClient: connect } : require('redis');
    client = createClient({ url, socket: { reconnectStrategy: (tries) => Math.min(tries * 200, 5000) } });
    client.on('error', (err) => log.warn(`[deliveries] redis: ${err.message}`));
    client.on('ready', () => { ready = true; });
    client.on('end', () => { ready = false; });
    await client.connect();
  })().catch((err) => log.warn(`[deliveries] redis connect: ${err.message}`));
  const need = () => { if (!ready || !client) throw new Error('delivery store not connected'); return client; };
  return {
    durable: true,
    get ready() { return ready; },
    async put(record, key) {
      const c = need();
      await c.hSet(k(record.day), key, JSON.stringify(record));
      await c.expire(k(record.day), KEEP_DAYS * 86400);
    },
    async get(day, key) {
      if (!DAY_RE.test(String(day))) return null;
      const v = await need().hGet(k(day), key);
      return v ? JSON.parse(v) : null;
    },
    async day(day) {
      if (!DAY_RE.test(String(day))) return [];
      const all = await need().hGetAll(k(day));
      return Object.values(all ?? {}).map((v) => JSON.parse(v));
    },
  };
}

module.exports = { memoryDeliveryStore, redisDeliveryStore, KEEP_DAYS };
