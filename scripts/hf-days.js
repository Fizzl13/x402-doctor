// The Trust Index day files (lib/trust-days.js) for the Hugging Face dataset: puts every file the dataset doesn't have
// yet in <out>/days, and the recount script next to them. .github/workflows/hf-sync.yml uploads the folder.
//   node scripts/hf-days.js --dataset x402Fizzl/x402-trust-index --out hf
//
// From 31 December 2026 on. The days before hold delivery results of nohumans.directory, which ended the copying of its
// catalogue on 30 December: what was published stays where it was (the GitHub releases), new versions of this dataset
// hold none. A file that can't be fetched is left for the next day; it never holds up the rest of the dataset.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const FIRST = '2026-12-31';
const REPO = 'Fizzl13/x402-doctor';
const NAME = /^trust-records-(\d{4}-\d{2}-\d{2})\.ndjson\.gz$/;

const nameOf = (day) => `trust-records-${day}.ndjson.gz`;
// A delivery result of nohumans.directory in a record is a list. A seller can offer a network called "dn", which makes
// a text under that name in `pt`; that is not one.
const NOHUMANS = /^\["(?:[^"\\]|\\.)*",\{[^\n]*"dn":\[/m;

async function getJson(url, { fetchImpl, token, missing = null, pause }) {
  for (let tries = 1; ; tries++) {
    try {
      const res = await fetchImpl(url, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(60000) });
      if (res.status === 404 && missing) return missing;
      if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
      return await res.json();
    } catch (err) {
      if (tries === 3) throw err;
      await pause(tries * 5000);
    }
  }
}

async function dayFiles({ dataset, out, fetchImpl = fetch, githubToken, log = console, pause = (ms) => new Promise((done) => { setTimeout(done, ms); }) }) {
  const there = new Set((await getJson(`https://huggingface.co/api/datasets/${dataset}/tree/main/days?limit=1000`, { fetchImpl, missing: [], pause })).map((f) => path.posix.basename(f.path)));
  let releases = [];
  try { releases = await getJson(`https://api.github.com/repos/${REPO}/releases?per_page=100`, { fetchImpl, token: githubToken, pause }); } catch (err) { log.warn(`::warning::no new day files: ${err.message}`); }
  const files = releases.filter((r) => r.tag_name.startsWith('trust-records-')).flatMap((r) => r.assets).filter((a) => a.state === 'uploaded' && NAME.exec(a.name)?.[1] >= FIRST && !there.has(a.name));
  if (!files.length && !there.size) return [];
  fs.mkdirSync(path.join(out, 'days'), { recursive: true });
  const added = [];
  for (const a of files.sort((x, y) => (x.name < y.name ? -1 : 1))) {
    try {
      const res = await fetchImpl(a.browser_download_url, { signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const gz = Buffer.from(await res.arrayBuffer());
      const text = zlib.gunzipSync(gz).toString('utf8'); // whole, or this throws
      if (NOHUMANS.test(text)) throw new Error('holds delivery results of nohumans.directory');
      fs.writeFileSync(path.join(out, 'days', a.name), gz);
      added.push(a.name);
    } catch (err) { log.warn(`::warning::${a.name} not added: ${err.message}`); }
  }
  // The card tells about the day files when this script is there (scripts/hf-export.js), with the first day as its example.
  if (there.has(nameOf(FIRST)) || added.includes(nameOf(FIRST))) fs.copyFileSync(path.join(__dirname, 'recount.mjs'), path.join(out, 'recount.mjs'));
  return added;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const arg = (name) => argv[argv.indexOf(`--${name}`) + 1];
  const added = await dayFiles({ dataset: arg('dataset'), out: arg('out'), githubToken: env.GITHUB_TOKEN });
  console.log(added.length ? `hf-days: ${added.length} day file(s): ${added.join(', ')}` : 'hf-days: no new day file');
}

if (require.main === module) main().catch((err) => console.log(`::warning::day files left out: ${err.message}`));
module.exports = { dayFiles };
