// Reviews of Fizzl's own services by the agents that use them: feedback in the ERC-8004 Reputation Registry on Base,
// one registered agent per service. Read-only and free (GET /api/v1/reviews); fizzl.eu shows it as stars.
//
// Where it comes from:
// - The list, with each review's file URI, its replies and its transaction, from 8004scan's index
//   (api.8004scan.io), because the review's text lives in the NewFeedback event, not in contract storage.
// - The score and whether it was revoked, from the Reputation Registry itself (readAllFeedback): an index entry the
//   contract doesn't have, or has revoked, is left out. If the chain can't be read, the index is used and the answer
//   says so (checked_on_chain: false).
// - The text, from the review's own file (feedbackURI; a data: URI inline, an https: one fetched, at most 64 KB, and
//   checked against feedbackHash when that is set).
//
// Stars: a review's value on a 0-100 scale (ERC-8004's "starred" convention), shown as 0-5 stars in half stars.
// Measurements that aren't ratings (response time, uptime, revenues, yes/no checks) are listed but don't count.
// A review that names a payment (proofOfPayment in its file) is marked with that payment and a link to it.
const { createPublicClient, http, parseAbi, keccak256, toBytes } = require('viem');
const { base } = require('viem/chains');
const { createSafeFetch } = require('./safe-fetch');

const REPUTATION_REGISTRY = '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63';
const INDEX = 'https://api.8004scan.io/api/v1';
const SERVICES = [
  { service: 'x402-doctor', name: 'x402 Doctor', agentId: 97519, url: 'https://x402-doctor.fizzl.eu' },
  { service: 'presign-guard', name: 'presign-guard', agentId: 97520, url: 'https://presign-guard.fizzl.eu' },
  { service: 'ichimoku-signal', name: 'Ichimoku Signal', agentId: 97522, url: 'https://ichimoku-signal.fizzl.eu' },
  { service: 'fizzl-buy', name: 'Fizzl Buy', agentId: 988891, url: 'https://buy.fizzl.eu' },
];
const MEASURES = new Set(['responsetime', 'blocktimefreshness', 'revenues', 'tradingyield', 'reachable', 'ownerverified', 'uptime']);
const ABI = parseAbi([
  'function getClients(uint256 agentId) view returns (address[])',
  'function readAllFeedback(uint256 agentId, address[] clientAddresses, string tag1, string tag2, bool includeRevoked) view returns (address[] clients, uint64[] feedbackIndexes, int128[] values, uint8[] valueDecimals, string[] tag1s, string[] tag2s, bool[] revokedStatuses)',
]);

// The value as a number (value / 10^decimals); null when it doesn't parse.
function valueOf(value, decimals) {
  const v = Number(value) / 10 ** Number(decimals || 0);
  return Number.isFinite(v) ? v : null;
}
// 0-5 stars in half stars for a 0-100 rating; null when it isn't one.
function starsOf(value, decimals, tag1) {
  const v = valueOf(value, decimals);
  if (v === null || v < 0 || v > 100) return null;
  if (MEASURES.has(String(tag1 || '').toLowerCase())) return null;
  return Math.round((v / 20) * 2) / 2;
}

// The review file: a data: URI decoded, an https: URI fetched (64 KB, 5 s; anyone can write one,
// so never from a private address: lib/safe-fetch.js) and checked against the hash when given.
async function readFile(uri, hash, fetchFile) {
  const s = String(uri || '');
  try {
    if (s.startsWith('data:')) {
      const comma = s.indexOf(',');
      const meta = s.slice(5, comma);
      const body = s.slice(comma + 1);
      const text = /;base64/i.test(meta) ? Buffer.from(body, 'base64').toString('utf8') : decodeURIComponent(body);
      return JSON.parse(text);
    }
    const url = s.startsWith('ipfs://') ? `https://ipfs.io/ipfs/${s.slice(7)}` : s;
    if (!/^https:\/\//.test(url)) return null;
    const res = await fetchFile(url);
    if (res.status !== 200 || res.truncated) return null;
    const buf = Buffer.from(res.text);
    const h = String(hash || '').toLowerCase();
    if (/^0x[0-9a-f]{64}$/.test(h) && !/^0x0+$/.test(h) && !s.startsWith('ipfs://') && keccak256(buf).toLowerCase() !== h) return { _hashMismatch: true };
    return JSON.parse(buf.toString('utf8'));
  } catch { return null; }
}

// What the reviewer wrote, and who they say they are, from the file (and the index's comment).
function textOf(item, file) {
  const said = [item?.comment, file?.comment, file?.text, file?.review, file?.message, file?.summary].find((x) => typeof x === 'string' && x.trim());
  if (said) return String(said).trim().slice(0, 600);
  // A test-purchase receipt (Lumi's shape: { delivery: { outcome, http_status, latency_ms, source } }).
  const receipt = file && Object.values(file).find((v) => v && typeof v === 'object' && v.delivery && typeof v.delivery === 'object');
  const d = receipt?.delivery || file?.delivery;
  if (d) {
    const bits = [d.outcome ? `Test purchase: ${d.outcome}` : 'Test purchase', d.http_status ? `HTTP ${d.http_status}` : null, Number.isFinite(d.latency_ms) ? `${(d.latency_ms / 1000).toFixed(1)} s` : null];
    return `${bits.filter(Boolean).join(', ')}${d.source ? ` · ${d.source}` : ''}`;
  }
  return null;
}
function reviewerOf(item, file) {
  const receipt = file && Object.values(file).find((v) => v && typeof v === 'object' && v.issuer && typeof v.issuer === 'object');
  return item?.user?.username || item?.user?.ens || receipt?.issuer?.name || file?.reviewer || file?.clientName || null;
}
const EXPLORERS = {
  'xrpl:0': (tx) => `https://livenet.xrpl.org/transactions/${tx}`,
  'eip155:8453': (tx) => `https://basescan.org/tx/${tx}`,
  '8453': (tx) => `https://basescan.org/tx/${tx}`,
  base: (tx) => `https://basescan.org/tx/${tx}`,
};
function paymentOf(file) {
  const p = file?.proofOfPayment;
  if (!p || typeof p !== 'object' || !p.txHash) return null;
  const chain = String(p.chain ?? p.network ?? p.chainId ?? '');
  const link = EXPLORERS[chain]
    || (chain.startsWith('solana:') ? (tx) => `https://solscan.io/tx/${tx}` : null)
    || (chain === 'stellar:pubnet' ? (tx) => `https://stellar.expert/explorer/public/tx/${tx}` : null)
    || (chain.startsWith('algorand:') ? (tx) => `https://allo.info/tx/${tx}` : null);
  return { chain: chain || null, tx: String(p.txHash), from: p.fromAddress ? String(p.fromAddress) : null, explorer: link ? link(String(p.txHash)) : null };
}
function repliesOf(item) {
  const list = Array.isArray(item?.replies) ? item.replies : [];
  return list.map((r) => ({
    by: r?.responder_address || r?.user?.address || r?.responder || null,
    text: [r?.comment, r?.text, r?.response, r?.content].find((x) => typeof x === 'string' && x.trim()) || null,
    uri: r?.response_uri || r?.responseURI || null,
    at: r?.created_at || r?.submitted_at || null,
  })).filter((r) => r.text || r.uri);
}

function createAgentReviews({ fetchImpl = globalThis.fetch, fetchFile = createSafeFetch({ timeoutMs: 5000, maxBodyBytes: 64 * 1024 }), rpc = process.env.BASE_RPC_URL || 'https://mainnet.base.org', readChain = null, now = () => Date.now(), ttlMs = 10 * 60 * 1000 } = {}) {
  const client = readChain ? null : createPublicClient({ chain: base, transport: http(rpc, { timeout: 15000 }) });
  const chainOf = readChain || (async (agentId) => {
    const clients = await client.readContract({ address: REPUTATION_REGISTRY, abi: ABI, functionName: 'getClients', args: [BigInt(agentId)] });
    if (!clients.length) return new Map();
    const [cl, idx, values, decs, t1, t2, revoked] = await client.readContract({ address: REPUTATION_REGISTRY, abi: ABI, functionName: 'readAllFeedback', args: [BigInt(agentId), clients, '', '', true] });
    return new Map(cl.map((c, i) => [`${c.toLowerCase()}:${idx[i]}`, { value: String(values[i]), decimals: Number(decs[i]), tag1: t1[i], tag2: t2[i], revoked: revoked[i] }]));
  });
  const json = async (url) => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(10000), headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`8004scan HTTP ${res.status}`);
    return res.json();
  };
  async function indexed(agentId) {
    const agent = await json(`${INDEX}/agents/8453/${agentId}`);
    const items = [];
    for (let offset = 0; offset < 500; offset += 100) {
      const page = await json(`${INDEX}/feedbacks?agent_id=${encodeURIComponent(agent.id)}&limit=100&offset=${offset}`);
      items.push(...(page.items || []));
      if (!page.items?.length || items.length >= (page.total ?? 0)) break;
    }
    return items;
  }
  async function forService(s) {
    const [items, chain] = await Promise.all([indexed(s.agentId), chainOf(s.agentId).then((m) => m, () => null)]);
    const reviews = [];
    for (const it of items) {
      const key = `${String(it.user_address || it.user?.address || '').toLowerCase()}:${it.feedback_index}`;
      const onChain = chain ? chain.get(key) : null;
      if (chain && (!onChain || onChain.revoked)) continue; // not on the contract, or revoked there
      if (!chain && it.is_revoked) continue;
      const value = onChain ? onChain.value : String(it.value);
      const decimals = onChain ? onChain.decimals : Number(it.value_decimals || 0);
      const tag1 = onChain ? onChain.tag1 : it.tag1;
      const tag2 = onChain ? onChain.tag2 : it.tag2;
      const file = it.offchain_data && typeof it.offchain_data === 'object' ? it.offchain_data : await readFile(it.feedback_uri, it.feedback_hash, fetchFile);
      const bad = file?._hashMismatch === true;
      reviews.push({
        stars: starsOf(value, decimals, tag1),
        value: valueOf(value, decimals),
        tag1: tag1 || null,
        tag2: tag2 || null,
        text: bad ? null : textOf(it, file),
        reviewer: { address: it.user_address || it.user?.address || null, name: bad ? null : reviewerOf(it, file) },
        payment: bad ? null : paymentOf(file),
        endpoint: it.endpoint || null,
        at: it.submitted_at || it.created_at || null,
        tx: it.transaction_hash || null,
        explorer: it.transaction_hash ? `https://basescan.org/tx/${it.transaction_hash}` : null,
        file_check: bad ? 'hash mismatch: text not shown' : undefined,
        replies: repliesOf(it),
      });
    }
    reviews.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const rated = reviews.filter((r) => r.stars !== null);
    const stars = rated.length ? Math.round((rated.reduce((n, r) => n + r.stars, 0) / rated.length) * 10) / 10 : null;
    return {
      service: s.service, name: s.name, url: s.url,
      agent: { chain: 'eip155:8453', registry: REPUTATION_REGISTRY, id: s.agentId, page: `https://www.8004scan.io/agents/base/${s.agentId}` },
      stars, count: rated.length, with_payment: reviews.filter((r) => r.payment).length,
      checked_on_chain: Boolean(chain),
      reviews,
    };
  }
  let cache = { at: 0, value: null, inflight: null };
  async function all() {
    if (cache.value && now() - cache.at < ttlMs) return cache.value;
    cache.inflight ??= (async () => {
      const services = [];
      for (const s of SERVICES) services.push(await forService(s).catch((err) => ({ service: s.service, name: s.name, url: s.url, error: String(err?.message || err).slice(0, 160), stars: null, count: 0, reviews: [] })));
      const value = {
        updated: new Date(now()).toISOString(),
        how: 'ERC-8004 Reputation Registry feedback on Base for each Fizzl service\'s agent: the list and texts from 8004scan, the scores and revocations from the contract. Stars: a 0-100 value as 0-5 stars. Review one: giveFeedback on the registry (not as the agent\'s owner), tag1 "starred", value 0-100, a feedback file with your text in "comment" and the payment in "proofOfPayment".',
        services,
      };
      cache = { at: now(), value, inflight: null };
      return value;
    })().finally(() => { cache.inflight = null; });
    return cache.inflight;
  }
  return { all, forService, SERVICES };
}

module.exports = { createAgentReviews, starsOf, valueOf, readFile, textOf, paymentOf, SERVICES, REPUTATION_REGISTRY };
