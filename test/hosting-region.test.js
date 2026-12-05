// The hosting region a seller declares (lib/hosting-region.js) and Fizzl Buy's region=eu (lib/buy/search.js, buy-server.js).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalRegion, inEea, regionIn, dueHosts, refreshRegions } = require('../lib/hosting-region');
const { candidatesFor } = require('../lib/buy/search');
const { createRegions } = require('../lib/buy/regions');
const { payableHosts } = require('../scripts/hosting-regions');

test('normalRegion and inEea: EU, EEA, US or a country code; the EEA countries count as EU', () => {
  assert.deepEqual(['eu', ' EEA ', 'us', 'de', 'UK', 'Europe', 'EUR', 7, null].map(normalRegion), ['EU', 'EEA', 'US', 'DE', 'GB', null, null, null, null]);
  assert.deepEqual(['EU', 'EEA', 'NL', 'NO', 'US', 'GB', 'CH', null].map(inEea), [true, true, true, true, false, false, false, false]);
});

test('regionIn: hosting_region in /.well-known/x402, info.x-hosting-region in an OpenAPI document', () => {
  assert.equal(regionIn({ version: 1, hosting_region: 'eu' }, 'well-known'), 'EU');
  assert.equal(regionIn({ info: { title: 'x', 'x-hosting-region': 'NL' } }, 'openapi'), 'NL');
  assert.equal(regionIn({ info: { 'x-hosting-region': 'NL' } }, 'well-known'), null, 'each file has its own place');
  assert.equal(regionIn(null, 'openapi'), null);
});

test('refreshRegions: the well-known first, then the OpenAPI; a rotating share; hosts no longer payable drop out', async () => {
  const files = {
    'https://wk.test/.well-known/x402': { hosting_region: 'EU' },
    'https://oa.test/.well-known/x402': { version: 1 },
    'https://oa.test/openapi.json': { info: { 'x-hosting-region': 'de' } },
    'https://none.test/openapi.json': { info: { title: 'no region' } },
  };
  const asked = [];
  const fetchImpl = async (url) => { asked.push(url); return files[url] ? { status: 200, text: JSON.stringify(files[url]) } : { status: 404, text: '' }; };
  const previous = { hosts: { 'old.test': { region: 'US', source: 'openapi', checked: '2026-12-01' }, 'gone.test': { region: 'EU', source: 'openapi', checked: '2026-12-01' } } };
  const { regions, checked, declared } = await refreshRegions(previous, ['wk.test', 'oa.test', 'none.test', 'old.test'], { fetch: fetchImpl, date: '2026-12-05', max: 3 });
  assert.equal(checked, 3);
  assert.deepEqual(regions.hosts['wk.test'], { region: 'EU', source: 'well-known', checked: '2026-12-05' });
  assert.deepEqual(regions.hosts['oa.test'], { region: 'DE', source: 'openapi', checked: '2026-12-05' });
  assert.deepEqual(regions.hosts['none.test'], { region: null, source: null, checked: '2026-12-05' });
  assert.deepEqual(regions.hosts['old.test'], previous.hosts['old.test'], 'not due this run (max 3, never-checked first): kept');
  assert.equal(regions.hosts['gone.test'], undefined, 'no longer payable: dropped');
  assert.equal(declared, 3);
  assert.ok(!asked.includes('https://wk.test/openapi.json'), 'the OpenAPI is not asked when the well-known declares it');
  assert.deepEqual(dueHosts({ hosts: { a: { checked: '2026-12-04' }, b: { checked: '2026-12-01' } } }, ['a', 'b', 'c'], { max: 2 }), ['c', 'b']);
});

test('payableHosts: the hosts of go and caution resources only', () => {
  const index = { resources: { 1: { url: 'https://a.test/x', last: { verdict: 'go' } }, 2: { url: 'https://b.test/x', last: { verdict: 'caution' } }, 3: { url: 'https://c.test/x', last: { verdict: 'no_go' } }, 4: { url: 'https://a.test/y', last: { verdict: 'go' } } } };
  assert.deepEqual(payableHosts(index).sort(), ['a.test', 'b.test']);
});

const result = (url) => ({ url, description: `weather at ${url}`, method: 'GET', example: null, prices: [{ network: 'Base', usd: 0.002 }], relevance: 0.95, record: { days: 30, payableDays: 30, ratio: 1 } });
const searchFetch = (results) => async () => Response.json({ results });

test('search region=eu: only sellers that declare an EU or EEA region, each carrying what it declared', async () => {
  const regions = { 'eu.test': { region: 'EU' }, 'nl.test': { region: 'NL' }, 'us.test': { region: 'US' } };
  const results = ['https://eu.test/w', 'https://nl.test/w', 'https://us.test/w', 'https://none.test/w'].map(result);
  const eu = await candidatesFor('weather', { capUsd: 0.01, fetch: searchFetch(results), region: 'eu', regions });
  assert.deepEqual(eu.map((c) => new URL(c.url).host).sort(), ['eu.test', 'nl.test']);
  assert.deepEqual(eu.find((c) => c.url.includes('nl.test')).region, { declared: 'NL', by: 'the seller (not verified)' });
  const all = await candidatesFor('weather', { capUsd: 0.01, fetch: searchFetch(results), regions });
  assert.equal(all.length, 4, 'without region=eu nothing is left out');
  assert.equal(all.find((c) => c.url.includes('none.test')).region.declared, null);
  const empty = await candidatesFor('weather', { capUsd: 0.01, fetch: searchFetch(results), region: 'eu', regions: {} });
  assert.deepEqual(empty, [], 'an unreadable regions file finds nothing rather than something unchecked');
});

test('createRegions: cached; an unreadable file is nothing declared', async () => {
  let n = 0;
  const r = createRegions({ url: 'https://x.test/regions.json', fetch: async () => { n++; return Response.json({ version: 1, hosts: { 'a.test': { region: 'EU' } } }); } });
  assert.deepEqual(await r.get(), { 'a.test': { region: 'EU' } });
  await r.get();
  assert.equal(n, 1);
  assert.deepEqual(await createRegions({ fetch: async () => { throw new Error('down'); } }).get(), {});
});
