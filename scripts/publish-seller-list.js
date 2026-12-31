#!/usr/bin/env node
// Puts the day's seller list on chain (lib/list-publisher.js). Run by .github/workflows/limits-list.yml after the scan.
//
//   node scripts/publish-seller-list.js --list seller-list.json             publish it, when the chain needs it
//   node scripts/publish-seller-list.js --list seller-list.json --dry-run   check everything, send nothing
//   node scripts/publish-seller-list.js --address                           the robot's address, for the list's admin
//   node scripts/publish-seller-list.js --list seller-list.json --proof <payout address or token account>
//          the proof for the root on chain (no key needed), for a v3 policy and (trust) for a v4 one; an error when the
//          chain has another list than this file
//   --urgent   the blocklist just changed: when this file can't be published, pause the list on chain
//
// LIST_UPDATER_KEY: the updater's key, 32 random bytes as 64 hex characters. Never printed.
// LIMITS_CLUSTER (devnet), LIMITS_RPC_URL and LIMITS_LIST: another cluster, node or list.
const fs = require('node:fs');
const { CLUSTERS, decodeList } = require('../lib/limits-policy');
const { signerFrom, placesFor, treeFor, proofsFor, unknownBlocked, createRpc, publishList } = require('../lib/list-publisher');

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const has = (name) => process.argv.includes(`--${name}`);
const summary = (text) => { if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`); };

async function main() {
  const cluster = process.env.LIMITS_CLUSTER || 'devnet';
  const cfg = CLUSTERS[cluster]?.v3;
  if (!cfg) throw new Error(`no seller list on ${cluster}`);
  let file = arg('list') ? fs.readFileSync(arg('list'), 'utf8') : null;
  try { file = JSON.parse(file); } catch (err) { console.log(`::warning::the list file is not JSON: ${err.message}`); file = {}; }
  const list = process.env.LIMITS_LIST || cfg.lists[0];
  const rpc = createRpc({ url: process.env.LIMITS_RPC_URL || CLUSTERS[cluster].rpcUrl });
  if (has('proof')) {
    if (!file?.sellers) throw new Error('name the list file (--list)');
    const want = arg('proof'), places = placesFor(file, { cluster }), tree = treeFor(places), root = tree.at(-1)[0].toString('hex');
    const { value } = await rpc('getAccountInfo', [list, { encoding: 'base64', commitment: 'confirmed' }]);
    const live = value?.owner === cfg.program ? decodeList(list, value.data[0]) : null;
    if (live?.root !== root) throw new Error(live?.paused ? 'the list on chain is paused' : 'the list on chain is not the one of this file (and this checkout): get the latest of both');
    const at = (account) => places.findIndex((p) => p.account === account);
    const i = at(want) >= 0 ? at(want) : at(file.sellers.find((s) => s.pay_to === want)?.token_account);
    if (i < 0) { console.error('not on the list'); process.exit(1); }
    const { days, v3, v4 } = proofsFor(places, i, tree), hex = (proof) => proof.map((p) => p.toString('hex'));
    console.log(JSON.stringify({ token_account: places[i].account, root, proof: hex(v3), trust: { good_days: days, proof: hex(v4) } }, null, 2));
    return;
  }
  const signer = await signerFrom(process.env.LIST_UPDATER_KEY);
  if (has('address')) { console.log(`::notice title=Robot address::${signer.address}`); return; }
  if (!file) throw new Error('name the list file (--list)');
  for (const a of unknownBlocked(file)) console.log(`::warning::${a} is on the blocklist, but no seller in this file has that payout address or token account: is it right?`);
  const r = await publishList({
    file, signer, cluster, program: cfg.program, list, rpc, dryRun: has('dry-run'), urgent: has('urgent'), log: console.log,
  });
  if (r.before.total >= 20 && r.total < r.before.total / 2) console.log(`::warning::the list on chain goes from ${r.before.total} to ${r.total} sellers`);
  if (r.status === 'paused' || r.status === 'would_pause') {
    const text = `${r.why}. The list on ${cluster} ${r.status === 'paused' ? 'is paused because a seller was blocked: nobody is paid until a new scan' : 'would be paused because a seller was blocked'}${r.signature ? ` (transaction ${r.signature})` : ''}`;
    summary(text);
    throw new Error(text);
  }
  // For the job that asks for the second signature under this version.
  if (!has('dry-run') && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `sequence=${r.sequence}\nroot=${r.root}\n`);
  const line = { published: `Update ${r.sequence} is on ${cluster}`, up_to_date: `Update ${r.sequence} on ${cluster} already has this list`, would_publish: `Dry run: update ${r.sequence} would go on ${cluster}` }[r.status];
  console.log(`::notice title=Seller list::${line}: ${r.total} sellers of the scan of ${r.index_day}, root ${r.root.slice(0, 16)}…${r.signature ? `, transaction ${r.signature}` : ''}`);
  summary(`${line}: **${r.total} sellers** of the scan of ${r.index_day} (was ${r.before.total}).${r.signature ? ` [Transaction](https://explorer.solana.com/tx/${r.signature}?cluster=${cluster})` : ''}`);
}

main().catch((err) => { console.error(`::error::${err.message}`); process.exit(1); });
