// Fizzl Pay's public numbers (30 Nov 2026: asked to publish revenue, volume and working balances): per day, the paid
// calls, what buyers paid (in dollars, per network), what Fizzl paid the sellers on Base, Fizzl's fee, and the CCD
// payments sent back. Read from the usage log (events/buy/<day>.jsonl, and today's hourly files), where every paid
// /v1/pay call is written; cached for 10 minutes. The CCD side (network fees sponsored, balances) is on chain and the
// Concordium facilitator publishes it (GET /stats there). Our own test payers are counted apart ("own").
'use strict';

const DEFAULT_REPO = 'Fizzl13/usage-log';
// Fizzl's own payers, so outside use shows apart: test accounts and wallets, and Fizzl's own agents that buy by
// themselves (the Concordium procurement agent 3h7B… and the Metaplex agent FPhK…). Until 23 Dec 2026 the agents were
// missing here, and 26 of their purchases counted as "outside". Extra ones via FIZZL_PAY_OWN_PAYERS.
const OWN = [
  '4qqrSf3Ca8SnbsxGDQSVritpBULxGPPRzB6bVFB3KNzLkeoVoq', '0xA128', '0x4998D0F55E97598E1711faC4EB196EC318d8e08c',
  '3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G', 'FPhKw8XE4qk6RcCYfydqGGyb1Qj7xdD13xRxFZ5ZAn7W',
];
const round = (n) => Math.round(n * 1e6) / 1e6;

function createPayStats({ env = process.env, fetch: fetchImpl = globalThis.fetch, now = () => Date.now(), days = 30, ttlMs = 10 * 60_000 } = {}) {
  const token = env.USAGE_LOG_TOKEN;
  const repo = env.USAGE_LOG_REPO || DEFAULT_REPO;
  const own = [...OWN, ...String(env.FIZZL_PAY_OWN_PAYERS || '').split(',').map((s) => s.trim()).filter(Boolean)].map((s) => s.toLowerCase());
  const isOwn = (payer) => { const p = String(payer || '').toLowerCase(); return own.some((o) => p === o || (o.length < 20 && p.startsWith(o))); };
  const headers = { authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'usage-log/buy-stats' };
  const get = async (path, accept) => {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/contents/${path}`, { headers: { ...headers, accept }, signal: AbortSignal.timeout(15000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`usage log: HTTP ${res.status}`);
    return accept.includes('raw') ? res.text() : res.json();
  };
  const raw = 'application/vnd.github.raw+json';
  const pastDays = new Map(); // a finished day's lines never change: read once
  async function dayLines(day, today) {
    if (day !== today && pastDays.has(day)) return pastDays.get(day);
    const [single, hours] = await Promise.all([get(`events/buy/${day}.jsonl`, raw), get(`events/buy/${day}`, 'application/vnd.github+json')]);
    const texts = [single ?? ''];
    for (const f of Array.isArray(hours) ? hours.filter((h) => /^\d{2}\.jsonl$/.test(h.name)) : []) texts.push((await get(`events/buy/${day}/${f.name}`, raw)) ?? '');
    const lines = texts.join('\n').split('\n').filter((l) => l.includes('"route":"pay"'));
    if (day !== today) pastDays.set(day, lines);
    return lines;
  }

  function summarize(byDay) {
    const empty = () => ({ paid_calls: 0, outside_calls: 0, received_usd: 0, by_network: {}, sellers_usd: 0, fees_usd: 0, ccd_refunds: 0 });
    const total = empty();
    const out = [];
    for (const [day, lines] of byDay) {
      const d = empty();
      for (const line of lines) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        const refund = e?.result?.ccd_refund;
        if (refund?.refunded) { d.ccd_refunds += 1; total.ccd_refunds += 1; }
        if (!e?.paid || e?.status !== 200 || !e?.result?.delivered) continue;
        const usd = Number(e.usd) || 0;
        const net = String(e.network || 'unknown');
        for (const t of [d, total]) {
          t.paid_calls += 1;
          if (!isOwn(e.payer)) t.outside_calls += 1;
          t.received_usd += usd;
          t.by_network[net] = round((t.by_network[net] || 0) + usd);
          t.sellers_usd += Number(e.result?.seller_usd) || 0;
          t.fees_usd += Number(e.result?.fee_usd) || 0;
        }
      }
      if (d.paid_calls || d.ccd_refunds) out.push({ day, ...d, received_usd: round(d.received_usd), sellers_usd: round(d.sellers_usd), fees_usd: round(d.fees_usd) });
    }
    return { days: out, total: { ...total, received_usd: round(total.received_usd), sellers_usd: round(total.sellers_usd), fees_usd: round(total.fees_usd), margin_usd: round(total.received_usd - total.sellers_usd) } };
  }

  let cached = null, at = 0, pending = null;
  async function load() {
    const t = now();
    const today = new Date(t).toISOString().slice(0, 10);
    const list = Array.from({ length: days }, (_, i) => new Date(t - i * 86_400_000).toISOString().slice(0, 10)).reverse();
    const byDay = [];
    for (const day of list) byDay.push([day, await dayLines(day, today)]);
    const s = summarize(byDay);
    return {
      service: 'Fizzl Pay (buy.fizzl.eu/v1/pay)',
      period: { from: list[0], to: today, days },
      updated: new Date(t).toISOString(),
      ...s,
      notes: [
        'received_usd: what buyers paid, in dollars (a CCD payment at the chain\'s CCD rate). margin_usd = received_usd - sellers_usd: before the Concordium network fees Fizzl sponsors (see the facilitator\'s /stats) and before Base gas.',
        'own: Fizzl\'s own test payers and its own buying agents are counted in paid_calls but not in outside_calls.',
      ],
    };
  }
  return {
    enabled: Boolean(token),
    async get() {
      if (!token) return null;
      if (cached && now() - at < ttlMs) return cached;
      pending ??= load().then((s) => { cached = s; at = now(); return s; }).catch((err) => { if (cached) return cached; throw err; }).finally(() => { pending = null; });
      return pending;
    },
    summarize, isOwn,
  };
}

module.exports = { createPayStats };
