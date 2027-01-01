// The Trust Index records of every anchored day, kept as public files, so anyone can recount a day that has passed.
// The trust-data branch holds only the latest day (it is rewritten by each scan). One file per day, on a GitHub release
// per month (tag trust-records-2026-12): trust-records-2026-12-31.ndjson.gz, one line per record, sorted by key, each
// line exactly the text the anchor's leaf is the hash of (lib/trust-proof.js). scripts/recount.mjs is the recount.
//
// A file is published only when its records give the root and the count that are on chain for that day, and a published
// file is never replaced. The records come from the commit of that day's scan. Nothing points at that commit once the
// next scan is published, but GitHub names it in the branch's push history and still serves it for a while: that is
// also how the days before this existed (from 11 Nov 2026, the first anchor) are filled in.

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { chainAnchors, readRecords, levelsOf } = require('./trust-proof');

const API = 'https://api.github.com';
const UPLOADS = 'https://uploads.github.com';
const REPO = 'Fizzl13/x402-doctor';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const NOT_THERE = /^trust-data (has no index\/meta\.json|index\/\S+ is missing)$/; // readRecords, on a 404
const RECENT_DAYS = 7; // a day this recent must still have its commit; an older one GitHub may have cleaned up
const dayAfter = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const tagOf = (day) => `trust-records-${day.slice(0, 7)}`;
const fileOf = (day) => `trust-records-${day}.ndjson.gz`;
const urlOf = (day, repo = REPO) => `https://github.com/${repo}/releases/download/${tagOf(day)}/${fileOf(day)}`;

function rootOf(lines) {
  if (!lines.length) throw new Error('no records');
  const leaves = Buffer.alloc(lines.length * 32);
  lines.forEach((json, i) => crypto.createHash('sha256').update(Buffer.from([0])).update(json, 'utf8').digest().copy(leaves, i * 32));
  return levelsOf(leaves).at(-1).toString('hex');
}

function releaseText(month, repo = REPO) {
  return [
    'The records of the x402 Trust Index, one file per day: one line per listed endpoint, with its 30-day history, verdict, codes, price, networks and payout-address fingerprints.',
    '',
    `All records of a day go under one Merkle root, and that root is registered on Concordium mainnet the same day. To recount a day yourself (Node 18 or newer, nothing to install):`,
    '',
    '```',
    `curl -fsSLO https://raw.githubusercontent.com/${repo}/master/scripts/recount.mjs`,
    `node recount.mjs ${month}-${month === '2026-11' ? '11' : '01'}`,
    '```',
    '',
    'The same root means that no record was changed, added or removed since that day. It does not say that each test was right.',
    '',
    'Each line is `[endpoint, record]`: `h` the history (one letter a day, oldest first: g go, c caution, n no_go, x error, - not listed), `v` the verdict, `c` the codes, `p` the price in USD, `n` the networks, `m` the method, `pt` a fingerprint of the payout address per network (the first 32 characters of its SHA-256; 10 in older records), `dp` and `dn` the last purchase two others made there.',
    '',
    'CC BY 4.0, with credit to "x402 Trust Index by x402 Doctor (fizzl.eu)", https://x402-doctor.fizzl.eu/trust. `dp` is from PayAPI Market (https://payapi.market). `dn` is from nohumans.directory (https://nohumans.directory), published here as it was on the day itself, under CC BY 4.0; days after 30 December 2026 have none.',
  ].join('\n');
}

function createTrustDays({ token, repo = REPO, fetchImpl = fetch, anchors = (o) => chainAnchors({ fetchImpl, ...o }), now = () => Date.now(), log = console } = {}) {
  async function api(path, { method = 'GET', body, base = API, type = 'application/json', missing = false } = {}) {
    const res = await fetchImpl(`${base}/repos/${repo}${path}`, {
      method,
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': type } : {}) },
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(120000),
    });
    if (missing && res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub ${method} ${path.split('?')[0]}: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
    return res.status === 204 ? null : res.json();
  }

  const releases = new Map(); // tag -> { id, assets } | null
  async function releaseOf(tag) {
    if (!releases.has(tag)) {
      const r = await api(`/releases/tags/${tag}`, { missing: true });
      releases.set(tag, r ? { id: r.id, assets: await api(`/releases/${r.id}/assets?per_page=100`) } : null);
    }
    return releases.get(tag);
  }
  const uploaded = (release, day) => Boolean(release?.assets.some((a) => a.name === fileOf(day) && a.state === 'uploaded'));

  // The commits the scans of the last hundred pushes made, by the day they were pushed, newest first.
  async function commitsByDay() {
    const out = new Map();
    for (const a of await api('/activity?ref=refs/heads/trust-data&per_page=100')) {
      const day = String(a.timestamp || '').slice(0, 10);
      if (!DAY.test(day) || !/^[0-9a-f]{40}$/.test(a.after || '') || /^0+$/.test(a.after)) continue;
      out.set(day, [...(out.get(day) || []), a.after]);
    }
    return out;
  }

  // The day's records as one gzipped file, from the first commit that gives what the chain says. The error's `gone` says
  // that GitHub has no commit with that day any more; a fault of any other kind is not that.
  async function build(anchor, commits) {
    const tried = [];
    let gone = true;
    for (const commit of commits) {
      try {
        const rec = await readRecords({ fetchImpl, data: `https://raw.githubusercontent.com/${repo}/${commit}/` });
        if (rec.day !== anchor.day) { tried.push(`${commit.slice(0, 7)} holds ${rec.day}`); continue; }
        const root = rootOf(rec.lines);
        if (root !== anchor.root || rec.count !== anchor.count) { tried.push(`${commit.slice(0, 7)} gives ${root.slice(0, 12)}… (${rec.count}), the chain has ${anchor.root.slice(0, 12)}… (${anchor.count})`); gone = false; continue; }
        return { gz: zlib.gzipSync(rec.lines.join('\n') + '\n', { level: 9 }), commit, count: rec.count };
      } catch (err) { tried.push(`${commit.slice(0, 7)}: ${err.message}`); if (!NOT_THERE.test(err.message)) gone = false; }
    }
    throw Object.assign(new Error(tried.length ? tried.join('; ') : 'no commit of that day in the push history'), { gone });
  }

  async function publish(day, gz) {
    const tag = tagOf(day);
    let release = await releaseOf(tag);
    if (!release) {
      const [y, m] = day.split('-');
      const r = await api('/releases', { method: 'POST', body: JSON.stringify({ tag_name: tag, name: `Trust Index records, ${MONTHS[Number(m) - 1]} ${y}`, body: releaseText(day.slice(0, 7), repo), prerelease: true, make_latest: 'false' }) });
      release = { id: r.id, assets: [] };
      releases.set(tag, release);
    }
    // An upload that broke off leaves its name behind without a file.
    for (const a of release.assets.filter((x) => x.name === fileOf(day) && x.state !== 'uploaded')) await api(`/releases/assets/${a.id}`, { method: 'DELETE', missing: true });
    const a = await api(`/releases/${release.id}/assets?name=${fileOf(day)}`, { method: 'POST', base: UPLOADS, body: gz, type: 'application/gzip' });
    if (a.state !== 'uploaded' || a.size !== gz.length) {
      await api(`/releases/assets/${a.id}`, { method: 'DELETE', missing: true });
      throw new Error(`the upload of ${fileOf(day)} is ${a.state}, ${a.size} of ${gz.length} bytes`);
    }
    release.assets.push(a);
  }

  // Every anchored day that has no file yet, oldest first. `gone` holds the older days GitHub has no records of any more,
  // `failed` every other day that didn't work.
  async function run({ dryRun = false } = {}) {
    const done = [], failed = [], gone = [];
    const missing = [];
    for (const a of (await anchors({ limit: 1000 })).slice().reverse()) if (!uploaded(await releaseOf(tagOf(a.day)), a.day)) missing.push(a);
    if (!missing.length) return { done, failed, gone };
    const commits = await commitsByDay();
    for (const anchor of missing) {
      try {
        const { gz, commit, count } = await build(anchor, [...(commits.get(anchor.day) || []), ...(commits.get(dayAfter(anchor.day)) || [])]); // a scan can end after midnight
        if (!dryRun) await publish(anchor.day, gz);
        done.push(anchor.day);
        log.info?.(`${anchor.day}: ${count} records, root ${anchor.root.slice(0, 12)}… as on chain, ${(gz.length / 1e6).toFixed(1)} MB from ${commit.slice(0, 7)}${dryRun ? ' (dry run, not published)' : ''}`);
      } catch (err) {
        const recent = now() - Date.parse(`${anchor.day}T00:00:00Z`) < RECENT_DAYS * 864e5;
        (err.gone && !recent ? gone : failed).push(anchor.day);
        log.warn?.(`${anchor.day}: ${err.message}`);
      }
    }
    return { done, failed, gone };
  }

  return { run };
}

module.exports = { createTrustDays, tagOf, fileOf, urlOf, rootOf, releaseText };
