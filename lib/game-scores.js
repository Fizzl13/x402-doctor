// The scoreboard of "Pay or walk away?" (public/game, /game/). Free, play money, nothing here touches a payment.
//
// A score is never taken from the page. The server hands out a street (a seed it picked, signed), the page sends back what
// the player did and when, and the server plays that again with the same rules (public/game/rules.js). What comes out is the
// score. So a number can't be made up, a street can't be chosen, and a street counts once. A program that plays well is
// still a program that plays well: the board says "played back by the server", not "no bots".
//
// Kept: three characters the player picks, the money, how far they came and when. No address, no account. In the Redis the
// credit packs use (CREDITS_REDIS_URL), under its own prefix; without it, in memory until the next restart.
'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { normalizeRedisUrl, within } = require('./fizzl-vault');

const KEEP = 100; // places on a board
const SHOWN = 10;
const DAY_KEPT_S = 3 * 86400;
const RUN_LASTS_MS = 6 * 3600 * 1000; // from handing out the street to sending the score
const EARLY_MS = 3000; // a clock may be this much ahead
const MAX_TAPE = 60_000; // characters
const NAME_RE = /^[A-Z0-9]{3}$/;
const RUN_RE = /^(\d{1,10})\.([0-9a-z]{8,9})\.([0-9a-f]{24})\.([0-9a-f]{64})$/;
// Three characters can still be a word nobody wants on a page.
const NOT_NAMES = new Set(['ASS', 'A55', 'CUM', 'FAG', 'FUK', 'FUC', 'FCK', 'GAS', 'JEW', 'JAP', 'KKK', 'KYS', 'KUT', 'LUL', 'NIG', 'N1G', 'NGR', 'PIS', 'POO', 'SEX', 'S3X', 'TIT', 'T1T', 'WTF', 'NAZ', 'SS1', '88H', 'H88', 'HOR', 'HOE', 'PIK', 'TYF', 'NEU', 'RAP', 'GEK', 'DIK', 'DIC', 'D1K', 'COK', 'COC', 'CNT', 'KNT']);

class ScoreError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const byPlace = (a, b) => b.cents - a.cents || a.at - b.at;
const pack = (e) => JSON.stringify([e.id, e.name, e.streets, e.right, e.shops, e.at]);
function unpack(value, score) {
  try {
    const [id, name, streets, right, shops, at] = JSON.parse(value);
    return { id, name, streets, right, shops, at, cents: Number(score) };
  } catch { return null; }
}

function memoryScoreStore({ maxRuns = 20_000 } = {}) {
  const boards = new Map();
  const runs = new Set();
  const key = crypto.randomBytes(32).toString('hex');
  return {
    durable: false,
    async key() { return key; },
    async claim(run) {
      if (runs.has(run)) return false;
      runs.add(run);
      if (runs.size > maxRuns) runs.delete(runs.values().next().value);
      return true;
    },
    async release(run) { runs.delete(run); },
    async add(names, entry) {
      for (const n of names) boards.set(n, [...(boards.get(n) ?? []), entry].sort(byPlace).slice(0, KEEP));
      for (const n of boards.keys()) if (n !== 'all' && n < dayOf(entry.at - DAY_KEPT_S * 1000)) boards.delete(n);
    },
    async board(name) { return boards.get(name) ?? []; },
  };
}

function redisScoreStore(rawUrl, { log = console, connect = null, answerMs = 2000, prefix = 'fizzl-game' } = {}) {
  const url = normalizeRedisUrl(rawUrl);
  if (!url) { log.warn('[game] CREDITS_REDIS_URL is not a redis:// or rediss:// URL: scores kept in memory only'); return memoryScoreStore(); }
  let client = null;
  (async () => {
    const { createClient } = connect ? { createClient: connect } : require('redis');
    const mine = createClient({ url, socket: { reconnectStrategy: (tries) => Math.min(tries * 200, 5000) } });
    mine.on('error', (err) => log.warn(`[game] redis: ${err.message}`));
    await mine.connect();
    client = mine;
  })().catch((err) => log.warn(`[game] redis connect: ${err.message}`));
  const ask = (what) => { if (!client || client.isReady === false) throw new Error('score store not connected'); return within(what(client), answerMs); };
  let key = null;
  return {
    durable: true,
    // One key for every process and every deploy, so a street handed out before a deploy still counts after it.
    async key() {
      if (key) return key;
      await ask((c) => c.set(`${prefix}:key`, crypto.randomBytes(32).toString('hex'), { NX: true }));
      const kept = await ask((c) => c.get(`${prefix}:key`));
      if (!/^[0-9a-f]{64}$/.test(String(kept))) throw new Error('no key in the score store');
      key = kept;
      return key;
    },
    async claim(run) { return Boolean(await ask((c) => c.set(`${prefix}:run:${run}`, '1', { NX: true, EX: 2 * RUN_LASTS_MS / 1000 }))); },
    async release(run) { await ask((c) => c.del(`${prefix}:run:${run}`)); },
    async add(names, entry) {
      for (const n of names) {
        const k = `${prefix}:board:${n}`;
        await ask((c) => c.zAdd(k, { score: entry.cents, value: pack(entry) }));
        await ask((c) => c.zRemRangeByRank(k, 0, -(KEEP + 1)));
        if (n !== 'all') await ask((c) => c.expire(k, DAY_KEPT_S));
      }
    },
    async board(name) {
      const all = await ask((c) => c.zRangeWithScores(`${prefix}:board:${name}`, 0, -1));
      return all.map((e) => unpack(e.value, e.score)).filter(Boolean).sort(byPlace);
    },
  };
}

const loadRules = () => import(pathToFileURL(path.join(__dirname, '..', 'public', 'game', 'rules.js')).href);

// { list(), start(), save({ run, moves, name, learn, rules }) }
function createGameScores({ store, now = () => Date.now(), rules = loadRules, cacheMs = 5000 } = {}) {
  const board = store ?? memoryScoreStore();
  const sign = async (text) => crypto.createHmac('sha256', await board.key()).update(text).digest('hex');
  let cached = null;
  const show = ({ name, cents, streets, right, shops, at }) => ({ name, cents, streets, right, shops, at: new Date(at).toISOString() });

  async function list() {
    const t = now();
    if (cached && t - cached.t < cacheMs && cached.day === dayOf(t)) return cached.answer;
    const day = dayOf(t);
    const [today, all] = await Promise.all([board.board(day), board.board('all')]);
    // least: what it takes to get on a board now. A board that isn't full takes anyone who came home richer.
    const part = (l) => ({ top: l.slice(0, SHOWN).map(show), scores: l.map((e) => e.cents) });
    const answer = { day, keep: KEEP, today: part(today), all: part(all), kept: board.durable ? 'always' : 'until the next restart' };
    cached = { t, day, answer };
    return answer;
  }

  async function start() {
    const { RULES } = await rules();
    const text = `${crypto.randomInt(1, 2 ** 31)}.${now().toString(36)}.${crypto.randomBytes(12).toString('hex')}`;
    return { run: `${text}.${await sign(text)}`, seed: Number(text.split('.')[0]), rules: RULES };
  }

  async function save(body) {
    const { RULES, STEP, START, replay } = await rules();
    const b = body && typeof body === 'object' ? body : {};
    const name = String(b.name ?? '').toUpperCase();
    if (!NAME_RE.test(name)) throw new ScoreError(400, 'name', 'Three letters or digits, please.');
    if (NOT_NAMES.has(name)) throw new ScoreError(400, 'name', 'Pick three other letters, please.');
    if (b.rules !== RULES) throw new ScoreError(409, 'rules', 'The game changed while you played. Reload the page; this score can\'t be counted.');
    const m = RUN_RE.exec(String(b.run ?? ''));
    if (!m || typeof b.moves !== 'string' || !b.moves || b.moves.length > MAX_TAPE) throw new ScoreError(400, 'run', 'This is not a game that was started here.');
    const text = m.slice(1, 4).join('.');
    if (!crypto.timingSafeEqual(Buffer.from(m[4], 'hex'), Buffer.from(await sign(text), 'hex'))) throw new ScoreError(400, 'run', 'This is not a game that was started here.');
    const t = now();
    const age = t - parseInt(m[2], 36);
    if (age > RUN_LASTS_MS) throw new ScoreError(410, 'late', 'That game was started more than six hours ago.');
    const played = replay(Number(m[1]), b.moves, b.learn === true);
    if (!played.ok) throw new ScoreError(422, 'replay', 'The server played your moves again and they don\'t fit the game.');
    if (played.ticks * STEP * 1000 > age + EARLY_MS) throw new ScoreError(422, 'time', 'That game took longer than the time since it was started.');
    const g = played.game;
    if (g.why !== 'home' || g.score <= START.purse) throw new ScoreError(422, 'home', 'Only a player who came home richer gets on the board.');
    if (!(await board.claim(m[3]))) throw new ScoreError(409, 'used', 'That game is on the board already.');
    const entry = { id: m[3].slice(0, 12), name, cents: g.score, streets: g.depth, right: g.log.filter((l) => l.ok).length, shops: g.log.length, at: t };
    try { await board.add([dayOf(t), 'all'], entry); } catch (err) { await board.release(m[3]).catch(() => {}); throw err; }
    cached = null;
    const placed = await list();
    const place = (l) => { const i = l.scores.findIndex((c) => c <= entry.cents); return i < 0 ? null : l.scores.filter((c) => c > entry.cents).length + 1; };
    return { saved: { name, cents: entry.cents, streets: entry.streets, right: entry.right, shops: entry.shops }, place: { today: place(placed.today), all: place(placed.all) }, scores: placed };
  }
  return { list, start, save, get durable() { return board.durable; } };
}

module.exports = { createGameScores, memoryScoreStore, redisScoreStore, ScoreError, KEEP };
