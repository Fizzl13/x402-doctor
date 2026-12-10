// The Render address sends every request to x402-doctor.fizzl.eu (lib/canonical-host.js), the health check aside.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { canonicalHost } = require('../lib/canonical-host');
const { createApp } = require('../server');

// What the middleware does with one request: { next: true } or the redirect it sends.
const run = (host, originalUrl, path = originalUrl.split('?')[0]) => {
  let out = null;
  const res = { redirect: (status, url) => { out = { status, url }; } };
  canonicalHost('https://x402-doctor.fizzl.eu')({ headers: { host }, originalUrl, path }, res, () => { out = { next: true }; });
  return out;
};

test('canonical host: the Render address goes to x402-doctor.fizzl.eu with 308, the health check and other hosts stay', () => {
  assert.deepEqual(run('x402-doctor.onrender.com', '/api/v1/preflight?url=https://example.com'), { status: 308, url: 'https://x402-doctor.fizzl.eu/api/v1/preflight?url=https://example.com' });
  assert.deepEqual(run('X402-Doctor.onrender.com:443', '/'), { status: 308, url: 'https://x402-doctor.fizzl.eu/' });
  assert.deepEqual(run('x402-doctor.onrender.com', '/api/health'), { next: true }, "Render's own probe");
  assert.deepEqual(run('x402-doctor.fizzl.eu', '/api/v1/diagnose'), { next: true });
  assert.deepEqual(run('127.0.0.1:4021', '/'), { next: true });
});

// A request with its own Host header (fetch doesn't let a caller set Host).
const get = (base, path, host) => new Promise((resolve, reject) => {
  const u = new URL(base);
  http.get({ hostname: u.hostname, port: u.port, path, headers: host ? { host } : {} }, (res) => { res.resume(); resolve({ status: res.statusCode, location: res.headers.location }); }).on('error', reject);
});

test('canonical host: wired into the app before everything else', async () => {
  const trustIndex = { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null };
  const app = createApp({ allowPrivate: true, env: {}, trustIndex });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.deepEqual(await get(base, '/api/v1/preflight?url=https://example.com', 'x402-doctor.onrender.com'), { status: 308, location: 'https://x402-doctor.fizzl.eu/api/v1/preflight?url=https://example.com' });
    assert.equal((await get(base, '/api/health', 'x402-doctor.onrender.com')).status, 200, 'the health check answers on the Render address');
    assert.notEqual((await get(base, '/api/v1/preflight?url=https://example.com')).status, 308, 'any other host is answered as before');
  } finally { server.close(); }
});

// The Railway address (…up.railway.app): sent on by the live copy, answered by a copy under test (BACKGROUND_JOBS=off).
test('canonical host: the Railway address goes to x402-doctor.fizzl.eu too, unless redirectRailway is off', () => {
  const runWith = (opts, host, originalUrl) => {
    let out = null;
    const res = { redirect: (status, url) => { out = { status, url }; } };
    canonicalHost('https://x402-doctor.fizzl.eu', opts)({ headers: { host }, originalUrl, path: originalUrl.split('?')[0] }, res, () => { out = { next: true }; });
    return out;
  };
  assert.deepEqual(run('x402-doctor-production.up.railway.app', '/api/v1/preflight?url=https://example.com'), { status: 308, url: 'https://x402-doctor.fizzl.eu/api/v1/preflight?url=https://example.com' });
  assert.deepEqual(run('x402-doctor-production.up.railway.app', '/health'), { next: true }, "Railway's own probe");
  assert.deepEqual(runWith({ redirectRailway: false }, 'x402-doctor-production.up.railway.app', '/api/v1/preflight'), { next: true }, 'a copy under test answers itself');
  assert.deepEqual(runWith({ redirectRailway: false }, 'x402-doctor.onrender.com', '/'), { status: 308, url: 'https://x402-doctor.fizzl.eu/' }, 'the Render address always goes on');
  assert.deepEqual(run('up.railway.app.example.com', '/'), { next: true }, 'a look-alike host stays');
});

test('canonical host: a copy with BACKGROUND_JOBS=off answers on its Railway address, and its discovery names the public domain', async () => {
  const trustIndex = { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null };
  const live = createApp({ allowPrivate: true, env: {}, trustIndex });
  const testing = createApp({ allowPrivate: true, env: { BACKGROUND_JOBS: 'off' }, trustIndex });
  const servers = await Promise.all([live, testing].map((app) => new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); })));
  const [a, b] = servers.map((s) => `http://127.0.0.1:${s.address().port}`);
  try {
    assert.equal((await get(a, '/.well-known/x402', 'x402-doctor-production.up.railway.app')).status, 308);
    assert.equal((await get(b, '/.well-known/x402', 'x402-doctor-production.up.railway.app')).status, 200);
    const doc = await (await fetch(`${b}/.well-known/x402`, { headers: { 'x-forwarded-host': 'x402-doctor-production.up.railway.app' } })).json();
    assert.ok(doc.resources.every((r) => r.url.startsWith('https://x402-doctor.fizzl.eu/')), JSON.stringify(doc.resources[0]));
  } finally { servers.forEach((s) => s.close()); }
});
