const test = require('node:test');
const assert = require('node:assert/strict');
const { securityTxt } = require('../lib/security-txt');
const { createApp } = require('../server');
const { createBuyApp } = require('../buy-server');

const trustStub = { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null };
const listen = (app) => new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r({ server: s, base: `http://127.0.0.1:${s.address().port}` })); });

test('security.txt: contact, a future Expires under a year, canonical from the public URL (RFC 9116)', () => {
  const now = new Date('2026-12-11T15:00:00Z');
  const txt = securityTxt('https://x402-doctor.fizzl.eu/', now);
  assert.match(txt, /^Contact: mailto:frits@fizzl\.eu$/m);
  assert.match(txt, /^Expires: 2027-06-09T00:00:00\.000Z$/m);
  assert.match(txt, /^Canonical: https:\/\/x402-doctor\.fizzl\.eu\/\.well-known\/security\.txt$/m);
  const exp = Date.parse(txt.match(/^Expires: (.+)$/m)[1]);
  assert.ok(exp > now.getTime() && exp - now.getTime() < 365 * 864e5);
});

test('security.txt is served as text/plain by the Doctor and Fizzl Buy, also at /security.txt', async () => {
  const noLog = { middleware: () => (_req, _res, next) => next() };
  const apps = [
    [createApp({ env: {}, trustIndex: trustStub }), 'https://x402-doctor.fizzl.eu'],
    [createBuyApp({ env: { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: '0x' + '1'.repeat(40) }, deps: { sanctions: null, trustIndex: null, lure: null, usageLog: noLog, signer: null } }), 'https://buy.test'],
  ];
  for (const [app, pub] of apps) {
    const { server, base } = await listen(app);
    try {
      for (const p of ['/.well-known/security.txt', '/security.txt']) {
        const res = await fetch(`${base}${p}`);
        assert.equal(res.status, 200, p);
        assert.match(res.headers.get('content-type'), /^text\/plain/, p);
        const body = await res.text();
        assert.match(body, /^Contact: mailto:frits@fizzl\.eu$/m, p);
        assert.ok(body.includes(`Canonical: ${pub}/.well-known/security.txt`), p);
      }
    } finally { server.close(); }
  }
});
