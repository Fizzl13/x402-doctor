const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createUsageLog, paymentOf, attemptedNetwork, mcpToolCall, mcpPayment, agentOf } = require('../lib/usage-log');
const { notAgain } = require('../lib/payment-retry');
const { createUsageReader } = require('../lib/usage-reader');
const { createApp } = require('../server');
const { setupsFunnel } = require('../lib/usage-funnel');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const quiet = { warn() {}, error() {} };
const trustStub = { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null };

// A stand-in for the GitHub contents, trees and blobs APIs, backed by a Map.
function fakeGitHub({ conflictOnce = false } = {}) {
  const files = new Map(); // path -> text
  const shas = new Map(); // path -> sha
  let version = 0;
  let conflicted = false;
  const calls = [];
  // Real git blob shas, as GitHub uses them (the writer computes them from the raw bytes).
  const setFile = (path, text) => {
    files.set(path, text);
    const buf = Buffer.from(text);
    shas.set(path, require('node:crypto').createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex'));
    version++;
  };
  async function fetchFn(url, opts = {}) {
    const u = new URL(url);
    const method = opts.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    const contents = /\/contents\/(.+)$/.exec(u.pathname);
    if (contents) {
      const path = contents[1];
      if (method === 'GET') {
        if (!files.has(path)) return new Response('{}', { status: 404 });
        if (/raw/.test(opts.headers?.accept || '')) return new Response(files.get(path));
        // Like GitHub: no content in the JSON form for files over 1 MB.
        const big = Buffer.byteLength(files.get(path)) > 1024 * 1024;
        return Response.json({ sha: shas.get(path), content: big ? '' : Buffer.from(files.get(path)).toString('base64') });
      }
      const body = JSON.parse(opts.body);
      if (conflictOnce && !conflicted) {
        conflicted = true;
        return new Response('{}', { status: 409 });
      }
      if (files.has(path) && body.sha !== shas.get(path)) return new Response('{}', { status: 409 });
      setFile(path, Buffer.from(body.content, 'base64').toString('utf8'));
      return Response.json({}, { status: 201 });
    }
    if (/\/git\/trees\//.test(u.pathname)) {
      return Response.json({ tree: [...files.keys()].map((path) => ({ path, type: 'blob', sha: shas.get(path) })) });
    }
    const blob = /\/git\/blobs\/(.+)$/.exec(u.pathname);
    if (blob) {
      const entry = [...shas].find(([, s]) => s === blob[1]);
      return entry ? new Response(files.get(entry[0])) : new Response('{}', { status: 404 });
    }
    return new Response('{}', { status: 404 });
  }
  return { files, calls, setFile, fetchFn };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app).listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('usage log: appends one JSON line per call to events/<service>/<day>/<hour>.jsonl, clipped', async () => {
  const gh = fakeGitHub();
  const log = createUsageLog({ service: 'presign', env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => new Date('2026-09-24T10:00:00Z'), log: quiet });
  log.record({ route: 'check', input: { type: 'signature', typedData: { big: 'x'.repeat(1000) } }, result: { verdict: 'red' } });
  await log.flush();
  log.record({ route: 'check', input: { type: 'approval' }, result: { verdict: 'orange' } });
  await log.flush();
  const lines = gh.files.get('events/presign/2026-09-24/10.jsonl').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].service, 'presign');
  assert.equal(lines[0].t, '2026-09-24T10:00:00.000Z');
  assert.ok(lines[0].input.typedData.length <= 301, 'long input is cut');
  assert.equal(lines[1].result.verdict, 'orange');
});

test('usage log: retries a write that lost a race', async () => {
  const gh = fakeGitHub({ conflictOnce: true });
  const log = createUsageLog({ service: 'doctor', env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, log: quiet });
  log.record({ route: 'diagnose', input: { url: 'https://x.test' } });
  await log.flush();
  assert.equal([...gh.files.values()][0].trim().split('\n').length, 1);
});

test('usage log: without a token nothing is sent', async () => {
  const gh = fakeGitHub();
  const log = createUsageLog({ service: 'doctor', env: {}, fetchFn: gh.fetchFn, log: quiet });
  log.record({ route: 'diagnose' });
  await log.flush();
  assert.equal(gh.calls.length, 0);
  assert.equal(log.enabled, false);
});

test('paymentOf: amount and network from the payment header, tx and payer from the settlement', () => {
  const req = { headers: { 'payment-signature': b64({ accepted: { amount: '20000', network: 'eip155:8453' } }) } };
  const res = { getHeader: (k) => (k === 'PAYMENT-RESPONSE' ? b64({ success: true, transaction: '0xtx', network: 'eip155:8453', payer: '0xpayer' }) : undefined) };
  assert.deepEqual(paymentOf(req, res), { usd: 0.02, network: 'base', payer: '0xpayer', tx: '0xtx' });
  assert.equal(paymentOf({ headers: {} }, { getHeader: () => undefined }), null);
});

test('mcpToolCall finds the tools/call in a JSON-RPC body', () => {
  assert.deepEqual(mcpToolCall({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'ichimoku_trend', arguments: { pair: 'BTC-USDT' } } }), { tool: 'ichimoku_trend', args: { pair: 'BTC-USDT' } });
  assert.equal(mcpToolCall({ method: 'tools/list' }), null);
});

test('mcpPayment: amount from the call, settlement from the result', () => {
  const call = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'ichimoku_signal', _meta: { 'x402/payment': { accepted: { amount: '20000', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' } } } } };
  const reply = { jsonrpc: '2.0', result: { content: [], _meta: { 'x402/payment-response': { success: true, transaction: '5tx', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', payer: 'Payer' } } } };
  assert.deepEqual(mcpPayment(call, reply), { usd: 0.02, network: 'solana', payer: 'Payer', tx: '5tx' });
  assert.equal(mcpPayment(call, { jsonrpc: '2.0', result: { content: [] } }), null);
});

test('middleware: reads a JSON body written with res.end (MCP transport)', async () => {
  const gh = fakeGitHub();
  const usageLog = createUsageLog({ service: 'ichimoku', env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => new Date('2026-09-24T10:00:00Z'), log: quiet });
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use(usageLog.middleware((req, _res, body) => ({ route: 'mcp', input: mcpToolCall(req.body), result: { ok: Boolean(body && body.result) }, payment: mcpPayment(req.body, body) })));
  app.post('/mcp', (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [], _meta: { 'x402/payment-response': { success: true, transaction: '0xabc', network: 'eip155:8453', payer: '0xp' } } } }));
  });
  const { server, base } = await listen(app);
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ichimoku_signal', arguments: { pair: 'BTC-USDT' }, _meta: { 'x402/payment': { accepted: { amount: '20000', network: 'eip155:8453' } } } } };
  await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) });
  await new Promise((r) => setTimeout(r, 30));
  await usageLog.flush();
  server.close();
  const [line] = gh.files.get('events/ichimoku/2026-09-24/10.jsonl').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(line.paid, true);
  assert.equal(line.usd, 0.02);
  assert.equal(line.tx, '0xabc');
  assert.equal(line.input.tool, 'ichimoku_signal');
  assert.equal(line.result.ok, true);
});

test('middleware: a 402 is logged as a quote with the caller type, a refused payment as payment_failed', async () => {
  const gh = fakeGitHub();
  const usageLog = createUsageLog({ service: 'ichimoku', env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => new Date('2026-09-24T10:00:00Z'), log: quiet });
  const express = require('express');
  const app = express();
  app.use(usageLog.middleware((req, _res, body) => ({ route: 'signal', input: { pair: 'BTC-USDT' }, result: { signal: body && body.signal } })));
  app.get('/signal', (req, res) => (req.query.pay ? res.json({ signal: 'bullish' }) : res.status(402).json({ x402Version: 2, accepts: [] })));
  const { server, base } = await listen(app);
  await fetch(`${base}/signal`, { headers: { 'user-agent': 'my-agent/1.0' } });
  await fetch(`${base}/signal`, { headers: { 'user-agent': 'python-requests/2.32.3', 'payment-signature': b64({ bad: true }) } });
  await fetch(`${base}/signal?pay=1`, { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15' } });
  await new Promise((r) => setTimeout(r, 30));
  await usageLog.flush();
  server.close();
  const lines = gh.files.get('events/ichimoku/2026-09-24/10.jsonl').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 3);
  assert.deepEqual([lines[0].status, lines[0].quote, lines[0].agent, lines[0].paid, lines[0].result], [402, true, 'my-agent/1.0', false, undefined]);
  assert.equal(lines[0].payment_failed, undefined, 'no payment offered: just saw the price');
  assert.deepEqual([lines[1].quote, lines[1].payment_failed, lines[1].agent], [true, true, 'python-requests/2.32.3']);
  assert.deepEqual([lines[2].status, lines[2].quote, lines[2].agent, lines[2].result.signal], [200, undefined, 'browser', 'bullish']);
});

test('usage log: a bot\'s unpaid 402s are one line per hour, route and agent, with how many and from how many callers', async () => {
  const gh = fakeGitHub();
  let clock = new Date('2026-10-25T10:20:00Z');
  const usageLog = createUsageLog({ service: 'presign', env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => clock, log: quiet });
  const quote = (agent, visitor, extra = {}) => usageLog.record({ route: 'token', via: 'api', status: 402, quote: true, paid: false, agent, visitor, input: { address: '0x1' }, ...extra });
  quote('crawler', 'v1');
  quote('crawler', 'v2');
  quote('crawler', 'v1');
  quote('AgentRankProbe/0.1', 'v3');
  quote('crawler', 'v4', { payment_failed: true, reason: 'invalid signature' }); // offered a payment: kept as it is
  quote('node', 'v5'); // not a bot by its name: kept as it is
  usageLog.record({ route: 'token', via: 'api', status: 200, paid: true, usd: 0.01, agent: 'crawler', visitor: 'v1' }); // paid: always kept
  clock = new Date('2026-10-25T11:05:00Z');
  quote('crawler', 'v1');
  await usageLog.flush();
  const read = (hour) => (gh.files.get(`events/presign/2026-10-25/${hour}.jsonl`) || '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const ten = read('10');
  const counted = ten.filter((e) => e.count);
  assert.deepEqual(counted.map((e) => [e.t, e.agent, e.route, e.count, e.visitors, e.quote, e.status, e.via]), [
    ['2026-10-25T10:00:00.000Z', 'crawler', 'token', 3, 2, true, 402, 'api'],
    ['2026-10-25T10:00:00.000Z', 'AgentRankProbe/0.1', 'token', 1, 1, true, 402, 'api'],
  ]);
  assert.ok(counted.every((e) => e.input === undefined && e.visitor === undefined), 'no input or caller code on a counted line');
  assert.deepEqual(ten.filter((e) => !e.count).map((e) => [e.agent, e.payment_failed ?? null, e.paid]), [['crawler', true, false], ['node', null, false], ['crawler', null, true]]);
  assert.deepEqual(read('11').map((e) => [e.t, e.count]), [['2026-10-25T11:00:00.000Z', 1]], 'the next hour is counted in its own file');
});

test('middleware: a refused x402 payment logs the reason from the 402, with URLs blanked', async () => {
  const gh = fakeGitHub();
  const usageLog = createUsageLog({ service: 'ichimoku', env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => new Date('2026-09-24T10:00:00Z'), log: quiet });
  const express = require('express');
  const app = express();
  app.use(usageLog.middleware(() => ({ route: 'signal', input: {} })));
  // Verification failed: x402 puts the reason in PAYMENT-REQUIRED's error.
  app.get('/verify', (_req, res) => res.set('PAYMENT-REQUIRED', b64({ x402Version: 2, error: 'insufficient_funds', accepts: [] })).status(402).json({}));
  // Settlement failed: PAYMENT-RESPONSE's errorReason, here an RPC error naming a keyed URL.
  app.get('/settle', (_req, res) => res.set('PAYMENT-RESPONSE', b64({ success: false, errorReason: 'request to https://rpc.example/v2/SECRETKEY failed\nstack…' })).status(402).json({}));
  // Not sent because of another request: the 402 goes out as a 409 (lib/payment-retry.js).
  app.get('/again', (_req, res) => { notAgain(res); res.set('PAYMENT-RESPONSE', b64({ success: false, errorReason: 'payment_in_use' })).status(402).json({}); });
  const { server, base } = await listen(app);
  const pay = { 'payment-signature': b64({ x402Version: 2 }) };
  await fetch(`${base}/verify`, { headers: pay });
  await fetch(`${base}/settle`, { headers: pay });
  await fetch(`${base}/verify`); // no payment offered: no reason, just the price
  await fetch(`${base}/again`, { headers: pay });
  await new Promise((r) => setTimeout(r, 30));
  await usageLog.flush();
  server.close();
  const lines = gh.files.get('events/ichimoku/2026-09-24/10.jsonl').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual([lines[0].payment_failed, lines[0].reason], [true, 'insufficient_funds']);
  assert.deepEqual([lines[1].payment_failed, lines[1].reason], [true, 'request to <url> failed']);
  assert.equal(lines[1].protocol, undefined);
  assert.deepEqual([lines[2].payment_failed, lines[2].reason], [undefined, undefined]);
  assert.deepEqual([lines[3].status, lines[3].quote, lines[3].paid, lines[3].payment_failed, lines[3].reason], [409, undefined, false, true, 'payment_in_use']);
});

test('middleware: whatever a payment header holds, the call is logged; and what can\'t be logged stops nothing', async () => {
  const gh = fakeGitHub(), said = [];
  const usageLog = createUsageLog({ service: 'doctor', env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => new Date('2026-09-24T10:00:00Z'), log: { warn() {}, error: (m) => said.push(m) } });
  const app = require('express')();
  app.use(usageLog.middleware((req) => ({ route: 'diagnose', get input() { if (req.path === '/odd') throw new Error('not today'); return {}; } })));
  app.use((_req, res) => res.set('PAYMENT-REQUIRED', b64({ x402Version: 2, error: 'no', accepts: [] })).status(402).json({}));
  const { server, base } = await listen(app);
  const odd = [{ toString: 1 }, { a: 1 }, ['x'], 7, true, null, '__proto__', 'eip155:8453'];
  const call = async (path, header) => assert.equal((await fetch(`${base}${path}`, { headers: { 'payment-signature': header } })).status, 402);
  for (const network of odd) for (const p of [{ accepted: { network } }, { requirements: { network } }, { network }]) await call('/', b64(p));
  for (const p of [null, 7, 'x', [], { accepted: 7 }, { accepted: { toString: 1 } }]) await call('/', b64(p));
  await call('/odd', b64({}));
  await call('/', b64({ network: 'eip155:8453' }));
  await new Promise((r) => setTimeout(r, 30));
  await usageLog.flush();
  server.close();
  const lines = gh.files.get('events/doctor/2026-09-24/10.jsonl').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, odd.length * 3 + 6 + 1);
  assert.deepEqual([...new Set(lines.map((l) => l.network))], [undefined, '__proto__', 'base'], 'only a network that is a name');
  assert.deepEqual(said, ['[usage-log] a call was not logged: not today']);
});

test('agentOf: a short caller label, never the full User-Agent', () => {
  assert.equal(agentOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'), 'browser');
  assert.equal(agentOf('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), 'Googlebot/2.1');
  assert.equal(agentOf('x402-doctor-trust-scan/1.0 (+https://x402-doctor.fizzl.eu/trust)'), 'x402-doctor-trust-scan/1.0');
  assert.equal(agentOf('axios/1.7.2'), 'axios/1.7.2');
  assert.equal(agentOf(undefined), 'none');
  assert.equal(agentOf(`node ${'x '.repeat(300)}latebot/1.0`), 'node', 'only the first 500 characters are searched');
});

test('usage reader: reads the day files in range, newest first', async () => {
  const gh = fakeGitHub();
  gh.setFile('events/doctor/2026-09-24.jsonl', '{"t":"2026-09-24T09:00:00.000Z","service":"doctor"}\n{"t":"2026-09-24T11:00:00.000Z","service":"doctor"}\n');
  gh.setFile('events/ichimoku/2026-01-01.jsonl', '{"t":"2026-01-01T00:00:00.000Z","service":"ichimoku"}\n');
  const reader = createUsageReader({ env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => Date.parse('2026-09-24T12:00:00Z') });
  const out = await reader.load({ days: 7 });
  assert.equal(out.configured, true);
  assert.deepEqual(out.events.map((e) => e.t), ['2026-09-24T11:00:00.000Z', '2026-09-24T09:00:00.000Z']);
  assert.ok(!gh.calls.some((c) => c.includes('2026-01-01')), 'old day files are not downloaded');
});

test('usage reader: day files from before 25 Oct and hourly files after, both read; summaries per file', async () => {
  const gh = fakeGitHub();
  const line = (t, service = 'doctor', extra = {}) => `${JSON.stringify({ t, service, ...extra })}\n`;
  gh.setFile('events/doctor/2026-10-24.jsonl', line('2026-10-24T22:00:00.000Z'));
  gh.setFile('events/doctor/2026-10-25/09.jsonl', line('2026-10-25T09:10:00.000Z'));
  gh.setFile('events/doctor/2026-10-25/10.jsonl', line('2026-10-25T10:05:00.000Z') + line('2026-10-25T10:00:00.000Z', 'doctor', { count: 5 }));
  gh.setFile('events/trust-submit/2026-10-25/10.jsonl', line('2026-10-25T10:01:00.000Z', 'trust-submit'));
  gh.setFile('events/doctor/2026-10-25/notes.txt', 'not a log file');
  const reader = createUsageReader({ env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => Date.parse('2026-10-25T11:00:00Z') });
  const all = await reader.load({ days: 3 });
  assert.deepEqual(all.events.map((e) => e.t), ['2026-10-25T10:05:00.000Z', '2026-10-25T10:01:00.000Z', '2026-10-25T10:00:00.000Z', '2026-10-25T09:10:00.000Z', '2026-10-24T22:00:00.000Z']);
  assert.deepEqual((await reader.load({ days: 3, service: 'trust-submit' })).events.map((e) => e.service), ['trust-submit']);
  const { files } = await reader.summarizeAll((events, where) => ({ n: events.length, ...where }));
  assert.deepEqual(files.map((f) => [f.service, f.date, f.summary.n]).sort(), [['doctor', '2026-10-24', 1], ['doctor', '2026-10-25', 1], ['doctor', '2026-10-25', 2], ['trust-submit', '2026-10-25', 1]]);
});

test('usage reader: keeps only the current version of a day file (no pile-up as today\'s file changes)', async () => {
  const gh = fakeGitHub();
  const v1 = '{"t":"2026-09-24T09:00:00.000Z","service":"doctor"}\n';
  const v2 = `${v1}{"t":"2026-09-24T10:00:00.000Z","service":"doctor"}\n`;
  const reader = createUsageReader({ env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => Date.parse('2026-09-24T12:00:00Z') });
  const blobCalls = () => gh.calls.filter((c) => c.includes('/git/blobs/')).length;
  gh.setFile('events/doctor/2026-09-24.jsonl', v1);
  await reader.load({ days: 7 });
  gh.setFile('events/doctor/2026-09-24.jsonl', v2);
  assert.equal((await reader.load({ days: 7 })).events.length, 2);
  // Back to the first version: it was dropped when the file changed, so it is downloaded again.
  gh.setFile('events/doctor/2026-09-24.jsonl', v1);
  const before = blobCalls();
  assert.equal((await reader.load({ days: 7 })).events.length, 1);
  assert.equal(blobCalls(), before + 1, 'the old version was not kept in memory');
  // An unchanged file stays cached.
  await reader.load({ days: 7 });
  assert.equal(blobCalls(), before + 1);
});

test('usage reader: reads the newest days first and stops once it has max events', async () => {
  const gh = fakeGitHub();
  const line = (t) => `{"t":"${t}","service":"doctor"}\n`;
  gh.setFile('events/doctor/2026-09-24.jsonl', line('2026-09-24T09:00:00.000Z') + line('2026-09-24T10:00:00.000Z'));
  gh.setFile('events/presign/2026-09-24.jsonl', line('2026-09-24T11:00:00.000Z'));
  gh.setFile('events/doctor/2026-09-23.jsonl', line('2026-09-23T09:00:00.000Z'));
  gh.setFile('events/doctor/2026-09-22.jsonl', line('2026-09-22T09:00:00.000Z'));
  const reader = createUsageReader({ env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => Date.parse('2026-09-24T12:00:00Z') });
  const out = await reader.load({ days: 30, max: 2 });
  assert.deepEqual(out.events.map((e) => e.t), ['2026-09-24T11:00:00.000Z', '2026-09-24T10:00:00.000Z'], 'the newest max events');
  assert.equal(out.truncated, true);
  assert.equal(gh.calls.filter((c) => c.includes('/git/blobs/')).length, 2, "only today's two files are read: today already has enough");
  const all = await reader.load({ days: 30, max: 10 });
  assert.deepEqual([all.events.length, all.truncated], [5, false]);
});

test('usage reader: not configured without a token', async () => {
  const out = await createUsageReader({ env: {} }).load();
  assert.equal(out.configured, false);
});

test('admin pages: 404 without ADMIN_PASSWORD, 401 without the password, data with it', async () => {
  const usageReader = { load: async ({ days }) => ({ configured: true, repo: 'r', days, events: [{ t: '2026-09-24T00:00:00Z', service: 'doctor' }] }) };
  const closed = await listen(createApp({ env: {}, trustIndex: trustStub, usageReader }));
  assert.equal((await fetch(`${closed.base}/admin/usage`)).status, 404);
  closed.server.close();

  const open = await listen(createApp({ env: { ADMIN_PASSWORD: 'pw' }, trustIndex: trustStub, usageReader }));
  const auth = (p) => ({ headers: { authorization: `Basic ${Buffer.from(`me:${p}`).toString('base64')}` } });
  assert.equal((await fetch(`${open.base}/admin/usage`)).status, 401);
  assert.equal((await fetch(`${open.base}/admin/usage`, auth('wrong'))).status, 401);
  const page = await fetch(`${open.base}/admin/usage`, auth('pw'));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Usage/);
  const data = await (await fetch(`${open.base}/admin/usage/data?days=7`, auth('pw'))).json();
  assert.equal(data.days, 7);
  assert.equal(data.events.length, 1);
  assert.equal(data.funnel.preview_visitors, 0);
  assert.equal(data.facilitator.live.enabled, false, 'the Solana facilitator is on the page, off without its key');
  assert.equal(data.facilitator.fee_payer, null);
  assert.ok(data.pay_once.error, 'this log has no summaries: said, not shown as nobody');
  assert.match(await (await fetch(`${open.base}/admin/usage`, auth('pw'))).text(), /id="facilitatorPanel"/);
  assert.match(await (await fetch(`${open.base}/admin/usage`, auth('pw'))).text(), /id="payOncePanel"/);
  assert.match(await (await fetch(`${open.base}/admin/usage`, auth('pw'))).text(), /id="funnel"/);
  assert.match(await (await fetch(`${open.base}/admin/usage`, auth('pw'))).text(), /id="pkgOnly"[\s\S]*id="packageTiles"/);
  assert.match(await (await fetch(`${open.base}/admin/usage`, auth('pw'))).text(), /id="hideBots" checked/);
  open.server.close();
});

test('admin pages: the payment check for shops, with a log that can be summarized', async () => {
  const events = [{ t: new Date().toISOString(), service: 'doctor', route: 'payment check look', input: { url: 'https://a.example/x' }, result: { ready: false, missing: 'no_file' } }];
  const usageReader = { load: async () => ({ configured: true, repo: 'r', events: [] }), readText: async () => '{}', summarizeEach: async (kinds, { exact }) => (assert.ok(exact.includes('pay_once'), 'its counts have no times: the reader cuts the first day'), { files: Object.fromEntries(Object.entries(kinds).map(([key, of]) => [key, [{ service: 'doctor', summary: of(events, { service: 'doctor' }) }]])), unread: 0 }) };
  for (const on of [false, true]) {
    const { server, base } = await listen(createApp({ env: { ADMIN_PASSWORD: 'pw', AGENT_PAYOUT_WALLET: `0x${'11'.repeat(20)}`, DOCTOR_WARM_BAZAAR_INDEX: '0', ...(on && { PAY_ONCE_ORDERS: 'on' }) }, trustIndex: trustStub, usageReader }));
    try {
      const { pay_once: p } = await (await fetch(`${base}/admin/usage/data?days=7`, { headers: { authorization: `Basic ${Buffer.from('me:pw').toString('base64')}` } })).json();
      assert.deepEqual([p.open, p.complete, p.orders.total, p.looks.total, p.lookers[0]?.missing], [on, false, 0, 1, 'no_file'], JSON.stringify(p));
    } finally { server.close(); }
  }
});

test('admin pages: 10 wrong passwords from one IP lock it out, even with the right password', async () => {
  const usageReader = { load: async ({ days }) => ({ configured: true, repo: 'r', days, events: [] }) };
  const { server, base } = await listen(createApp({ env: { ADMIN_PASSWORD: 'pw' }, trustIndex: trustStub, usageReader }));
  const auth = (p) => ({ headers: { authorization: `Basic ${Buffer.from(`me:${p}`).toString('base64')}` } });
  // The browser's first request carries no credentials: not a failed attempt.
  for (let i = 0; i < 12; i++) assert.equal((await fetch(`${base}/admin/usage`)).status, 401);
  assert.equal((await fetch(`${base}/admin/usage`, auth('pw'))).status, 200);
  for (let i = 0; i < 10; i++) assert.equal((await fetch(`${base}/admin/usage`, auth(`guess${i}`))).status, 401);
  const locked = await fetch(`${base}/admin/usage`, auth('pw'));
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get('retry-after')) > 0);
  server.close();
});

test('admin pages: many addresses that guess do not wipe the count of the others', () => {
  const guard = require('../server').adminAuth({ ADMIN_PASSWORD: 'pw' });
  const ask = (ip, p) => { let code = null; guard({ ip, get: () => `Basic ${Buffer.from(`me:${p}`).toString('base64')}` }, { set() {}, status(c) { code = c; return this; }, send() {} }, () => { code = 200; }); return code; };
  for (let i = 0; i < 9; i++) ask('a', `guess${i}`);
  for (let i = 0; i < 10; i++) ask('old', `guess${i}`);
  for (let i = 0; i < 9_998; i++) ask(`b${i}`, 'x');
  assert.equal(ask('a', 'x'), 401, 'the tenth');
  assert.equal(ask('old', 'pw'), 429);
  ask('c', 'x'); // one more than are kept: the one that guessed longest ago goes
  assert.deepEqual([ask('a', 'pw'), ask('old', 'pw'), ask('b5', 'pw')], [429, 200, 200]);
});

test('admin lockout is per caller behind Render\'s three proxy hops, and a faked entry does not dodge it', async () => {
  const usageReader = { load: async ({ days }) => ({ configured: true, repo: 'r', days, events: [] }) };
  const { server, base } = await listen(createApp({ env: { ADMIN_PASSWORD: 'pw' }, trustIndex: trustStub, usageReader }));
  // As measured on Render: caller, a middle hop, then a private Render address.
  const from = (chain, p) => ({ headers: { 'x-forwarded-for': chain, authorization: `Basic ${Buffer.from(`me:${p}`).toString('base64')}` } });
  try {
    for (let i = 0; i < 10; i++) assert.equal((await fetch(`${base}/admin/usage`, from('203.0.113.7, 104.16.0.1, 10.0.0.5', `guess${i}`))).status, 401);
    assert.equal((await fetch(`${base}/admin/usage`, from('203.0.113.7, 104.16.0.1, 10.0.0.5', 'pw'))).status, 429, 'the guesser is locked out');
    assert.equal((await fetch(`${base}/admin/usage`, from('93.184.216.34, 104.16.0.1, 10.0.0.5', 'pw'))).status, 200, 'another caller through the same hops is not');
    assert.equal((await fetch(`${base}/admin/usage`, from('1.2.3.4, 203.0.113.7, 104.16.0.1, 10.0.0.5', 'pw'))).status, 429, 'a faked leading entry changes nothing');
  } finally {
    server.close();
  }
});

test('nohumans claim: a pending token goes on its endpoint only; none pending now', async () => {
  const express = require('express');
  const { nohumansClaim, CLAIMS } = require('../lib/nohumans-claim');
  assert.deepEqual(CLAIMS.headers, {}, 'no claim pending');
  const app = express();
  app.use(nohumansClaim({ headers: { '/api/v1/preflight': 'tok' }, wellKnown: null }));
  app.get('*', (_req, res) => res.status(402).end());
  const { server, base } = await listen(app);
  try {
    assert.equal((await fetch(`${base}/api/v1/preflight`)).headers.get('x-nohumans-claim'), 'tok');
    assert.equal((await fetch(`${base}/api/v1/fix`)).headers.get('x-nohumans-claim'), null);
    assert.equal((await fetch(`${base}/.well-known/nohumans-claim`)).headers.get('x-nohumans-claim'), null);
  } finally {
    server.close();
  }
});

test('every response carries the security headers', async () => {
  const { server, base } = await listen(createApp({ env: {}, trustIndex: trustStub }));
  for (const path of ['/', '/.well-known/x402-trust.txt', '/api/v1/diagnose']) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(res.headers.get('x-frame-options'), 'DENY', path);
    assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/, path);
    assert.match(res.headers.get('strict-transport-security'), /max-age=31536000/, path);
    assert.equal(res.headers.get('x-powered-by'), null, path);
  }
  server.close();
});

test('doctor: a web diagnosis is logged with what was asked, static files are not', async () => {
  const gh = fakeGitHub();
  const usageLog = createUsageLog({ service: 'doctor', env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => new Date('2026-09-24T10:00:00Z'), log: quiet });
  const { server, base } = await listen(createApp({ env: {}, trustIndex: trustStub, usageLog }));
  await fetch(`${base}/api/diagnose`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'not a url' }) });
  await fetch(`${base}/`);
  await new Promise((r) => setTimeout(r, 30));
  await usageLog.flush();
  server.close();
  const lines = (gh.files.get('events/doctor/2026-09-24/10.jsonl') || '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].route, 'diagnose');
  assert.equal(lines[0].via, 'web');
  assert.equal(lines[0].status, 400);
  assert.equal(lines[0].paid, false);
  assert.deepEqual(lines[0].input, { url: 'not a url' });
  assert.equal(lines[0].result.error, 'Not a valid URL.');
});

test('usage log middleware: a body written as a Uint8Array (the MCP transport) reaches describe', async () => {
  const gh = fakeGitHub();
  const log = createUsageLog({ service: 'doctor', env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => new Date('2026-09-26T10:00:00Z'), log: quiet });
  const mw = log.middleware((_req, _res, body) => ({ route: 'x402_quick_check', via: 'mcp', result: { overall: body && body.result && JSON.parse(body.result.content[0].text).overall } }));
  const app = require('express')();
  app.use(mw);
  app.post('/mcp', (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const reply = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ overall: 'pass' }) }] } };
    res.end(new TextEncoder().encode(JSON.stringify(reply)));
  });
  const { server, base } = await listen(app);
  await fetch(`${base}/mcp`, { method: 'POST' });
  await new Promise((r) => setTimeout(r, 30));
  await log.flush();
  server.close();
  const line = JSON.parse(gh.files.get('events/doctor/2026-09-26/10.jsonl').trim());
  assert.deepEqual(line.result, { overall: 'pass' });
});

test('visitor code: stable per IP and secret, never the IP itself', () => {
  const { visitorOf } = require('../lib/usage-log');
  assert.match(visitorOf('203.0.113.7', 's1'), /^[0-9a-f]{12}$/);
  assert.equal(visitorOf('::ffff:203.0.113.7', 's1'), visitorOf('203.0.113.7', 's1'));
  assert.notEqual(visitorOf('203.0.113.7', 's1'), visitorOf('203.0.113.7', 's2'));
  assert.equal(visitorOf('203.0.113.7', undefined), undefined);
});

test('setups funnel: preview visitors, then the price, then a paid /setups within 24 hours', () => {
  const ev = (t, visitor, route, extra = {}) => ({ t: `2026-09-27T${t}:00Z`, service: 'ichimoku', route, visitor, status: 200, ...extra });
  const events = [
    ev('10:00', 'a', 'setups_preview', { via: 'web' }),
    ev('10:05', 'a', 'setups', { quote: true, status: 402 }),
    ev('10:06', 'a', 'setups', { paid: true, usd: 0.5 }),
    ev('11:00', 'b', 'setups_preview', { via: 'api' }),
    ev('11:01', 'b', 'setups_preview', { via: 'api' }),
    ev('11:02', 'b', 'setups', { quote: true, status: 402 }),
    ev('12:00', 'c', 'setups_preview', { via: 'web' }),
    ev('09:00', 'c', 'trade_setups', { paid: true, usd: 0.5 }), // before c's preview
    ev('13:00', 'd', 'trade_setups', { paid: true, usd: 0.5 }), // MCP agent, never previewed
    ev('13:00', 'e', 'setups_preview', { status: 502 }), // a failed preview does not count
    { t: '2026-09-27T13:00:00Z', service: 'doctor', route: 'setups_preview', visitor: 'f', status: 200 },
  ].sort((x, y) => (x.t < y.t ? 1 : -1));
  assert.deepEqual(setupsFunnel(events), {
    window_hours: 24,
    preview_calls: 4,
    preview_visitors: 3,
    preview_visitors_web: 2,
    saw_price: 2,
    paid: 1,
    revenue_after_preview: 0.5,
    paid_calls_without_preview: 2,
    revenue_without_preview: 1,
  });
});

test('setups funnel: a payment more than 24 hours after the preview is not counted as following it', () => {
  const f = setupsFunnel([
    { t: '2026-09-28T11:00:00Z', service: 'ichimoku', route: 'setups', visitor: 'a', status: 200, paid: true, usd: 0.5 },
    { t: '2026-09-27T10:00:00Z', service: 'ichimoku', route: 'setups_preview', visitor: 'a', status: 200 },
  ]);
  assert.equal(f.paid, 0);
  assert.equal(f.paid_calls_without_preview, 1);
});

test('feedback in the app: a long report passes (its own parser, not the 4 kB one) and lands in the usage log', async () => {
  const recorded = [];
  const usageLog = { record: (e) => recorded.push(e), middleware: () => (_req, _res, next) => next() };
  const { server, base } = await listen(createApp({ env: {}, trustIndex: trustStub, usageLog, usageReader: { load: async () => ({}) } }));
  const message = 'é'.repeat(1990); // about 4 kB in UTF-8
  const res = await fetch(`${base}/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'bug', message, endpoint: '/api/v1/fix' }) });
  assert.equal(res.status, 202);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].route, 'feedback');
  assert.equal(recorded[0].feedback.message, message);
  server.close();
});

test('protocolOf tells x402, MPP, both and none apart for the usage log', () => {
  const { protocolOf } = require('../server');
  assert.equal(protocolOf({ overall: 'pass', checks: [], challenge: { x402Version: 2 } }), 'x402');
  assert.equal(protocolOf({ overall: 'warn', checks: [], challenge: null, mpp: [{ method: 'tempo' }] }), 'mpp');
  assert.equal(protocolOf({ overall: 'pass', checks: [], challenge: {}, mpp: [{ method: 'evm' }] }), 'both');
  assert.equal(protocolOf({ overall: 'fail', checks: [], challenge: null }), 'none');
  assert.equal(protocolOf({ overall: 'pass', checks: [], challenge: null, l402: [{ sats: 10 }] }), 'l402');
  assert.equal(protocolOf({ overall: 'pass', checks: [], challenge: {}, l402: [{ sats: 10 }] }), 'x402+l402');
  assert.equal(protocolOf({ error: 'bad url' }), undefined);
  assert.equal(protocolOf(null), undefined);
});

test('usage log: no payment header, credit key, cookie or IP address in a line, whatever the call came with', async () => {
  const gh = fakeGitHub();
  const usageLog = createUsageLog({ service: 'doctor', env: { USAGE_LOG_TOKEN: 't', USAGE_LOG_SALT: 's' }, fetchFn: gh.fetchFn, now: () => new Date('2026-12-24T10:00:00Z'), log: quiet });
  const app = require('express')();
  app.set('trust proxy', 1);
  app.use(usageLog.middleware(() => ({ route: 'diagnose', input: { url: 'https://seller.example/' }, result: { ok: true } })));
  app.get('/paid', (_req, res) => res.json({ ok: true }));
  const { server, base } = await listen(app);
  const payment = b64({ x402Version: 2, accepted: { amount: '10000', network: 'eip155:8453' }, payload: { signature: '0xabcdef0123456789' } });
  const sent = { 'payment-signature': payment, 'x-payment': payment, 'x-credit-key': `xdc_${'k'.repeat(43)}`, authorization: 'Bearer very-secret', cookie: 'session=very-private', 'x-forwarded-for': '198.51.100.77' };
  await fetch(`${base}/paid`, { headers: sent });
  await new Promise((r) => setTimeout(r, 30));
  await usageLog.flush();
  server.close();
  const text = gh.files.get('events/doctor/2026-12-24/10.jsonl');
  assert.equal(JSON.parse(text).route, 'diagnose');
  for (const secret of [...Object.values(sent), '0xabcdef0123456789', 'very-secret', 'very-private', '127.0.0.1']) assert.ok(!text.includes(secret), secret.slice(0, 40));
});

test('middleware: a refused MPP credential is payment_failed with protocol mpp; an MPP payment is paid with protocol mpp', async () => {
  const gh = fakeGitHub();
  const usageLog = createUsageLog({ service: 'doctor', env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => new Date('2026-10-04T10:00:00Z'), log: quiet });
  const express = require('express');
  const app = express();
  app.use(usageLog.middleware(() => ({ route: 'diagnose', input: {}, result: {} })));
  app.get('/paid', (req, res) => {
    if (req.query.ok) { res.locals.mppPayment = { usd: 0.01, network: 'Base', payer: '0xabc', tx: '0x1', protocol: 'mpp' }; return res.json({ ok: true }); }
    if (req.query.used) { res.locals.notSent = 'payment_already_used'; return res.status(409).json({}); }
    if (/^Payment /.test(req.headers.authorization || '')) res.locals.mppRefused = 'That challenge has expired. Ask again for a fresh 402.';
    res.status(402).json({});
  });
  const { server, base } = await listen(app);
  await fetch(`${base}/paid`, { headers: { authorization: 'Payment eyJ4IjoxfQ' } });
  await fetch(`${base}/paid`, { headers: { authorization: 'Bearer abc' } });
  await fetch(`${base}/paid?ok=1`, { headers: { authorization: 'Payment eyJ4IjoxfQ' } });
  await fetch(`${base}/paid?used=1`, { headers: { authorization: 'Payment eyJ4IjoxfQ' } });
  await new Promise((r) => setTimeout(r, 30));
  await usageLog.flush();
  server.close();
  const lines = gh.files.get('events/doctor/2026-10-04/10.jsonl').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual([lines[0].quote, lines[0].payment_failed, lines[0].protocol, lines[0].reason], [true, true, 'mpp', 'That challenge has expired. Ask again for a fresh 402.']);
  assert.deepEqual([lines[1].quote, lines[1].payment_failed, lines[1].protocol], [true, undefined, undefined]);
  assert.deepEqual([lines[2].paid, lines[2].usd, lines[2].protocol, lines[2].payer], [true, 0.01, 'mpp', '0xabc']);
  assert.deepEqual([lines[3].status, lines[3].quote, lines[3].paid, lines[3].payment_failed, lines[3].protocol, lines[3].reason], [409, undefined, false, true, 'mpp', 'payment_already_used'], 'not taken, and no new challenge');
});

test('attemptedNetwork: the network a refused payment was tried on (x402 header or MPP method)', () => {
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const req = (headers) => ({ headers });
  assert.equal(attemptedNetwork(req({ 'payment-signature': b64({ accepted: { network: 'eip155:8453' } }) })), 'base');
  assert.equal(attemptedNetwork(req({ 'x-payment': b64({ network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }) })), 'solana');
  assert.equal(attemptedNetwork(req({ 'payment-signature': b64({ accepted: { network: 'xrpl:0' } }) })), 'xrpl');
  assert.equal(attemptedNetwork(req({ authorization: `Payment ${b64u({ challenge: { method: 'tempo' } })}` })), 'Tempo');
  assert.equal(attemptedNetwork(req({ authorization: `Payment ${b64u({ challenge: { method: 'evm' } })}` })), 'base');
  assert.equal(attemptedNetwork(req({ authorization: 'Payment eyJ4IjoxfQ' })), null);
  assert.equal(attemptedNetwork(req({ 'payment-signature': b64({ bad: true }) })), null);
  assert.equal(attemptedNetwork(req({})), null);
});

test('networksOf: the payment networks a checked endpoint offers, for the usage log', () => {
  const { networksOf } = require('../server');
  assert.equal(networksOf({ challenge: { accepts: [{ network: 'eip155:8453' }, { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }, { network: 'eip155:8453' }] }, mpp: [{ method: 'tempo' }] }), 'Base, Solana, MPP tempo');
  assert.equal(networksOf({ challenge: { accepts: [{ network: 'xrpl:0' }] } }), 'XRP Ledger');
  assert.equal(networksOf({ overall: 'fail' }), undefined);
  assert.equal(networksOf(null), undefined);
});

test('paymentConfig: RLUSD on the XRP Ledger in production (CDP), off in tests, overridable', () => {
  const { paymentConfig } = require('../lib/paid-api');
  const base = { AGENT_PAYOUT_WALLET: '0x6B0F4651eD42893ab58139938175E4a69f175F25' };
  assert.equal(paymentConfig(base).accepts.length, 1, 'no CDP, no XRPL_PAY_TO: Base only');
  const prod = paymentConfig({ ...base, CDP_API_KEY_ID: 'k', CDP_API_KEY_SECRET: 's' }).accepts;
  const x = prod.find((a) => a.network === 'xrpl:0');
  assert.equal(x.payTo, 'r9xmBsRr8Ao7jRgjjxreMiAwGiCK2FGwqw');
  assert.equal(x.extra.invoiceId, 'x402-doctor.fizzl.eu');
  assert.equal(paymentConfig({ ...base, CDP_API_KEY_ID: 'k', CDP_API_KEY_SECRET: 's', XRPL_PAY_TO: 'off' }).accepts.some((a) => a.network === 'xrpl:0'), false);
  const { usdOf } = require('../lib/usage-log');
  assert.equal(usdOf({ network: 'xrpl:0', asset: '524C555344000000000000000000000000000000', amount: '0.001' }), 0.001);
});

// A really signed XRPL payment, another one for each number.
const xrpl = require('xrpl');
const xrplWallet = xrpl.Wallet.generate();
const xrplBlob = (n) => xrplWallet.sign({ TransactionType: 'Payment', Account: xrplWallet.address, Destination: 'r9xmBsRr8Ao7jRgjjxreMiAwGiCK2FGwqw', Amount: '1', Sequence: n, Fee: '12', LastLedgerSequence: 100 }).tx_blob;

test('XRPL: a t54 payment settles once; the same payment again is a duplicate (t54\'s /settle is idempotent), in whatever form it comes, and a failed settle can be retried', async () => {
  const { createXrplFacilitator } = require('../lib/xrpl-facilitator');
  let t = 0;
  let fail = false;
  const settled = [];
  const t54 = { verify: async () => ({ isValid: true }), settle: async (p) => { settled.push(p.payload.signedTxBlob); return fail ? { success: false, errorReason: 'tefPAST_SEQ' } : { success: true, transaction: 'ABC' }; } };
  const fac = createXrplFacilitator({ wsUrl: 'wss://127.0.0.1:9', t54, now: () => t });
  const pay = (blob) => ({ x402Version: 2, accepted: { network: 'xrpl:0' }, payload: { signedTxBlob: blob, invoiceId: 'x402-doctor.fizzl.eu' } });
  const [AA, BB, CC, DD] = [1, 2, 3, 4].map(xrplBlob);
  assert.equal((await fac.settle(pay(AA), {})).success, true);
  const at = AA.indexOf('7321'), moved = AA.slice(0, at) + AA.slice(at + 70) + AA.slice(at, at + 70); // its SigningPubKey at the end
  for (const blob of [AA, AA.toLowerCase(), moved]) {
    const again = await fac.settle(pay(blob), {});
    assert.deepEqual([again.success, again.errorReason], [false, 'duplicate_settlement'], 'a replayed payment buys nothing');
  }
  for (const what of ['zz', undefined]) assert.deepEqual([(await fac.settle(pay(what), {})).errorReason, (await fac.verify(pay(what), {})).invalidReason], ['invalid_payload', 'invalid_payload']);
  assert.deepEqual(settled, [AA], 'the replay never reaches t54');
  assert.equal((await fac.settle(pay(BB), {})).success, true, 'another payment settles');
  fail = true;
  assert.equal((await fac.settle(pay(CC), {})).success, false);
  fail = false;
  assert.equal((await fac.settle(pay(CC), {})).success, true, 'a failed settle frees the blob for a retry');
  t += 8 * 24 * 3600 * 1000;
  assert.equal((await fac.settle(pay(AA), {})).success, true, 'after a week the claim is gone');
  const parallel = await Promise.all([fac.settle(pay(DD), {}), fac.settle(pay(DD), {})]);
  assert.deepEqual(parallel.map((r) => r.success).sort(), [false, true], 'two at once: one settles');
});

test("XRPL: what can't be read as a payment, or would take long to read, reaches neither the library nor t54", async () => {
  const { createXrplFacilitator } = require('../lib/xrpl-facilitator');
  const reached = [];
  const way = (name) => ({ scheme: 'exact', caipFamily: 'xrpl:*', getExtra: () => undefined, getSigners: () => [], verify: async () => (reached.push(`${name} verify`), { isValid: true, payer: 'r' }), settle: async () => (reached.push(`${name} settle`), { success: true, transaction: 'AB', network: 'xrpl:0' }) });
  const fac = createXrplFacilitator({ wsUrl: 'wss://127.0.0.1:9', scheme: way('own'), t54: way('t54'), onLedger: async () => false });
  const terms = { scheme: 'exact', network: 'xrpl:0' };
  for (const invoice of [{}, { invoiceId: 'x' }]) {
    const pay = (blob) => ({ x402Version: 2, accepted: terms, payload: { signedTxBlob: blob, ...invoice } });
    for (const payment of ['zz', 'AB'.repeat(4001), 'EA'.repeat(3000), '', undefined].map(pay)) assert.deepEqual([(await fac.verify(payment, terms)).invalidReason, (await fac.settle(payment, terms)).errorReason], ['invalid_payload', 'invalid_payload']);
    assert.deepEqual(reached, []);
    assert.deepEqual([(await fac.verify(pay(xrplBlob(9)), terms)).isValid, (await fac.settle(pay(xrplBlob(9)), terms)).success], [true, true]);
    assert.equal(reached.splice(0).length, 2);
  }
});

// A t54 payment signed on testnet (13 Oct 2026) and the id the ledger gave it.
const TESTNET_BLOB = '120000232FF676FC2401482F00201B01482F3F50118D33D3DD43B9E4F4C3360F499765BF00C90F302CB7AFB9545FA67F79DDFF9072614000000000004E2068400000000000000A7321ED17C5501C694D47A4944A4552C61EF6E164EDD54F86D4216CF9D6CB98F992542A74405456FA9362161C17565A68893F3CFCFA3623F56C48DA0047C67A1BB6CD30F5DCA5D3F046FE250901574F1A1256548346409ECFCD00D573766309F43445ED6C0F81147731F4DF42A63D35BB8A06341856FE28535F197083140C8A850AAB95254D89763620F3DEC18E86F471F4F9EA7D2A696368696D6F6B752D7369676E616C2E66697A7A6C2E657520474554202F7369676E616C2F3A70616972E1F1';
const TESTNET_HASH = '1266EDE7843F07B65D172AB8C74F09A36F784CE499A3087E8E95C538DA3B1E46';

test('XRPL: a t54 payment whose transaction is already on the ledger is a replay, even after a restart; a failed settle may still be retried', async () => {
  const { createXrplFacilitator, txHash } = require('../lib/xrpl-facilitator');
  assert.equal(txHash(TESTNET_BLOB), TESTNET_HASH, 'the id is SHA-512Half of TXN\\0 + the blob');
  const at = TESTNET_BLOB.indexOf('7321');
  assert.equal(txHash(TESTNET_BLOB.slice(0, at) + TESTNET_BLOB.slice(at + 70) + TESTNET_BLOB.slice(at, at + 70)), TESTNET_HASH, 'as the ledger writes it');
  const [OLD, NEW] = [1, 2].map(xrplBlob);
  const onLedger = new Set([OLD]);
  const asked = [];
  const verified = [];
  let fail = false;
  const t54 = { verify: async (p) => (verified.push(p.payload.signedTxBlob), { isValid: true }), settle: async () => (fail ? { success: false, errorReason: 'timeout' } : { success: true, transaction: 'ABC' }) };
  const fac = createXrplFacilitator({ wsUrl: 'wss://127.0.0.1:9', t54, onLedger: async (blob) => (asked.push(blob), onLedger.has(blob)) });
  const pay = (blob) => ({ x402Version: 2, accepted: { network: 'xrpl:0' }, payload: { signedTxBlob: blob, invoiceId: 'x402-doctor.fizzl.eu' } });
  assert.deepEqual(await fac.verify(pay(OLD), {}), { isValid: false, invalidReason: 'duplicate_settlement', payer: '' }, 'a fresh process still refuses an old payment');
  assert.equal((await fac.verify(pay(NEW), {})).isValid, true);
  assert.deepEqual(verified, [NEW], 'the replay never reaches t54');
  fail = true;
  assert.equal((await fac.settle(pay(NEW), {})).success, false);
  onLedger.add(NEW);
  fail = false;
  asked.length = 0;
  assert.equal((await fac.verify(pay(NEW), {})).isValid, true, 't54 may have submitted it before the failure: the retry goes on');
  assert.deepEqual(asked, [], 'no ledger lookup for a retry');
  assert.equal((await fac.settle(pay(NEW), {})).success, true);
});

test('XRPL: the ledger lookup asks rippled for the transaction by id; not found or no answer lets the payment through', async () => {
  const { createXrplFacilitator, txHash } = require('../lib/xrpl-facilitator');
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { method, params } = JSON.parse(body);
      seen.push([method, params[0].transaction]);
      const found = params[0].transaction === TESTNET_HASH;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: found ? { status: 'success', hash: TESTNET_HASH, validated: true } : { status: 'error', error: 'txnNotFound' } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const rpcUrl = `http://127.0.0.1:${srv.address().port}`;
  const t54 = { verify: async () => ({ isValid: true }), settle: async () => ({ success: true }) };
  const pay = (blob) => ({ x402Version: 2, payload: { signedTxBlob: blob, invoiceId: 'x' } });
  try {
    const fac = createXrplFacilitator({ wsUrl: 'wss://127.0.0.1:9', rpcUrl, t54 });
    assert.equal((await fac.verify(pay(TESTNET_BLOB), {})).invalidReason, 'duplicate_settlement');
    assert.equal((await fac.verify(pay(xrplBlob(1)), {})).isValid, true);
    assert.deepEqual(seen, [['tx', TESTNET_HASH], ['tx', txHash(xrplBlob(1))]]);
  } finally {
    srv.close();
  }
  const down = createXrplFacilitator({ wsUrl: 'wss://127.0.0.1:9', rpcUrl: 'http://127.0.0.1:9', t54 });
  assert.equal((await down.verify(pay(TESTNET_BLOB), {})).isValid, true, 'rippled unreachable: the in-memory claims still hold');
});

test('XRPL: t54-format payments go to t54, accepts carry the x402 SourceTag', async () => {
  const { createXrplFacilitator, X402_SOURCE_TAG } = require('../lib/xrpl-facilitator');
  const calls = [];
  const t54 = { verify: async () => (calls.push('t54 verify'), { isValid: true }), settle: async () => (calls.push('t54 settle'), { success: true }) };
  const fac = createXrplFacilitator({ wsUrl: 'wss://127.0.0.1:9', t54 });
  const t54Payment = { x402Version: 2, payload: { signedTxBlob: TESTNET_BLOB, invoiceId: 'x' } };
  await fac.verify(t54Payment, {});
  await fac.settle(t54Payment, {});
  assert.deepEqual(calls, ['t54 verify', 't54 settle']);
  const { paymentConfig } = require('../lib/paid-api');
  const x = paymentConfig({ AGENT_PAYOUT_WALLET: '0x6B0F4651eD42893ab58139938175E4a69f175F25', XRPL_PAY_TO: 'r9xmBsRr8Ao7jRgjjxreMiAwGiCK2FGwqw' }).accepts.find((a) => a.network === 'xrpl:0');
  assert.equal(x.extra.sourceTag, X402_SOURCE_TAG);
});

test('usage log: a file over 1 MB keeps its lines (read raw), and writes are batched', async () => {
  const gh = fakeGitHub();
  const path = 'events/doctor/2026-10-07/10.jsonl';
  const old = `${'x'.repeat(1100 * 1024)}\n`;
  gh.setFile(path, old);
  const log = createUsageLog({ service: 'doctor', env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => new Date('2026-10-07T10:00:00Z'), log: quiet });
  log.record({ route: 'diagnose', status: 200 });
  log.record({ route: 'preflight', status: 200 });
  assert.equal(gh.calls.length, 0, 'nothing written until the flush');
  await log.flush();
  const text = gh.files.get(path);
  assert.ok(text.startsWith(old), 'the old lines are still there');
  assert.equal(text.slice(old.length).trim().split('\n').length, 2);
  assert.deepEqual(gh.calls, [`GET /repos/Fizzl13/usage-log/contents/${path}`, `PUT /repos/Fizzl13/usage-log/contents/${path}`], 'one read and one write for both events');
});

test('usage log: the next write to the same file skips the read; a file changed elsewhere is read again', async () => {
  const gh = fakeGitHub();
  const path = 'events/doctor/2026-10-14/10.jsonl';
  const log = createUsageLog({ service: 'doctor', env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => new Date('2026-10-14T10:00:00Z'), log: quiet });
  const contents = `PUT /repos/Fizzl13/usage-log/contents/${path}`;
  const read = `GET /repos/Fizzl13/usage-log/contents/${path}`;
  log.record({ route: 'diagnose', status: 200 });
  await log.flush();
  log.record({ route: 'preflight', status: 200 });
  await log.flush();
  assert.deepEqual(gh.calls, [read, contents, contents], 'one read, then writes only');
  // Another writer (a deploy's old instance) appends: the stale sha is refused and the file read again.
  gh.setFile(path, `${gh.files.get(path)}{"t":"2026-10-14T10:00:01.000Z","service":"doctor","route":"fix"}\n`);
  log.record({ route: 'diagnose', status: 402 });
  await log.flush();
  assert.deepEqual(gh.calls.slice(3), [contents, read, contents]);
  assert.deepEqual(gh.files.get(path).trim().split('\n').map((l) => JSON.parse(l).route), ['diagnose', 'preflight', 'fix', 'diagnose'], 'no line lost');
});

test('usage reader: load and summarizeAll at the same time download each day file once', async () => {
  const gh = fakeGitHub();
  gh.setFile('events/doctor/2026-09-24.jsonl', '{"t":"2026-09-24T09:00:00.000Z","service":"doctor"}\n');
  gh.setFile('events/presign/2026-09-24.jsonl', '{"t":"2026-09-24T10:00:00.000Z","service":"presign"}\n');
  const reader = createUsageReader({ env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn, now: () => Date.parse('2026-09-24T12:00:00Z') });
  const [log, sums] = await Promise.all([reader.load({ days: 1 }), reader.summarizeAll((events) => events.length)]);
  assert.equal(log.events.length, 2);
  assert.deepEqual(sums.files.map((f) => f.summary), [1, 1]);
  assert.equal(gh.calls.filter((c) => c.includes('/git/blobs/')).length, 2, 'one download per file');
});

test('usage reader: summarizeEach makes every kind from one list of files and one download per file, however slow; a kind that fails is left out', async () => {
  const blobs = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`s${i}`, `{"t":"2026-09-2${i}T09:00:00.000Z","service":"doctor"}\n`]));
  let trees = 0, downloads = 0, turn = 0;
  const fetchFn = async (url) => {
    await new Promise((ok) => setTimeout(ok, [1, 12, 5, 20, 3][turn++ % 5])); // never in step
    if (url.includes('/git/trees/')) { trees++; return Response.json({ tree: Object.keys(blobs).map((sha, i) => ({ type: 'blob', path: `events/doctor/2026-09-2${i}.jsonl`, sha })) }); }
    downloads++;
    return new Response(blobs[url.split('/').pop()]);
  };
  const reader = createUsageReader({ env: { USAGE_LOG_TOKEN: 't' }, fetchFn });
  const kinds = { n: (events) => events.length, first: (events) => events[0].t.slice(0, 10), odd: (events, { date }) => { if (Number(date.slice(-1)) % 2) throw new Error('no'); return date; } };
  const { configured, files } = await reader.summarizeEach(kinds, { from: '2026-09-22' });
  const of = (key) => files[key].map((f) => f.summary).sort();
  assert.deepEqual([configured, of('n').length, of('first')[0], of('odd')], [true, 7, '2026-09-22', ['2026-09-22', '2026-09-24', '2026-09-26', '2026-09-28']]);
  assert.deepEqual([trees, downloads], [1, 7]);
  assert.deepEqual((await reader.summarizeAll(kinds.n, { key: 'n' })).files.length, 9, 'the same summaries by their own name');
  assert.equal(downloads, 9, 'only the two older files were new');
  assert.deepEqual(await createUsageReader({ env: {}, fetchFn }).summarizeEach(kinds), { configured: false, files: { n: [], first: [], odd: [] }, unread: 0 });
});

test('usage reader: a range that starts halfway a day cuts that day\'s files for a summary without times, each time anew; a file it can\'t read is told', async () => {
  const gh = fakeGitHub(), line = (t) => `${JSON.stringify({ t })}\n`;
  gh.setFile('events/doctor/2026-09-22.jsonl', line('2026-09-22T09:00:00.000Z') + line('2026-09-22T15:00:00.000Z') + line('2026-09-22T21:00:00.000Z'));
  gh.setFile('events/doctor/2026-09-23/02.jsonl', line('2026-09-23T02:00:00.000Z'));
  gh.setFile('events/doctor/2026-09-21.jsonl', line('2026-09-21T23:00:00.000Z'));
  let refuse = false;
  const reader = createUsageReader({ env: { USAGE_LOG_TOKEN: 't' }, fetchFn: async (url, init) => (refuse && url.includes('/git/blobs/') ? new Response('busy', { status: 502 }) : gh.fetchFn(url, init)) });
  const kinds = { cut: (events) => events.length, whole: (events) => events.length };
  const sums = async (from) => { const r = await reader.summarizeEach(kinds, { from, exact: ['cut'] }); return [r.files.cut, r.files.whole].map((list) => list.map((f) => f.summary).sort()).concat(r.unread); };
  assert.deepEqual(await sums('2026-09-22T12:00:00.000Z'), [[1, 2], [1, 3], 0]);
  assert.deepEqual(await sums('2026-09-22T15:00:00.000Z'), [[1, 2], [1, 3], 0], 'from that moment on');
  assert.deepEqual(await sums('2026-09-22T16:00:00.000Z'), [[1, 1], [1, 3], 0], 'not kept from the last time');
  assert.deepEqual(await sums('2026-09-22'), [[1, 3], [1, 3], 0], 'a day: the whole file');
  refuse = true;
  assert.deepEqual(await sums('2026-09-22T12:00:00.000Z'), [[1], [1, 3], 1], 'what was summarized before stays');
});

test('usage page: payments, prices, the facilitator and products come over the whole range, and each log file is downloaded once for them', async () => {
  const gh = fakeGitHub();
  const now = Date.now(), t = (daysAgo) => new Date(now - daysAgo * 864e5).toISOString(), lines = (...events) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  gh.setFile(`events/buy/${t(9).slice(0, 10)}.jsonl`, lines({ t: t(9), service: 'buy', route: 'x402_buy', status: 200, paid: true, usd: 0.02, payer: 'rCustomer', network: 'xrpl' }));
  gh.setFile(`events/ichimoku/${t(8).slice(0, 10)}.jsonl`, lines({ t: t(8), service: 'ichimoku', route: 'setups_preview', status: 200, visitor: 'v1' }, { t: t(7.99), service: 'ichimoku', route: 'setups', status: 402, quote: true, visitor: 'v1' }));
  const reader = createUsageReader({ env: { USAGE_LOG_TOKEN: 't' }, fetchFn: gh.fetchFn });
  // The call list stops at the newest calls: here it holds none of these.
  const usageReader = { ...reader, load: async ({ days }) => ({ configured: true, repo: 'r', days, truncated: true, events: [] }) };
  const { base, server } = await listen(createApp({ env: { ADMIN_PASSWORD: 'pw' }, trustIndex: trustStub, usageReader }));
  const data = await (await fetch(`${base}/admin/usage/data?days=30`, { headers: { authorization: `Basic ${Buffer.from('me:pw').toString('base64')}` } })).json();
  server.close();
  assert.deepEqual([data.payments.totals.range.outside.payments, data.payments.outside.length, data.price_funnel.error, data.facilitator.error], [1, 1, undefined, undefined]);
  assert.deepEqual(data.products.map((e) => e.route), ['setups_preview', 'x402_buy']);
  assert.deepEqual([data.funnel.preview_visitors, data.funnel.saw_price], [1, 1]);
  assert.equal(gh.calls.filter((c) => c.includes('/git/blobs/')).length, 2, 'one download per file');
  assert.equal(gh.calls.filter((c) => c.includes('/git/trees/')).length, 1, 'and one list of files for all four');
});

test('usage page: "last 24 hours" is 24 hours for who saw a price and for the facilitator too, and files that can\'t be read are told', async () => {
  const gh = fakeGitHub(), now = Date.now(), t = (hours) => new Date(now - hours * 36e5).toISOString();
  const byDay = new Map(), add = (e) => { const day = e.t.slice(0, 10); byDay.set(day, (byDay.get(day) || '') + JSON.stringify(e) + '\n'); };
  // Two on the first day of the range, before and after the moment it starts (they may be one day file), and one now.
  for (const [hours, visitor] of [[24.01, 'before'], [23.99, 'after'], [0.01, 'now']]) {
    add({ t: t(hours), service: 'doctor', route: 'preflight', status: 402, quote: true, visitor });
    add({ t: t(hours), service: 'doctor', route: 'facilitator info', status: 200, visitor });
  }
  for (const [day, text] of byDay) gh.setFile(`events/doctor/${day}.jsonl`, text);
  let refuse = false;
  const usageReader = createUsageReader({ env: { USAGE_LOG_TOKEN: 't' }, fetchFn: async (url, init) => (refuse && url.includes('/git/blobs/') ? new Response('busy', { status: 502 }) : gh.fetchFn(url, init)) });
  const { base, server } = await listen(createApp({ env: { ADMIN_PASSWORD: 'pw' }, trustIndex: trustStub, usageReader }));
  const read = async () => (await fetch(`${base}/admin/usage/data?days=1`, { headers: { authorization: `Basic ${Buffer.from('me:pw').toString('base64')}` } })).json();
  const data = await read();
  gh.setFile(`events/doctor/${t(0).slice(0, 10)}/23.jsonl`, `${JSON.stringify({ t: t(0) })}\n`);
  refuse = true;
  const less = await read();
  server.close();
  assert.deepEqual([data.price_funnel.kinds.client.visitors, data.facilitator.calls.info, data.unread_files], [2, 2, 0]);
  assert.ok(less.unread_files >= 1);
});

test('whyOf: the caution and no_go reason codes of a preflight for the usage log, not the info lines', () => {
  const { whyOf } = require('../server');
  assert.equal(whyOf({ verdict: 'caution', reasons: [{ level: 'info', code: 'onchain_payments' }, { level: 'caution', code: 'price_high' }, { level: 'caution', code: 'lure' }] }), 'caution:price_high, caution:lure');
  assert.equal(whyOf({ verdict: 'no_go', reasons: [{ level: 'no_go', code: 'no_402' }] }), 'no_go:no_402');
  assert.equal(whyOf({ verdict: 'go', reasons: [{ level: 'info', code: 'not_in_bazaar' }] }), undefined);
  assert.equal(whyOf(null), undefined);
  assert.equal(whyOf({ error: 'x' }), undefined);
});
