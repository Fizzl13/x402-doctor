'use strict';
// The page /vault: every file and element it needs is there, it says so when the contracts are not on X Layer, and what the example for an agent
// uses exists. What the page does with a chain is in contracts/agent-vault/tests/page.spec.mjs. No network.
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

test('the key stays in the page: the script stores nothing and sends a server only signatures, to link an AFUEL wallet', () => {
  assert.doesNotMatch(js, /localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|XMLHttpRequest|WebSocket/);
  assert.deepEqual([...js.matchAll(/fetch\(([^)]*)\)/g)].map((m) => m[1]), ["'/api/v1/vault/list'", '`/api/v1/vault/afuel?vault=${vault}`', "'/api/v1/vault/afuel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ vault, wallet, at: time, unlink, ...(signature ? { wallet_signature: W.base58(signature"]);
  assert.match(js, /wallet_signature: W\.base58\(signature\) \} : \{\}\), \.\.\.W\.ownerLinks\(k, text\) \}\) \}\);/); // what that is: a public key and a signature (contracts/agent-vault/tests/wallet.spec.mjs)
  assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|document\.write/);
});

test('the list tells the page where the contracts are, and the demo only when there is one', async () => {
  const zero = `0x${'0'.repeat(64)}`, fetchImpl = async (url, init) => (init?.body ? new Response(JSON.stringify({ result: zero })) : new Response('{}'));
  const make = (more) => createVaultList({ env: {}, blocked: {}, fetchImpl, where: { list: `0x${'a1'.repeat(20)}`, factory: `0x${'b2'.repeat(20)}`, code: `0x${'c3'.repeat(20)}`, ...more } }).summary();
  const s = await make();
  assert.deepEqual([s.factory, s.vault_code, 'demo' in s], [`0x${'b2'.repeat(20)}`, `0x${'c3'.repeat(20)}`, false]);
  assert.deepEqual((await make({ demo: { vault: '0x1', agent_key: '0x2' } })).demo, { vault: '0x1', agent_key: '0x2' });
});

test('the addresses on the page and in the README are those of deployments.json', () => {
  const { list, factory, code } = require('../contracts/agent-vault/deployments.json').xlayer;
  const at = (text) => [...new Set(text.match(/0x[0-9a-fA-F]{40}\b/g) || [])];
  // The only other one is USD₮0, in the link to a bridge.
  assert.match(html, /relay\.link\/bridge\/solana\?fromChainId=196&amp;fromCurrency=0x779Ded0c9e1022225f8E0630b35a9b54bE713736&amp;toCurrency=8Qj1i5Q8DJ1HJW2rEpdzED47jNi2f5XvaqwykqQQpump"/);
  assert.deepEqual(at(html.replace(/fromCurrency=0x[0-9a-fA-F]{40}/, '')), [list]);
  assert.deepEqual(at(fs.readFileSync(path.join(__dirname, '../contracts/agent-vault/README.md'), 'utf8')).filter((a) => !/^0x786C61/i.test(a)).sort(), [list, factory, code].sort());
});

test('when X Layer can\'t be read the server still says where the contracts are', async (t) => {
  const where = { list: `0x${'a1'.repeat(20)}`, factory: `0x${'b2'.repeat(20)}`, code: `0x${'c3'.repeat(20)}` };
  const vaultList = createVaultList({ env: {}, blocked: {}, where, fetchImpl: async () => { throw new Error('no network'); } });
  const server = createApp({ env: {}, vaultList }).listen(0); t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/vault/list`), d = await r.json();
  assert.deepEqual([r.status, d.error, d.contracts], [503, 'chain_unreachable', { list: where.list, factory: where.factory, vault_code: where.code }]);
});
