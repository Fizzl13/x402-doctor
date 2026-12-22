const { test } = require('node:test');
const assert = require('node:assert/strict');
const { bazaarAliases } = require('../lib/bazaar-aliases');

test('an alias path is rewritten to its route, query kept; other paths untouched', () => {
  const mw = bazaarAliases({ '/api/v1/x402-preflight': '/api/v1/preflight' });
  const run = (url) => { const req = { url }; mw(req, {}, () => {}); return req.url; };
  assert.equal(run('/api/v1/x402-preflight?url=https%3A%2F%2Fa.b'), '/api/v1/preflight?url=https%3A%2F%2Fa.b');
  assert.equal(run('/api/v1/x402-preflight/'), '/api/v1/preflight');
  assert.equal(run('/api/v1/preflight'), '/api/v1/preflight');
  assert.equal(run('/api/v1/x402-preflight-other'), '/api/v1/x402-preflight-other');
});

test('a path of very many slashes is read in no time', () => {
  const { canonicalPath } = require('../lib/buy/once');
  const long = `${'/'.repeat(300_000)}x`;
  const start = Date.now();
  bazaarAliases({ '/a': '/b' })({ url: long }, null, () => {});
  assert.equal(canonicalPath(long), long);
  assert.ok(Date.now() - start < 2000, 'the pattern /\\/+$/ needs minutes for this');
  assert.deepEqual(['/A/b//', '/', '', '//'].map(canonicalPath), ['/a/b', '/', '/', '/']);
});
