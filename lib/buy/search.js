// The inkoper's candidates for a need (buy-server.js): the wallet server's ranked search of the whole x402 Bazaar
// (wallet.fizzl.eu: ranked by meaning with TypeSafe Jev, with x402 Doctor's daily track record per seller), kept to
// what the inkoper may buy: payable in USDC on Base within the price cap, a track record of at least MIN_DAYS days
// payable on MIN_RATIO of them, relevant enough, and not the inkoper itself.
'use strict';

const { inEea } = require('../hosting-region');

const SEARCH_URL = process.env.BUY_SEARCH_URL || 'https://wallet.fizzl.eu/api/public/services/search';
const MIN_DAYS = 3;
const MIN_RATIO = 0.8;
const MIN_RELEVANCE = 0.6;
const OWN_HOST = /(^|\.)buy\.fizzl\.eu$/i;

const baseUsdOf = (r) => (r.prices || []).find((p) => /^base$/i.test(p.network))?.usd ?? null;

// Why a search result is left out, or null when it may be bought.
function leftOut(r, capUsd) {
  let host;
  try { host = new URL(r.url).hostname; } catch { return 'invalid url'; }
  if (OWN_HOST.test(host)) return 'the inkoper itself';
  const usd = baseUsdOf(r);
  if (usd === null) return 'not payable in USDC on Base';
  if (!(usd > 0) || usd > capUsd) return `price $${usd} above the cap of $${capUsd}`;
  if (!r.record || r.record.days < MIN_DAYS) return 'no track record yet';
  if (r.record.ratio < MIN_RATIO) return `payable on only ${r.record.payableDays} of ${r.record.days} days`;
  if (typeof r.relevance === 'number' && r.relevance < MIN_RELEVANCE) return 'not what was asked';
  return null;
}

// Where an example input goes when calling the API: a GET (or HEAD or DELETE) takes it as URL query parameters, the
// rest as a JSON body. Said in the pick, because agents passing a GET's example as a body lose it (Grok, 30 Oct 2026).
const exampleIn = (method) => (/^(GET|HEAD|DELETE)$/i.test(method || 'GET') ? 'query' : 'body');

// [{ url, method, description, example, example_in, price_usd, relevance, record }], best first: relevance and the track record in
// steps of 0.05 (0.99 and 1.0 count as equally relevant), then the cheapest, so between equals the inkoper keeps more of
// its $0.02 (on 23 Oct 2026 it picked a $0.01 BTC price at relevance 1 over $0.001 ones at 0.99). Sellers with a
// recent strike (lib/buy/strikes.js: paid, no usable answer) go last. With the on-chain record (lib/buy/onchain-record.js)
// each candidate carries what it shows for the seller (onchain), and a seller it holds back carries why (held) and goes
// after everything else: the inkoper does not pay it.
// The search ranks the whole catalog by meaning and can take 10–20 s on a cold cache (the first pick on 23 Oct 2026
// timed out and answered "internal error"): a timeout, a network error or a 5xx gets one more try, then a 503 that
// says so.
const step = (x) => Math.round((x ?? 0) / 0.05);
const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };

// What the catalog is searched with. A web address in the need names the thing to work on, not the kind of service:
// "is google.com up" found Google-related services and no uptime check (28 Oct 2026), while "is the website up" finds
// them. So addresses become "the website" (and e-mail addresses "an e-mail address") for the search only; the filler
// still gets the whole need, address included.
const EMAIL = /\b[\w.+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/gi;
const WEB = /\b(?:https?:\/\/\S+|(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|ai|dev|app|eu|nl|de|uk|co|xyz|info|me|tech|cloud|so|sh|gg|tv|us|fr|es|it)\b(?:\/\S*)?)/gi;
// "posts on x.com" asks for the social network, not for something about a website; "DNS records from x.com" does the
// opposite. A need that says both ("posts on x.com about SEO") is about the posts.
const ON_X = /\b(on|from)\s+["']?(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com(?:[/?#]\S*|(?![\w-]|\.\w))["']?/gi;
const ABOUT_A_SITE = /\b(?:whois|dns|mx|spf|subdomains?|favicon|tech stack|ssl|tls|https|certificates?|domains?|registrar|uptime|ping|latency|headers?|robots|sitemap|seo|lighthouse|screenshots?|html|links?|web ?pages?|pages?|sites?|websites?)\b/i;
const ABOUT_POSTS = /\b(?:posts?|posted|tweets?|threads?|replies|mentions?|hashtags?|followers?|profiles?|accounts?|timelines?|trends?|trending|people|users?)\b/i;
function searchQuery(need) {
  const q = String(need);
  const words = q.replace(WEB, ' ');
  return (ABOUT_A_SITE.test(words) && !ABOUT_POSTS.test(words) ? q : q.replace(ON_X, '$1 X (Twitter)')).replace(EMAIL, 'an e-mail address').replace(WEB, 'the website').replace(/\s+/g, ' ').trim().slice(0, 200);
}

// region 'eu': only sellers that declare an EU or EEA hosting region (regions: the trust-data regions.json hosts, from
// lib/buy/regions.js). It is what the seller says, not verified; each candidate carries it as region.declared.
async function candidatesFor(need, { capUsd, fetch: fetchImpl = globalThis.fetch, limit = 8, url = SEARCH_URL, timeoutMs = 20000, tries = 2, strikes = null, log = console, region = null, regions = null, onchain = null } = {}) {
  const q = new URLSearchParams({ q: searchQuery(need), max: String(capUsd), net: 'Base' }); // the wallet server's name for it
  let res = null;
  let why = '';
  for (let i = 0; i < tries && !res; i++) {
    try {
      const r = await fetchImpl(`${url}?${q}`, { headers: { accept: 'application/json', 'user-agent': 'fizzl-buy/1.0 (+https://buy.fizzl.eu)' }, signal: AbortSignal.timeout(timeoutMs) });
      if (r.ok) res = r;
      else { why = `HTTP ${r.status}`; if (r.status < 500) break; }
    } catch (err) {
      why = err.name === 'TimeoutError' ? 'no answer in time' : err.message;
    }
  }
  if (!res) throw Object.assign(new Error(`The catalog search failed (${why}); try again in a minute. Nothing was charged.`), { status: 503 });
  const results = (await res.json())?.results || [];
  // Without relevance (the wallet's ranking by meaning failed: TypeSafe answered HTTP 402 from 14 to 16 Nov 2026)
  // every result looked equally relevant and the price decided, so the cheapest keyword match won: a date calculator
  // for "weather in London", a crypto price for "time in Singapore" (buy-check 16 Nov: 5 of 10 delivered). A failed
  // ranking is not an answer: the search's own keyword order stays (sort is stable), also between two that weren't judged while
  // others were; it is logged, and the free pick says so (NOT_RANKED in buy-server.js).
  const ranked = results.some((r) => typeof r.relevance === 'number');
  if (results.length && !ranked) log.warn?.('[buy] the catalog search came back without relevance (not ranked by meaning): keeping its keyword order');
  const declared = (u) => (regions ? regions[hostOf(u)]?.region ?? null : undefined);
  return results
    .filter((r) => !leftOut(r, capUsd))
    .filter((r) => region !== 'eu' || inEea(declared(r.url)))
    .map((r) => ({ url: r.url, method: r.method || null, description: String(r.description || '').slice(0, 500), example: r.example ?? null, ...(r.example != null ? { example_in: exampleIn(r.method) } : {}), price_usd: baseUsdOf(r), relevance: r.relevance ?? null, record: r.record, ...(regions ? { region: { declared: declared(r.url), by: 'the seller (not verified)' } } : {}) }))
    .sort((a, b) => (typeof a.relevance === 'number' || typeof b.relevance === 'number' ? step(b.relevance) - step(a.relevance) || step(b.record.ratio) - step(a.record.ratio) || a.price_usd - b.price_usd || (b.relevance ?? 0) - (a.relevance ?? 0) : 0))
    .sort((a, b) => Number(Boolean(strikes?.has(hostOf(a.url)))) - Number(Boolean(strikes?.has(hostOf(b.url)))))
    .map((c) => withRecord(c, onchain))
    .sort((a, b) => Number(Boolean(a.held)) - Number(Boolean(b.held)))
    .slice(0, limit);
}

function withRecord(c, onchain) {
  if (!onchain || onchain.error) return c;
  const host = hostOf(c.url);
  const rec = onchain.record(host);
  const held = onchain.held(host);
  return { ...c, ...(rec ? { onchain: { purchases: rec.purchases, delivered: rec.delivered } } : {}), ...(held ? { held } : {}) };
}

module.exports = { candidatesFor, searchQuery, leftOut, baseUsdOf, SEARCH_URL, MIN_DAYS, MIN_RATIO, MIN_RELEVANCE };
