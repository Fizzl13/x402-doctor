#!/usr/bin/env node
// The live seller list (lib/seller-list.js) from the published Trust Index files. No key, no payment, nothing on
// chain: it writes a file. Publishing its root is a separate step with the list updater's key.
//
//   node scripts/seller-list.js --dir trust-data --previous prev.json --out seller-list.json   build it (daily scan)
//   node scripts/seller-list.js --dir trust-data --previous prev.json --out seller-list.json --retest <address,...>
//          test these sellers again now (at most 20 of their endpoints each, an unpaid request per endpoint, as the
//          daily scan does), so a seller that repaired its code doesn't wait for tomorrow's scan
//   node scripts/seller-list.js --list seller-list.json --why <payout address>                 where one seller stands
//   node scripts/seller-list.js --list seller-list.json --proof <payout address>               token account and proof
//          (against this file; for the list on chain, which has more accounts: scripts/publish-seller-list.js --proof)
//   --chain xlayer with any of these: the list of X Layer (contracts/agent-vault) instead of Solana's; no --retest there yet
//   --first instead of --previous: a list without memory, its past days taken from the index. Only ever done once
//          (lib/seller-list-first.json); doing it again would forget which addresses are new.
const fs = require('node:fs');
const path = require('node:path');
const { readIndexDir } = require('../lib/index-files');
const { buildSellerList, proofFor, retestVerdict, endpointsOf, CHAINS } = require('../lib/seller-list');

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
// A list this large is not a list of sellers any more. GitHub refuses files over 100 MB, and one would stop the whole
// daily publish.
const MAX_BYTES = 40e6;

async function loadSanctions() {
  const { createSanctions } = require('../lib/sanctions');
  const sanctions = createSanctions();
  if (!(await sanctions.ready({ waitMs: 30000 }))) throw new Error('the sanctions list could not be loaded: no list now');
  return sanctions;
}

async function retest(entries, payTos, addresses, state, sanctions) {
  const { scan } = require('../lib/trust-scan');
  const { createSafeFetch } = require('../lib/safe-fetch');
  const passed = [];
  for (const a of addresses) {
    const mine = endpointsOf(entries, payTos, a, { state });
    if (!mine.length) { console.log(`${a}: no endpoint in the index pays this address`); continue; }
    const results = await scan(mine.map((r) => ({ key: r.url, url: r.url, method: r.m, ...(r.probe ? { probe: r.probe } : {}) })), {
      sanctions, safeFetch: createSafeFetch({ allowPrivate: false, timeoutMs: 10000 }), rpcUrl: process.env.SOLANA_RPC_URL || undefined,
    });
    const v = retestVerdict(results, a);
    console.log(`${a}: ${v.good} of ${v.tested} endpoints payable on Solana now: ${v.ok ? 'passed' : 'not passed (changes nothing)'}`);
    if (v.ok) passed.push(a);
  }
  return passed;
}

async function main() {
  const name = arg('chain', 'solana'), chain = Object.hasOwn(CHAINS, name) ? CHAINS[name] : null;
  if (!chain) throw new Error(`--chain is ${Object.keys(CHAINS).join(' or ')}`);
  if (arg('retest') && name !== 'solana') throw new Error('--retest is for the Solana list');
  const listFile = arg('list');
  if (listFile && arg('why')) {
    const list = read(listFile), why = arg('why');
    const row = list.sellers.find((s) => s.pay_to === why) || list.off.find((s) => s.pay_to === why);
    console.log(row ? JSON.stringify({ listed: !row.reason, index_day: list.index_day, ...row, rule: list.rule }, null, 2) : `no endpoint in the index pays this address on ${chain.name}`);
    return;
  }
  if (listFile) {
    const p = proofFor(read(listFile), arg('proof'));
    if (!p) { console.error('not on the list'); process.exit(1); }
    console.log(JSON.stringify(p, null, 2));
    return;
  }
  const dir = arg('dir', 'trust-data');
  const index = readIndexDir(dir);
  if (!index?.resources) throw new Error(`no index in ${dir}`);
  const payTos = read(path.join(dir, `paytos-${name}.json`)).pay_tos;
  const first = process.argv.includes('--first');
  if (Boolean(arg('previous')) === first) throw new Error('name the previous list (--previous), or --first for a list without memory');
  const previous = first ? null : read(arg('previous'));
  const entries = Object.values(index.resources);
  const sanctions = await loadSanctions();
  const retested = arg('retest') ? await retest(entries, payTos, arg('retest').split(',').map((a) => a.trim()).filter(Boolean), previous?.state, sanctions) : [];
  const list = await buildSellerList({ entries, days: index.days, payTos, previous, retested, chain, screen: (a) => Boolean(sanctions.check(a)?.listed) });
  const reasons = {};
  for (const s of list.off) reasons[s.reason] = (reasons[s.reason] || 0) + 1;
  const was = new Set(Object.keys(previous?.state || {}).filter((a) => previous.state[a].on));
  const is = new Set(list.sellers.map((s) => s.pay_to));
  console.log(`seller list of ${list.index_day}: ${list.total} on, ${list.off.length} off ${JSON.stringify(reasons)}${previous ? `; ${[...is].filter((a) => !was.has(a)).length} came on, ${[...was].filter((a) => !is.has(a)).length} dropped off` : ''}; root ${list.root}`);
  // Half the list gone in a day needs a look, but the list still goes out: a seller already had three failed days before
  // it dropped, and holding on to an old list would keep the bad ones on it.
  if (was.size >= 20 && list.total < was.size / 2) console.log(`::warning::the seller list shrank from ${was.size} to ${list.total}`);
  const text = JSON.stringify(list);
  if (text.length > MAX_BYTES) throw new Error(`the list file would be ${Math.round(text.length / 1e6)} MB: not written`);
  if (arg('out')) fs.writeFileSync(arg('out'), text);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
