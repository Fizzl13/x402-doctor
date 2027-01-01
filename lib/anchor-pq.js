// The post-quantum cosignature over a day's anchored root (PQ step 2c, Frits 17 Dec 2026 "Ja, bouw PQ 2c").
// concordium-next's daily anchors (tools/trust-anchor, PQ step 2a) put pq_cosignature, an ML-DSA-65 signature over
// "agent-os-pq-attestation-v1:<root>", in anchors/<day>.json (Trust Index, FZTI) and anchors/deliveries/<day>.json
// (deliveries, FZDL). That repository is private, so Doctor serves the cosignature here, checked against the root in
// the same file, for anyone to verify without us (Agent OS verifyPqArtifactCosignature(root, prefix, envelope)).
// It reads the files with ANCHOR_DISPATCH_TOKEN (Contents: read on concordium-next, already used by the anchor watch).
// Without the token: off. Never returns anything but the anchor file's public fields.
const { verifyPqCosignature, pqBinding } = require('./pq-cosign');
const { parseAnchor } = require('./trust-proof');
const { parseAnchorHex } = require('./delivery-proof');

// What the registered bytes (the anchor file's "data", the exact bytes sent on chain) say about the cosignature: from
// PQ step 2b the line carries pq = sha256(root || signature); before that it has none.
function onChainOf(kind, file, env) {
  const parsed = typeof file?.data === 'string' ? (kind === 'delivery' ? parseAnchorHex(file.data) : parseAnchor(file.data)) : null;
  if (!parsed) return null;
  if (!parsed.pq) return { version: parsed.version, pq: null, binds: null, note: 'this line was registered before the on-chain binding (PQ step 2b)' };
  const expect = pqBinding(file.root, env?.signatureBase64Url);
  return { version: parsed.version, pq: parsed.pq, binds: parsed.pq === expect && parsed.root === file.root };
}

const API = 'https://api.github.com';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
// 2026-13-45 is no date, and Node reads 30 February as 2 March.
const realDay = (day) => DAY.test(day) && !Number.isNaN(Date.parse(day)) && new Date(day).toISOString().startsWith(day);
// The first day with an anchor file, per kind.
const FIRST = { trust: '2026-11-11', delivery: '2026-12-16' };
// Why a day has no anchor file. "Yet" only while one can still come: the Trust Index is anchored on the day itself and
// deliveries the day after, sometimes hours late, so from the second day after it the answer is that there is none.
function noFile(kind, day, at) {
  if (day < FIRST[kind]) return `no anchor for this day: the first one is of ${FIRST[kind]}`;
  const daysAgo = Math.floor(at / DAY_MS) - Date.parse(day) / DAY_MS;
  if (daysAgo < 0) return 'this day is still to come (days are in UTC)';
  return daysAgo < 2 ? 'no anchor file for this day yet' : 'this day has no anchor';
}
const HIT_MS = 24 * 60 * 60 * 1000;
const MISS_MS = 10 * 60 * 1000;

function createAnchorCosignatures({ token, repo = 'Fizzl13/concordium-next', ref = 'main', fetchImpl = globalThis.fetch, now = () => Date.now(), trustedKeyIds = null } = {}) {
  const cache = new Map(); // `${kind}:${day}` -> { at, value }
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github.raw+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'x402-doctor' };
  const pathOf = (kind, day) => (kind === 'delivery' ? `anchors/deliveries/${day}.json` : `anchors/${day}.json`);
  // { kind, day, root, tx, pq_cosignature, check } for a day whose anchor file has a cosignature; { kind, day,
  // pq_cosignature: null, reason } when it has none (yet); null when GitHub could not be asked.
  async function get(kind, day) {
    if (!token) return null;
    if (kind !== 'trust' && kind !== 'delivery') throw Object.assign(new Error('kind must be "trust" or "delivery"'), { status: 400 });
    if (!realDay(String(day))) throw Object.assign(new Error('day must be YYYY-MM-DD'), { status: 400 });
    const key = `${kind}:${day}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < (hit.value.pq_cosignature ? HIT_MS : MISS_MS)) return hit.value;
    let res;
    try { res = await fetchImpl(`${API}/repos/${repo}/contents/${pathOf(kind, day)}?ref=${ref}`, { headers, signal: AbortSignal.timeout(15_000) }); } catch { return null; }
    let value;
    if (res.status === 404) value = { kind, day, pq_cosignature: null, reason: noFile(kind, day, now()) };
    else if (!res.ok) return null;
    else {
      let file;
      try { file = JSON.parse(await res.text()); } catch { return null; }
      const root = typeof file?.root === 'string' && /^[0-9a-f]{64}$/.test(file.root) ? file.root : null;
      const env = file?.pq_cosignature && typeof file.pq_cosignature === 'object' ? file.pq_cosignature : null;
      if (!root || !env) value = { kind, day, root, tx: file?.tx ?? null, pq_cosignature: null, reason: root ? 'this day was anchored without a post-quantum cosignature (before 18 Dec 2026, or without PQ_ANCHOR_SEED)' : 'no root that day' };
      else {
        const check = verifyPqCosignature(env, root, { trustedKeyIds });
        value = { kind, day, root, tx: file.tx ?? null, pq_cosignature: env, check, on_chain: onChainOf(kind, file, env) };
      }
    }
    cache.set(key, { at: now(), value });
    return value;
  }
  return { enabled: Boolean(token), get };
}

module.exports = { createAnchorCosignatures };
