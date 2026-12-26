// The payment check for other shops (lib/pay-once.js) on the owner's usage page (/admin/usage): who looked, what was ordered, how each
// order stands, what came in and what the test purchases cost. Looks and payments come from a small per-file summary of the usage
// log, so they cover the whole range; the orders from Redis and the pay-once-data branch (payOnceBook in lib/pay-once-orders.js).
'use strict';

const { classify } = require('./usage-payments');

const MAX_ROWS_PER_FILE = 2000; // a flood in one hour file is cut, not kept in memory
const LATE_MS = 3 * 3600e3; // the workflow starts at once, and else within the hour; a run ends after 45 minutes
const hostOf = (url) => { try { return new URL(String(url)).host; } catch { return null; } };

// One log file.
function payOnceOf(events, { service } = {}) {
  const rows = [];
  if (service && service !== 'doctor') return rows;
  for (const e of events || []) {
    if (!e || (e.route !== 'payment check look' && e.route !== 'payment check') || rows.length >= MAX_ROWS_PER_FILE) continue;
    const r = e.result || {}, base = { t: e.t, host: hostOf(e.input?.url), agent: e.agent || null };
    if (e.route === 'payment check look') rows.push({ ...base, kind: 'look', ready: r.ready === true, missing: r.missing || r.error || null });
    else if (e.paid === true) rows.push({ ...base, kind: 'paid', id: r.id || null, url: e.input?.url ?? null, usd: Number(e.usd) || 0, payer: e.payer || null, network: e.network || null, via: e.via || null });
    else rows.push({ ...base, kind: e.quote ? 'price' : 'refused', n: Number(e.count) || 1 });
  }
  return rows;
}

const round = (x) => Math.round(x * 1e6) / 1e6;

// files: summarizeEach({ …: payOnceOf }) results. book: payOnceBook(), or { error }. known: parseKnown() of lib/usage-payments.js.
function summarizePayOnce(files, { book = null, known, fromIso, now = Date.now(), recent = 50 }) {
  const rows = (files || []).flatMap((f) => (f.summary || []).filter((r) => r.t >= fromIso)).sort((a, b) => (a.t < b.t ? 1 : -1));
  const of = (kind) => rows.filter((r) => r.kind === kind), count = (list) => list.reduce((n, r) => n + r.n, 0);

  const shops = new Map();
  for (const r of of('look')) {
    const s = shops.get(r.host) ?? { host: r.host, looks: 0, ready: r.ready, missing: r.ready ? null : r.missing, last: r.t }; // the newest look says how it stands
    s.looks += 1;
    shops.set(r.host, s);
  }

  const paid = new Map(of('paid').map((r) => [r.id ?? `at ${r.t}`, r]));
  const orders = (book?.orders ?? []).filter((o) => o.queued_at >= fromIso || paid.has(o.id)).map((o) => {
    const p = paid.get(o.id), r = o.result;
    paid.delete(o.id);
    const cost = !r || r.result === 'not_run' ? 0 : r.charged_times === null || r.charged_times === undefined ? null : round(r.charged_times * r.price_usd);
    const late = ['queued', 'running'].includes(o.state) && now - Date.parse(o.since ?? o.queued_at) > LATE_MS;
    return {
      id: o.id, t: o.queued_at, url: o.url, state: o.state, late, why: r?.reason ?? null, result: r?.result ?? null,
      wrong: (r?.steps ?? []).filter((s) => s.ok === false).map((s) => s.step), charged_times: r?.charged_times ?? null, cost_usd: cost, transactions: r?.transactions ?? [],
      paid_usd: p?.usd ?? null, payer: p?.payer ?? null, network: p?.network ?? null, who: p ? classify(p, known).kind : null,
    };
  });
  // Paid according to the log, and nowhere among the orders. When those can't be read that says nothing.
  const whole = Boolean(book && !book.error && book.complete);
  for (const [id, p] of paid) {
    orders.push({ id: p.id, t: p.t, url: p.url, state: whole && now - Date.parse(p.t) > 600e3 ? 'lost' : 'unknown', late: false, why: null, result: null, wrong: [], charged_times: null, cost_usd: 0, transactions: [], paid_usd: p.usd, payer: p.payer, network: p.network, who: classify(p, known).kind, ...(p.id ? {} : { id: null, key: id }) });
  }
  orders.sort((a, b) => (a.t < b.t ? 1 : -1));

  const results = {};
  for (const o of orders) if (o.result) results[o.result] = (results[o.result] || 0) + 1;
  const sum = (list, key) => round(list.reduce((n, o) => n + (o[key] ?? 0), 0));
  const today = new Date(now).toISOString().slice(0, 10);
  return {
    open: book?.open ?? null, daily_max: book?.daily_max ?? null, ...(book?.error && { book_error: book.error }), complete: whole,
    looks: { total: of('look').length, ready: of('look').filter((r) => r.ready).length, shops: shops.size },
    prices: count(of('price')), refused: count(of('refused')),
    orders: { total: orders.length, today: orders.filter((o) => o.t.startsWith(today)).length, going: orders.filter((o) => ['queued', 'waiting', 'running'].includes(o.state)).length, results },
    income: { outside: sum(orders.filter((o) => o.who === 'outside'), 'paid_usd'), all: sum(orders, 'paid_usd') },
    cost: { usd: sum(orders, 'cost_usd'), unknown: orders.filter((o) => o.cost_usd === null).length },
    attention: orders.filter((o) => o.late || o.state === 'lost').length,
    list: orders.slice(0, recent), lookers: [...shops.values()].slice(0, recent),
  };
}

module.exports = { payOnceOf, summarizePayOnce, LATE_MS };
