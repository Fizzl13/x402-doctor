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

module.exports = { attestHook, purchaseOf, SOLANA_MAINNET };
