// Does this purchase fit what the agent may spend on? The caller sends `purpose` with a preflight: the owner's
// mandate purpose or the agent's task in a few words ("crypto market data for the trading bot"). TypeSafe's Jev
// judges whether the endpoint, as its 402 and listing describe it, falls within that purpose: something limits in
// code can't decide. Same question and thresholds as the Fizzl wallet's mandate-purpose check
// (x402-examples wallet-server/src/jev-rule.js, checked on 30 hand-labelled pairs on 6 Oct 2026):
//   within >= 0.7   inside: nothing added
//   within <= 0.3   outside: caution outside_purpose (ask your user first)
//   in between      unsure:  caution purpose_unsure (ask, never stop on a guess)
// It never makes a verdict no_go and never turns a caution into go: the owner decides.
//
// Opt-in per call (only when the caller sends purpose) and per caller (the paid preflight passes the checker). Answers
// are cached per (purpose, host, description) for a day. Off without TYPESAFE_API_KEY or with JEV_CHECK=off. Any failure
// skips the check: the preflight says it wasn't checked (coverage) and stands as it was.
'use strict';

const API = 'https://api.typesafe.ai/v1/systemone';
const MAX_PURPOSE = 300;

const QUESTION = {
  type: 'noul',
  instructions: 'The owner of an AI agent set `purpose` for what the agent may buy. Does `purchase` (a paid API the agent is about to pay, as its listing describes it) fall within that purpose?',
  criteria: { true: 'What is bought is clearly within the purpose', false: 'What is bought is outside the purpose or something the purpose excludes' },
};

// The purpose as sent, trimmed; null when absent or empty; throws on a wrong type or length.
function cleanPurpose(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new TypeError('purpose must be a short text');
  const text = value.trim();
  if (!text) return null;
  if (text.length > MAX_PURPOSE) throw new TypeError(`purpose: at most ${MAX_PURPOSE} characters`);
  return text;
}

function createPurposeCheck({ apiKey = process.env.TYPESAFE_API_KEY, fetch: fetchImpl = globalThis.fetch, timeoutMs = 2500, model = process.env.JEV_MODEL || 'jev-latest', ttlMs = 24 * 3600e3, max = 1000, log = console } = {}) {
  const enabled = Boolean(apiKey) && process.env.JEV_CHECK !== 'off';
  const cache = new Map();

  // purchase: { host, url, description }. Returns { within } (probability it fits) or null (off, nothing to judge, failed).
  async function check(purpose, purchase) {
    if (!enabled || !purpose || !(purchase?.description || purchase?.url)) return null;
    const state = { purpose, purchase: { what: purchase.description || null, seller: purchase.host || null, url: purchase.url || null } };
    const key = JSON.stringify(state);
    const hit = cache.get(key);
    if (hit && hit.at > Date.now() - ttlMs) return hit.value;
    try {
      const res = await fetchImpl(API, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, state, questions: { within: QUESTION } }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) { log.warn?.(`[jev-purpose] HTTP ${res.status}`); return null; }
      const p = (await res.json())?.answers?.within?.noul;
      if (typeof p !== 'number') return null;
      const value = { within: Math.round(p * 100) / 100 };
      if (cache.size >= max) cache.delete(cache.keys().next().value);
      cache.set(key, { at: Date.now(), value });
      return value;
    } catch (err) {
      log.warn?.(`[jev-purpose] ${err.name}: ${err.message}`);
      return null;
    }
  }

  return { enabled, check };
}

// The preflight reason for one result: null when inside, else a caution (never no_go).
function purposeReason(purpose, result, { outside = 0.3, inside = 0.7 } = {}) {
  if (!purpose || !result || typeof result.within !== 'number' || result.within >= inside) return null;
  if (result.within <= outside) {
    return { level: 'caution', code: 'outside_purpose', message: `This purchase looks outside the purpose you sent ("${purpose}"), judged by TypeSafe Jev (${Math.round((1 - result.within) * 100)}% sure). Ask your user before paying.` };
  }
  return { level: 'caution', code: 'purpose_unsure', message: `This purchase may be outside the purpose you sent ("${purpose}"); TypeSafe Jev is unsure. Ask your user before paying.` };
}

module.exports = { createPurposeCheck, purposeReason, cleanPurpose, QUESTION, MAX_PURPOSE };
