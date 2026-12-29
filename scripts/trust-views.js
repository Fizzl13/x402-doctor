#!/usr/bin/env node
// After the daily scan and its categories step: the Trust Index as small precomputed files (lib/trust-views.js),
// which the Doctor reads instead of loading the whole index (lib/trust-reader.js).
//
//   node scripts/trust-views.js --dir trust-data

const fs = require('fs');
const path = require('path');
const { buildViews } = require('../lib/trust-views');
const { readIndexDir } = require('../lib/index-files');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}
const read = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};

async function main() {
  const dir = arg('dir', 'trust-data');
  const index = readIndexDir(dir);
  if (!index?.resources) throw new Error(`no index in ${dir}`);
  const files = await buildViews({ index, categories: read(path.join(dir, 'categories.json')), submitted: read(path.join(dir, 'submitted.json')), homes: read(path.join(dir, 'homes.json')) });
  let bytes = 0;
  for (const [rel, value] of files) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = JSON.stringify(value);
    fs.writeFileSync(file, text);
    bytes += text.length;
  }
  const meta = files.get('views/meta.json');
  const parted = Object.entries(meta.network_parts || {}).map(([key, n]) => `${key} in ${n}`).join(', ');
  console.log(`views: ${files.size} files, ${Math.round(bytes / 1e6)} MB; ${meta.networks.length} network views${parted ? ` (parts: ${parted})` : ''}; summary of ${meta.summary.resources} resources`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
