#!/usr/bin/env node
// The live seller list (lib/seller-list.js) from the published Trust Index files. No key, no payment, nothing on
// chain: it writes a file. Publishing its root is a separate step with the list updater's key.
//
//   node scripts/seller-list.js --dir trust-data --previous prev.json --out seller-list.json   build it (daily scan)
//   node scripts/seller-list.js --dir trust-data --why <payout address>                        where one seller stands
//   node scripts/seller-list.js --dir trust-data --previous prev.json --out seller-list.json --retest <address,...>
//          test these sellers again now (at most 20 of their endpoints each, an unpaid request per endpoint, as the
//          daily scan does), so a seller that repaired its code doesn't wait for tomorrow's scan
//   node scripts/seller-list.js --list seller-list.json --proof <payout address>               token account and proof
const fs = require('node:fs');
const path = require('node:path');
const { readIndexDir } = require('../lib/index-files');
const { buildSellerList, proofFor, retestVerdict, endpointsOf, RULE } = require('../lib/seller-list');

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const readIf = (file) => (file && fs.existsSync(file) ? read(file) : null);

async function retest(entries, payTos, addresses) {
  const { scan } = require('../lib/trust-scan');
  const { createSafeFetch } = require('../lib/safe-fetch');
  const { createSanctions } = require('../lib/sanctions');
  const sanctions = createSanctions();
  // Without the sanctions list a retest could let a sanctioned address back in: then there is none.
  if (!(await sanctions.ready({ waitMs: 30000 }))) throw new Error('the sanctions list could not be loaded: no retest now');
  const out = {};
  for (const a of addresses) {
    const mine = endpointsOf(entries, payTos, a);
    if (!mine.length) { console.log(`${a}: no endpoint in the index pays this address`); continue; }
    const results = await scan(mine.map((r) => ({ key: r.url, url: r.url, method: r.m, ...(r.probe ? { probe: r.probe } : {}) })), {
      sanctions, safeFetch: createSafeFetch({ allowPrivate: false, timeoutMs: 10000 }), rpcUrl: process.env.SOLANA_RPC_URL || undefined,
    });
    const v = retestVerdict(results, a);
    console.log(`${a}: ${v.good} of ${v.tested} endpoints payable now${v.ok === null ? ' (not enough answers: counts for nothing)' : v.ok ? ': good' : ': failed'}`);
    if (v.ok !== null) out[a] = v.ok;
  }
  return out;
}

async function main() {
  const listFile = arg('list');
  if (listFile) {
    const p = proofFor(read(listFile), arg('proof'));
    if (!p) { console.error('not on the list'); process.exit(1); }
    console.log(JSON.stringify(p, null, 2));
    return;
  }
  const dir = arg('dir', 'trust-data');
  const index = readIndexDir(dir);
  if (!index?.resources) throw new Error(`no index in ${dir}`);
  const payTos = read(path.join(dir, 'paytos-solana.json')).pay_tos;
  const previous = readIf(arg('previous'));
  const entries = Object.values(index.resources);
  const again = arg('retest') ? await retest(entries, payTos, arg('retest').split(',').map((a) => a.trim()).filter(Boolean)) : {};
  const list = await buildSellerList({ entries, days: index.days, payTos, seen: previous?.seen || null, retests: again });
  const why = arg('why');
  if (why) {
    const row = list.sellers.find((s) => s.pay_to === why) || list.off.find((s) => s.pay_to === why);
    console.log(row ? JSON.stringify({ listed: !row.reason, ...row, rule: RULE }, null, 2) : 'no endpoint in the index pays this address on Solana');
    return;
  }
  const reasons = {};
  for (const s of list.off) reasons[s.reason] = (reasons[s.reason] || 0) + 1;
  const was = new Set((previous?.sellers || []).map((s) => s.pay_to));
  const is = new Set(list.sellers.map((s) => s.pay_to));
  console.log(`seller list of ${list.index_day}: ${list.total} on, ${list.off.length} off ${JSON.stringify(reasons)}${previous ? `; ${[...is].filter((a) => !was.has(a)).length} came on, ${[...was].filter((a) => !is.has(a)).length} dropped off` : ''}; root ${list.root}`);
  // Half the list gone in a day is a broken scan or index, not half the market: keep the old list and say so.
  if (was.size >= 20 && list.total < was.size / 2) throw new Error(`the list would shrink from ${was.size} to ${list.total}: not written`);
  if (arg('out')) fs.writeFileSync(arg('out'), JSON.stringify(list));
}

main().catch((err) => { console.error(err.message); process.exit(1); });
