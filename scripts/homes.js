#!/usr/bin/env node
// Which sellers have a web page at their own address (lib/homes.js), for the doors in Trust City. Run by
// .github/workflows/trust-scan.yml before the views are built.
//
//   node scripts/homes.js --dir trust-data [--previous prev-homes.json] [--max 800] [--minutes 8]
//
// Writes <dir>/homes.json. Read-only towards the sellers: one GET of the front page (a second one, of www., when there is
// none), with the scan's User-Agent.
'use strict';

const fs = require('fs');
const path = require('path');
const { readIndexDir } = require('../lib/index-files');
const { politeFetch } = require('../lib/trust-scan');
const { createSafeFetch } = require('../lib/safe-fetch');
const { refreshHomes } = require('../lib/homes');
const { siteOf } = require('../lib/site');

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };

// The sellers with an endpoint that was checked today.
function sitesOf(index) {
  const sites = new Set();
  for (const r of Object.values(index?.resources || {})) {
    if (!/[gcnx]$/.test(r?.h || '')) continue;
    try { sites.add(siteOf(new URL(r.url).hostname.toLowerCase())); } catch { /* not an address */ }
  }
  return [...sites];
}

async function main() {
  const dir = arg('dir', 'trust-data');
  const index = readIndexDir(dir);
  if (!index?.resources) throw new Error('no index');
  const sites = sitesOf(index);
  const fetcher = politeFetch(createSafeFetch({ allowPrivate: false, timeoutMs: 8000, maxBodyBytes: 2_000_000 }));
  const { homes, checked, doors } = await refreshHomes(readJson(arg('previous', '')), sites, {
    fetch: fetcher, date: new Date().toISOString().slice(0, 10), max: Number(arg('max', '800')), until: Date.now() + Number(arg('minutes', '8')) * 60_000,
  });
  const file = path.join(dir, 'homes.json');
  fs.writeFileSync(`${file}.new`, JSON.stringify(homes));
  fs.renameSync(`${file}.new`, file); // whole or not at all
  console.log(`sellers ${sites.length}, looked at ${checked}, known ${Object.keys(homes.sites).length}, with a web page ${doors}`);
}

if (require.main === module) main().then(() => process.exit(0)).catch((err) => { console.error(err.message); process.exit(1); });

module.exports = { sitesOf };
