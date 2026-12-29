// Whether a seller has a web page at its own address, for the doors in Trust City (/trust/city): about six in ten do
// (29 Dec 2026), the others answer with JSON, an error or nothing, and a door must not open on that.
//
// The daily scan (scripts/homes.js) looks at every seller it has not looked at yet and at the ones it looked at longest
// ago, and writes homes.json on the trust-data branch:
//   { version, updated, sites: { site: { door, checked } } }
// door: 1 a page at https://<site>/, 2 one at https://www.<site>/ only, 0 none, null not known: the seller's firewall, a full
// server or a timeout stood between, which says nothing about a page.
'use strict';

const { siteOf, isShared, isIp } = require('./site');

const MIN_TEXT = 200; // characters of text; less is an empty shell or "it works", unless a script fills it
const LOOK = 200_000; // characters of the page that are read: enough for any head and the start of the text
const NOWHERE = /ENOTFOUND|ENODATA|ECONNREFUSED|altnames?|self.signed|certificate has expired/i; // no such address, or one a browser refuses too

// The characters outside the tags, up to `enough`. One pass with indexOf: a page of a stranger must not be able to make it slow.
function textLength(html, enough) {
  const low = html.toLowerCase();
  let n = 0;
  let at = 0;
  while (at < html.length && n < enough) {
    const tag = html.indexOf('<', at);
    n += html.slice(at, tag < 0 ? html.length : tag).replace(/\s+/g, ' ').trim().length;
    if (tag < 0) break;
    const end = low.startsWith('<style', tag) ? low.indexOf('</style', tag) : tag;
    const close = end < 0 ? -1 : html.indexOf('>', end);
    if (close < 0) break;
    at = close + 1;
  }
  return n;
}

function isPage(res) {
  if (!res || res.status !== 200 || !res.text) return false;
  const type = String(res.headers?.['content-type'] ?? res.headers?.get?.('content-type') ?? '');
  if (!/^text\/html\b|^application\/xhtml\+xml\b/i.test(type)) return false;
  const html = String(res.text).slice(0, LOOK);
  return /<script\b/i.test(html) || textLength(html, MIN_TEXT) >= MIN_TEXT;
}

// true a page, false none (an answer without one, or nothing at that address), null not known.
async function pageAt(host, fetchImpl) {
  let res;
  try { res = await fetchImpl(`https://${host}/`, { headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1' } }); } catch (err) { return err?.code === 'EBLOCKED' || NOWHERE.test(err?.message || '') ? false : null; } // EBLOCKED: a private address, never a door
  if (isPage(res)) return true;
  return [200, 204, 400, 402, 404, 405, 406, 410, 415, 426].includes(res?.status) ? false : null;
}

async function lookAt(site, { fetch: fetchImpl }) {
  if (isIp(site)) return 0; // never a link to a bare address
  const own = await pageAt(site, fetchImpl);
  if (own) return 1;
  // Only a registered name has a www of its own: a.example or a.co.uk, not a customer's name on a shared host.
  const www = !isShared(site) && siteOf(site) === site ? await pageAt(`www.${site}`, fetchImpl) : false;
  if (www) return 2;
  return own === null || www === null ? null : 0;
}

// The refreshed file. sites: today's sellers; the ones no longer there drop out, the ones not due keep their answer.
async function refreshHomes(previous, sites, { fetch: fetchImpl, date, max = 800, concurrency = 24, until = Infinity } = {}) {
  const known = previous?.sites || {};
  const out = {};
  const live = [...new Set(sites)];
  for (const s of live) if (known[s]) out[s] = known[s];
  const isNew = live.filter((s) => !known[s]);
  const old = live.filter((s) => known[s]).sort((a, b) => String(known[a].checked).localeCompare(String(known[b].checked)) || a.localeCompare(b));
  const due = [...isNew, ...old.slice(0, Math.max(0, max - isNew.length))];
  let next = 0;
  let checked = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, due.length) }, async () => {
    while (next < due.length && Date.now() < until) {
      const site = due[next++];
      const door = await lookAt(site, { fetch: fetchImpl });
      out[site] = { door: door ?? known[site]?.door ?? null, checked: date }; // not known today: what was seen before stays
      checked++;
    }
  }));
  return { homes: { version: 1, updated: date, sites: out }, checked, doors: Object.values(out).filter((v) => v.door).length };
}

module.exports = { isPage, lookAt, refreshHomes };
