'use strict';

// GET /api/v1/seller-list (lib/seller-proof.js): is a seller on the live list, why not, and a proof that holds on chain.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { getAddressDecoder, getAddressEncoder } = require('@solana/kit');
const { createSellerProof } = require('../lib/seller-proof');
const { createApp } = require('../server');
const { rootOf, proofFor, tokenAccountOf, leafOf, nodeOf, SOLANA, USDC_MINT, RULE } = require('../lib/seller-list');
const { placesFor, rootFor } = require('../lib/list-publisher');
const { CLUSTERS } = require('../lib/limits-policy');

const { program: PROGRAM, lists: [LIST] } = CLUSTERS.devnet.v3;
const dec = getAddressDecoder(), enc = getAddressEncoder();
const addr = (n) => dec.decode(crypto.createHash('sha256').update(`seller ${n}`).digest());
const NOW = Date.parse('2026-12-23T09:00:00Z');
const EXTRA = { devnet: { accounts: [addr('test shop')] } };
const HOW = 'Repair the Solana option of the endpoints: the first good test puts the seller back.';

async function fileOf(n, { index_day = '2026-12-23', off = [] } = {}) {
  const sellers = [];
  for (let i = 0; i < n; i++) sellers.push({ pay_to: addr(i), token_account: await tokenAccountOf(addr(i)), hosts: [`s${i}.example`], endpoints: 1, good_days: 9, tested_days: 10, failed_in_a_row: 0, untested_days: 0 });
  sellers.sort((a, b) => (a.token_account < b.token_account ? -1 : 1));
  return { version: 1, network: SOLANA, mint: USDC_MINT, index_day, since: index_day, built: `${index_day}T03:30:00.000Z`, rule: RULE, root: rootOf(sellers.map((s) => s.token_account)).toString('hex'), total: sellers.length, sellers, off, state: { secretly: {} } };
}
// The list account on chain (119 bytes).
function account({ root, total, sequence = 7n, at = NOW }) {
  const b = Buffer.alloc(119);
  b[0] = 0x4c;
  Buffer.from(enc.encode(addr('admin'))).copy(b, 3); Buffer.from(enc.encode(addr('updater'))).copy(b, 35);
  Buffer.from(root, 'hex').copy(b, 67);
  b.writeUInt32LE(total, 99); b.writeBigUInt64LE(sequence, 103); b.writeBigInt64LE(BigInt(Math.floor(at / 1000)), 111);
  return { owner: PROGRAM, data: [b.toString('base64'), 'base64'] };
}
const publish = (list, o = {}) => { const a = placesFor(list, { cluster: 'devnet', extra: EXTRA, ...(o.blocked ? { blocked: o.blocked } : {}) }); return account({ root: rootFor(a).toString('hex'), total: a.length, ...o }); };
function stand(list, o = {}) {
  const w = { clock: NOW, file: list, chain: list && publish(list), files: 0, calls: 0, fileStatus: 200 };
  w.proofs = createSellerProof({
    env: {}, now: () => w.clock, extra: EXTRA, blocked: {}, ...o,
    fetchImpl: async () => { w.files++; await w.hang; return new Response(typeof w.file === 'string' ? w.file : JSON.stringify(w.file), { status: w.fileStatus }); },
    rpc: async (method, [at]) => { w.calls++; assert.deepEqual([method, at], ['getAccountInfo', LIST]); if (!w.chain) throw new Error('down'); return { value: w.chain }; },
  });
  return w;
}
// What the program does with a proof: leaf, then every step up.
const holds = (tokenAccount, proof, root) => proof.reduce((n, p) => nodeOf(n, Buffer.from(p, 'hex')), leafOf(tokenAccount)).toString('hex') === root;
const quiet = (t) => t.mock.method(console, 'error', () => {});

test('a seller on the list, by payout address or token account: its proof holds against the root on chain', async () => {
  const w = stand(await fileOf(12));
  for (const s of w.file.sellers) {
    for (const who of [s.pay_to, s.token_account]) {
      const a = await w.proofs.seller(who);
      assert.deepEqual([a.on, a.pay_to, a.token_account, a.asked], [true, s.pay_to, s.token_account, who]);
      assert.ok(holds(a.token_account, a.proof, a.on_chain.root), who);
      assert.equal(a.on_chain.sequence, 7);
      assert.deepEqual([a.reason, a.current, a.why_not_current, a.test_account], [undefined, true, undefined, undefined]);
      assert.match(a.holds, /maximum age its owner set/);
    }
  }
  assert.deepEqual([w.files, w.calls], [1, 1], 'one file and one chain read for all of them');
  assert.ok(!holds(addr('stranger'), (await w.proofs.seller(addr(1))).proof, (await w.proofs.seller(addr(1))).on_chain.root));
});

test('off the list: the reason and the way back, and no proof; an address nobody knows: how to get on', async () => {
  const gone = addr('gone');
  const w = stand(await fileOf(3, { off: [{ pay_to: gone, token_account: await tokenAccountOf(gone), hosts: ['gone.example'], endpoints: 2, good_days: 8, tested_days: 11, failed_in_a_row: 3, reason: 'failing', how_back: HOW }, { pay_to: addr('twin'), reason: 'ambiguous_address', how_back: 'x' }] }));
  const a = await w.proofs.seller(gone);
  assert.deepEqual([a.on, a.reason, a.how_back, a.failed_in_a_row, a.proof], [false, 'failing', HOW, 3, null]);
  assert.deepEqual((await w.proofs.seller(addr('twin'))).hosts, []);
  assert.equal((await w.proofs.seller(await tokenAccountOf(gone))).pay_to, gone, 'by its token account too');
  const b = await w.proofs.seller(addr('nobody'));
  assert.deepEqual([b.on, b.reason, b.proof], [false, 'not_known', null]);
  assert.match(b.how_on, /registr.*7 tested days, and on at least 90% of its tested days/);
  assert.deepEqual([a.current, b.current, a.holds, b.on_chain.root], [true, true, undefined, w.proofs && a.on_chain.root]);
  const s = await w.proofs.summary();
  assert.deepEqual([s.sellers, s.off, s.current, s.on_chain.total, s.on_chain.test_accounts], [3, 2, true, 4, 1]);
  assert.ok(!JSON.stringify([a, b, s]).includes('secretly'));
});

test('an address that claims somebody else\'s token account changes nothing for that seller', async () => {
  const list = await fileOf(3);
  const victim = list.sellers[0];
  list.off.push({ pay_to: victim.token_account, token_account: await tokenAccountOf(victim.token_account), hosts: ['evil.example'], reason: 'failing', how_back: HOW });
  const a = await stand(list).proofs.seller(victim.token_account);
  assert.deepEqual([a.on, a.pay_to], [true, victim.pay_to]);
  // Also when that address is on the list itself, whatever the order, and when the victim is off it.
  const token = await tokenAccountOf(addr('off'));
  const row = async (pay_to) => ({ pay_to, token_account: await tokenAccountOf(pay_to), hosts: ['evil.example'], endpoints: 1, good_days: 9, tested_days: 9, failed_in_a_row: 0, untested_days: 0 });
  const more = await fileOf(12, { off: [{ pay_to: addr('off'), token_account: token, reason: 'failing', how_back: HOW }] });
  const victims = [...more.sellers];
  for (const t of [...victims.map((v) => v.token_account), token]) more.sellers.push(await row(t));
  more.sellers.sort((x, y) => (x.token_account < y.token_account ? -1 : 1));
  Object.assign(more, { total: more.sellers.length, root: rootOf(more.sellers.map((x) => x.token_account)).toString('hex') });
  const w = stand(more);
  for (const v of victims) {
    const b = await w.proofs.seller(v.token_account);
    assert.deepEqual([b.on, b.pay_to, b.token_account], [true, v.pay_to, v.token_account]);
    assert.ok(holds(v.token_account, b.proof, b.on_chain.root));
    assert.equal(proofFor(more, v.token_account).pay_to, v.pay_to);
  }
  const c = await w.proofs.seller(token);
  assert.deepEqual([c.on, c.pay_to, c.proof], [false, addr('off'), null]);
});

test('GitHub hangs: nobody waits for it while the file read before is the list on chain', { timeout: 20_000 }, async () => {
  const list = await fileOf(4);
  const w = stand(list);
  await w.proofs.seller(addr(1));
  let answer;
  w.hang = new Promise((r) => { answer = r; });
  w.clock += 301_000;
  for (let i = 0; i < 3; i++) assert.equal((await w.proofs.seller(addr(1))).current, true);
  assert.equal(w.files, 2, 'one read, in the background');
  // The list on chain is another one now: this answer does wait, and is right.
  w.file = await fileOf(5); w.chain = publish(w.file); w.clock += 16_000;
  const late = w.proofs.seller(addr(4));
  answer();
  assert.deepEqual([(await late).on, (await late).current, w.files], [true, true, 2]);
});

test('a node that is behind, and an older file after a newer one: the answer does not go back', async () => {
  const old = await fileOf(4), list = { ...await fileOf(5), built: '2026-12-23T05:00:00.000Z' };
  const w = stand(old);
  await w.proofs.seller(addr(1));
  w.file = list; w.clock += 301_000;
  await w.proofs.seller(addr(1)); await w.proofs.idle();
  w.file = old; w.clock += 301_000; // GitHub serves the older file again
  await w.proofs.seller(addr(1)); await w.proofs.idle();
  w.chain = publish(list, { sequence: 8n }); w.clock += 16_000;
  assert.deepEqual([(await w.proofs.seller(addr(4))).current, w.files], [true, 3]);
  w.chain = publish(old, { sequence: 7n }); w.clock += 16_000;
  const a = await w.proofs.seller(addr(4));
  assert.deepEqual([a.on, a.current, a.on_chain.sequence], [true, true, 8]);
  assert.ok(holds(a.token_account, a.proof, rootFor(placesFor(list, { cluster: 'devnet', extra: EXTRA })).toString('hex')));
  // An older file read for the first time, not on chain: the newer one stays in front.
  const x = stand(list);
  await x.proofs.seller(addr(1));
  x.file = old; x.clock += 301_000;
  await x.proofs.seller(addr(1)); await x.proofs.idle();
  assert.equal((await x.proofs.summary()).built, list.built);
  x.chain = publish(await fileOf(7)); x.clock += 16_000; // and when the list on chain is neither of them
  assert.deepEqual([(await x.proofs.summary()).built, (await x.proofs.summary()).current], [list.built, false]);
});

test('no proof that would be refused: an old scan, a paused list, or a list being updated', async () => {
  const list = await fileOf(5);
  const ask = async (w) => { const a = await w.proofs.seller(addr(1)); const s = await w.proofs.summary(); assert.deepEqual([s.current, a.current, a.why_not_current], [a.proof !== null, a.proof !== null, s.why_not_current]); return [a.on, a.proof, a.why_not_current || '']; };
  const old = stand(await fileOf(5, { index_day: '2026-12-21' }));
  assert.match((await ask(old))[2], /before yesterday/);
  const yesterday = stand(await fileOf(5, { index_day: '2026-12-22' }));
  assert.ok((await ask(yesterday))[1]);
  const paused = stand(list);
  paused.chain = account({ root: '00'.repeat(32), total: 0 });
  assert.match((await ask(paused))[2], /paused/);
  assert.equal((await paused.proofs.summary()).on_chain.test_accounts, undefined);
  const other = stand(list);
  other.chain = publish(await fileOf(6));
  assert.deepEqual((await ask(other)).slice(0, 2), [true, null]);
  assert.match((await ask(other))[2], /not the last one read/);
});

test('"not on the list" says so too when it can be out of date', async () => {
  const gone = addr('gone');
  const off = [{ pay_to: gone, token_account: await tokenAccountOf(gone), reason: 'failing', how_back: HOW }];
  for (const [w, why] of [[stand(await fileOf(5, { off, index_day: '2026-12-21' })), /before yesterday.*out of date/], [stand(await fileOf(5, { off })), /not the last one read.*out of date/]]) {
    w.chain = publish(await fileOf(6)); // seller 5 is on the list on chain, not in the file read here
    for (const who of [gone, addr(5)]) {
      const a = await w.proofs.seller(who);
      assert.deepEqual([a.on, a.current, a.proof], [false, false, null]);
      assert.match(a.why_not_current, why);
      assert.ok(a.on_chain.root);
    }
  }
});

test('a new file before its list is on chain: the one before still counts, with proofs that hold', async () => {
  const w = stand(await fileOf(6));
  const chain = w.chain;
  await w.proofs.seller(addr(5));
  for (const n of [5, 4]) { // two new files, and the list on chain is still the first
    w.file = await fileOf(n);
    w.clock += 301_000;
    const a = await w.proofs.seller(addr(5));
    assert.deepEqual([a.on, a.current], [true, true]);
    assert.ok(holds(a.token_account, a.proof, a.on_chain.root));
    assert.equal((await w.proofs.summary()).sellers, 6);
    await w.proofs.idle();
    const files = w.files;
    w.clock += 61_000;
    await w.proofs.seller(addr(5));
    assert.equal(w.files, files, 'no reason to read it more often than every five minutes');
  }
  w.chain = publish(w.file);
  w.clock += 16_000;
  const files = w.files;
  assert.deepEqual([(await w.proofs.seller(addr(5))).reason, (await w.proofs.seller(addr(1))).current, w.files], ['not_known', true, files]);
  // The list on chain stays behind for two days: its own file is too old then, the new one is not on chain.
  w.chain = chain; w.clock += 2 * 86_400_000;
  w.file = await fileOf(3, { index_day: '2026-12-25' });
  const late = await w.proofs.seller(addr(5));
  assert.deepEqual([late.current, late.index_day], [false, '2026-12-25']);
  assert.match(late.why_not_current, /not the last one read/);
});

test('Fizzl\'s test sellers are on the list on chain: found by their token account, with a proof', async () => {
  const w = stand(await fileOf(4));
  const a = await w.proofs.seller(addr('test shop'));
  assert.deepEqual([a.on, a.pay_to, a.token_account, a.reason, a.hosts], [true, null, addr('test shop'), undefined, []]);
  assert.match(a.test_account, /own test seller/);
  assert.ok(holds(a.token_account, a.proof, a.on_chain.root));
  // A test seller that is a scanned seller too is just a seller.
  const list = await fileOf(4);
  const both = stand(list, { extra: { devnet: { accounts: [list.sellers[0].token_account] } } });
  both.chain = account({ root: list.root, total: 4 });
  const b = await both.proofs.seller(list.sellers[0].pay_to);
  assert.deepEqual([b.on, b.test_account, b.good_days], [true, undefined, 9]);
});

test('a file that does not add up is checked once, and Solana gets a pause after a failure', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const w = stand(await fileOf(4));
  await w.proofs.seller(addr(1));
  w.file = JSON.stringify({ ...w.file, sellers: w.file.sellers.map((s) => ({ ...s })), root: '11'.repeat(32) });
  let checks = 0;
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (x) => { if (x === w.file) checks++; return parse(x); });
  for (let i = 0; i < 3; i++) { w.clock += 301_000; assert.equal((await w.proofs.seller(addr(1))).current, true); await w.proofs.idle(); }
  assert.deepEqual([checks, errors.mock.callCount()], [1, 3]);
  w.clock += 3_600_000; // it can be right later: a clock that was wrong
  await w.proofs.seller(addr(1)); await w.proofs.idle();
  assert.equal(checks, 2);
  w.chain = null; w.clock += 16_000;
  const calls = w.calls;
  for (let i = 0; i < 4; i++) { await assert.rejects(w.proofs.summary(), { code: 'chain_unreachable' }); w.clock += 1_000; }
  assert.equal(w.calls, calls + 1);
  w.clock += 5_000;
  await assert.rejects(w.proofs.summary(), { code: 'chain_unreachable' });
  assert.equal(w.calls, calls + 2);
});

test('a new list on chain: the file is read again at once, but not more than once a minute', async () => {
  const w = stand(await fileOf(5));
  await w.proofs.seller(addr(1));
  w.file = await fileOf(6);
  w.chain = publish(w.file);
  w.clock += 61_000;
  assert.ok((await w.proofs.seller(addr(5))).proof, 'the sixth seller, new on the list');
  assert.equal(w.files, 2);
  w.chain = publish(await fileOf(7)); // the chain is ahead of the file
  for (let i = 0; i < 5; i++) { w.clock += 16_000; await w.proofs.seller(addr(1)); }
  assert.equal(w.files, 3);
});

test('a file that does not add up or is gone: the one before stays; without one: an error, not an answer', async (t) => {
  quiet(t);
  const w = stand(await fileOf(4));
  await w.proofs.seller(addr(1));
  for (const bad of ['{', JSON.stringify({ ...w.file, root: '11'.repeat(32) }), JSON.stringify({ ...w.file, total: 3 }), JSON.stringify({ ...w.file, sellers: w.file.sellers.filter((s) => s.pay_to !== addr(1)) })]) {
    w.file = bad; w.clock += 301_000;
    assert.equal((await w.proofs.seller(addr(1))).on, true);
    await w.proofs.idle();
    assert.equal((await w.proofs.seller(addr(1))).on, true);
  }
  w.fileStatus = 404; w.clock += 301_000;
  const before = w.files;
  for (let i = 0; i < 4; i++) { w.clock += 10_000; assert.equal((await w.proofs.seller(addr(1))).on, true); await w.proofs.idle(); }
  assert.equal(w.files, before + 1, 'and it is not asked again within a minute');
  const none = stand(await fileOf(4));
  none.fileStatus = 404;
  await assert.rejects(none.proofs.seller(addr(1)), { code: 'list_unavailable' });
  const dark = stand(await fileOf(4));
  dark.chain = null;
  await assert.rejects(dark.proofs.summary(), { code: 'chain_unreachable' });
  const foreign = stand(await fileOf(4));
  foreign.chain = { ...foreign.chain, owner: addr('someone') };
  await assert.rejects(foreign.proofs.summary(), { code: 'chain_unreachable' });
  await assert.rejects(stand(await fileOf(1), { env: { LIMITS_CLUSTER: 'mainnet' } }).proofs.summary(), { code: 'not_on_this_network' });
});

test('what may be signed: only the newest list worked out here, read again, with the right number of sellers', async (t) => {
  quiet(t);
  const w = stand(await fileOf(5, { index_day: '2026-12-22' }), {}), old = w.file, may = async () => (await w.proofs.toSign()).why;
  const s = await w.proofs.toSign(), v = await w.proofs.version();
  assert.deepEqual([s.why, s.cluster, s.list, s.sequence, s.total, s.root], [null, 'devnet', LIST, 7, 6, (await w.proofs.summary()).on_chain.root]);
  assert.deepEqual([v.current, v.root], [true, s.root]);
  assert.deepEqual(w.proofs.where(), { cluster: 'devnet', program: PROGRAM, list: LIST });
  const chain = (o) => { w.clock += 20_000; w.chain = publish(o.file ?? w.file, o); };
  chain({ sequence: 8n, total: 999_999 }); // the right root, with another number of sellers
  assert.match(await may(), /number of sellers/);
  w.file = await fileOf(7); chain({ sequence: 9n });
  assert.equal(await may(), null, 'the new file is read before the question is answered');
  chain({ sequence: 10n, file: old }); // the robot's key puts yesterday's list back
  assert.deepEqual([(await w.proofs.version()).current, await may()], [true, 'There is a newer scan, and its list is not on chain yet.']);
  w.clock += 20_000; w.chain = account({ root: 'ee'.repeat(32), total: 6, sequence: 11n });
  assert.match(await may(), /not the last one read here/);
  assert.equal((await w.proofs.version()).current, false);
  chain({ sequence: 12n }); w.fileStatus = 500;
  assert.match(await may(), /can't be read right now/);
  w.fileStatus = 200; w.clock += 20_000;
  assert.equal(await may(), null);
  const n = w.files; await may(); await may();
  assert.equal(w.files, n, 'at most one read in ten seconds');
  chain({ sequence: 13n, paused: true, root: '00'.repeat(32), total: 0 });
  assert.ok(await may());
});

test('blocked since the file was built: off the list right away, and the others keep a proof', async () => {
  const list = await fileOf(5);
  const blocked = { [addr(2)]: 'key stolen' };
  const w = stand(list, { blocked });
  w.chain = publish(list, { blocked });
  const a = await w.proofs.seller(addr(2));
  assert.deepEqual([a.on, a.reason, a.proof], [false, 'blocked', null]);
  assert.match(a.how_back, /Taken off by hand/);
  assert.ok((await w.proofs.seller(addr(3))).proof);
  const s = await w.proofs.summary();
  assert.deepEqual([s.sellers, s.off], [4, 1]);
  // Off the list and blocked: repairing its endpoints doesn't bring it back.
  const gone = addr('gone');
  const both = stand(await fileOf(3, { off: [{ pay_to: gone, token_account: await tokenAccountOf(gone), reason: 'failing', how_back: HOW }] }), { blocked: { [gone]: 'key stolen' } });
  const b = await both.proofs.seller(gone);
  assert.deepEqual([b.reason, /Taken off by hand/.test(b.how_back)], ['blocked', true]);
});

test('trust: the good days, a proof that carries them, and how many sellers have how many', async () => {
  const list = await fileOf(9);
  list.sellers.forEach((s, i) => { s.good_days = [7, 13, 14, 27, 28, 30, 30, 1, 20][i]; });
  const w = stand(list);
  const sha = (...b) => crypto.createHash('sha256').update(Buffer.concat(b.map((x) => Buffer.from(x)))).digest();
  for (const s of list.sellers) {
    const a = await w.proofs.seller(s.pay_to), key = enc.encode(s.token_account);
    assert.equal(a.trust.good_days, s.good_days);
    const place = (days) => nodeOf(sha([0], key), sha([2], key, [days]));
    const up = (days) => a.trust.proof.reduce((n, p) => nodeOf(n, Buffer.from(p, 'hex')), place(days)).toString('hex');
    assert.equal(up(s.good_days), a.on_chain.root);
    assert.notEqual(up(30 - s.good_days), a.on_chain.root);
    assert.deepEqual(a.proof.slice(1), a.trust.proof);
  }
  const { trust } = await w.proofs.summary();
  assert.deepEqual([trust.good_days, trust.sellers], [['under 14', '14 to 27', '28 or more'], [3, 3, 3]]);
  const shop = await w.proofs.seller(addr('test shop'));
  assert.equal(shop.trust.good_days, 0);
  assert.match(shop.test_account, /made up/);
  w.chain = null; w.clock += 60_000;
  await assert.rejects(w.proofs.seller(list.sellers[0].pay_to));
});

test('a full tree: the test sellers keep their place, and a seller without one hears that the list is full', async () => {
  const w = stand(await fileOf(3), { extra: { devnet: { accounts: Array.from({ length: 4094 }, (_, i) => addr(`shop ${i}`)) } } });
  const all = await Promise.all([0, 1, 2].map((i) => w.proofs.seller(addr(i))));
  assert.deepEqual(all.map((a) => a.reason).filter(Boolean), ['list_full']);
  const s = await w.proofs.summary();
  assert.deepEqual([s.sellers, s.off], [2, 1]);
});

test('GET /api/v1/seller-list: open to other sites, 400 on nonsense, 503 when it can not be read', async (t) => {
  quiet(t);
  const w = stand(await fileOf(3));
  const server = http.createServer(createApp({ allowPrivate: true, env: {}, rateLimit: { windowMs: 60_000, max: 5 }, bazaarIndex: { lookup: async () => ({}) }, sellerProof: w.proofs }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const all = await fetch(`${url}/api/v1/seller-list`);
    assert.deepEqual([all.status, all.headers.get('access-control-allow-origin'), all.headers.get('cache-control'), (await all.json()).sellers], [200, '*', 'public, max-age=30', 3]);
    assert.equal((await (await fetch(`${url}/api/v1/seller-list?pay_to=${addr(1)}`)).json()).on, true);
    for (const bad of ['', 'nope!', '0x1111111111111111111111111111111111111111', `${addr(1)}&pay_to=${addr(2)}`, addr(1).slice(0, -2), `${addr(1)}1`]) {
      const no = await fetch(`${url}/api/v1/seller-list?pay_to=${bad}`);
      assert.deepEqual([no.status, no.headers.get('access-control-allow-origin')], [400, '*'], bad);
    }
    assert.equal((await fetch(`${url}/api/v1/seller-list?pay_to[toString]=x`)).status, 400);
    w.chain = null; w.clock += 16_000;
    const down = await fetch(`${url}/api/v1/seller-list?pay_to=${addr(1)}`);
    assert.deepEqual([down.status, down.headers.get('cache-control'), down.headers.get('retry-after'), (await down.json()).error], [503, 'no-store', '60', 'chain_unreachable']);
    assert.match(await (await fetch(`${url}/limits`)).text(), /Is this seller on the live list/);
    let many;
    for (let i = 0; i < 15; i++) many = await fetch(`${url}/api/v1/seller-list`);
    assert.deepEqual([many.status, many.headers.get('access-control-allow-origin')], [429, '*']);
    assert.match((await many.json()).error, /Too many lookups.*limit 15/);
    assert.notEqual((await fetch(`${url}/api/v1/limits?asset=x`)).status, 429, 'and /api/v1/limits has its own count');
  } finally { server.closeAllConnections(); server.close(); }
});
