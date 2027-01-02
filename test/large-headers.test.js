// Both servers as they really start: a payment of 40 KB is looked at, not stopped at the door with 431. (A payment with
// post-quantum signatures can be larger than the 16 KB that Node takes for all headers of a request together.)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const freePort = () => new Promise((ok, no) => { const p = net.createServer().on('error', no); p.listen(0, '127.0.0.1', () => { const { port } = p.address(); p.close(() => ok(port)); }); });
const ask = (port, route, size) => new Promise((ok, no) => {
  const headers = size ? { 'payment-signature': 'A'.repeat(size) } : {};
  http.get({ host: '127.0.0.1', port, path: route, headers }, (res) => { res.resume(); ok(res.statusCode); }).on('error', no);
});

for (const [file, route] of [['server.js', '/api/health'], ['buy-server.js', '/health']]) {
  test(`${file} takes a payment header of 40 KB, and not one of 80 KB`, { timeout: 60_000 }, async () => {
    const port = await freePort();
    const child = spawn(process.execPath, [file], { cwd: ROOT, stdio: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_OPTIONS: process.env.NODE_OPTIONS || '', PORT: String(port), BACKGROUND_JOBS: 'off', AGENT_PAYOUT_WALLET: '0x000000000000000000000000000000000000dEaD', FACILITATOR_URL: 'http://127.0.0.1:9' } });
    try {
      const end = Date.now() + 40_000;
      let up;
      while (!up && Date.now() < end) up = await ask(port, route).catch(() => new Promise((r) => { setTimeout(r, 100); }));
      assert.equal(up, 200);
      assert.equal(await ask(port, route, 40_000), 200);
      assert.equal(await ask(port, route, 80_000), 431);
    } finally {
      child.kill('SIGKILL');
    }
  });
}
