'use strict';
// The page /vault: every file and element it needs is there, it says so when the contracts are not on X Layer, and what the example for an agent
// uses exists. What the page does with a chain is tried by hand with contracts/agent-vault/tests/page-server.mjs. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createApp } = require('../server');
const { createVaultList } = require('../lib/vault-list');

const read = (f) => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8'), html = read('vault.html'), js = read('vault.js');

test('the page and its files answer', async (t) => {
  const server = createApp({ env: {} }).listen(0); t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`, page = await fetch(`${base}/vault`);
  assert.equal(page.status, 200); assert.equal(await page.text(), html);
  const own = [...html.matchAll(/(?:src|href)="(\/[^"#]+\.(?:js|css|jpg|webp|png|svg|woff2)[^"]*)"/g)].map((m) => m[1]);
  assert.ok(own.length >= 4);
  for (const f of [...own, '/og-vault.jpg']) assert.equal((await fetch(base + f)).status, 200, f);
  assert.doesNotMatch(html, /<script[^>]+src="https?:/); // nothing of somebody else runs next to an owner's key
});

test('every element the script asks for is on the page, once', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  const asked = [...new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]))];
  assert.ok(asked.length > 30);
  assert.deepEqual(asked.filter((id) => !ids.includes(id)), []);
});

test('the script uses what the bundle has, and so does the example for an agent', () => {
  const box = vm.createContext({ TextEncoder, TextDecoder, crypto: globalThis.crypto, URL, setTimeout, clearTimeout, fetch, console });
  vm.runInContext(`${read('vendor/agent-vault.js')}\n;globalThis.names = Object.keys(AgentVault);`, box);
  const snippet = html.match(/id="snippet">([\s\S]*?)<\/code>/)[1];
  for (const text of [js, snippet]) for (const [, name] of text.matchAll(/\bW\.(\w+)/g)) assert.ok(box.names.includes(name), name);
});

test('the key stays in the page: the script stores nothing and sends nothing to a server of its own', () => {
  assert.doesNotMatch(js, /localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|XMLHttpRequest|WebSocket/);
  assert.deepEqual([...js.matchAll(/fetch\(([^)]*)\)/g)].map((m) => m[1]), ["'/api/v1/vault/list'"]);
  assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|document\.write/);
});

test('the list tells the page where the contracts are, and the demo only when there is one', async () => {
  const zero = `0x${'0'.repeat(64)}`, fetchImpl = async (url, init) => (init?.body ? new Response(JSON.stringify({ result: zero })) : new Response('{}'));
  const make = (more) => createVaultList({ env: {}, blocked: {}, fetchImpl, where: { list: `0x${'a1'.repeat(20)}`, factory: `0x${'b2'.repeat(20)}`, code: `0x${'c3'.repeat(20)}`, ...more } }).summary();
  const s = await make();
  assert.deepEqual([s.factory, s.vault_code, 'demo' in s], [`0x${'b2'.repeat(20)}`, `0x${'c3'.repeat(20)}`, false]);
  assert.deepEqual((await make({ demo: { vault: '0x1', agent_key: '0x2' } })).demo, { vault: '0x1', agent_key: '0x2' });
});
