// Recourse: what a buyer can do when it pays and gets nothing, as the seller declares it. x402 itself has no refunds,
// disputes or delivery confirmation; these are the conventions sellers use today, read from the 402 and the seller's
// site, never enforced by Doctor:
//   - signed offers (x402 Offer and Receipt extension, merged spec): the seller signs the terms in accepts[], so a
//     buyer holds evidence of what was offered. Checked: the EIP-712 signature, that it names the same terms as the
//     accepts entry, and who signed (payTo itself, or a key the seller's did:web document lists, spec §4.5.1);
//   - signed receipts after payment (same extension: info.receipt declared in the 402);
//   - a refund promise at /.well-known/x402-refund (draft x402-foundation/x402#4731): terms, scope, ES256 signature
//     against /.well-known/x402-refund-keys.json;
//   - delivery recovery (draft #4774): extensions["delivery-recovery"], re-fetch a paid deliverable by payment proof;
//   - escrow: an "auth-capture" option holds funds in the commerce-payments escrow, refundable until refundDeadline.
// Every field is the seller's own statement: a promise is not a refund.

const crypto = require('node:crypto');

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const lower = (s) => String(s ?? '').toLowerCase();
const MAX_DOC = 64 * 1024;

let sdk = null;
const offerReceipt = () => (sdk ??= require('@x402/extensions/offer-receipt'));

// Seller files change rarely; one read per URL per 10 minutes (a 404 too), so repeated checks of one site stay cheap.
// Kept as text, and no more than MAX_KEPT characters of it together: read as JSON, one such file can take 40 times its
// size in memory.
const CACHE_MS = 10 * 60 * 1000;
const MAX_KEPT = 4 * 1024 * 1024;
const cache = new Map(); // url -> { at, text }, oldest first
let kept = 0;
const fresh = (entry) => entry.at > Date.now() - CACHE_MS;
function drop(url) {
  kept -= cache.get(url)?.text?.length ?? 0;
  cache.delete(url);
}
function keep(url, text) {
  drop(url);
  cache.set(url, { at: Date.now(), text });
  kept += text?.length ?? 0;
  for (const [oldest, entry] of cache) {
    if (fresh(entry) && kept <= MAX_KEPT && cache.size <= 2000) return;
    drop(oldest);
  }
}
async function getJson(safeFetch, url) {
  let entry = cache.get(url);
  if (!entry || !fresh(entry)) {
    entry = { text: await readText(safeFetch, url) };
    keep(url, entry.text);
  }
  try { return entry.text ? JSON.parse(entry.text) : null; } catch { return null; }
}

async function readText(safeFetch, url) {
  try {
    const res = await safeFetch(url, { method: 'GET', headers: { accept: 'application/json' } });
    if (!res || res.status !== 200) return null;
    const text = typeof res.text === 'function' ? await res.text() : res.text; // Doctor's own fetch has it as a string
    return text.length > MAX_DOC ? null : text;
  } catch {
    return null;
  }
}

// The did:web document of the resource's host: EIP-155 accounts it lists (blockchainAccountId eip155:<id>:0x…).
async function didAccounts(origin, safeFetch) {
  const doc = await getJson(safeFetch, `${origin}/.well-known/did.json`);
  const methods = doc && Array.isArray(doc.verificationMethod) ? doc.verificationMethod : [];
  return new Set(methods.map((m) => /^eip155:\d+:(0x[0-9a-fA-F]{40})$/.exec(String(m?.blockchainAccountId || ''))?.[1]?.toLowerCase()).filter(Boolean));
}

const sameTerms = (offer, accept) => offer && accept
  && lower(offer.scheme) === lower(accept.scheme) && lower(offer.network) === lower(accept.network)
  && lower(offer.asset) === lower(accept.asset) && lower(offer.payTo) === lower(accept.payTo)
  && String(offer.amount) === String(accept.amount ?? accept.maxAmountRequired);

// An offer's resourceUrl names this resource: the URL asked for or (same origin) the 402's resource.url, by origin and path
// (a query string or a trailing slash does not make it another resource). The resourceUrl is signed; without this an
// offer signed for another endpoint of the seller, with the same price and payTo, would count as evidence here.
const resourceKey = (u) => { try { const x = new URL(String(u)); return `${x.origin.toLowerCase()}${x.pathname.replace(/\/+$/, '') || '/'}`; } catch { return null; } };
const forThisResource = (offerUrl, refs) => { const k = resourceKey(offerUrl); return Boolean(k) && refs.some((r) => resourceKey(r) === k); };

// unread: the 402 has more options than Doctor reads (checkEnvelope), so an offer may be for one of those.
async function signedOffers(challenge, resourceUrl, origin, safeFetch, now, unread) {
  const ext = challenge?.extensions?.['offer-receipt'];
  const offers = ext && ext.info && Array.isArray(ext.info.offers) ? ext.info.offers.slice(0, 32) : [];
  const receipts = Boolean(ext && ext.info && ext.info.receipt && typeof ext.info.receipt === 'object');
  if (!offers.length) return { offers: null, receipts };
  const accepts = Array.isArray(challenge.accepts) ? challenge.accepts : [];
  // The 402's resource.url is not signed, so it counts only on the origin that was asked (a seller that names its
  // canonical path there); another origin replaying the 402 and its offers does not get them as evidence.
  const sameOrigin = (u) => { try { return new URL(String(u)).origin.toLowerCase() === new URL(resourceUrl).origin.toLowerCase(); } catch { return false; } };
  const refs = [resourceUrl, ...(sameOrigin(challenge?.resource?.url) ? [challenge.resource.url] : [])];
  const out = { count: offers.length, verified: 0, authorized: 0, evidence: 0, jws: 0, problems: [] };
  let did = null;
  for (const [i, o] of offers.entries()) {
    if (o?.format === 'jws') { out.jws++; continue; }
    if (o?.format !== 'eip712' || !o.payload) { out.problems.push({ offer: i, problem: 'unknown_format' }); continue; }
    let v;
    try { v = await offerReceipt().verifyOfferSignatureEIP712(o); } catch { out.problems.push({ offer: i, problem: 'bad_signature' }); continue; }
    out.verified++;
    // acceptIndex is outside the signed payload, so it is a hint: when the entry it points at has other terms, the entry
    // whose terms the signed payload names is the one it belongs to.
    const hinted = Number.isInteger(o.acceptIndex) && o.acceptIndex >= 0 && sameTerms(o.payload, accepts[o.acceptIndex]) ? o.acceptIndex : -1;
    const idx = hinted >= 0 ? hinted : accepts.findIndex((a) => sameTerms(o.payload, a));
    if (idx < 0 && !unread) out.problems.push({ offer: i, problem: 'terms_differ', accept_index: Number.isInteger(o.acceptIndex) ? o.acceptIndex : null });
    if (!forThisResource(o.payload.resourceUrl, refs)) out.problems.push({ offer: i, problem: 'other_resource', resource_url: String(o.payload.resourceUrl ?? '').slice(0, 200) || null });
    if (o.payload.validUntil && Number(o.payload.validUntil) > 0 && Number(o.payload.validUntil) < now) out.problems.push({ offer: i, problem: 'expired' });
    const signer = lower(v.signer);
    const clean = !out.problems.some((p) => p.offer === i);
    let ok = ADDR.test(String(o.payload.payTo)) && signer === lower(o.payload.payTo);
    if (!ok) { did ??= await didAccounts(origin, safeFetch); ok = did.has(signer); }
    if (!ok) { out.problems.push({ offer: i, problem: 'signer_not_authorized', signer: v.signer }); continue; }
    out.authorized++;
    // Evidence of the terms: an authorized signer, terms that match an accepts entry, this resource, and not expired.
    if (clean) out.evidence++;
  }
  return { offers: out, receipts };
}

// Canonical JSON with sorted keys and no whitespace (the #4731 draft; equal to RFC 8785 for its ASCII fields).
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}

const inList = (list, value, cmp = (a, b) => lower(a) === lower(b)) => !Array.isArray(list) || list.some((x) => cmp(x, value));

async function refundPromise(resourceUrl, challenge, safeFetch, now) {
  const u = new URL(resourceUrl);
  const doc = await getJson(safeFetch, `${u.origin}/.well-known/x402-refund`);
  if (!doc || doc.kind !== 'x402.refund-promise.v1') return null;
  const terms = doc.terms && typeof doc.terms === 'object' ? doc.terms : {};
  const scope = doc.scope && typeof doc.scope === 'object' ? doc.scope : doc;
  const until = doc.valid_until ? Date.parse(doc.valid_until) : NaN;
  const accepts = Array.isArray(challenge?.accepts) ? challenge.accepts : [];
  const covers = accepts.some((a) => inList(scope.payees, a.payTo) && inList(scope.networks, a.network) && inList(scope.assets, a.asset))
    && inList(scope.hosts, u.host) && inList(scope.paths, u.pathname, (p, path) => path === p || path.startsWith(`${String(p).replace(/\/$/, '')}/`));
  let signature = 'unsigned';
  if (doc.signed === true && doc.alg === 'ECDSA-P256-SHA256' && typeof doc.signature === 'string') {
    const keys = await getJson(safeFetch, `${u.origin}/.well-known/x402-refund-keys.json`);
    const jwk = keys && Array.isArray(keys.keys) ? keys.keys.find((k) => k && k.kid === doc.key_id && k.kty === 'EC' && k.crv === 'P-256') : null;
    if (!jwk) signature = 'key_not_found';
    else {
      const { signed: _s, alg: _a, key_id: _k, signature: sig, ...body } = doc;
      try {
        const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' });
        signature = crypto.verify('sha256', Buffer.from(canonical(body), 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')) ? 'valid' : 'invalid';
      } catch { signature = 'invalid'; }
    }
  }
  const remedy = terms.remedy && typeof terms.remedy === 'object' ? terms.remedy : {};
  return {
    url: `${u.origin}/.well-known/x402-refund`,
    covers_this_payment: covers,
    expired: Number.isFinite(until) ? until < now * 1000 : false,
    signature,
    basis: typeof terms.basis === 'string' ? terms.basis.slice(0, 40) : null,
    window_days: Number.isFinite(terms.window_days) ? terms.window_days : null,
    remedy: typeof remedy.type === 'string' ? remedy.type.slice(0, 40) : null,
    percent: Number.isFinite(remedy.percent) ? remedy.percent : null,
  };
}

function deliveryRecovery(challenge) {
  const info = challenge?.extensions?.['delivery-recovery']?.info;
  if (!info || typeof info !== 'object') return null;
  return { version: info.version ?? null, window_seconds: Number.isFinite(info.recoveryWindowSeconds) ? info.recoveryWindowSeconds : null };
}

function escrow(challenge, now) {
  const accepts = Array.isArray(challenge?.accepts) ? challenge.accepts : [];
  return accepts.flatMap((a, index) => (a?.scheme === 'auth-capture' && a.extra && Number.isSafeInteger(a.extra.refundDeadline)
    ? [{ index, network: a.network, refund_deadline: a.extra.refundDeadline, capture_deadline: Number.isSafeInteger(a.extra.captureDeadline) ? a.extra.captureDeadline : null, open: a.extra.refundDeadline > now }]
    : []));
}

async function recourseOf(challenge, resourceUrl, { safeFetch, now = Math.floor(Date.now() / 1000), unread = false } = {}) {
  if (!challenge) return null;
  const origin = new URL(resourceUrl).origin;
  const [{ offers, receipts }, promise] = await Promise.all([
    signedOffers(challenge, resourceUrl, origin, safeFetch, now, unread).catch(() => ({ offers: null, receipts: false })),
    refundPromise(resourceUrl, challenge, safeFetch, now).catch(() => null),
  ]);
  const recovery = deliveryRecovery(challenge);
  const held = escrow(challenge, now);
  // Evidence is an offer signed by the payTo or a did.json signer: a recovered signer alone proves nothing (any key, or
  // a forged signature, recovers to some address). Escrow counts only while its refund deadline is ahead.
  const open = held.filter((e) => e.open);
  const any = Boolean((offers && offers.evidence) || receipts || (promise && promise.covers_this_payment && !promise.expired) || recovery || open.length);
  return {
    any,
    signed_offers: offers,
    signed_receipts: receipts,
    refund_promise: promise,
    delivery_recovery: recovery,
    escrow: open.length ? open : null,
    escrow_closed: held.length > open.length ? held.filter((e) => !e.open) : null,
  };
}

// One line for people and agents: what the seller declares, never more.
function describe(r) {
  if (!r || !r.any) return 'The seller declares no recourse: no signed offer or receipt, no refund promise, no delivery recovery and no escrow. If a paid call brings nothing, the payment stays with the seller.';
  const parts = [];
  if (r.signed_offers && r.signed_offers.evidence) parts.push(`signs its offers (${r.signed_offers.authorized}/${r.signed_offers.count} by an authorized key), so you hold evidence of the terms`);
  if (r.signed_receipts) parts.push('signs a receipt after payment');
  if (r.refund_promise && r.refund_promise.covers_this_payment && !r.refund_promise.expired) parts.push(`publishes a refund promise (${r.refund_promise.basis || 'basis not given'}${r.refund_promise.window_days ? `, ${r.refund_promise.window_days} days` : ''}${r.refund_promise.remedy ? `, ${r.refund_promise.remedy}${r.refund_promise.percent ? ` ${r.refund_promise.percent}%` : ''}` : ''}; signature ${r.refund_promise.signature})`);
  if (r.delivery_recovery) parts.push(`lets you re-fetch a paid deliverable${r.delivery_recovery.window_seconds ? ` for ${Math.round(r.delivery_recovery.window_seconds / 3600)} h` : ''} (delivery-recovery draft)`);
  if (r.escrow) parts.push(`offers escrow (auth-capture): refundable by the seller until ${new Date(r.escrow[0].refund_deadline * 1000).toISOString().slice(0, 10)}`);
  return `The seller ${parts.join('; ')}. These are the seller's own statements; Doctor does not enforce them.`;
}

module.exports = { recourseOf, describe, canonical, sameTerms, clearCache: () => { cache.clear(); kept = 0; }, cached: () => ({ files: cache.size, characters: kept }) };
