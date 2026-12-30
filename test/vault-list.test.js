'use strict';
// The seller list on X Layer (lib/vault-list.js): the file is checked, the next version signed with ML-DSA-65, and what is given fits the
// contract's own rules as contracts/agent-vault/vault.mjs has them (those are tested against the contract itself). No network, no real key.
const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeFunctionData, keccak256, toHex } = require('viem');
const { ml_dsa65 } = require('@noble/post-quantum/ml-dsa.js');
const { createVaultList, check, listDigest, ABI, KEY_LABEL } = require('../lib/vault-list');
const { createPqSigner } = require('../lib/pq-cosign');
const { buildSellerList, CHAINS, rootOf } = require('../lib/seller-list');
const { createApp } = require('../server');

const ENV = { VAULT_LIST_SEED: '11'.repeat(32), PQ_SIGNER_SEED: '12'.repeat(32) }, pq = createPqSigner(ENV, { label: KEY_LABEL, seedName: 'VAULT_LIST_SEED' });
const LIST = '0x00000000000000000000000000000000000000A1', NOW = Date.parse('2026-12-30T12:00:00Z'), DAY = 20817;
const A = ['0x93053f1e7a5efeda532fe69cbbe43cbec3a0f13f', '0x50ab2018c06c6e4eaa9ba52057eb55ed284912fc', '0x6b0f4651ed42893ab58139938175e4a69f175f25', '0xda60f4d061fc9acf3b107123f0bf44c293b328d0', '0x6e3184c204e596ded89e8a5693b602097f4ab687'];
const contract = import('../contracts/agent-vault/vault.mjs');
const row = (a) => ({ pay_to: a, token_account: a, hosts: ['shop.example'], good_days: 9, tested_days: 9 });
async function file(addresses = A, over = {}) {
  const sellers = [...addresses].sort(), { root } = (await contract).listOf(sellers);
  return { version: 1, network: 'eip155:196', mint: CHAINS.xlayer.asset, index_day: '2026-12-30', built: '2026-12-30T05:00:00Z', root: root.slice(2), total: sellers.length, sellers: sellers.map(row), off: [{ ...row('0x299cb831e8580f559e58064d4f145389db418ece'), reason: 'failing', how_back: 'Repair it.' }], ...over };
}
const keyHash = keccak256(toHex(Buffer.from(pq.publicKeyBase64Url, 'base64url')));
function world(f, chain = {}, opts = {}) {
  const w = { now: NOW, file: f, chain: { keyHash, root: `0x${'00'.repeat(32)}`, total: 0, scanDay: 0, sequence: 0, ...chain }, asked: [] };
  const selector = (name) => keccak256(toHex(`${name}()`)).slice(0, 10);
  w.list = createVaultList({ pq, env: {}, now: () => w.now, blocked: {}, where: { list: LIST }, fetchImpl: async (url, init) => {
    if (url.endsWith('/seller-list-xlayer.json')) { if (!w.file) throw new Error('down'); return new Response(JSON.stringify(w.file)); }
    const { method, params } = JSON.parse(init.body);
    w.asked.push([url, method, params[1]]);
    if (w.down?.(url)) throw new Error('down');
    if (w.broken?.(url)) return new Response(JSON.stringify({ error: { code: -32000, message: 'header not found' } }));
    if (method === 'eth_blockNumber') return new Response(JSON.stringify({ result: '0x10' }));
    assert.equal(params[0].to, LIST);
    const name = Object.keys(w.chain).find((n) => selector(n) === params[0].data);
    return new Response(JSON.stringify({ result: toHex(BigInt(w.chain[name]), { size: 32 }) }));
  }, ...opts });
  return w;
}

test('the next version: signed as the contract checks it, with the root of the file', async () => {
  const V = await contract, w = world(await file()), n = await w.list.next();
  assert.equal(n.current, false);
  assert.deepEqual([n.transaction.to, n.transaction.chainId, n.transaction.value], [LIST, 196, '0']);
  const { functionName, args } = decodeFunctionData({ abi: ABI, data: n.transaction.data });
  const [sequence, root, total, scanDay, publicKey, signature] = args;
  assert.deepEqual([functionName, sequence, root, total, scanDay], ['publish', 1n, V.listOf(A).root, 5, DAY]);
  assert.equal(keccak256(publicKey), keyHash);
  const digest = V.listDigest({ chainId: 196, list: LIST, sequence, root, total, scanDay });
  assert.equal(`0x${listDigest({ list: LIST, sequence, root, total, scanDay })}`, digest);
  const bytes = (h) => new Uint8Array(Buffer.from(h.slice(2), 'hex'));
  assert.equal(ml_dsa65.verify(bytes(signature), Buffer.from(`agent-os-pq-attestation-v1:${digest.slice(2)}`), bytes(publicKey)), true);
  // The ABI here is the contract's.
  const abi = require('../contracts/agent-vault/out/contracts.json').contracts.SellerList.abi;
  assert.deepEqual(decodeFunctionData({ abi, data: n.transaction.data }).args, args);
  assert.deepEqual([...new Set(w.asked.filter((a) => a[1] === 'eth_call').map((a) => a[2]))], ['0x10']); // all of one block
});

test('nothing to publish when the chain has it; a newer scan of the same sellers is published again', async () => {
  const f = await file(), root = `0x${f.root}`;
  assert.equal((await world(f, { root, total: 5, scanDay: DAY, sequence: 7 }).list.next()).current, true);
  const n = await world(f, { root, total: 5, scanDay: DAY - 1, sequence: 7 }).list.next();
  assert.deepEqual([n.current, n.next.sequence, n.next.tested], [false, 8, '2026-12-30']);
});

test('not signed: another key, an old scan, an older one than on chain, a file that does not add up, no file, no key, no contract', async () => {
  const f = await file(), code = (o) => assert.rejects(o.w.list.next(), (e) => e.code === o.code, o.code);
  await code({ w: world(f, { keyHash: `0x${'22'.repeat(32)}` }), code: 'other_key' });
  const old = world(f); old.now = NOW + 86_400_000; // of yesterday: fine
  assert.equal((await old.list.next()).current, false);
  const older = world(f); older.now = NOW + 2 * 86_400_000;
  await code({ w: older, code: 'stale' });
  await code({ w: world(f, { scanDay: DAY + 1 }), code: 'older' });
  for (const over of [{ root: '33'.repeat(32) }, { total: 4 }, { network: 'eip155:8453' }, { mint: A[0] }, { version: 2 }, { index_day: '2026-12-31' }, { sellers: undefined }]) await code({ w: world({ ...f, ...over }), code: 'no_file' });
  const upper = await file(); upper.sellers[0].pay_to = upper.sellers[0].token_account = upper.sellers[0].pay_to.toUpperCase().replace('0X', '0x');
  await code({ w: world(upper), code: 'no_file' });
  const other = await file(); other.sellers[0].token_account = A[4] === other.sellers[0].pay_to ? A[0] : A[4];
  await code({ w: world(other), code: 'no_file' });
  const twice = [A[0], A[0], A[1]];
  await code({ w: world({ ...f, total: 3, sellers: twice.map(row), root: rootOf(twice, CHAINS.xlayer.leaf).toString('hex') }), code: 'no_file' });
  await code({ w: world(null), code: 'no_file' });
  await code({ w: world(f, {}, { pq: null }), code: 'not_configured' });
  await code({ w: world(f, {}, { where: {} }), code: 'not_deployed' });
  const down = world(f); down.down = () => true;
  await code({ w: down, code: 'chain_unreachable' });
  const half = world(f); half.down = (url) => url.includes('rpc.xlayer.tech'); // the other node answers
  assert.equal((await half.list.next()).current, false);
  const wrong = world(f); wrong.broken = (url) => url.includes('rpc.xlayer.tech'); // so does it when the first says "error" with HTTP 200
  assert.equal((await wrong.list.next()).current, false);
  await code({ w: world(await file([])), code: 'no_file' }); // an empty file is a fault of the scan, not a list to pause everything with
});

test('an old scan is noticed by the clock of now, also when the file was read days ago and can\'t be read again', async (t) => {
  t.mock.method(console, 'error', () => {});
  const f = await file(), same = world(f, { root: `0x${f.root}`, total: 5, scanDay: DAY, sequence: 7 }), first = world(f);
  assert.equal((await same.list.next()).current, true);
  assert.equal((await first.list.next()).current, false);
  for (const w of [same, first]) {
    w.file = null;
    w.now = NOW + 86_400_000; await w.list.next(); // yesterday's: fine
    for (const days of [2, 3, 20]) { w.now = NOW + days * 86_400_000; await assert.rejects(w.list.next(), (e) => e.code === 'stale'); }
  }
});

test('a blocked seller goes off on an old scan too, with its true day; the others keep their proofs until then', async () => {
  const V = await contract, f = await file(), rest = A.filter((a) => a !== A[1]), blocked = { [A[1]]: 'stolen key' };
  const w = world(f, { root: `0x${f.root}`, total: 5, scanDay: DAY, sequence: 7 }, { blocked }); w.now = NOW + 5 * 86_400_000;
  const s = await w.list.summary();
  assert.deepEqual([s.known, s.sellers.map((x) => x.pay_to).sort(), s.off.at(-1).reason], [true, [...rest].sort(), 'blocked']);
  for (const x of s.sellers) assert.deepEqual(x.proof, V.listOf(A).proof(x.pay_to)); // of the list that is on chain now
  const n = await w.list.next();
  assert.deepEqual([n.next.root, n.next.sequence, n.next.tested], [V.listOf(rest).root, 8, '2026-12-30']);
  w.chain = { ...w.chain, root: n.next.root, total: 4, sequence: 8 }; w.now += 20_000;
  await assert.rejects(w.list.next(), (e) => e.code === 'stale');
  for (const x of (await w.list.summary()).sellers) assert.deepEqual(x.proof, V.listOf(rest).proof(x.pay_to));
  // The answer says which blocklist it rests on: the robot waits for the one of its commit (scripts/publish-list.mjs counts it the same way).
  assert.match(n.blocklist, /^[0-9a-f]{64}$/);
  assert.notEqual(n.blocklist, (await world(f).list.next()).blocklist);
});

test('an address that is nobody\'s wallet is not a seller: zero, burned, the dollar itself, the list itself', async () => {
  const V = await contract, odd = ['0x0000000000000000000000000000000000000000', '0x000000000000000000000000000000000000dead', CHAINS.xlayer.asset, LIST.toLowerCase()];
  const n = await world(await file([...A, ...odd])).list.next();
  assert.deepEqual([n.next.root, n.next.total], [V.listOf(A).root, 5]);
});

test('a blocked seller is left out at once, and nobody left is a paused list', async () => {
  const V = await contract, f = await file(), blocked = { [A[1].toUpperCase().replace('0X', '0x')]: 'stolen key' };
  const n = await world(f, {}, { blocked }).list.next();
  assert.deepEqual([n.next.root, n.next.total], [V.listOf(A.filter((a) => a !== A[1])).root, 4]);
  const none = await world(f, { root: `0x${f.root}`, total: 5, scanDay: DAY, sequence: 1 }, { blocked: Object.fromEntries(A.map((a) => [a, 'x'])) }).list.next();
  assert.deepEqual([none.next.root, none.next.total], [`0x${'00'.repeat(32)}`, 0]);
  assert.equal(check(f, { now: NOW, blocked }).off.at(-1).reason, 'blocked');
});

test('the summary gives a proof for every seller, only when the root on chain is known here', async () => {
  const V = await contract, f = await file(), root = `0x${f.root}`;
  const w = world(f, { root, total: 5, scanDay: DAY, sequence: 3 }), s = await w.list.summary();
  assert.equal(s.known, true);
  assert.equal(s.on_chain.tested, '2026-12-30');
  for (const x of s.sellers) assert.deepEqual(x.proof, V.listOf(A).proof(x.pay_to));
  assert.deepEqual(s.off.map((x) => [x.reason, x.proof]), [['failing', undefined]]);
  // A new file is out before its root is on chain: the proofs of the one before still count.
  w.file = await file(A.slice(0, 3), { built: '2026-12-31T05:00:00Z', index_day: '2026-12-31' });
  w.now += 86_400_000;
  assert.equal((await w.list.summary()).sellers.length, 5);
  // Also when a second one follows and the first never got on chain.
  w.file = await file(A.slice(0, 2), { built: '2026-12-31T11:00:00Z', index_day: '2026-12-31' });
  w.now += 400_000;
  assert.equal((await w.list.summary()).sellers.length, 5);
  w.chain = { ...w.chain, root: `0x${w.file.root}`, total: 2, scanDay: DAY + 1, sequence: 4 };
  w.now += 20_000;
  assert.equal((await w.list.summary()).sellers.length, 2);
  const unknown = await world(f, { root: `0x${'44'.repeat(32)}`, total: 9, scanDay: DAY, sequence: 3 }).list.summary();
  assert.deepEqual([unknown.known, unknown.sellers], [false, undefined]);
});

test('the list itself: the same rule as on Solana, with X Layer\'s addresses, root and words', async () => {
  const V = await contract, crypto = require('node:crypto');
  const pt = (a) => crypto.createHash('sha256').update(a).digest('hex').slice(0, 10);
  const net = 'eip155:196', days = Array.from({ length: 10 }, (_, i) => `2026-12-${21 + i}`);
  const shop = (a, h, networks = [net], host = pt(a)) => ({ url: `https://${host}.example/x`, h, last: { verdict: h.at(-1) === 'g' ? 'go' : 'no_go', networks }, pt: { a: { [net]: pt(a) }, s: days[0] } });
  const list = await buildSellerList({ chain: CHAINS.xlayer, screen: (a) => a === A[3], blocked: {}, days, payTos: Object.fromEntries(A.map((a) => [a, days[9]])), now: new Date(NOW),
    entries: [shop(A[0], 'gggggggggg'), shop(A[1], 'gggggggnnn'), shop(A[2], '-------ggg'), shop(A[3], 'gggggggggg'), shop(A[4], 'gggggggggg')] });
  assert.deepEqual([list.network, list.mint, list.total], [net, CHAINS.xlayer.asset, 2]);
  assert.equal(`0x${list.root}`, V.listOf([A[0], A[4]]).root);
  const why = Object.fromEntries(list.off.map((s) => [s.pay_to, s.reason]));
  assert.deepEqual(why, { [A[1]]: 'failing', [A[2]]: 'too_new', [A[3]]: 'payto_sanctioned' });
  assert.match(list.off.find((s) => s.reason === 'failing').how_back, /X Layer option/);
  assert.equal(check(list, { now: NOW, blocked: {} }).total, 2);
  const taken = await buildSellerList({ chain: CHAINS.xlayer, screen: () => false, blocked: { [A[0].toUpperCase().replace('0X', '0x')]: 'x' }, days, now: new Date(NOW),
    payTos: Object.fromEntries([A[0], A[4], CHAINS.xlayer.asset].map((a) => [a, days[9]])), entries: [A[0], A[4], CHAINS.xlayer.asset].map((a) => shop(a, 'gggggggggg')) });
  assert.deepEqual([taken.sellers.map((s) => s.pay_to), taken.off.map((s) => s.reason)], [[A[4]], ['blocked']]); // blocked in any capitals; the dollar itself is no seller
  await assert.rejects(buildSellerList({ chain: CHAINS.xlayer, screen: () => false, days, payTos: {}, entries: [], previous: { network: CHAINS.solana.network, state: {}, index_day: days[8] } }), /not eip155:196/);
  assert.equal(require('../lib/seller-list-xlayer-first.json').network, net);
});

test('the list has a key of its own, and says which', async () => {
  const k = await createVaultList({ env: ENV, where: {} }).key();
  assert.deepEqual([k.key_hash, keccak256(k.public_key), k.algorithm], [keyHash, keyHash, 'ML-DSA-65']);
  assert.notEqual(createPqSigner(ENV).publicKeyBase64Url, pq.publicKeyBase64Url); // not the one under receipts
  assert.notEqual(createPqSigner({ PQ_SIGNER_SEED: ENV.VAULT_LIST_SEED }).publicKeyBase64Url, pq.publicKeyBase64Url); // not even from the same seed
  await assert.rejects(createVaultList({ env: { PQ_SIGNER_SEED: ENV.PQ_SIGNER_SEED }, where: {} }).key(), (e) => e.code === 'not_configured'); // nor does it hang on that seed
  await assert.rejects(createVaultList({ env: {}, where: {} }).key(), (e) => e.code === 'not_configured');
});

test('the routes answer, for anyone, and say what is wrong without a stack', async (t) => {
  const w = world(await file()), error = new Error('secret detail');
  const app = createApp({ env: {}, vaultList: { summary: w.list.summary, key: w.list.key, next: async () => { throw error; } } });
  const server = app.listen(0); t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/vault/list`;
  const ok = await fetch(base);
  assert.deepEqual([ok.status, ok.headers.get('access-control-allow-origin'), (await ok.json()).on_chain.list], [200, '*', LIST]);
  assert.equal((await (await fetch(`${base}/key`)).json()).key_hash, keyHash);
  const logged = t.mock.method(console, 'error', () => {});
  const bad = await fetch(`${base}/next`), text = await bad.text();
  assert.equal(bad.status, 503);
  assert.doesNotMatch(text, /secret/);
  assert.equal(logged.mock.callCount(), 1);
});
