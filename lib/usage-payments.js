// Payments for the owner's usage page (/admin/usage): every paid call in the range, sorted into outside customers,
// our own wallets and test payers, so the page can say at a glance whether anyone else paid. Counted from a small
// per-file summary (only the paid events), so it covers the whole range even when the page's event list is cut at
// the newest 20,000 calls (about one day of traffic since late Oct 2026).
'use strict';

const { isOwnPayer } = require('./own-payers');

// Our own workflows pay with these user agents (the spot-buy sample, the index payment, the delivery and buy checks,
// and Claude's smoke tests as fizzl-monitor/…).
const OWN_AGENTS = /x402-doctor-(spot-buy|index-payment|delivery-check|pay-once|buy-check)|^fizzl-monitor\//i;
const DAY = 86400000;

// One name per network: the same chain is logged under a short name by one protocol version or service and under its id by
// another ("celo" and "eip155:42220"; MPP writes "Base"), and must not stand in the page twice.
const NETWORKS = {
  Base: 'base', 'eip155:8453': 'base', 'eip155:137': 'polygon', 'eip155:42161': 'arbitrum', 'eip155:43114': 'avalanche', 'eip155:196': 'xlayer',
  'eip155:143': 'monad', 'eip155:42220': 'celo', 'xrpl:0': 'xrpl', 'near:mainnet': 'near', 'stellar:pubnet': 'stellar',
  'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=': 'algorand', 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k': 'algorand', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'solana',
  'ccd:9dd9ca4d19e9393877d2c44b70f89acb': 'concordium',
};
const networkOf = (n) => (Object.hasOwn(NETWORKS, n) ? NETWORKS[n] : n || null);

// The paid events of one log file, cut down to what the page shows.
function paidOf(events) {
  const out = [];
  for (const e of events || []) {
    if (!e || e.paid !== true || e.quote) continue;
    out.push({
      t: e.t, service: e.service, route: e.route, usd: Number(e.usd) || 0, network: networkOf(e.network),
      payer: e.payer || null, agent: e.agent || null, visitor: e.visitor || null,
      ...(e.protocol ? { protocol: e.protocol } : {}), ...(e.via ? { via: e.via } : {}),
    });
  }
  return out;
}

// scripts/known.json of the usage log: own_wallets, test_payers, test_agents (one regex string).
function parseKnown(text) {
  let k = {};
  try { k = JSON.parse(text || '{}') || {}; } catch { k = {}; }
  let testAgents = null;
  try { testAgents = k.test_agents ? new RegExp(k.test_agents, 'i') : null; } catch { testAgents = null; }
  return {
    own: new Set((Array.isArray(k.own_wallets) ? k.own_wallets : []).map((a) => String(a).toLowerCase())),
    test: new Map(Object.entries(k.test_payers && typeof k.test_payers === 'object' ? k.test_payers : {}).map(([a, why]) => [a.toLowerCase(), String(why)])),
    testAgents,
  };
}

// "own", "test", "partner" or "outside", with why for the first three. Ours is also what Fizzl Buy pays from its own wallet
// (lib/own-payers.js): its customer paid Fizzl Buy or Fizzl Pay and is counted there. A partner's call (a key of a marketplace such as
// Orthogonal) is logged at list price but paid by the partner afterwards, not on a chain: not money that came in.
function classify(p, known) {
  const payer = String(p.payer || '').toLowerCase();
  if (OWN_AGENTS.test(String(p.agent || '')) || isOwnPayer(payer) || (payer && known.own.has(payer))) return { kind: 'own', why: 'our own wallet or workflow' };
  if (/^partner:/.test(String(p.via || ''))) return { kind: 'partner', why: 'called with a partner key, paid by the partner afterwards' };
  if (payer && known.test.has(payer)) return { kind: 'test', why: known.test.get(payer) };
  if (known.testAgents && known.testAgents.test(String(p.agent || ''))) return { kind: 'test', why: 'test agent' };
  return { kind: 'outside', why: null };
}

const sum = (list) => Math.round(list.reduce((s, p) => s + p.usd, 0) * 1e6) / 1e6;

// files: summarizeAll(paidOf) results; fromIso: start of the range; now: ms.
function summarizePayments(files, { known, fromIso, now = Date.now() } = {}) {
  const k = known || parseKnown('{}');
  const all = [];
  for (const f of files || []) for (const p of f.summary || []) if (p.t >= fromIso) all.push({ ...p, ...classify(p, k) });
  all.sort((a, b) => (a.t < b.t ? 1 : -1));

  const today = new Date(now).toISOString().slice(0, 10);
  const since = (ms) => new Date(now - ms).toISOString();
  const windows = { today: (p) => p.t.slice(0, 10) === today, d7: (p) => p.t >= since(7 * DAY), range: () => true };
  const totals = {};
  for (const [w, inWindow] of Object.entries(windows)) {
    const list = all.filter(inWindow);
    totals[w] = {};
    for (const kind of ['outside', 'own', 'test', 'partner']) {
      const of = list.filter((p) => p.kind === kind);
      totals[w][kind] = { payments: of.length, usd: sum(of), payers: new Set(of.map((p) => p.payer || p.visitor).filter(Boolean)).size };
    }
  }

  // Outside customers: one row per payer (or visitor, for an MPP payment without one).
  const byPayer = new Map();
  for (const p of all.filter((x) => x.kind === 'outside')) {
    const id = p.payer || `visitor ${p.visitor || '?'}`;
    const c = byPayer.get(id) || { payer: id, payments: 0, usd: 0, first: p.t, last: p.t, services: new Set(), networks: new Set(), agents: new Set(), days: new Set() };
    c.payments += 1;
    c.usd += p.usd;
    if (p.t < c.first) c.first = p.t;
    if (p.t > c.last) c.last = p.t;
    c.days.add(p.t.slice(0, 10));
    c.services.add(p.service);
    if (p.network) c.networks.add(p.network);
    if (p.agent) c.agents.add(p.agent);
    byPayer.set(id, c);
  }
  const customers = [...byPayer.values()]
    .map((c) => ({ ...c, usd: Math.round(c.usd * 1e6) / 1e6, services: [...c.services], networks: [...c.networks], agents: [...c.agents].slice(0, 3), days: c.days.size }))
    .sort((a, b) => (a.last < b.last ? 1 : -1));

  // Testers and verifiers, apart from the customers: real money too, but paid to check sellers. One row per name (what
  // known.json says about the wallet; without that the agent's name, no version), since one tester pays from a wallet per network.
  const byTester = new Map();
  for (const p of all.filter((x) => x.kind === 'test')) {
    const name = p.why === 'test agent' ? String(p.agent).split('/')[0] : p.why;
    const c = byTester.get(name) || { name, payments: 0, usd: 0, last: p.t, payers: new Map(), services: new Set(), networks: new Map() };
    c.payments += 1;
    c.usd += p.usd;
    if (p.payer) c.payers.set(p.payer.toLowerCase(), p.payer);
    c.services.add(p.service);
    const n = c.networks.get(p.network || '?') || { key: p.network || '?', payments: 0, usd: 0 };
    n.payments += 1;
    n.usd += p.usd;
    c.networks.set(n.key, n);
    byTester.set(name, c);
  }
  const round = (n) => Math.round(n * 1e6) / 1e6;
  const testers = [...byTester.values()]
    .map((c) => ({ ...c, usd: round(c.usd), payers: [...c.payers.values()], services: [...c.services], networks: [...c.networks.values()].map((n) => ({ ...n, usd: round(n.usd) })).sort((a, b) => b.usd - a.usd) }))
    .sort((a, b) => (a.last < b.last ? 1 : -1));

  // Per service and per network, all customers' payments.
  const by = (keyOf) => {
    const groups = new Map();
    for (const p of all.filter((x) => x.kind === 'outside')) {
      if (!groups.has(keyOf(p))) groups.set(keyOf(p), []);
      groups.get(keyOf(p)).push(p);
    }
    return [...groups].map(([key, list]) => ({ key, usd: sum(list), payments: list.length, payers: new Set(list.map((p) => p.payer || p.visitor).filter(Boolean)).size })).sort((a, b) => b.usd - a.usd);
  };
  // Every payment by a customer, for the picture at the top of the page (the newest 1,000: the page says so when there are more).
  const outside = all.filter((p) => p.kind === 'outside').slice(0, 1000).map((p) => ({ t: p.t, service: p.service, route: p.route, usd: p.usd, network: p.network, payer: p.payer || `visitor ${p.visitor || '?'}` }));

  return { from: fromIso, today, totals, customers, testers, by_service: by((p) => p.service || '?'), by_network: by((p) => p.network || '?'), outside, recent: all.slice(0, 40) };
}

module.exports = { paidOf, parseKnown, classify, summarizePayments, OWN_AGENTS };
