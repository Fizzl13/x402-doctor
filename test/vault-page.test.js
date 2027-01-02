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
  for (const f of [...own, '/og-vault.jpg', '/vault-owner-tool.html']) assert.equal((await fetch(base + f)).status, 200, f);
  assert.doesNotMatch(html, /<script[^>]+src="https?:/); // nothing of somebody else runs next to an owner's key
});

test('every element the script asks for is on the page, once', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  const asked = [...new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]))];
  assert.ok(asked.length > 30);
  assert.deepEqual(asked.filter((id) => !ids.includes(id)), []);
});

test('a link within the page has somewhere to go, and the wallet button leads to the choice', () => {
  for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) assert.ok(html.includes(` id="${id}"`), id);
  assert.match(html, /class="nav-cta" href="#wallets"/);
});

test('the script uses what the bundle has, and so does the example for an agent', () => {
  const box = vm.createContext({ TextEncoder, TextDecoder, crypto: globalThis.crypto, URL, setTimeout, clearTimeout, fetch, console });
  vm.runInContext(`${read('vendor/agent-vault.js')}\n;globalThis.names = Object.keys(AgentVault);`, box);
  for (const [, name] of js.matchAll(/\bW\.(\w+)/g)) assert.ok(box.names.includes(name), name);
  const snippet = html.match(/id="snippet">([\s\S]*?)<\/code>/)[1], names = snippet.match(/import \{ (\w+), (\w+) \} from "\.\/vault-agent\.mjs"/).slice(1), served = read('vault-agent.mjs').match(/\nexport \{([\s\S]*?)\};/)[1];
  for (const name of names) assert.match(served, new RegExp(`\\b${name}\\b`));
});

test('the key stays in the page: the script stores nothing and sends a server only signatures, for a change or to link an AFUEL wallet', () => {
  assert.doesNotMatch(js, /localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|XMLHttpRequest|WebSocket/);
  assert.deepEqual([...js.matchAll(/fetch\(([^)]*)\)/g)].map((m) => m[1]), ["'/api/v1/vault/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: tx.to, data: tx.data }", "'/api/v1/vault/send', { signal: AbortSignal.timeout(10_000", "'/api/v1/vault/list'", "'/vault-owner-tool.html'", '`/api/v1/vault/afuel?vault=${vault}`', "'/api/v1/vault/afuel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ vault, wallet, at: time, unlink, ...(signature ? { wallet_signature: W.base58(signature"]);
  assert.match(js, /wallet_signature: W\.base58\(signature\) \} : \{\}\), \.\.\.W\.ownerLinks\(k, text\) \}\) \}\);/); // what that is: a public key and a signature (contracts/agent-vault/tests/wallet.spec.mjs)
  assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|document\.write/);
});

// count.js in a browser that is only what it asks for: what it sends, what it shows, and what a press on a button keeps.
function visit({ cookie = '', nav = {}, referrer = '', saves = true, host = 'x402-doctor.fizzl.eu' } = {}) {
  const sent = [], set = [], later = [];
  const node = (tag) => ({ tag, children: [], attributes: {}, on: {}, style: {}, offsetHeight: 64, append(...c) { this.children.push(...c); }, prepend(...c) { this.children.unshift(...c); }, focus() { this.focused = true; }, remove() { this.gone = true; }, setAttribute(k, v) { this.attributes[k] = v; }, addEventListener(k, f) { this.on[k] = f; } });
  const document = { referrer, head: node('head'), body: node('body'), createElement: node, get cookie() { return cookie; }, set cookie(v) { set.push(v); if (saves) cookie = v.split(';')[0]; } };
  const window = {}, box = vm.createContext({ window, document, URL, navigator: nav,
    location: { hostname: host, pathname: '/vault' },
    fetch: async (url, o) => { assert.equal(o.credentials, 'omit'); sent.push([url, JSON.parse(o.body)]); }, setTimeout: (f) => later.push(f) });
  vm.runInContext(read('count.js'), box);
  const bar = document.body.children[0], button = (text) => bar.children.find((c) => c.textContent === text);
  return { sent, set, bar, page: document.body, button, later, says: bar?.children[0] };
}

test('the counter sends the page and the name of the site you came from, and nothing else', () => {
  const END = 'https://wallet.fizzl.eu/api/public/usage/site';
  assert.deepEqual(visit().sent, [[END, { kind: 'view', path: '/vault' }]]);
  assert.deepEqual(visit({ referrer: 'https://x.com/somebody/status/1?s=46' }).sent, [[END, { kind: 'view', path: '/vault', from: 'x.com' }]]);
  assert.deepEqual(visit({ referrer: 'https://fizzl.eu/' }).sent, [[END, { kind: 'view', path: '/vault' }]]);
  // A vault's key can be on this page: the counter looks at no field, file or element of it.
  assert.doesNotMatch(read('count.js'), /querySelector|getElement|\.value\b|innerHTML|innerText|FileReader|\.search\b|\.hash\b|\.href\b(?!:)|Storage/);
});

test('Do Not Track, Global Privacy Control and an earlier "no" count nothing and show nothing', () => {
  for (const o of [{ nav: { doNotTrack: '1' } }, { nav: { globalPrivacyControl: true } }, { nav: { webdriver: true } }, { cookie: 'a=1; fizzl_count=no' }]) {
    const v = visit(o); assert.deepEqual([v.sent.length, v.bar], [0, undefined], JSON.stringify(o));
    assert.equal(v.set.length, o.cookie ? 1 : 0); // a "no" is renewed: browsers drop the cookie sooner than asked
  }
});

test('the bar tells it once, and "Don\'t count me" holds on every Fizzl site', () => {
  const v = visit(); assert.match(v.says.textContent, /^I count visits to this page/); assert.equal(v.set.length, 0); assert.equal(v.page.style.paddingBottom, '88px'); // nothing is kept before you press
  v.button("Don't count me").on.click();
  assert.deepEqual(v.set, ['fizzl_count=no; max-age=157680000; path=/; SameSite=Lax; Secure; domain=.fizzl.eu']);
  assert.match(v.says.textContent, /^Done\. My counter skips this browser/); assert.ok(v.says.focused && !v.bar.gone); v.later[0](); assert.ok(v.bar.gone); assert.equal(v.page.style.paddingBottom, '');
  const blocked = visit({ saves: false }); blocked.button("Don't count me").on.click(); assert.match(blocked.says.textContent, /did not let me save that/); // cookies are off: it doesn't say Done
  const y = visit(); y.button('Fine').on.click(); assert.match(y.set[0], /^fizzl_count=yes; max-age=31536000; /); assert.ok(y.bar.gone);
  const again = visit({ cookie: 'fizzl_count=yes' }); assert.deepEqual([again.sent.length, again.bar], [1, undefined]);
  assert.match(html, /<a href="https:\/\/wallet\.fizzl\.eu\/count-off">/); // and it can be turned off later
});

test('the list tells the page where the contracts are, and the demo only when there is one', async () => {
  const zero = `0x${'0'.repeat(64)}`, fetchImpl = async (url, init) => (init?.body ? new Response(JSON.stringify({ result: zero })) : new Response('{}'));
  const make = (more) => createVaultList({ env: {}, blocked: {}, fetchImpl, where: { list: `0x${'a1'.repeat(20)}`, factory: `0x${'b2'.repeat(20)}`, code: `0x${'c3'.repeat(20)}`, ...more } }).summary();
  const s = await make();
  assert.deepEqual([s.factory, s.vault_code, 'demo' in s], [`0x${'b2'.repeat(20)}`, `0x${'c3'.repeat(20)}`, false]);
  assert.deepEqual((await make({ demo: { vault: '0x1', agent_key: '0x2' } })).demo, { vault: '0x1', agent_key: '0x2' });
  assert.deepEqual(['vault_badge' in s, (await make({ badge: '0x3' })).vault_badge], [false, '0x3']); // the same for the badge contract
  assert.deepEqual(['since_block' in s, (await make({ block: 7 })).since_block], [false, 7]);
});

test('the addresses on the page and in the README are those of deployments.json', () => {
  const { list, factory, code, demo, badge } = require('../contracts/agent-vault/deployments.json').xlayer;
  const at = (text) => [...new Set(text.match(/0x[0-9a-fA-F]{40}\b/g) || [])];
  // The only other one is USD₮0, in the link to a bridge.
  assert.match(html, /relay\.link\/bridge\/solana\?fromChainId=196&amp;fromCurrency=0x779Ded0c9e1022225f8E0630b35a9b54bE713736&amp;toCurrency=8Qj1i5Q8DJ1HJW2rEpdzED47jNi2f5XvaqwykqQQpump"/);
  assert.deepEqual(at(html.replace(/fromCurrency=0x[0-9a-fA-F]{40}/, '')), [list]);
  assert.deepEqual(at(fs.readFileSync(path.join(__dirname, '../contracts/agent-vault/README.md'), 'utf8')).filter((a) => !/^0x786C61/i.test(a)).sort(), [list, factory, code, demo.vault, badge].sort());
});

test('the demo vault: the key in the repository is the agent\'s of that vault, and nothing else is given away', async () => {
  const xlayer = require('../contracts/agent-vault/deployments.json').xlayer, { privateKeyToAccount } = require('viem/accounts');
  assert.deepEqual(Object.keys(xlayer.demo).sort(), ['agent_key', 'vault']);
  assert.equal(privateKeyToAccount(xlayer.demo.agent_key).address, '0x083173f50C6b2643579586dcdea00CEBF13e7d78');
  assert.ok(require('../lib/own-payers').isOwnPayer(xlayer.demo.vault)); // it is Fizzl's money: never counted as somebody else's
  // The answer of the server has it as it is in the file.
  const zero = `0x${'0'.repeat(64)}`, fetchImpl = async (url, init) => (init?.body ? new Response(JSON.stringify({ result: zero })) : new Response('{}'));
  assert.deepEqual((await createVaultList({ env: {}, blocked: {}, fetchImpl }).summary()).demo, xlayer.demo);
});

test('when X Layer can\'t be read the server still says where the contracts are', async (t) => {
  const where = { list: `0x${'a1'.repeat(20)}`, factory: `0x${'b2'.repeat(20)}`, code: `0x${'c3'.repeat(20)}` };
  const vaultList = createVaultList({ env: {}, blocked: {}, where, fetchImpl: async () => { throw new Error('no network'); } });
  const server = createApp({ env: {}, vaultList }).listen(0); t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/vault/list`), d = await r.json();
  assert.deepEqual([r.status, d.error, d.contracts], [503, 'chain_unreachable', { list: where.list, factory: where.factory, vault_code: where.code }]);
  assert.equal(createVaultList({ env: {}, blocked: {}, where: { ...where, badge: '0x3' } }).contracts.vault_badge, '0x3');
});
