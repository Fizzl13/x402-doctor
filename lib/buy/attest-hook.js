'use strict';

// After Fizzl Buy answers a paid /v1/buy or /v1/pay call that the agent paid on Solana mainnet and the service
// delivered, write one SAS record of it (lib/sas-attester.js). The record: the agent's payment as settled
// (PAYMENT-RESPONSE), the service that delivered (its URL; "seller" is its host), and the answer's sha256.
// Nothing happens while the attester is off, for other networks, for unpaid calls, or when nothing was delivered:
// a failed delivery is refunded or never charged, so there is no paid purchase to record.
const crypto = require('node:crypto');

const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

function decode(value) {
  if (!value) return null;
  try {
    return JSON.parse(Buffer.from(String(value), 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

// The purchase to record, or null. Exported for the tests.
function purchaseOf({ path, status, settlementHeader, paymentHeader, body, now = Date.now() }) {
  if (status !== 200 || !body || body.delivered !== true) return null;
  const settlement = decode(settlementHeader);
  if (!settlement || settlement.success !== true || !settlement.transaction) return null;
  const accepted = (decode(paymentHeader) || {}).accepted || {};
  const network = settlement.network || accepted.network;
  if (network !== SOLANA_MAINNET) return null;
  const service = path === '/v1/pay' ? body.endpoint : body.service;
  if (!service || !service.url) return null;
  let host;
  try {
    host = new URL(service.url).host;
  } catch {
    return null;
  }
  // Every string is clipped: the issuer pays rent per byte, and these come from the request.
  const clip = (v, n) => String(v ?? '').slice(0, n);
  return {
    payment_tx: clip(settlement.transaction, 100),
    network,
    agent_wallet: clip(settlement.payer, 64),
    seller: clip(host, 100),
    mint: clip(accepted.asset, 64),
    amount: String(accepted.amount || '0'),
    resource: String(service.url).slice(0, 200),
    delivered: true,
    http_status: Number(body.status || 200),
    response_sha256: crypto.createHash('sha256').update(JSON.stringify(body.answer ?? null)).digest('hex'),
    checked_at: Math.floor(now / 1000),
  };
}

function attestHook(attester, { routes = ['/v1/buy', '/v1/pay'] } = {}) {
  return (req, res, next) => {
    if (!attester.enabled || req.method !== 'POST' || !routes.includes(req.path)) return next();
    let body;
    const json = res.json.bind(res);
    res.json = (b) => {
      body = b;
      return json(b);
    };
    res.on('finish', () => {
      const purchase = purchaseOf({
        path: req.path,
        status: res.statusCode,
        settlementHeader: res.getHeader('PAYMENT-RESPONSE') || res.getHeader('X-PAYMENT-RESPONSE'),
        paymentHeader: req.headers['payment-signature'] || req.headers['x-payment'],
        body,
      });
      if (purchase) attester.maybeAttest(purchase);
    });
    next();
  };
}

// A purchase the inkoper paid on Base (lib/buy/purchase.js onPaid), delivered or not, as a record, or null. It needs
// the seller's settlement (its PAYMENT-RESPONSE) naming a successful Base transaction; that is only the seller's word,
// so the caller reads the transaction back from Base before it writes anything (lib/buy/base-payment.js).
// agent_wallet is the inkoper's wallet: it was the buyer here. Fizzl Buy holds a seller back on these records
// (lib/buy/onchain-record.js), counting only them: both outcomes come from the same purchases.
const BASE = 'eip155:8453';
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
function basePurchaseOf({ url, res, text, usd, wallet, delivered = false, now = Date.now() }) {
  const h = res?.headers?.get?.('payment-response') || res?.headers?.get?.('x-payment-response');
  const settlement = decode(h);
  if (!settlement || settlement.success !== true) return null;
  const tx = typeof settlement.transaction === 'string' && /^0x[0-9a-fA-F]{64}$/.test(settlement.transaction) ? settlement.transaction.toLowerCase() : null;
  if (!tx || (settlement.network && settlement.network !== BASE)) return null;
  let host;
  try {
    host = new URL(url).host;
  } catch {
    return null;
  }
  const atomic = Math.round(Number(usd) * 1e6);
  if (!(atomic > 0)) return null;
  return {
    payment_tx: tx,
    network: BASE,
    agent_wallet: String(wallet || settlement.payer || '').slice(0, 64),
    seller: host.slice(0, 100),
    mint: BASE_USDC,
    amount: String(atomic),
    resource: String(url).slice(0, 200),
    delivered: Boolean(delivered),
    http_status: Number(res.status) || 0,
    response_sha256: crypto.createHash('sha256').update(String(text ?? '')).digest('hex'),
    checked_at: Math.floor(now / 1000),
  };
}

module.exports = { attestHook, purchaseOf, basePurchaseOf, SOLANA_MAINNET, BASE };
