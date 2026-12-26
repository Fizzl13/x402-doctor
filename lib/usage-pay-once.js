// The payment check for other shops (lib/pay-once.js) on the owner's usage page (/admin/usage): who looked, what was ordered, how each
// order stands, what came in and what the test purchases cost. Looks and payments come from a small per-file summary of the usage
// log, so they cover the whole range; the orders from Redis and the pay-once-data branch (book() in lib/pay-once-orders.js).
'use strict';

const { classify } = require('./usage-payments');

const MAX_SHOPS_PER_FILE = 50; // a flood of made-up addresses in one hour is counted, and named up to here
const LATE_MS = 3 * 3600e3; // the workflow starts at once, and else within the hour; a run ends after 45 minutes
const hostOf = (url) => { try { return new URL(String(url)).host || null; } catch { return null; } };

// One log file, in numbers: only a payment has a time in it, so the reader cuts the first day itself (exact, lib/usage-reader.js).
function payOnceOf(events, { service } = {}) {
  const out = { looks: 0, ready: 0, prices: 0, failed: 0, refused: 0, shops: [], paid: [] }, shops = new Map();
  if (service && service !== 'doctor') return out;
  for (const e of events || []) {
    if (!e || (e.route !== 'payment check look' && e.route !== 'payment check')) continue;
    const r = e.result || {}, n = Number(e.count) || 1;
    if (e.route === 'payment check look') {
      if (e.status === 429) continue; // the caller asked too often: nothing was looked at
      out.looks += 1;
      if (r.ready === true) out.ready += 1;
      const host = hostOf(e.input?.url);
      if (!host || (!shops.has(host) && shops.size >= MAX_SHOPS_PER_FILE)) continue;
      const s = shops.get(host) ?? { host, looks: 0, ready: null, missing: null, seen: '', last: '' };
      s.looks += 1;
      if (e.t > s.last) s.last = e.t;
      // Only an answer about the shop says how it stands: not one that couldn't look at it.
      if (typeof r.ready === 'boolean' && e.t >= s.seen) Object.assign(s, { ready: r.ready, missing: r.ready ? null : r.missing || null, seen: e.t });
      shops.set(host, s);
    } else if (e.paid === true) out.paid.push({ t: e.t, id: r.id || null, tx: e.tx || null, url: e.input?.url ?? null, usd: Number(e.usd) || 0, payer: e.payer || null, network: e.network || null, agent: e.agent || null, via: e.via || null });
    else if (e.quote) out[e.payment_failed ? 'failed' : 'prices'] += n;
    else if (e.status !== 404) out.refused += n; // 404: the route is closed
  }
  out.shops = [...shops.values()];
  return out;
}

const round = (x) => Math.round(x * 1e6) / 1e6;

// files: summarizeEach({ …: payOnceOf }, { exact }) results. book: book(), or { error }. known: parseKnown() of lib/usage-payments.js.
function summarizePayOnce(files, { book = null, known, fromIso, now = Date.now(), recent = 50 }) {
  const all = (files || []).map((f) => f.summary), count = (key) => all.reduce((n, s) => n + s[key], 0);

  const shops = new Map();
  for (const s of all.flatMap((f) => f.shops)) {
    const had = shops.get(s.host);
    if (!had) { shops.set(s.host, { ...s }); continue; }
    had.looks += s.looks;
    if (s.last > had.last) had.last = s.last;
    if (s.seen > had.seen) Object.assign(had, { ready: s.ready, missing: s.missing, seen: s.seen }); // the newest look at the shop
  }

  // One row per payment: an answer that is fetched again is logged as paid again, with the same transaction, and a sealed one has no
  // order in it.
  const paid = new Map();
  for (const p of all.flatMap((f) => f.paid).sort((a, b) => (a.t < b.t ? -1 : 1))) {
    const key = p.tx ?? p.id ?? `at ${p.t}`, had = paid.get(key);
    if (!had) paid.set(key, { ...p });
    else had.id ??= p.id;
  }
  const of = (o) => { for (const [key, p] of paid) if ((p.id && p.id === o.id) || (p.tx && p.tx === o.payment_tx)) return key; return null; };

  const orders = [];
  for (const o of book?.orders ?? []) {
    const key = of(o), p = paid.get(key), r = o.result;
    const earlier = !p && o.queued_at < fromIso;
    if (earlier && (o.state === 'done' || o.state === 'unknown')) continue; // one that isn't done is shown whatever the range
    paid.delete(key);
    const cost = !r || r.result === 'not_run' ? 0 : r.charged_times === null || r.charged_times === undefined ? null : round(r.charged_times * r.price_usd);
    orders.push({
      id: o.id, t: o.queued_at, url: o.url, state: o.state, earlier, late: !['done', 'unknown'].includes(o.state) && now - Date.parse(o.since ?? o.queued_at) > LATE_MS, why: r?.reason ?? null, result: r?.result ?? null,
      wrong: (r?.steps ?? []).filter((s) => s.ok === false).map((s) => s.step), charged_times: r?.charged_times ?? null, cost_usd: cost, transactions: r?.transactions ?? [],
      paid_usd: p?.usd ?? null, payer: p?.payer ?? null, network: p?.network ?? null, who: p ? classify(p, known).kind : null,
    });
  }
  // Paid according to the log, and nowhere among the orders. When those can't be read that says nothing, and neither does a payment that
  // names no order once Redis has let go of the transactions.
  const whole = Boolean(book && !book.error && book.complete);
  for (const p of paid.values()) {
    if (p.t < fromIso) continue;
    orders.push({ id: p.id, t: p.t, url: p.url, state: whole && now - Date.parse(p.t) > 600e3 && (p.id || now - Date.parse(p.t) < 29 * 86400e3) ? 'lost' : 'unknown', earlier: false, late: false, why: null, result: null, wrong: [], charged_times: null, cost_usd: 0, transactions: [], paid_usd: p.usd, payer: p.payer, network: p.network, who: classify(p, known).kind });
  }
  const look = (o) => o.late || o.state === 'lost';
  orders.sort((a, b) => look(b) - look(a) || (a.t < b.t ? 1 : -1)); // what needs a look first: the list is cut below

  const results = {};
  for (const o of orders) if (o.result) results[o.result] = (results[o.result] || 0) + 1;
  const sum = (list, key) => round(list.reduce((n, o) => n + (o[key] ?? 0), 0)), unknown = (key) => orders.filter((o) => o[key] === null && !o.earlier).length;
  return {
    open: book?.open ?? null, daily_max: book?.daily_max ?? null, taken_today: book?.taken_today ?? null, ...(book?.error && { book_error: book.error }), complete: whole,
    looks: { total: count('looks'), ready: count('ready'), shops: shops.size },
    prices: count('prices'), failed: count('failed'), refused: count('refused'),
    orders: { total: orders.length, earlier: orders.filter((o) => o.earlier).length, going: orders.filter((o) => !['done', 'lost', 'unknown'].includes(o.state)).length, results },
    income: { outside: sum(orders.filter((o) => o.who === 'outside'), 'paid_usd'), all: sum(orders, 'paid_usd'), unknown: unknown('paid_usd') },
    cost: { usd: sum(orders, 'cost_usd'), unknown: unknown('cost_usd') },
    attention: orders.filter(look).length,
    list: orders.slice(0, recent), lookers: [...shops.values()].sort((a, b) => (a.last < b.last ? 1 : -1)).slice(0, recent).map(({ seen, ...s }) => s),
  };
}

module.exports = { payOnceOf, summarizePayOnce, LATE_MS, MAX_SHOPS_PER_FILE };
