// The OFAC SDN list's digital currency addresses, to screen where a buyer's money would go: the payTo of an
// x402 option and the recipient of an MPP option. Paying a listed address is a sanctions violation for US
// persons, whatever the service, so a listed payTo makes the preflight answer no_go.
//
// The list is presign-guard's free open copy (GET /v1/sanctions: every crypto address the US Treasury publishes
// in SDN.XML, refreshed there every few hours), held in memory. Once asked for, it is fetched again every hour by itself,
// also when nobody asks: the first check after a quiet night must not use yesterday's list. Lookups are exact:
// EVM and bech32 addresses lowercased, base58 (Solana, Tron, XRPL) and Algorand addresses as they are.
//
// A list is as old as the last time that the source was known to have nothing newer (checkedAt in presign-guard's answer).
// After STALE_MS the preflight and the payer check say so in their answer. After GONE_MS it clears nobody any more, so nobody is
// paid; who is on it still counts as listed.

const LIST_URL = 'https://presign-guard.fizzl.eu/v1/sanctions';
const REFRESH_MS = 60 * 60 * 1000;
const RETRY_MS = 60 * 1000; // for whoever asks while there is none, or an old one
const AGAIN_MS = 5 * 60 * 1000; // by itself, after a fetch that failed
const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_MS = 3 * DAY_MS; // as in presign-guard
const GONE_MS = 10 * DAY_MS;
const USER_AGENT = `x402-doctor/${require('../package.json').version} (sanctions list; +https://x402-doctor.fizzl.eu)`;

function addressKey(address) {
  const a = String(address).trim();
  return /^0x[0-9a-f]{40}$/i.test(a) || /^(bc1|ltc1|tb1)[0-9a-z]+$/i.test(a) ? a.toLowerCase() : a;
}

const DISABLED = { enabled: false, ready: async () => null, check: () => null, status: () => ({ enabled: false }) };

// list: the list JSON itself (tests); SANCTIONS=off turns screening off. Under `node --test` it is off unless a
// test passes a list or its own fetch, so the test suite never downloads the real list.
function createSanctions({ env = process.env, url = env.SANCTIONS_LIST_URL || LIST_URL, fetchImpl = globalThis.fetch, list = null, refreshMs = REFRESH_MS, againMs = AGAIN_MS, now = () => Date.now() } = {}) {
  if (!list && (env.SANCTIONS === 'off' || (process.env.NODE_TEST_CONTEXT && fetchImpl === globalThis.fetch))) return DISABLED;
  let state = null; // { index: Map, published, count, loadedAt, checkedAt }
  let loading = null;
  let lastAttempt = -Infinity;
  let lastError = null;
  let next = null; // the timer of the next fetch
  const use = (body) => {
    if (!body || !Array.isArray(body.addresses) || body.addresses.length === 0) throw new Error('not a sanctions list');
    const index = new Map(body.addresses.map((a) => [addressKey(a.address), a.entries ?? []]));
    const said = Date.parse(body.checkedAt);
    const checkedAt = said < now() ? said : now();
    lastError = null;
    if (state && checkedAt < state.checkedAt) return void (state.loadedAt = now()); // older than the one here, which stays
    state = { index, published: body.published ?? null, count: index.size, loadedAt: now(), checkedAt };
  };
  if (list) use(list);
  const age = () => now() - state.checkedAt;
  // The list as it may be used now, or null.
  const usable = () => (state && age() <= GONE_MS ? { ...state, stale: age() > STALE_MS } : null);
  const load = () => {
    if (loading) return loading;
    lastAttempt = now();
    loading = (async () => {
      try {
        const res = await fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(20000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        use(await res.json());
      } catch (err) {
        lastError = String(err?.message ?? err).slice(0, 160);
        console.error('[sanctions] list unavailable:', lastError);
      }
      return usable();
    })().finally(() => {
      loading = null;
      clearTimeout(next);
      next = setTimeout(load, lastError ? againMs : refreshMs);
      next.unref?.();
    });
    return loading;
  };
  // The list, loading it the first time (waiting at most waitMs), refreshing it in the background when it is older
  // than refreshMs, and trying again at most once a minute while it can't be had.
  async function ready({ waitMs = 3000 } = {}) {
    if (state && now() - state.loadedAt > refreshMs && now() - lastAttempt > RETRY_MS) load();
    const have = usable();
    if (have) return have;
    const pending = loading || (now() - lastAttempt > RETRY_MS ? load() : null);
    if (!pending) return null;
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); });
    try {
      return await Promise.race([pending, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    enabled: true,
    ready,
    /** { listed, entries, published } for an address, or null while there is no list that can say it. */
    check(address) {
      if (!state || !address) return null;
      const entries = state.index.get(addressKey(address)) ?? [];
      if (!entries.length && !usable()) return null;
      return { listed: entries.length > 0, entries, published: state.published };
    },
    status: () => ({ enabled: true, addresses: state?.count ?? 0, published: state?.published ?? null, checked_at: state ? new Date(state.checkedAt).toISOString() : null, ...(state && age() > STALE_MS && { stale: true }), ...(lastError && { lastError }) }),
  };
}

// Which list a report was made with; when it is an old one, also since when.
const listNote = (list) => ({ published: list.published, addresses: list.count, ...(list.stale && { stale: true, checked_at: new Date(list.checkedAt).toISOString() }) });

// For who is about to pay a seller: false while screening is on and there is no list that can clear anybody (none read yet, or
// too old). A preflight then judges nothing about the payout address (and says so), which is no ground to pay on. Asked first,
// and of the preflight itself (unscreened): a list can become too old in between.
async function canScreen(sanctions) {
  return !sanctions?.enabled || Boolean(await sanctions.ready().catch(() => null));
}
const unscreened = (pf) => Boolean(pf?.signals?.sanctions?.unavailable);
const noList = (who) => `There is no current OFAC sanctions list here to check the seller against, and without one ${who} pays nobody. Nothing was charged; try again later.`;

// "NAME (PROGRAM, PROGRAM)" for the first two SDN entries of a listed address.
function describeEntries(entries) {
  return (entries || []).slice(0, 2).map((e) => `${e.name}${e.programs?.length ? ` (${e.programs.join(', ')})` : ''}`).join('; ') || 'an SDN entry';
}

module.exports = { createSanctions, listNote, canScreen, unscreened, noList, addressKey, describeEntries, LIST_URL, USER_AGENT };
