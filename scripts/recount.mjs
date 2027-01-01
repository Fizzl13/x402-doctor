#!/usr/bin/env node
// Recount one day of the x402 Trust Index yourself: read the day's records, rebuild their Merkle root, and compare it
// with the one registered on Concordium mainnet that day. Node 18 or newer, nothing to install, nothing sent.
//
//   node recount.mjs 2026-12-31                                   downloads the day's file
//   node recount.mjs 2026-12-31 trust-records-2026-12-31.ndjson.gz  uses a file you already have
//
// Leaf: sha256(0x00 || the line). Node: sha256(0x01 || left || right); an odd node at the end of a level moves up.
// The same root says that no record was changed, added or removed since that day, not that each test was right.
// The chain is read through Concordium's public wallet proxy; look the transaction up in any explorer to be sure of it.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const ACCOUNT = '3t4YnWTTYwqLNQHcrYvE5bQWtgkfx8gMNwwm1dRbi61ofFURpp'; // registers the day's root, and nothing else
const PROXY = 'https://wallet-proxy.mainnet.concordium.software';
const FILES = 'https://github.com/Fizzl13/x402-doctor/releases/download';
const sha = (...parts) => { const h = createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };

export function rootOf(lines) {
  let level = lines.map((line) => sha(Buffer.from([0]), line));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? sha(Buffer.from([1]), level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return level[0].toString('hex');
}

// What one transaction registered: { day, root, count }, or null when it is something else. Three forms: 45 bytes until
// 5 Dec 2026, one line of text on 6 Dec, JSON from 7 Dec.
export function anchorOf(hex) {
  const b = Buffer.from(String(hex || ''), 'hex');
  if (b.length === 45 && b.toString('latin1', 0, 5) === 'FZTI\x01') {
    const d = String(b.readUInt32BE(5));
    return { day: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`, root: b.toString('hex', 9, 41), count: b.readUInt32BE(41) };
  }
  if (b[0] !== 0x78 || b[1] !== b.length - 2) return null;
  const text = b.toString('utf8', 2);
  const m = /^FZTI\/2 x402 Trust Index (\d{4}-\d{2}-\d{2}): (\d+) records, root ([0-9a-f]{64})\./.exec(text);
  if (m) return { day: m[1], root: m[3], count: Number(m[2]) };
  try {
    const o = JSON.parse(text);
    return o.index === 'x402 Trust Index' && o.FZTI ? { day: o.day, root: o.root, count: o.records } : null;
  } catch { return null; }
}

// The first registration of that day (if there ever were two, the first one counts), newest transactions first.
export async function onChain(day, { fetchImpl = fetch, limit = 1000 } = {}) {
  const past = new Date(Date.parse(`${day}T00:00:00Z`) - 7 * 864e5).toISOString().slice(0, 10); // a day can be registered late
  let from = '', found = null;
  for (let page = 0; page < 50; page++) {
    const res = await fetchImpl(`${PROXY}/v1/accTransactions/${ACCOUNT}?order=d&limit=${limit}${from}`);
    if (!res.ok) throw new Error(`Concordium's wallet proxy answered ${res.status}`);
    const txs = (await res.json()).transactions || [];
    for (const t of txs) {
      if (t.details?.type !== 'registerData' || t.details.outcome !== 'success' || t.origin?.type !== 'self') continue;
      const a = anchorOf(t.details.registeredData);
      if (a?.day === day) found = { ...a, tx: t.transactionHash };
      if (a && a.day < past) return found;
    }
    if (txs.length < limit) return found;
    from = `&from=${txs.at(-1).id}`;
  }
  return found;
}

export async function main(argv, { fetchImpl = fetch, log = console.log } = {}) {
  const [day, file] = argv;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) { log('usage: node recount.mjs YYYY-MM-DD [file]   (days from 2026-11-11)'); return 2; }
  let gz;
  if (file) gz = readFileSync(file);
  else {
    const url = `${FILES}/trust-records-${day.slice(0, 7)}/trust-records-${day}.ndjson.gz`;
    log(`reading ${url}`);
    const res = await fetchImpl(url);
    if (!res.ok) { log(`no file for ${day} (HTTP ${res.status}); a day's file follows its anchor by a few hours`); return 2; }
    gz = Buffer.from(await res.arrayBuffer());
  }
  const lines = gunzipSync(gz).toString('utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (!lines.length) { log('the file is empty'); return 1; }
  const root = rootOf(lines);
  log(`records in the file   ${lines.length}`);
  log(`root of the records   ${root}`);
  const a = await onChain(day, { fetchImpl });
  if (!a) { log(`nothing registered on Concordium for ${day}`); return 1; }
  log(`records on chain      ${a.count}`);
  log(`root on chain         ${a.root}`);
  log(`transaction           ${a.tx}`);
  const same = a.root === root && a.count === lines.length;
  log(same ? 'SAME: these are the records that were registered that day.' : 'DIFFERENT: these are not the records that were registered that day.');
  return same ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
