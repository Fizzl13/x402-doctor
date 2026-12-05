#!/usr/bin/env node
// Declared hosting regions in the Trust Index (run by .github/workflows/trust-scan.yml after the merge): for a
// rotating share of today's payable hosts, the region each seller declares in its /.well-known/x402
// ("hosting_region") or its OpenAPI (info["x-hosting-region"]) (lib/hosting-region.js).
//
//   node scripts/hosting-regions.js --dir trust-data [--previous prev-regions.json] [--max 800]
//
// Writes <dir>/regions.json. Read-only towards the sellers: two GETs per host at most, the scan's User-Agent.
'use strict';

const fs = require('fs');
const path = require('path');
const { readIndexDir } = require('../lib/index-files');
const { politeFetch } = require('../lib/trust-scan');
const { createSafeFetch } = require('../lib/safe-fetch');
const { refreshRegions } = require('../lib/hosting-region');

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };

// The hosts of resources whose last check was payable (go or caution).
function payableHosts(index) {
  const hosts = new Set();
  for (const r of Object.values(index?.resources || {})) {
    if (r?.last?.verdict !== 'go' && r?.last?.verdict !== 'caution') continue;
    try { hosts.add(new URL(r.url).host); } catch { /* skip */ }
  }
  return [...hosts];
}

async function main() {
  const dir = arg('dir', 'trust-data');
  const index = readIndexDir(dir);
  if (!index?.resources) throw new Error('no index');
  const previous = readJson(arg('previous', '')) || readJson(path.join(dir, 'regions.json')) || {};
  const hosts = payableHosts(index);
  const fetcher = politeFetch(createSafeFetch({ allowPrivate: false, timeoutMs: 8000, maxBodyBytes: 2_000_000 }));
  const { regions, checked, declared } = await refreshRegions(previous, hosts, { fetch: fetcher, date: new Date().toISOString().slice(0, 10), max: Number(arg('max', '800')) });
  fs.writeFileSync(path.join(dir, 'regions.json'), JSON.stringify(regions));
  const counts = {};
  for (const v of Object.values(regions.hosts)) if (v.region) counts[v.region] = (counts[v.region] || 0) + 1;
  console.log(`payable hosts ${hosts.length}, checked today ${checked}, known ${Object.keys(regions.hosts).length}, declaring a region ${declared}: ${JSON.stringify(counts)}`);
}

if (require.main === module) main().catch((err) => { console.error(err.message); process.exit(1); });

module.exports = { payableHosts };
