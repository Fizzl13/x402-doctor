// The hosting region a seller declares (5 Dec 2026, after agentsvc.io asked for an "EU only" choice in Fizzl Buy's
// pick). Read from the seller's own files, never guessed:
//   - OpenAPI:            info["x-hosting-region"]
//   - /.well-known/x402:  "hosting_region" at the top level
// Values: "EU", "EEA", "US", or an ISO 3166-1 alpha-2 country code ("DE", "NL"), any case. It is the seller's claim,
// not something Fizzl verified, and every place that shows it says so.
//
// The daily scan refreshes a rotating share of the payable hosts (scripts/hosting-regions.js) into regions.json on the
// trust-data branch: { version, updated, hosts: { host: { region, source, checked } } }, where region is null when the
// host declares nothing. Fizzl Buy reads it for region=eu.
'use strict';

// EU member states plus Iceland, Liechtenstein and Norway (EEA): personal data may flow among them freely (GDPR).
const EEA = new Set(['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'IS', 'LI', 'NO']);

// "EU", "EEA", "US" or a two-letter country code, upper case; null for anything else.
function normalRegion(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().toUpperCase();
  if (v === 'EU' || v === 'EEA' || v === 'US') return v;
  if (/^[A-Z]{2}$/.test(v) && v !== 'UK') return v;
  if (v === 'UK') return 'GB';
  return null;
}

const inEea = (region) => region === 'EU' || region === 'EEA' || EEA.has(region);

// The declared region in an OpenAPI document or a /.well-known/x402 document (parsed JSON), or null.
function regionIn(doc, kind) {
  if (!doc || typeof doc !== 'object') return null;
  return normalRegion(kind === 'openapi' ? doc.info?.['x-hosting-region'] : doc.hosting_region);
}

// Hosts to check this run: never checked first, then the longest ago, at most max. Hosts no longer payable drop out.
function dueHosts(previous, hosts, { max = 800 } = {}) {
  const known = previous?.hosts || {};
  return [...new Set(hosts)]
    .sort((a, b) => String(known[a]?.checked || '').localeCompare(String(known[b]?.checked || '')) || a.localeCompare(b))
    .slice(0, max);
}

// Reads the declared region of one host: its /.well-known/x402 first (the x402 place for it), then /openapi.json.
async function checkHost(host, { fetch: fetchImpl }) {
  for (const [kind, path] of [['well-known', '/.well-known/x402'], ['openapi', '/openapi.json']]) {
    let res;
    try { res = await fetchImpl(`https://${host}${path}`); } catch { continue; }
    if (!res || res.status !== 200 || !res.text) continue;
    let doc;
    try { doc = JSON.parse(res.text); } catch { continue; }
    const region = regionIn(doc, kind);
    if (region) return { region, source: kind };
  }
  return { region: null, source: null };
}

// The refreshed regions file. hosts: today's payable hosts. Entries of hosts not in it are dropped; hosts not due this
// run keep their last answer.
async function refreshRegions(previous, hosts, { fetch: fetchImpl, date, max = 800, concurrency = 8 } = {}) {
  const live = new Set(hosts);
  const out = {};
  for (const [h, v] of Object.entries(previous?.hosts || {})) if (live.has(h)) out[h] = v;
  const due = dueHosts(previous, hosts, { max });
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, due.length) }, async () => {
    while (next < due.length) {
      const host = due[next++];
      out[host] = { ...(await checkHost(host, { fetch: fetchImpl })), checked: date };
    }
  }));
  const declared = Object.values(out).filter((v) => v.region).length;
  return { regions: { version: 1, updated: date, hosts: out }, checked: due.length, declared };
}

module.exports = { EEA, normalRegion, inEea, regionIn, dueHosts, checkHost, refreshRegions };
