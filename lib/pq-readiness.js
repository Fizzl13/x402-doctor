// Post-quantum readiness of an x402 seller, read without paying:
// - TLS: does its HTTPS endpoint agree on a post-quantum key exchange? We offer only X25519MLKEM768 (hybrid ML-KEM-768,
//   the group browsers and Cloudflare use); a handshake that completes means the server supports it, a handshake
//   failure alert means it does not (it would fall back to a classical group for a normal client). This is the part
//   that protects what an agent sends and receives today against "harvest now, decrypt later".
// - Receipts: does its 402 offer x402 receipts or offers signed with ML-DSA-65 (x402-foundation/x402#4599)?
// The probe connects to the same host and port as the resource, through the same private-address guard as every
// fetch (guardedLookup), sends no request, and needs OpenSSL 3.5 (Node 24); elsewhere it answers 'unknown'.
const net = require('node:net');
const tls = require('node:tls');
const { guardedLookup } = require('./safe-fetch');
const { NETWORKS } = require('./networks');

const PQ_GROUP = 'X25519MLKEM768';
const PQ_ALGS = new Set(['ML-DSA-65', 'ML-DSA-87', 'ML-DSA-44']);

function probePqTls(rawUrl, { timeoutMs = 6000, lookup = guardedLookup, connect = tls.connect } = {}) {
  let u;
  try { u = new URL(String(rawUrl)); } catch { return Promise.resolve({ status: 'unknown', reason: 'not a URL' }); }
  if (u.protocol !== 'https:') return Promise.resolve({ status: 'classical', reason: 'not served over HTTPS' });
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port || 443);
  return new Promise((resolve) => {
    let done = false;
    const finish = (r, socket) => { if (done) return; done = true; try { socket && socket.destroy(); } catch { /* closed */ } resolve(r); };
    let socket;
    try {
      socket = connect({ host, port, servername: net.isIP(host) ? undefined : host, ecdhCurve: PQ_GROUP, rejectUnauthorized: false, lookup, ALPNProtocols: ['http/1.1'] }, () => finish({ status: 'pq', group: PQ_GROUP, protocol: socket.getProtocol() }, socket));
    } catch (err) {
      return finish({ status: 'unknown', reason: `this server cannot test it (${String(err.message).slice(0, 80)})` });
    }
    socket.setTimeout(timeoutMs, () => finish({ status: 'unknown', reason: 'no TLS answer in time' }, socket));
    socket.on('error', (err) => {
      const msg = String(err && err.message || '');
      // Alert 40 handshake_failure (or 47/71) on a group the server lacks: it negotiates classical key exchange only.
      if (/alert (handshake failure|illegal parameter|insufficient security)|SSL alert number (40|47|71)|no suitable key share|wrong version number|unsupported protocol/i.test(msg)) return finish({ status: 'classical', reason: 'the server does not accept a post-quantum key exchange' }, socket);
      finish({ status: 'unknown', reason: (err && (err.code || err.name)) || 'connection failed' }, socket);
    });
  });
}

// ML-DSA-signed receipts or offers declared in the 402 (x402#4599): a receipt alternative or receipt/offer in JWS
// whose header alg is ML-DSA-*.
function pqReceiptsOf(challenge) {
  const info = challenge && challenge.extensions && challenge.extensions['offer-receipt'] && challenge.extensions['offer-receipt'].info;
  if (!info || typeof info !== 'object') return { receipts: false, offers: false };
  const r = info.receipt || {};
  const algOfJws = (s) => { try { return JSON.parse(Buffer.from(String(s).split('.')[0], 'base64url').toString('utf8')).alg; } catch { return null; } };
  const receipts = PQ_ALGS.has(r.alg) || (Array.isArray(r.alternatives) && r.alternatives.some((a) => a && a.format === 'jws' && PQ_ALGS.has(a.alg)));
  const offers = Array.isArray(info.offers) && info.offers.some((o) => o && o.format === 'jws' && PQ_ALGS.has(algOfJws(o.signature)));
  return { receipts, offers };
}

// accepts entries on a network where the payer's transaction itself can carry a post-quantum signature: Solana Edgenet
// (ML-DSA-44 typed signers, SIMD-0759, a test cluster) and Algorand (Falcon-1024 accounts, with a caveat while x402's
// Algorand facilitator code refuses them).
function pqPaymentNetworksOf(challenge) {
  const accepts = Array.isArray(challenge && challenge.accepts) ? challenge.accepts : [];
  const seen = new Map(); // keyed by the network entry, so the short and full Algorand ids count once
  for (const a of accepts) {
    const n = a && NETWORKS[a.network];
    if (n && Array.isArray(n.pqSignatures) && !seen.has(n)) seen.set(n, { network: a.network, name: n.name, signatures: n.pqSignatures, testnet: Boolean(n.testnet), ...(n.pqPayerRefused && { caveat: n.pqPayerRefused }) });
  }
  return [...seen.values()];
}

function describe(tlsResult, signed, payNets = []) {
  const parts = [];
  if (tlsResult.status === 'pq') parts.push(`TLS agrees on a post-quantum key exchange (${PQ_GROUP}): what agents send and receive here stays private against "harvest now, decrypt later"`);
  else if (tlsResult.status === 'classical') parts.push(`TLS uses a classical key exchange only: traffic recorded today could be decrypted by a future quantum computer (${tlsResult.reason})`);
  else parts.push(`post-quantum TLS not checked (${tlsResult.reason})`);
  if (signed.receipts || signed.offers) parts.push(`signs x402 ${[signed.offers && 'offers', signed.receipts && 'receipts'].filter(Boolean).join(' and ')} with ML-DSA (x402#4599)`);
  else parts.push('no post-quantum signed receipts or offers declared');
  for (const n of payNets) {
    const notes = [n.testnet && (NETWORKS[n.network].family === 'solana' ? 'a test cluster, not mainnet' : 'a test network, not mainnet'), n.caveat && `but ${n.caveat}`].filter(Boolean);
    parts.push(`accepts payment on ${n.name}, where the payer can sign the transaction with ${n.signatures.join(' or ')}${notes.length ? ` (${notes.join('; ')})` : ''}`);
  }
  return `Post-quantum readiness: ${parts.join('; ')}.`;
}

module.exports = { PQ_GROUP, probePqTls, pqReceiptsOf, pqPaymentNetworksOf, describe };
