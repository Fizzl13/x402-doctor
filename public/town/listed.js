// Which houses hang out the mint seal: the sellers on x402 Doctor's signed seller list on X Layer (/api/v1/vault/list, the same answer
// that /vault reads). The list holds payout addresses with their hosts, a house is a site: it gets the seal when one of its hosts is on the
// list, and only in the quarter of X Layer, because the list says nothing about other networks. Pure, so the tests can check it.
export const X_LAYER = 'eip155:196';
// -> { on: Map(house index -> { good, tested, addresses }), total, day }. Nothing when the list on chain is empty, paused or not known.
export function listed(answer, data, houses) {
  const on = new Map(), q = data.quarters.findIndex((x) => x.id === X_LAYER), c = answer?.on_chain, none = { on, total: 0, day: null };
  if (q < 0 || !answer?.known || !c?.total || !Array.isArray(answer.sellers)) return none;
  for (const h of houses) if (h.q === q) {
    const site = data.sites[h.site][0], mine = answer.sellers.filter((s) => s.hosts?.some((x) => x === site || x.endsWith('.' + site)));
    // Several payout addresses: the least good of them, so the card never says more than holds for each.
    if (mine.length) { const s = mine.reduce((a, b) => (b.good_days / b.tested_days < a.good_days / a.tested_days ? b : a)); on.set(h.i, { good: s.good_days, tested: s.tested_days, addresses: mine.length }); }
  }
  return { on, total: c.total, day: c.tested };
}
// "x-layer", "X Layer" or "eip155:196" in the address of the page -> the quarter it names, or -1.
export function quarterNamed(text, quarters) { const k = (s) => String(s || '').trim().toLowerCase().replace(/[\s_]+/g, '-'), t = k(text); return t ? quarters.findIndex((q) => k(q.id) === t || k(q.name) === t) : -1; }
// What people type for a network besides its name: "xlayer", "bsc", "196". -> the quarters it can be, the best first.
const ALSO = { bsc: 'eip155:56', matic: 'eip155:137', avax: 'eip155:43114', okx: 'eip155:196', okb: 'eip155:196', ripple: 'xrpl', eth: 'eip155:1', hyperliquid: 'eip155:999' };
export function networksLike(text, quarters) {
  const k = (s) => String(s || '').toLowerCase().replace(/[\s_-]+/g, ''), t = k(text), size = (i) => quarters[i].houses.length; if (!t) return quarters.map((_, i) => i).sort((a, b) => (quarters[a].id === 'small') - (quarters[b].id === 'small') || size(b) - size(a));
  const how = (q) => (k(q.name) === t || k(q.id) === t || k(q.id).split(':')[1] === t || ALSO[t] === q.id ? 0 : k(q.name).startsWith(t) ? 1 : t.length > 1 && k(q.name).includes(t) ? 2 : 9);
  return quarters.map((q, i) => [how(q), i]).filter((x) => x[0] < 9).sort((a, b) => a[0] - b[0] || size(b[1]) - size(a[1])).map((x) => x[1]);
}
