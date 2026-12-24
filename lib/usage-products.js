// The calls behind "Products" and "Packages" on the owner's usage page (/admin/usage), over the whole range: purchases and picks
// at Fizzl Buy, the agent exam, wallet sign-ins, Ichimoku's preview and setups, and calls from our own packages. They are few, so
// they come from a small per-file summary: the page's event list stops at the newest 20,000 calls (about one day), and "0 purchases
// in 30 days" next to payments for them would be wrong.
'use strict';

// Our packages name themselves in the user agent, as <name>/<version> (PACKAGES in admin/usage.html).
const PACKAGE = /^(?:x402-safe-fetch|presign-guard-(?:wallet|wallet-mcp|agentkit|ai-sdk|solana-agent-kit|payer-screen)|fizzl-langchain|plugin-fizzl|fizzl-py)\//;
const BUY = new Set(['buy', 'x402_buy', 'pick', 'x402_pick']);
const SETUPS = new Set(['setups', 'trade_setups']);

function wanted(e) {
  if (PACKAGE.test(String(e.agent || '')) || e.route === 'outcome') return true;
  if (e.quote) return false;
  if (e.service === 'buy') return BUY.has(e.route);
  if (e.service === 'exam') return true;
  if (e.service === 'wallet') return e.route === 'signup' || e.route === 'signin';
  return e.service === 'ichimoku' && (e.route === 'setups_preview' || SETUPS.has(e.route));
}

// The product calls of one log file. Prices shown at /setups are many (a scanner asks every minute), and the funnel only wants to
// know who saw one after a preview: each visitor's first and last of the file.
function productsOf(events) {
  const out = [];
  const saw = new Map();
  for (const e of events || []) {
    if (!e || typeof e.t !== 'string') continue;
    if (wanted(e)) { out.push(e); continue; }
    if (!e.quote || e.service !== 'ichimoku' || !SETUPS.has(e.route) || !e.visitor) continue;
    const s = saw.get(e.visitor);
    if (!s) saw.set(e.visitor, { first: e.t, last: e.t });
    else { if (e.t < s.first) s.first = e.t; if (e.t > s.last) s.last = e.t; }
  }
  for (const [visitor, { first, last }] of saw) {
    for (const t of new Set([first, last])) out.push({ t, service: 'ichimoku', route: 'setups', quote: true, visitor });
  }
  return out;
}

// files: summarizeAll(productsOf) results. events: newest first, for the page; all: with the prices seen, for the funnel.
function productCalls(files, { fromIso }) {
  const all = (files || []).flatMap((f) => (f.summary || []).filter((e) => e.t >= fromIso)).sort((a, b) => (a.t < b.t ? 1 : -1));
  return { all, events: all.filter((e) => !(e.quote && e.service === 'ichimoku' && SETUPS.has(e.route) && !e.agent)) };
}

module.exports = { productsOf, productCalls };
