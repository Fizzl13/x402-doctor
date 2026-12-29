// Whether a seller has a web page at its own address, for the doors in Trust City (/trust/city): about six in ten do
// (29 Dec 2026), the others answer with JSON, an error or nothing, and a door must not open on that.
//
// The daily scan (scripts/homes.js) looks at every seller it has not looked at yet and at the ones it looked at longest
// ago, and writes homes.json on the trust-data branch:
//   { version, updated, sites: { site: { door, checked } } }
// door: 1 a page at https://<site>/, 2 one at https://www.<site>/ only, 0 none.
'use strict';

const MIN_TEXT = 200; // characters of text; less is an empty shell or "it works", unless a script fills it

function isPage(res) {
  if (!res || res.status !== 200 || !res.text) return false;
  const type = String(res.headers?.['content-type'] ?? res.headers?.get?.('content-type') ?? '');
  if (!/^text\/html\b|^application\/xhtml\+xml\b/i.test(type)) return false;
  if (/<script\b/i.test(res.text)) return true;
  return res.text.replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().length >= MIN_TEXT;
}

async function lookAt(site, { fetch: fetchImpl }) {
  const get = async (host) => { try { return await fetchImpl(`https://${host}/`); } catch { return null; } };
  if (isPage(await get(site))) return 1;
  // Only a registered name has a www of its own: a.example, not a.b.example.
  if (site.split('.').length === 2 && isPage(await get(`www.${site}`))) return 2;
  return 0;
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
      out[site] = { door: await lookAt(site, { fetch: fetchImpl }), checked: date };
      checked++;
    }
  }));
  return { homes: { version: 1, updated: date, sites: out }, checked, doors: Object.values(out).filter((v) => v.door).length };
}

module.exports = { isPage, lookAt, refreshHomes };
