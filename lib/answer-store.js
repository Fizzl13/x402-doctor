// Where the answers of lib/payment-retry.js are kept outside the process, so a buyer whose answer got lost can still
// fetch it after a restart: the same Redis as the vault and the delivery records (CREDITS_REDIS_URL), one entry per
// answer, gone after a day.
//
// The answer is a buyer's, so Redis only gets it encrypted (AES-256-GCM). Both the entry's name and the encryption key
// are hashes of the retry's own key, which holds the payment-identifier the buyer's client chose. That id is not
// stored, so what is in Redis can only be read by someone who also has the id (a client should pick a random one).
'use strict';

const crypto = require('node:crypto');
const { normalizeRedisUrl } = require('./fizzl-vault');

const hash = (label, key) => crypto.createHash('sha256').update(`${label}\n${key}`).digest();
const nameOf = (key) => `fizzl-answers:${hash('fizzl-answer-name', key).toString('hex')}`;

function seal(key, answer) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', hash('fizzl-answer-key', key), iv);
  const plain = JSON.stringify({ ...answer, body: answer.body.toString('base64') });
  return Buffer.concat([iv, c.update(plain, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
}
function open(key, sealed) {
  const b = Buffer.from(sealed, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', hash('fizzl-answer-key', key), b.subarray(0, 12));
  d.setAuthTag(b.subarray(-16));
  const a = JSON.parse(Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8'));
  return { ...a, body: Buffer.from(a.body, 'base64') };
}

// { get(key) -> answer | null, put(key, answer) }; both reject when Redis doesn't answer within timeoutMs.
// null without a usable URL: the answers are then kept in memory only.
function redisAnswerStore(rawUrl, { log = console, connect = null, timeoutMs = 2000, now = () => Date.now() } = {}) {
  const url = normalizeRedisUrl(rawUrl);
  if (!url) return null;
  let client = null;
  let ready = false;
  (async () => {
    const { createClient } = connect ? { createClient: connect } : require('redis');
    client = createClient({ url, socket: { reconnectStrategy: (tries) => Math.min(tries * 200, 5000) } });
    client.on('error', (err) => log.warn(`[answers] redis: ${err.message}`));
    client.on('ready', () => { ready = true; });
    client.on('end', () => { ready = false; });
    await client.connect();
  })().catch((err) => log.warn(`[answers] redis connect: ${err.message}`));
  const ask = async (call) => {
    if (!ready || !client) throw new Error('answer store not connected');
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('answer store did not answer')), timeoutMs); });
    try { return await Promise.race([call(client), late]); } finally { clearTimeout(timer); }
  };
  return {
    get ready() { return ready; },
    async get(key) {
      const v = await ask((c) => c.get(nameOf(key)));
      return v ? open(key, v) : null;
    },
    async put(key, answer) {
      const seconds = Math.ceil((answer.until - now()) / 1000);
      if (seconds > 0) await ask((c) => c.set(nameOf(key), seal(key, answer), { EX: seconds }));
    },
  };
}

module.exports = { redisAnswerStore, seal, open, nameOf };
