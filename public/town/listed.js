// Which houses hang out the mint seal: the sellers on x402 Doctor's signed seller list on X Layer (/api/v1/vault/list, the same answer
// that /vault reads). The list holds payout addresses with their hosts, a house is a site: it gets the seal when one of its hosts is on the
// list, and only in the quarter of X Layer, because the list says nothing about other networks. Pure, so the tests can check it.
export const X_LAYER = 'eip155:196';
// -> { state, on: Map(house index -> { good, tested, addresses, refused }), total, day }. state: 'on', 'empty' (nothing on the list on chain)
// or 'unread' (no answer, or a list on chain that isn't known): then the page claims nothing about it. refused: addresses of the same seller
// that are not on the list.
export function listed(answer, data, houses) {
  const on = new Map(), q = data.quarters.findIndex((x) => x.id === X_LAYER), c = answer?.on_chain, none = { state: c && c.total === 0 ? 'empty' : 'unread', on, total: 0, day: null };
  if (q < 0 || !answer?.known || !c?.total || !Array.isArray(answer.sellers)) return none;
  for (const h of houses) if (h.q === q) {
    const site = data.sites[h.site][0], own = (s) => s.hosts?.some((x) => x === site || x.endsWith('.' + site)), mine = answer.sellers.filter(own);
    // Several payout addresses: the least good of them, so the card never says more than holds for each.
    if (mine.length) { const s = mine.reduce((a, b) => (b.good_days / b.tested_days < a.good_days / a.tested_days ? b : a)); on.set(h.i, { good: s.good_days, tested: s.tested_days, addresses: mine.length, refused: Array.isArray(answer.off) ? answer.off.filter(own).length : 0 }); }
  }
  return { state: 'on', on, total: c.total, day: c.tested };
}
// What the card of a house with a seal says; payable: how many of its endpoints can be paid now.
export function sealText({ good, tested, addresses, refused }, payable) {
  const days = `was good on ${good} of the ${tested} days it was tested.`, who = refused ? `${addresses} of its ${addresses + refused} payout addresses ${addresses > 1 ? 'are' : 'is'} on the signed seller list of X Layer: ${addresses > 1 ? 'the least good of those' : 'that one'} ${days}` : `On the signed seller list of X Layer: ${addresses > 1 ? `the least good of its ${addresses} payout addresses` : 'its payout address'} ${days}`;
  return `${who} ${payable ? `An Agent Vault can pay ${refused ? 'there, not to the rest' : 'it'}.` : 'An Agent Vault accepts it, but nothing here can be paid now.'}`;
}
// "The agent pays only ...": who a vault pays, as far as it is known.
export const vaultText = ({ state, total }) => (state === 'on' ? `the ${total} address${total === 1 ? '' : 'es'} on x402 Doctor’s signed list, shown here by the mint seals` : `the sellers on x402 Doctor’s signed list${state === 'empty' ? ', which is still empty' : ''}`);
// The anchor of a day (/api/v1/anchor-pq) in words, or null when there is no anchor with a signature that holds and is tied to it on chain:
// then the card claims nothing about that day.
export function anchorText(a) {
  if (!a || !/^[0-9a-f]{64}$/.test(a.root ?? '') || !/^[0-9a-f]{64}$/.test(a.tx ?? '') || !/^\d{4}-\d\d-\d\d$/.test(a.day ?? '') || a.check?.valid !== true || a.check.algorithm !== 'ML-DSA-65' || a.on_chain?.binds !== true || a.pq_cosignature?.classicalPayloadDigest !== a.root) return null;
  return { day: new Date(a.day + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }), root: a.root, tx: `https://ccdexplorer.io/mainnet/transaction/${a.tx}` };
}
// That of the day of the scan, or of the day before while it is not there yet (`same` says which), or null.
export async function anchorOf(updated, get) {
  for (const back of [0, 1]) { const day = new Date(Date.parse(updated) - back * 864e5).toISOString().slice(0, 10), a = anchorText(await get(day).catch(() => null)); if (a) return { ...a, same: !back }; } return null;
}
// What people type for a network besides its name: "xlayer", "bsc", "196". -> the quarters it can be, the best first.
const ALSO = { bsc: 'eip155:56', matic: 'eip155:137', avax: 'eip155:43114', okx: 'eip155:196', okb: 'eip155:196', ripple: 'xrpl', eth: 'eip155:1', hyperliquid: 'eip155:999' };
const key = (s) => String(s || '').toLowerCase().replace(/[\s_-]+/g, ''), named = (q, t) => key(q.name) === t || key(q.id) === t || key(q.id).split(':')[1] === t || ALSO[t] === q.id;
export function networksLike(text, quarters) {
  const k = key, t = k(text), size = (i) => quarters[i].houses.length; if (!t) return quarters.map((_, i) => i).sort((a, b) => (quarters[a].id === 'small') - (quarters[b].id === 'small') || size(b) - size(a));
  const how = (q) => (named(q, t) ? 0 : k(q.name).startsWith(t) ? 1 : t.length > 1 && k(q.name).includes(t) ? 2 : 9);
  return quarters.map((q, i) => [how(q), i]).filter((x) => x[0] < 9).sort((a, b) => a[0] - b[0] || size(b[1]) - size(a[1])).map((x) => x[1]);
}
// ?network=... in the address of the page, one of those exactly -> the quarter it names, or -1. A small network: the quarter of the small ones.
export function quarterNamed(text, quarters) { const t = key(text), i = t ? quarters.findIndex((q) => named(q, t)) : -1; return i >= 0 || !t ? i : quarters.findIndex((q) => q.id === 'small' && q.houses.some?.((h) => key(h[5]) === t)); }
