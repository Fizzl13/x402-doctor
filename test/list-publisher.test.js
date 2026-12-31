'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { getAddressEncoder, getAddressDecoder, getBase58Decoder, getBase64Encoder, getTransactionDecoder, getCompiledTransactionMessageDecoder } = require('@solana/kit');
const { signerFrom, placesFor, rootFor, proofsFor, problemWith, isStale, unknownBlocked, publishInstruction, publishList, GENESIS } = require('../lib/list-publisher');
const { leafOf, nodeOf, rootOf, tokenAccountOf, SOLANA, USDC_MINT } = require('../lib/seller-list');
const { CLUSTERS } = require('../lib/limits-policy');

const enc = getAddressEncoder();
const addr = (seed) => getAddressDecoder().decode(crypto.createHash('sha256').update(String(seed)).digest());
const { program: PROGRAM, lists: [LIST] } = CLUSTERS.devnet.v3;
const KEY = crypto.createHash('sha256').update('a test key').digest('hex');
const NOW = Date.parse('2026-12-23T04:00:00Z');
const NONE = { extra: {}, blocked: {} };
const accountsFor = (...a) => placesFor(...a).map((p) => p.account);
const chainRoot = (file, o = NONE) => rootFor(placesFor(file, o)); // the file's own root is of the accounts alone

async function listFile({ n = 3, day = '2026-12-23', built = '2026-12-23T03:40:00.000Z', name = 'seller', ...over } = {}) {
  const sellers = [];
  for (let i = 0; i < n; i++) { const pay_to = addr(`${name} ${i}`); sellers.push({ pay_to, token_account: await tokenAccountOf(pay_to), good_days: 7 + (i % 24) }); }
  sellers.sort((a, b) => (a.token_account < b.token_account ? -1 : 1));
  return { version: 1, network: SOLANA, mint: USDC_MINT, index_day: day, built, root: rootOf(sellers.map((s) => s.token_account)).toString('hex'), total: n, sellers, ...over };
}

// A node with one list account that takes publish_list as the program does. `drop`: answers it loses.
function fakeChain({ updater, root = Buffer.alloc(32), total = 0, sequence = 5, at = NOW - 86_400_000, genesis = GENESIS.devnet, owner = PROGRAM, drop = [], lamports = 1e8, busy = [], status = () => ({ err: null, confirmationStatus: 'confirmed' }), clock = () => NOW }) {
  const s = { root, total, sequence, at, updater, sent: 0, calls: [], known: [] };
  const data = () => {
    const b = Buffer.alloc(119);
    b[0] = 0x4c; b[2] = 0;
    Buffer.from(enc.encode(addr('admin'))).copy(b, 3); Buffer.from(enc.encode(s.updater)).copy(b, 35);
    s.root.copy(b, 67); b.writeUInt32LE(s.total, 99); b.writeBigUInt64LE(BigInt(s.sequence), 103); b.writeBigInt64LE(BigInt(Math.floor(s.at / 1000)), 111);
    return b.toString('base64');
  };
  const rpc = async (method, params) => {
    s.calls.push(method);
    if (busy[0] === method) { busy.shift(); throw new Error(`RPC ${method}: HTTP 429`); }
    if (['getAccountInfo', 'getBalance'].includes(method)) assert.equal(params[1].commitment, 'confirmed');
    if (method === 'getGenesisHash') return genesis;
    if (method === 'getAccountInfo') return { value: { owner, data: [data(), 'base64'] } };
    if (method === 'getBalance') return { value: lamports };
    if (method === 'getLatestBlockhash') return { value: { blockhash: addr(`hash ${s.sent}`), lastValidBlockHeight: 100 } };
    if (method === 'getSignatureStatuses') return { value: params[0].map((x) => (s.known.includes(x) ? status(s) : null)) };
    if (method === 'sendTransaction') {
      s.sent++;
      const lost = drop.shift();
      if (lost === 'never arrived') throw new Error('RPC sendTransaction: HTTP 429');
      const tx = getTransactionDecoder().decode(getBase64Encoder().encode(params[0]));
      const m = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      const id = getBase58Decoder().decode(Object.values(tx.signatures)[0]);
      const [ix] = m.instructions, d = Buffer.from(ix.data);
      assert.equal(m.instructions.length, 1);
      assert.equal(m.staticAccounts[ix.programAddressIndex], PROGRAM);
      assert.deepEqual(ix.accountIndices.map((i) => m.staticAccounts[i]), [LIST, s.updater]);
      assert.deepEqual([d.length, d[0]], [45, 8]);
      if (d.readBigUInt64LE(1) !== BigInt(s.sequence + 1)) throw new Error('RPC sendTransaction: custom program error: 0x4c18');
      Object.assign(s, { sequence: s.sequence + 1, root: Buffer.from(d.subarray(9, 41)), total: d.readUInt32LE(41), at: clock() });
      s.known.push(id);
      if (lost) throw new Error('RPC sendTransaction: HTTP 504');
      return 'ok';
    }
    throw new Error(method);
  };
  return { s, rpc };
}
const run = async (chain, file, over = {}) => publishList({ file, signer: await signerFrom(KEY), rpc: chain.rpc, program: PROGRAM, list: LIST, now: () => NOW, sleep: async () => {}, ...NONE, ...over });

test('the key: 64 random hex characters, and an error never shows what was in it', async () => {
  const a = await signerFrom(`  ${KEY}\n`);
  assert.equal(a.address, (await signerFrom(KEY.toUpperCase())).address);
  for (const bad of ['', undefined, 'secret-value', KEY.slice(1), `0x${KEY}`, '00'.repeat(32)]) {
    await assert.rejects(signerFrom(bad), (err) => !bad || !err.message.includes(bad));
  }
});

test('publishes once, then has nothing to do until the next scan', async () => {
  const signer = await signerFrom(KEY), chain = fakeChain({ updater: signer.address }), file = await listFile();
  const r = await run(chain, file);
  assert.deepEqual([r.status, r.sequence, r.total, r.root, r.before.total], ['published', 6, 3, chainRoot(file).toString('hex'), 0]);
  assert.deepEqual(chain.s.root, chainRoot(file));
  assert.equal((await run(chain, file)).status, 'up_to_date');
  assert.equal(chain.s.sent, 1);
  // The same sellers from a newer scan: published again, for its age.
  chain.s.at = Date.parse('2026-12-22T03:50:00Z');
  assert.equal((await run(chain, file)).status, 'published');
  assert.equal(chain.s.sequence, 7);
});

test('a lost answer does not publish twice; one that never arrived is tried again', async () => {
  const { address } = await signerFrom(KEY), file = await listFile();
  const lost = fakeChain({ updater: address, drop: ['answer lost'] });
  assert.equal((await run(lost, file)).status, 'published');
  assert.deepEqual([lost.s.sent, lost.s.sequence], [1, 6]);
  const never = fakeChain({ updater: address, drop: ['never arrived', 'never arrived'] });
  assert.equal((await run(never, file)).status, 'published');
  assert.deepEqual([never.s.sent, never.s.sequence], [3, 6]);
  const down = fakeChain({ updater: address, drop: Array(9).fill('never arrived') });
  await assert.rejects(run(down, file), /429/);
});

test('refuses a file of an old scan, one that does not add up, and an empty one', async () => {
  const chain = fakeChain({ updater: (await signerFrom(KEY)).address });
  const good = await listFile();
  assert.equal(await problemWith(good, { now: NOW }), null);
  assert.equal(await problemWith(await listFile({ day: '2026-12-22', built: '2026-12-22T03:40:00.000Z' }), { now: NOW }), null, 'yesterday is fine: today\'s scan may still run');
  const other = addr('thief');
  const cases = {
    'not of today or yesterday': await listFile({ day: '2026-12-21', built: '2026-12-21T03:40:00.000Z' }),
    'of 2026-12-24': await listFile({ day: '2026-12-24' }),
    'built at': await listFile({ built: '2026-12-25T00:00:00.000Z' }),
    'no sellers': await listFile({ n: 0 }),
    'not as many': { ...good, total: 9 },
    'not its own': { ...good, sellers: [{ ...good.sellers[0], pay_to: other }, ...good.sellers.slice(1)] },
    'without a number of good days': { ...good, sellers: good.sellers.map((s, i) => (i ? s : { ...s, good_days: undefined })) },
    'good days from 0 to 30': { ...good, sellers: good.sellers.map((s, i) => (i ? s : { ...s, good_days: 31 })) },
    'not those of its history': { ...good, state: { [good.sellers[0].pay_to]: { h: `${'+'.repeat(good.sellers[0].good_days - 2)}-r` } } },
    'not the root': { ...good, root: 'ab'.repeat(32) },
    twice: { ...good, sellers: [good.sellers[0], good.sellers[0], good.sellers[1]] },
    'not a seller list': { ...good, mint: other },
  };
  assert.equal(await problemWith({ ...good, state: { [good.sellers[0].pay_to]: { h: `${'+'.repeat(good.sellers[0].good_days - 1)} -r` } } }, { now: NOW }), null, 'a retest counts as a good day');
  for (const [why, file] of Object.entries(cases)) await assert.rejects(run(chain, file), new RegExp(why), why);
  assert.ok(isStale(await listFile({ day: '2026-12-21' }), NOW) && !isStale(await listFile({ day: '2026-12-22' }), NOW));
  assert.equal(chain.s.calls.length, 0, 'before anything is asked of the chain');
});

test('refuses another cluster, another program\'s account and a list with another updater', async () => {
  const { address } = await signerFrom(KEY), file = await listFile();
  for (const [chain, why] of [
    [fakeChain({ updater: address, genesis: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' }), /not on devnet/],
    [fakeChain({ updater: address, owner: addr('program') }), /not a seller list/],
    [fakeChain({ updater: addr('new updater') }), /not this robot/],
  ]) {
    await assert.rejects(run(chain, file), why);
    assert.equal(chain.s.sent, 0);
  }
});

test('a dry run sends nothing', async () => {
  const chain = fakeChain({ updater: (await signerFrom(KEY)).address });
  const r = await run(chain, await listFile(), { dryRun: true });
  assert.deepEqual([r.status, r.sequence, r.signature, chain.s.sent], ['would_publish', 6, null, 0]);
});

test('a seller blocked after the scan leaves the chain at the next run; the test sellers are devnet only', async () => {
  const file = await listFile(), chain = fakeChain({ updater: (await signerFrom(KEY)).address });
  await run(chain, file);
  const stolen = file.sellers[1];
  const r = await run(chain, file, { blocked: { [stolen.pay_to]: 'key stolen' } });
  assert.deepEqual([r.status, r.total], ['published', 2]);
  assert.ok(!accountsFor(file, { extra: {}, blocked: { [stolen.pay_to]: 'x' } }).includes(stolen.token_account));
  const extra = { devnet: { accounts: [addr('test seller'), file.sellers[0].token_account] } };
  assert.equal(accountsFor(file, { extra, blocked: {} }).length, 4);
  assert.equal(accountsFor(file, { cluster: 'mainnet', extra, blocked: {} }).length, 3);
  assert.deepEqual(Object.keys(require('../lib/seller-list-extra.json')), ['devnet']);
});

test('the instruction is the one the program reads', async () => {
  const updater = await signerFrom(KEY), root = crypto.randomBytes(32);
  const ix = publishInstruction({ program: PROGRAM, list: LIST, updater, sequence: 258, root, total: 487 });
  assert.equal(Buffer.from(ix.data).toString('hex'), `080201000000000000${root.toString('hex')}e7010000`);
});

test('one busy answer of the node, at any step, does not end the run', async () => {
  const { address } = await signerFrom(KEY), file = await listFile();
  for (const method of ['getGenesisHash', 'getAccountInfo', 'getBalance', 'getLatestBlockhash', 'sendTransaction', 'getSignatureStatuses']) {
    const chain = fakeChain({ updater: address, busy: [method] });
    assert.equal((await run(chain, file)).status, 'published', method);
    assert.equal(chain.s.sequence, 6, method);
  }
});

test('an update the program refused, or that is only processed, is not a success', async () => {
  const { address } = await signerFrom(KEY), file = await listFile();
  await assert.rejects(run(fakeChain({ updater: address, drop: Array(8).fill('never arrived') }), file), /429/);
  // Refused in the block: nothing changed on chain.
  const refused = fakeChain({ updater: address });
  const rpc = async (method, params) => {
    if (method === 'sendTransaction') { refused.s.sent++; return 'ok'; }
    if (method === 'getSignatureStatuses') return { value: [{ err: { InstructionError: [0, { Custom: 0x4c18 }] }, confirmationStatus: 'confirmed' }] };
    return refused.rpc(method, params);
  };
  await assert.rejects(run({ rpc }, file), /refused the update/);
  assert.equal(refused.s.sent, 8);
  let polls = 0;
  const slow = fakeChain({ updater: address, status: () => ({ err: null, confirmationStatus: ++polls < 3 ? 'processed' : 'confirmed' }) });
  assert.equal((await run(slow, file)).status, 'published');
  assert.equal(polls, 3);
});

test('the transaction it names is the one that landed; a chain clock behind ours is no reason to publish again', async () => {
  const { address } = await signerFrom(KEY), file = await listFile();
  const chain = fakeChain({ updater: address, drop: ['answer lost'] });
  assert.equal((await run(chain, file)).signature, chain.s.known[0]);
  const behind = fakeChain({ updater: address, clock: () => Date.parse(file.built) - 120_000 });
  assert.equal((await run(behind, file)).status, 'published');
  assert.equal(behind.s.sent, 1);
});

test('a seller blocked while the last scan is too old: the list is paused, once', async () => {
  const { address } = await signerFrom(KEY);
  const old = await listFile({ day: '2026-12-20', built: '2026-12-20T03:40:00.000Z' });
  const live = { updater: address, root: chainRoot(old), total: 3 };
  const blocked = { [old.sellers[0].pay_to]: 'key stolen' };
  const chain = fakeChain(live);
  await assert.rejects(run(chain, old), /not of today or yesterday/);
  assert.equal(chain.s.sent, 0, 'nobody blocked: nothing to do');
  assert.equal((await run(chain, old, { blocked, dryRun: true })).status, 'would_pause');
  const r = await run(chain, old, { blocked });
  assert.deepEqual([r.status, r.total, chain.s.total, chain.s.root.equals(Buffer.alloc(32))], ['paused', 0, 0, true]);
  await assert.rejects(run(chain, old, { blocked }), /not of today or yesterday/);
  assert.equal(chain.s.sent, 1);
  assert.equal((await run(chain, await listFile(), { blocked })).status, 'published', 'a new scan opens it again');
  // Already off the chain before the file got old: no reason to pause.
  const gone = chainRoot(old, { extra: {}, blocked });
  const without = fakeChain({ ...live, root: gone, total: 2 });
  await assert.rejects(run(without, old, { blocked }), /not of today or yesterday/);
  assert.equal(without.s.sent, 0);
});

test('the good days are under the root: one day more is another list, and each proof fits its own policy', async () => {
  const file = await listFile({ n: 6 }), extra = { devnet: { accounts: [addr('t1'), addr('t2')], days: { [addr('t1')]: 20 } } };
  const places = placesFor(file, { extra, blocked: {} }), root = rootFor(places);
  assert.deepEqual(places.map((p) => p.account), [...file.sellers.map((s) => s.token_account), addr('t1'), addr('t2')].sort());
  assert.deepEqual([addr('t1'), addr('t2')].map((a) => places.find((p) => p.account === a).days), [20, 0], 'without a number: the least');
  const sha = (...b) => crypto.createHash('sha256').update(Buffer.concat(b.map((x) => Buffer.from(x)))).digest();
  places.forEach(({ account, days }, i) => {
    const p = proofsFor(places, i), key = enc.encode(account);
    const said = (d) => nodeOf(sha([0], key), sha([2], key, [d]));
    assert.equal(p.days, days);
    assert.deepEqual(p.v4.reduce(nodeOf, said(days)), root);
    assert.notDeepEqual(p.v4.reduce(nodeOf, said(days + 1)), root);
    assert.deepEqual(p.v3.reduce(nodeOf, leafOf(account)), root, 'v3: as before, one step longer');
    assert.equal(p.v3.length, p.v4.length + 1);
  });
  const older = { ...file, sellers: file.sellers.map((s, i) => (i ? s : { ...s, good_days: s.good_days + 1 })) };
  assert.equal(await problemWith(older, { now: NOW }), null);
  assert.notDeepEqual(chainRoot(older), chainRoot(file));
});

test('a full list still has room for the test sellers: the sellers known shortest make it', async () => {
  const file = await listFile({ n: 5 });
  file.state = Object.fromEntries(file.sellers.map((s, i) => [s.pay_to, { first: `2026-12-0${i + 1}` }]));
  const accounts = accountsFor(file, { extra: { devnet: { accounts: [addr('t1'), addr('t2')] } }, blocked: {}, max: 5 });
  assert.equal(accounts.length, 5);
  assert.deepEqual(file.sellers.map((s) => accounts.includes(s.token_account)), [true, true, true, false, false]);
});

test('the committed test sellers and blocklist are used', async () => {
  const file = await listFile(), extra = require('../lib/seller-list-extra.json').devnet.accounts, blocked = require('../lib/seller-list-blocked.json');
  assert.equal(extra.length, 6); // five of limits.mjs, one of "Rob my agent"
  const { days } = require('../lib/seller-list-extra.json').devnet;
  assert.deepEqual(Object.keys(days), extra);
  assert.ok(Object.values(days).every((n) => Number.isInteger(n) && n >= 0 && n <= 30));
  assert.ok(extra.every((a) => accountsFor(file).includes(a)));
  const chain = fakeChain({ updater: (await signerFrom(KEY)).address });
  const name = file.sellers[0].pay_to;
  blocked[name] = 'test';
  try {
    const r = await publishList({ file, signer: await signerFrom(KEY), rpc: chain.rpc, program: PROGRAM, list: LIST, now: () => NOW, sleep: async () => {} });
    assert.equal(r.total, 2 + extra.length);
  } finally { delete blocked[name]; }
});

test('a refresh with the same sellers whose send was lost is not reported as done', async () => {
  const { address } = await signerFrom(KEY), file = await listFile();
  const chain = fakeChain({ updater: address, root: chainRoot(file), total: 3, drop: ['never arrived'] });
  const r = await run(chain, file);
  assert.deepEqual([r.status, r.sequence, chain.s.sent, chain.s.at], ['published', 6, 2, NOW]);
});

test('one seller swapped for another is another list; one root with another count too', async () => {
  const { address } = await signerFrom(KEY), file = await listFile(), other = await listFile({ name: 'other' });
  const chain = fakeChain({ updater: address, root: chainRoot(other), total: 3, at: NOW });
  assert.equal((await run(chain, file)).status, 'published');
  assert.deepEqual(chain.s.root, chainRoot(file));
  const count = fakeChain({ updater: address, root: chainRoot(file), total: 4, at: NOW });
  assert.equal((await run(count, file)).status, 'published');
});

test('a confirmed update that is not on chain when read back is tried again; the transaction named is the one that landed', async () => {
  const { address } = await signerFrom(KEY), file = await listFile();
  const chain = fakeChain({ updater: address });
  let ids = [];
  // The first two sends are confirmed by the node but change nothing; the third lands.
  const rpc = async (method, params) => {
    if (method === 'sendTransaction' && ids.length < 2) { ids.push(1); return 'ok'; }
    if (method === 'getSignatureStatuses' && !chain.s.known.length) return { value: [{ err: null, confirmationStatus: 'confirmed' }] };
    return chain.rpc(method, params);
  };
  const r = await run({ rpc }, file);
  assert.deepEqual([r.status, r.signature], ['published', chain.s.known[0]]);
  // Two sent; the first was refused in the block, the answer about the second got lost.
  ids = [];
  const two = fakeChain({ updater: address, drop: ['', 'answer lost'] });
  const first = async (method, params) => {
    if (method === 'getLatestBlockhash' && !ids.length) return { value: { blockhash: addr('older block'), lastValidBlockHeight: 1 } }; // two different transactions
    if (method === 'sendTransaction' && !ids.length) { ids.push(1); throw new Error('RPC sendTransaction: HTTP 504'); }
    if (method === 'sendTransaction') { two.s.sent++; await two.rpc(method, params).catch(() => {}); throw new Error('RPC sendTransaction: HTTP 504'); }
    if (method === 'getSignatureStatuses' && params[0].length === 2) return { value: [{ err: { x: 1 }, confirmationStatus: 'confirmed' }, { err: null, confirmationStatus: 'confirmed' }] };
    return two.rpc(method, params);
  };
  assert.equal((await run({ rpc: first }, file)).signature, two.s.known[0]);
});

test('right after a seller was blocked, a file that cannot be published pauses the list, whatever is wrong with it', async () => {
  const { address } = await signerFrom(KEY), good = await listFile();
  const live = { updater: address, root: chainRoot(good), total: 3 };
  const old = await listFile({ n: 2, day: '2026-12-20', built: '2026-12-20T03:40:00.000Z' }); // without the blocked one
  for (const file of [old, {}, null, { ...good, total: 1, sellers: [null] }, await listFile({ n: 0 }), { ...good, root: 'ab'.repeat(32) }]) {
    const chain = fakeChain(live);
    await assert.rejects(run(chain, file), /not published/);
    assert.equal(chain.s.sent, 0, 'not without --urgent');
    const r = await run(chain, file, { urgent: true });
    assert.deepEqual([r.status, chain.s.total], ['paused', 0]);
    assert.match(r.why, /not published/);
  }
  const chain = fakeChain(live);
  assert.equal((await run(chain, good, { urgent: true })).status, 'published', 'a good file is simply published');
  const same = fakeChain({ ...live, root: chainRoot(old), total: 2 });
  await assert.rejects(run(same, old, { urgent: true }), /not published/);
  assert.equal(same.s.sent, 0, 'the chain already is what this file asks');
});

test('blocked by token account works too, and a blocked address nobody has is named', async () => {
  const file = await listFile(), [a, b] = file.sellers;
  assert.ok(!accountsFor(file, { extra: {}, blocked: { [a.token_account]: 'stolen' } }).includes(a.token_account));
  file.off = [{ pay_to: addr('off') }];
  file.state = { [addr('waiting')]: {} };
  assert.deepEqual(unknownBlocked(file, { [a.pay_to]: '', [b.token_account]: '', [addr('off')]: '', [addr('waiting')]: '', typo: '' }), ['typo']);
  assert.deepEqual(unknownBlocked({}, { typo: '' }), ['typo']);
});

test('the last attempt can land late', async () => {
  const { address } = await signerFrom(KEY), file = await listFile();
  const chain = fakeChain({ updater: address, drop: [...Array(7).fill('never arrived'), 'answer lost'] });
  const r = await run(chain, file);
  assert.deepEqual([r.status, r.signature], ['published', chain.s.known[0]]);
});

test('the wrong network or version is refused, and more sellers than fit', async () => {
  const good = await listFile();
  for (const x of [{ network: 'solana:x' }, { version: 2 }, { sellers: Array(8193).fill(good.sellers[0]), total: 8193 }]) assert.ok(await problemWith({ ...good, ...x }, { now: NOW }));
  const { address } = await signerFrom(KEY), chain = fakeChain({ updater: addr('new updater') });
  await assert.rejects(run(chain, good), /not this robot/);
  assert.equal(chain.s.calls.filter((c) => c === 'getAccountInfo').length, 1, 'no use trying again');
  assert.ok(address);
});

test('the command: publishes, looks, proves, and ends in an error after a pause', async () => {
  const today = new Date().toISOString().slice(0, 10), signer = await signerFrom(KEY);
  const file = await listFile({ day: today, built: new Date(Math.max(Date.parse(today), Date.now() - 60_000)).toISOString() });
  const chain = fakeChain({ updater: signer.address, root: Buffer.alloc(32, 1), total: 3, clock: () => Date.now() });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', async () => {
      const { method, params } = JSON.parse(body);
      const out = await chain.rpc(method, params).then((result) => ({ result: JSON.parse(JSON.stringify(result)) }), (err) => ({ error: { message: err.message } }));
      res.end(JSON.stringify(out));
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'list-'));
  const save = (name, x) => { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify(x)); return f; };
  const outputs = path.join(dir, 'outputs'), told = () => (fs.existsSync(outputs) ? fs.readFileSync(outputs, 'utf8') : '');
  const cmd = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [path.join(__dirname, '../scripts/publish-seller-list.js'), ...args], { env: { ...process.env, GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: outputs, LIST_UPDATER_KEY: KEY, LIMITS_RPC_URL: `http://127.0.0.1:${server.address().port}` } }, (err, out, errOut) => resolve({ code: err?.code || 0, out: out + errOut }));
  });
  try {
    const f = save('list.json', file), seller = file.sellers[0];
    assert.match((await cmd('--address')).out, new RegExp(signer.address));
    const dry = await cmd('--list', f, '--dry-run');
    assert.deepEqual([dry.code, chain.s.sent], [0, 0], dry.out);
    assert.match((await cmd('--list', f, '--proof', seller.pay_to)).out, /not the one of this file/);
    const done = await cmd('--list', f);
    assert.deepEqual([done.code, chain.s.sent, chain.s.total], [0, 1, 3 + 6], done.out);
    // What the job for the second signature gets: the version on chain, after a publish, and never after a look.
    assert.equal(told(), `sequence=${chain.s.sequence}\nroot=${chain.s.root.toString('hex')}\n`);
    fs.rmSync(outputs);
    assert.match((await cmd('--list', f, '--dry-run')).out, /already has this list/);
    assert.equal(told(), '');
    const p = JSON.parse((await cmd('--list', f, '--proof', seller.pay_to)).out);
    let node = leafOf(seller.token_account);
    for (const x of p.proof) node = nodeOf(node, Buffer.from(x, 'hex'));
    assert.equal(node.toString('hex'), chain.s.root.toString('hex'));
    assert.match((await cmd('--proof', seller.pay_to)).out, /name the list file/);
    const paused = await cmd('--list', save('broken.json', {}), '--urgent');
    assert.deepEqual([paused.code, chain.s.total], [1, 0], paused.out);
    assert.equal(told(), '');
    assert.match(paused.out, /is paused because a seller was blocked/);
    fs.writeFileSync(path.join(dir, 'half.json'), '{"version":1,');
    chain.s.root = Buffer.alloc(32, 1); chain.s.total = 3;
    const half = await cmd('--list', path.join(dir, 'half.json'), '--urgent');
    assert.deepEqual([half.code, chain.s.total], [1, 0], half.out);
    for (const r of [dry, done, paused, half]) assert.ok(!r.out.includes(KEY));
  } finally { server.close(); fs.rmSync(dir, { recursive: true }); }
});

test('the workflow: on master, no write rights, the key only where it is used, and a look sends nothing', () => {
  const yml = fs.readFileSync(path.join(__dirname, '../.github/workflows/limits-list.yml'), 'utf8');
  const scan = fs.readFileSync(path.join(__dirname, '../.github/workflows/trust-scan.yml'), 'utf8');
  assert.match(yml, new RegExp(`workflows: \\["${/^name: (.*)$/m.exec(scan)[1]}"\\]`));
  assert.match(yml, /permissions:\n {2}contents: read\n/);
  assert.match(yml, /if: github\.ref == 'refs\/heads\/master'/);
  assert.equal(yml.match(/secrets\./g).length, 2);
  assert.equal(yml.match(/\$LIST_UPDATER_KEY/g).length, 1, 'looked at once: is it empty');
  assert.match(yml, /if \[ -n "\$LIST_UPDATER_KEY" \]; then echo "set=true"/);
  assert.match(yml, /ref: master/);
  assert.match(yml, /push:\n {4}branches: \[master\]\n {4}paths: \[lib\/seller-list-blocked\.json\]\n/, 'a push is urgent, so only the blocklist');
  // The second signature: outside the publishing group, and only for a version that is on chain.
  const [publish, second] = yml.split('  second-signature:\n');
  assert.match(publish, /\n {4}concurrency:\n/);
  assert.doesNotMatch(yml, /\nconcurrency:/);
  assert.match(publish, /\n {4}outputs:\n {6}sequence: \$\{\{ steps\.publish\.outputs\.sequence \}\}\n {6}root: \$\{\{ steps\.publish\.outputs\.root \}\}\n/);
  assert.match(publish, /- name: Publish\n {8}id: publish\n/);
  assert.match(second, /if: needs\.publish\.outputs\.sequence != ''/);
  assert.doesNotMatch(second, /concurrency|secrets/);
  assert.match(yml, / {12}address\) node scripts\/publish-seller-list\.js --address ;;\n {12}dry-run\) node \S+ --list seller-list\.json --dry-run ;;/);
});
