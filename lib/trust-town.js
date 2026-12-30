// Trust City (/trust/city): the whole market as one town. Every network is a quarter, every seller on it a building.
// The daily scan writes it (lib/trust-views.js) as views/town.json, from the same network views that
// /api/trust/network serves, so the numbers are the same:
//   {
//     updated, categories: [{ id, name }],
//     sellers, endpoints, payable     how many there are in total: a seller or endpoint on two networks counts once
//     no_house: { sellers, endpoints, otherwise }  sellers looked at in this scan without a house: none of their endpoints offered
//                                     an x402 payment on a real network in this scan. otherwise: how many of them do offer
//                                     something that works, over MPP or on a testnet only
//     sites:    [[site, door, checked, failed], ...]   door: 1 a web page at https://<site>/, 2 one at https://www.<site>/,
//                                     0 none, null not known (lib/homes.js); of all its endpoints on every network, how many
//                                     this scan looked at and how many of those can't be paid
//     quarters: [{ id, name, sellers, endpoints, payable, houses: [[site index, category index, endpoints, payable, why], ...] }]
//     why:      the reasons houses point at (index in the fifth field, only when something can't be paid)
//   }
// Networks with fewer than MIN_SELLERS sellers share the last quarter ("small"); its houses carry the network's name as
// a sixth field. A network without a name in lib/networks.js or here is whatever a seller typed in its 402: those count together as
// "another network", so nobody can put a text of their own on the map or fill it with networks that don't exist. Testnets are left out.
'use strict';

const { NETWORKS } = require('./networks');
const { siteOf, isIp } = require('./site');
const { CATEGORIES } = require('./services');

const MIN_SELLERS = 8;
const MAX_QUARTERS = 40; // the ground plan has room for more, not for any number
const OTHER = 'other';
// Two names for one network.
const SAME = { celo: 'eip155:42220', 'lnbtc:000000000019d6689c085ae165831e93': 'lightning:bitcoin', 'mvx:1': 'multiversx:1' };
// Networks x402 Doctor doesn't check payments on, so lib/networks.js has no name for them.
const NAMES = {
  'eip155:14': 'Flare', 'eip155:50': 'XDC', 'eip155:109': 'Shibarium', 'eip155:1776': 'Injective', 'eip155:1868': 'Soneium', 'eip155:3338': 'peaq',
  'eip155:4326': 'MegaETH', 'eip155:8217': 'Kaia', 'eip155:42793': 'Etherlink', 'eip155:57073': 'Ink', 'eip155:1187947933': 'SKALE Base',
  'aws:base': 'AWS on Base', 'bsv:mainnet': 'BSV', 'cosmos:noble-1': 'Noble', 'hedera:mainnet': 'Hedera', 'hyperliquid:mainnet': 'Hyperliquid', 'icp:1': 'Internet Computer',
  'kadena:mainnet01': 'Kadena', 'kaspa:mainnet': 'Kaspa', 'lightning:bitcoin': 'Bitcoin Lightning', 'multiversx:1': 'MultiversX', 'stacks:1': 'Stacks', 'ton:mainnet': 'TON',
  alipay: 'Alipay', near: 'NEAR', starknet: 'Starknet', stellar: 'Stellar', stripe: 'Stripe', sui: 'Sui', tempo: 'Tempo',
};
const TESTNETS = new Set(['eip155:1952', 'eip155:4801', 'eip155:6281971', 'eip155:11142220', 'starknet:SN_SEPOLIA']);

const isTest = (id) => Boolean(NETWORKS[id]?.testnet) || TESTNETS.has(id);
const nameOf = (key) => NETWORKS[key]?.name || NAMES[key] || Object.entries(NETWORKS).find(([id, n]) => !n.testnet && id.startsWith(`${key}:`))?.[1].name || key;

// The quarter a network key belongs to, or null: all of a family that is one network (solana, xrpl) is one quarter, the
// many EVM chains are one each.
function quarterOf(key, keys) {
  if (key === 'eip155') return null;
  if (isTest(key)) return null;
  const family = key.split(':')[0];
  if (family !== key && family !== 'eip155' && keys.includes(family)) return null;
  return SAME[key] || key;
}

function createTown({ keys, updated }) {
  const quarters = new Map(); // id -> site -> { cats, endpoints, payable, why }
  const urls = new Map(); // endpoint -> payable on any network
  const byQuarter = new Map(); // id -> the endpoints counted there (two names of one network can list the same one)

  function add(key, view) {
    let id = quarterOf(key, keys);
    if (!id) return;
    if (nameOf(id) === id) id = OTHER;
    if (!quarters.has(id)) { quarters.set(id, new Map()); byQuarter.set(id, new Set()); }
    const sites = quarters.get(id);
    const seen = byQuarter.get(id);
    for (const r of view.resources) {
      if (!r.host || seen.has(r.url)) continue;
      if (r.networks?.length && r.networks.every(isTest)) continue; // the family view (solana) has its testnets too
      seen.add(r.url);
      urls.set(r.url, Boolean(urls.get(r.url) || r.payable));
      const site = siteOf(r.host);
      let s = sites.get(site);
      if (!s) sites.set(site, (s = { cats: new Map(), endpoints: 0, payable: 0, why: new Map() }));
      s.endpoints++;
      s.cats.set(r.category, (s.cats.get(r.category) || 0) + 1);
      if (r.payable) s.payable++;
      else {
        const why = r.problem || (r.verdict === 'unreachable' ? 'unreachable' : 'no_go');
        s.why.set(why, (s.why.get(why) || 0) + 1);
      }
    }
  }

  // homes: { sites: { site: { door } } } (lib/homes.js), or nothing. atlas: the star map, which has every seller.
  function build({ homes = null, atlas = null } = {}) {
    const top = (m) => [...m].sort((a, b) => b[1] - a[1] || (String(a[0]) < String(b[0]) ? -1 : 1))[0][0];
    const catIndex = new Map(CATEGORIES.map((c, i) => [c.id, i]));
    const siteIndex = new Map();
    const whyIndex = new Map();
    const indexIn = (m, v) => { if (!m.has(v)) m.set(v, m.size); return m.get(v); };
    const houseRows = (sites, extra = []) => [...sites]
      .sort((a, b) => b[1].endpoints - a[1].endpoints || (a[0] < b[0] ? -1 : 1))
      .map(([site, s]) => [indexIn(siteIndex, site), catIndex.get(top(s.cats)) ?? CATEGORIES.length - 1, s.endpoints, s.payable, ...(s.why.size || extra.length ? [s.why.size ? indexIn(whyIndex, top(s.why)) : null] : []), ...extra]);
    const quarter = (id, name, houses) => ({ id, name, sellers: new Set(houses.map((h) => h[0])).size, endpoints: houses.reduce((n, h) => n + h[2], 0), payable: houses.reduce((n, h) => n + h[3], 0), houses });
    const out = [];
    const small = [];
    for (const [id, sites] of [...quarters].sort((a, b) => b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1))) {
      if (id !== OTHER && sites.size >= MIN_SELLERS && out.length < MAX_QUARTERS) out.push(quarter(id, nameOf(id), houseRows(sites)));
      else small.push(...houseRows(sites, [id === OTHER ? 'another network' : nameOf(id)]));
    }
    if (small.length) out.push(quarter('small', 'Smaller networks', small.sort((a, b) => b[2] - a[2])));
    // The atlas also has sellers that were not looked at today (retired, asked to stop): nothing can be said about those.
    const today = new Map(); // site -> [looked at, can't be paid]
    for (const [i, days] of atlas?.endpoints || []) {
      if (!/[gcnx]$/.test(days)) continue;
      const site = atlas.sellers[i][0];
      if (!today.has(site)) today.set(site, [0, 0]);
      const t = today.get(site);
      t[0]++;
      if (/[nx]$/.test(days)) t[1]++;
    }
    const without = [...today].filter(([site]) => !siteIndex.has(site)).map(([, t]) => t);
    return {
      updated,
      categories: CATEGORIES.map((c) => ({ id: c.id, name: c.name })),
      sellers: siteIndex.size,
      endpoints: urls.size,
      payable: [...urls.values()].filter(Boolean).length,
      no_house: { sellers: without.length, endpoints: without.reduce((n, t) => n + t[0], 0), otherwise: without.filter((t) => t[1] < t[0]).length },
      sites: [...siteIndex.keys()].map((site) => [site, isIp(site) ? 0 : homes?.sites?.[site]?.door ?? null, ...(today.get(site) || [0, 0])]),
      why: [...whyIndex.keys()],
      quarters: out,
    };
  }
  return { add, build };
}

module.exports = { createTown, quarterOf, nameOf, MIN_SELLERS };
