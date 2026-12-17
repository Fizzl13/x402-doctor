#!/usr/bin/env node
// Pre-draw for a blind cross-check of the weekly spot-buy (see lib/spot-buy.js drawBlind).
//
//   node scripts/spot-buy-blind.js --index trust-data/index.json --date 2026-12-20 [--cap 0.05] [--no-probe]
//
// Picks one endpoint the spot-buy could buy (same eligible pool), at random with the seed "blind:<date>", so anyone
// can redraw it from the same index. Prints the URL, the HTTP method the 402 answers to (one unpaid request, nothing
// is paid), and the line to register it for the run on that date: SPOT_BUY_BLIND="<date> <url>".
const { drawBlind, DEFAULTS, LIMITS } = require('../lib/spot-buy');
const { readIndexFile } = require('../lib/index-files');
const { probe402 } = require('../lib/diagnose');
const { createSafeFetch } = require('../lib/safe-fetch');

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };

async function main() {
  const date = arg('date');
  const capUsd = Math.min(Number(arg('cap', process.env.SPOT_BUY_MAX_USD || DEFAULTS.capUsd)) || DEFAULTS.capUsd, LIMITS.capUsd);
  const index = readIndexFile(arg('index', 'trust-data/index.json'));
  const pick = drawBlind(index, { date, capUsd });
  if (!pick) throw new Error('no eligible endpoint in this index');
  let method = pick.method;
  if (!process.argv.includes('--no-probe')) {
    const probe = await probe402(pick.url, createSafeFetch({ allowPrivate: false, timeoutMs: 15000 }), [], pick.method || null).catch(() => null);
    method = probe?.method || method;
  }
  console.log(JSON.stringify({ date, index_date: index.days?.at(-1) ?? null, seed: pick.seed, url: pick.url, method: method || null, price_usd: pick.price_usd, host: pick.host }, null, 2));
  console.log(`\nRegister it for the run: SPOT_BUY_BLIND="${date} ${pick.url}"`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
