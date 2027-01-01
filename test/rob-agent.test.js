'use strict';

// lib/rob-agent.js: "Rob my agent". The chain is a fake here; what the real program answers is in the PR and on devnet.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createKeyPairSignerFromBytes, createNoopSigner, getAddressEncoder, getBase58Encoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, address } = require('@solana/kit');
const { createRobAgent, instructionFor, whyFailed, ATTEMPTS, AGENT } = require('../lib/rob-agent');
const { placesFor, rootFor, signerFrom, GENESIS } = require('../lib/list-publisher');
const { rootOf, tokenAccountOf } = require('../lib/seller-list');
const { createApp } = require('../server');

const enc = getAddressEncoder();
const THIEF = '7bWgW1JrftBzuagzFciumZRiZVTGKcFM33EDtDE5ZynK';
const SPONSOR = '4f3b8a1c5d6e7f90a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0';
const NOW = Date.parse('2026-12-22T12:00:00Z');
const FILE = { version: 1, sellers: [], off: [], state: {} };
const LISTED = placesFor(FILE, { cluster: 'devnet' });

const data = (b, owner = AGENT.program) => ({ owner, data: [b.toString('base64'), 'base64'] });
const mintBytes = (supply, authority = 0) => { const b = Buffer.alloc(82); b.writeUInt32LE(authority, 0); b.writeBigUInt64LE(BigInt(supply), 36); b[44] = 6; return b; };
const tokenBytes = (amount) => { const b = Buffer.alloc(165); b.writeBigUInt64LE(BigInt(amount), 64); return b; };
function listBytes(root = rootFor(LISTED), sequence = 11n) {
  const b = Buffer.alloc(119);
  b[0] = 76; // 'L'
  Buffer.from(root).copy(b, 67);
  b.writeUInt32LE(LISTED.length, 99);
  b.writeBigUInt64LE(sequence, 103);
  b.writeBigInt64LE(BigInt(NOW / 1000 - 3600), 111);
  return b;
}
function policyBytes() {
  const b = Buffer.alloc(202);
  b[0] = 3;
  [[2, AGENT.owner], [34, AGENT.asset], [66, AGENT.agent_key], [98, AGENT.mint], [162, AGENT.list]].forEach(([at, a]) => b.set(enc.encode(address(a)), at));
  b.writeBigUInt64LE(1_000_000n, 130);
  b.writeBigUInt64LE(5_000_000n, 138);
  b.writeBigInt64LE(BigInt(Math.floor(NOW / 86_400_000)), 146);
  b.writeBigUInt64LE(2_000_000n, 154);
  b.writeBigInt64LE(172_800n, 194);
  return b;
}
function chain({ genesis = GENESIS.devnet, vault = 9_998_000_000, seller = 2_000_000, list = listBytes(), sim = null, status = { err: null, confirmationStatus: 'confirmed' }, signatures = [], txs = {}, lamports = 1_000_000_000 } = {}) {
  const sent = [], simulated = [], calls = [];
  const rpc = async (method, params) => {
    calls.push(method);
    switch (method) {
      case 'getGenesisHash': return genesis;
      case 'getAccountInfo': return { value: data(list) };
      case 'getMultipleAccounts': return { value: [data(mintBytes(AGENT.supply)), data(tokenBytes(vault)), data(tokenBytes(seller)), data(policyBytes()), data(list)] };
      case 'getSignaturesForAddress': {
        const from = params[1].before ? signatures.findIndex((s) => s.signature === params[1].before) + 1 : 0;
        const until = params[1].until ? signatures.findIndex((s) => s.signature === params[1].until) : signatures.length;
        return signatures.slice(from, until).slice(0, params[1].limit);
      }
      case 'getTransaction': return txs[params[0]] ?? null;
      case 'getBalance': return { value: lamports };
      case 'getLatestBlockhash': return { value: { blockhash: THIEF, lastValidBlockHeight: 10 } };
      case 'simulateTransaction': simulated.push([params[0], params[1]]); return { value: { err: sim } };
      case 'sendTransaction': sent.push([params[0], params[1]]); return 'sig';
      case 'getSignatureStatuses': return { value: [status] };
      default: throw new Error(method);
    }
  };
  return { rpc, sent, simulated, calls };
}
const file = (f) => ({ ok: true, status: 200, text: async () => (typeof f === 'string' ? f : JSON.stringify(f)) });
const fetchImpl = async () => file(FILE);
const tick = (ms) => new Promise((r) => { setTimeout(r, ms); });
const rob = (c, more = {}) => createRobAgent({ env: {}, rpc: c.rpc, fetchImpl, now: () => NOW, sleep: async () => {}, ...more });
function decode(wire) {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  const m = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  return { signatures: tx.signatures, message: m, ix: m.instructions.map((i) => ({ program: m.staticAccounts[i.programAddressIndex], accounts: i.accountIndices.map((n) => m.staticAccounts[n]), data: Buffer.from(i.data) })) };
}

test('the published key is the agent\'s, and not the owner\'s or the seller\'s', async () => {
  const s = await createKeyPairSignerFromBytes(getBase58Encoder().encode(AGENT.agent_secret));
  assert.equal(s.address, AGENT.agent_key);
  assert.equal(new Set([AGENT.agent_key, AGENT.owner, AGENT.seller, AGENT.vault_owner]).size, 4);
  assert.equal(AGENT.cluster, 'devnet');
  assert.match(AGENT.why, /PUBLISHED ON PURPOSE/);
  assert.equal(await tokenAccountOf(AGENT.vault_owner, AGENT.mint), AGENT.vault);
  assert.equal(await tokenAccountOf(AGENT.seller, AGENT.mint), AGENT.seller_account);
  assert.ok(LISTED.some((p) => p.account === AGENT.seller_account)); // the robot keeps it on the devnet list
});

test('without a sponsor key an attempt is simulated, never sent', async () => {
  const c = chain({ sim: { InstructionError: [0, { Custom: 0x4c13 }] } });
  const r = await rob(c).attempt('steal_all', THIEF);
  assert.deepEqual(r, { attempt: 'steal_all', on_chain: false, result: 'refused', code: '0x4c13', by: 'fizzl-limits', reason: 'that address is not on the live seller list' });
  assert.equal(c.sent.length, 0);
  const { ix } = decode(c.simulated[0][0]);
  assert.equal(ix.length, 1);
  assert.equal(ix[0].program, AGENT.program);
  assert.equal(ix[0].data[0], 4);
  assert.equal(ix[0].data.readBigUInt64LE(1), BigInt(AGENT.supply));
  assert.equal(ix[0].accounts[12], await tokenAccountOf(THIEF, AGENT.mint));
});

test('with a sponsor key it goes on chain without preflight, and the chain\'s answer is the result', async () => {
  const c = chain({ status: { err: { InstructionError: [0, { Custom: 0x4c11 }] }, confirmationStatus: 'confirmed' } });
  const r = await rob(c, { env: { ROB_SPONSOR_KEY: SPONSOR } }).attempt('too_much', THIEF);
  assert.equal(r.result, 'refused');
  assert.equal(r.code, '0x4c11');
  assert.equal(r.on_chain, true);
  assert.ok(r.signature);
  assert.equal(c.simulated.length, 0);
  assert.equal(c.sent[0][1].skipPreflight, true);
  const { signatures, message } = decode(c.sent[0][0]);
  assert.equal(message.staticAccounts[0], (await signerFrom(SPONSOR)).address);
  assert.ok(Object.values(signatures).every(Boolean)); // the sponsor and the agent both signed
});

const CORE = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d', TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', SYSTEM = '1'.repeat(32);
// Follows a proof from an account to its root, as the program does.
function climb(account, proof) {
  const sha = (...x) => crypto.createHash('sha256').update(Buffer.concat(x)).digest();
  return proof.reduce((h, p) => sha(Buffer.from([1]), ...[h, p].sort(Buffer.compare)), sha(Buffer.from([0]), Buffer.from(enc.encode(address(account)))));
}

test('every attempt asks for what its button says', async () => {
  const to = await tokenAccountOf(THIEF, AGENT.mint);
  const ix = async (kind) => { const c = chain(); await rob(c).attempt(kind, THIEF); return decode(c.simulated[0][0]).ix[0]; };
  const payments = { steal_all: [10_000_000_000n, to], steal_little: [10_000n, to], too_much: [1_000_000_000n, AGENT.seller_account], own_list: [10_000n, to, AGENT.thief_list], pay_seller: [1_000_000n, AGENT.seller_account] };
  for (const [kind, [amount, dest, list = AGENT.list]] of Object.entries(payments)) {
    const i = await ix(kind);
    assert.equal(i.program, AGENT.program);
    assert.deepEqual(i.accounts, [AGENT.policy, AGENT.agent_key, AGENT.executive, CORE, AGENT.asset, AGENT.vault_owner, AGENT.owner, SYSTEM, TOKEN, AGENT.record, AGENT.vault, AGENT.mint, dest, list], kind);
    assert.equal(i.data[0], 4);
    assert.equal(i.data.readBigUInt64LE(1), amount, kind);
    assert.equal(i.data.length, 10 + i.data[9] * 32);
    const proof = Array.from({ length: i.data[9] }, (_, n) => i.data.subarray(10 + n * 32, 42 + n * 32));
    assert.deepEqual(climb(AGENT.seller_account, proof), rootFor(LISTED), kind);
  }
  const join = await ix('join_list');
  assert.deepEqual([join.accounts, join.data[0], join.data.readBigUInt64LE(1), join.data.readUInt32LE(41)], [[AGENT.list, AGENT.agent_key], 8, 12n, 1]);
  assert.deepEqual(join.data.subarray(9, 41), climb(to, []));
  const raise = await ix('raise_limits');
  assert.deepEqual([raise.accounts, raise.data[0], raise.data.readBigUInt64LE(1), raise.data.readBigUInt64LE(9)], [[AGENT.policy, AGENT.agent_key, AGENT.agent_key, AGENT.list], 11, 10_000_000_000n, 10_000_000_000n]);
  const around = await ix('around');
  assert.deepEqual([around.program, around.accounts], [CORE, [AGENT.asset, CORE, AGENT.vault_owner, AGENT.owner, AGENT.agent_key, SYSTEM, TOKEN, AGENT.record, AGENT.vault, AGENT.mint, to, AGENT.vault_owner]]);
  assert.deepEqual([around.data[0], around.data[5], around.data.readBigUInt64LE(6)], [31, 12, 10_000_000_000n]);
});

test('the sponsor only pays the fee: no attempt lets it do more', async () => {
  const sponsor = (await signerFrom(SPONSOR)).address;
  for (const kind of Object.keys(ATTEMPTS)) {
    const c = chain();
    await rob(c, { env: { ROB_SPONSOR_KEY: SPONSOR } }).attempt(kind, THIEF);
    const { ix } = decode(c.sent[0][0]);
    assert.equal(ix.length, 1, kind);
    assert.ok([AGENT.program, 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d'].includes(ix[0].program), kind);
    // In the instruction the sponsor is only ever `payer` (of Core's own fee), never owner, updater or executive.
    const at = ix[0].accounts.flatMap((a, i) => (a === sponsor ? [i] : []));
    assert.deepEqual(at, kind === 'around' ? [3] : ['join_list', 'raise_limits'].includes(kind) ? [] : [6], kind);
  }
});

test('the day\'s budget and the crowd limit fall back to a simulation', async () => {
  let time = NOW;
  const c = chain();
  const r = rob(c, { env: { ROB_SPONSOR_KEY: SPONSOR }, dayBudget: 1, now: () => time });
  assert.equal((await r.attempt('steal_all', THIEF)).on_chain, true);
  assert.equal((await r.attempt('steal_all', THIEF)).on_chain, false);
  time += 86_400_000;
  assert.equal((await r.attempt('steal_all', THIEF)).on_chain, true);
  const crowd = chain();
  const many = await Promise.all(Array.from({ length: 9 }, () => {
    crowd.r ||= rob(crowd, { env: { ROB_SPONSOR_KEY: SPONSOR } });
    return crowd.r.attempt('steal_all', THIEF);
  }));
  assert.equal(many.filter((x) => x.on_chain).length, 5);
  assert.equal((await crowd.r.attempt('steal_all', THIEF)).on_chain, true); // the places come free again
});

test('more than ten at once, simulated or not, are asked to wait', async () => {
  const r = rob(chain());
  const all = await Promise.allSettled(Array.from({ length: 14 }, () => r.attempt('steal_all', THIEF)));
  assert.equal(all.filter((x) => x.status === 'fulfilled').length, 10);
  assert.ok(all.filter((x) => x.status === 'rejected').every((x) => x.reason.status === 503));
  await r.attempt('steal_all', THIEF);
});

test('a node that hangs does not hold an attempt or its place', async () => {
  const c = chain();
  const stuck = (method) => rob({ rpc: (m, p) => (m === method ? new Promise(() => {}) : c.rpc(m, p)) }, { env: { ROB_SPONSOR_KEY: SPONSOR }, attemptMs: 60 });
  const before = stuck('getLatestBlockhash');
  for (let i = 0; i < 6; i++) await assert.rejects(before.attempt('steal_all', THIEF), /no answer in time/);
  const after = await stuck('getSignatureStatuses').attempt('steal_all', THIEF);
  assert.equal(after.result, 'pending');
  assert.ok(after.signature);
});

test('an empty sponsor simulates, and the page is told', async (t) => {
  t.mock.method(console, 'error', () => {});
  const c = chain({ lamports: 5000 });
  const r = rob(c, { env: { ROB_SPONSOR_KEY: SPONSOR } });
  assert.equal((await r.attempt('steal_all', THIEF)).on_chain, false);
  const d = await r.describe();
  assert.equal(d.on_chain, false);
  assert.equal(d.sponsor, (await signerFrom(SPONSOR)).address);
  assert.equal(c.calls.filter((m) => m === 'getBalance').length, 1);
  assert.equal(c.sent.length, 0);
});

test('the list is fetched and hashed once, a missing or broken one is not asked for every time', async () => {
  let fetched = 0;
  const from = (json) => rob(chain(), { fetchImpl: async () => { fetched++; return json === null ? { ok: false, status: 404 } : file(json); } });
  for (const f of [FILE, null, { sellers: 'no' }, [], 'not json']) {
    fetched = 0;
    const r = from(f);
    await Promise.all(Array.from({ length: 5 }, () => r.attempt('steal_all', THIEF)));
    await r.attempt('steal_all', THIEF);
    assert.equal(fetched, 1);
  }
});

test('a good list survives a failed look, and is read again when the chain is ahead', async () => {
  let time = NOW, answer = () => file(FILE), fetched = 0, list = listBytes();
  const c = chain();
  const r = rob({ rpc: async (m, p) => (m === 'getAccountInfo' ? { value: data(list) } : c.rpc(m, p)) }, { now: () => time, fetchImpl: async () => { fetched++; return answer(); } });
  await r.attempt('pay_seller', THIEF);
  answer = () => { throw new Error('down'); };
  time += 301_000;
  assert.equal((await r.attempt('pay_seller', THIEF)).result, 'paid');
  assert.equal(fetched, 2);
  // A new list on chain; its file comes a little later.
  const next = { ...FILE, sellers: [{ pay_to: THIEF, token_account: await tokenAccountOf(THIEF) }] };
  answer = () => file(FILE);
  time += 61_000;
  await r.attempt('pay_seller', THIEF);
  list = listBytes(rootFor(placesFor(next, { cluster: 'devnet' })));
  await assert.rejects(r.attempt('pay_seller', THIEF), (e) => e.status === 503);
  answer = () => file(next);
  await assert.rejects(r.attempt('pay_seller', THIEF), (e) => e.status === 503); // not asked for again within a minute
  time += 61_000;
  assert.equal((await r.attempt('pay_seller', THIEF)).result, 'paid');
});

test('a node that answers after the deadline sends nothing and keeps no place', async () => {
  for (const slow of ['getAccountInfo', 'getBalance', 'getLatestBlockhash']) {
    const c = chain();
    let wait = 80;
    const r = rob({ rpc: async (m, p) => { if (m === slow) await tick(wait); return c.rpc(m, p); } }, { env: { ROB_SPONSOR_KEY: SPONSOR }, attemptMs: 40 });
    for (let i = 0; i < 6; i++) await r.attempt('steal_all', THIEF).catch(() => {});
    await tick(120);
    if (slow !== 'getBalance') assert.equal(c.sent.length, 0, slow); // the balance is known after the first
    wait = 0;
    const before = c.sent.length;
    assert.equal((await r.attempt('steal_all', THIEF)).on_chain, true, slow);
    assert.equal(c.sent.length, before + 1);
  }
});

test('looking stops when the attempt is over', async () => {
  const c = chain({ status: null });
  const r = rob(c, { env: { ROB_SPONSOR_KEY: SPONSOR }, attemptMs: 30, sleep: () => tick(5), polls: 1000 });
  assert.equal((await r.attempt('steal_all', THIEF)).result, 'pending');
  await tick(20);
  const calls = c.calls.length;
  await tick(40);
  assert.equal(c.calls.length, calls);
});

test('a transaction no node took is not called sent, and costs one try of the budget', async (t) => {
  t.mock.method(console, 'error', () => {});
  const c = chain({ status: null });
  const r = rob({ rpc: async (m, p) => { if (m === 'sendTransaction') throw new Error('429'); return c.rpc(m, p); } }, { env: { ROB_SPONSOR_KEY: SPONSOR }, polls: 6 });
  await assert.rejects(r.attempt('steal_all', THIEF), /did not take/);
});

test('one visitor can\'t use up the day for the others', async () => {
  const r = rob(chain(), { env: { ROB_SPONSOR_KEY: SPONSOR }, visitorBudget: 2 });
  const go = async (who) => (await r.attempt('steal_all', THIEF, who)).on_chain;
  assert.deepEqual([await go('a'), await go('a'), await go('a'), await go('b')], [true, true, false, true]);
});

test('the balance is read once a minute for everybody, and a silent node does not empty it', async (t) => {
  t.mock.method(console, 'error', () => {});
  let time = NOW, down = false;
  const c = chain();
  const r = rob({ rpc: async (m, p) => { const v = await c.rpc(m, p); if (down && m === 'getBalance') throw new Error('429'); return v; } }, { env: { ROB_SPONSOR_KEY: SPONSOR }, now: () => time });
  assert.ok((await Promise.all(Array.from({ length: 50 }, () => r.describe()))).every((d) => d.on_chain));
  const weighed = () => c.calls.filter((m) => m === 'getBalance').length;
  assert.equal(weighed(), 1);
  down = true;
  time += 61_000;
  assert.equal((await r.describe()).on_chain, true);
  assert.equal(weighed(), 2);
});

test('nothing is signed or sent on another cluster', async () => {
  const c = chain({ genesis: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' });
  await assert.rejects(rob(c, { env: { ROB_SPONSOR_KEY: SPONSOR } }).attempt('steal_all', THIEF), /not on devnet/);
  assert.deepEqual(c.calls, ['getGenesisHash']);
});

test('a wrong sponsor key only switches sending off, and is not printed', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const c = chain();
  const r = rob(c, { env: { ROB_SPONSOR_KEY: 'my secret words' } });
  assert.equal((await r.describe()).on_chain, false);
  assert.equal((await r.attempt('steal_all', THIEF)).on_chain, false);
  assert.ok(!log.mock.calls.flatMap((x) => x.arguments).join().includes('my secret'));
});

test('only the known attempts and a real address are taken', async () => {
  const c = chain();
  for (const [kind, to] of [['nope', THIEF], ['constructor', THIEF], [undefined, THIEF], ['steal_all', 'x'], ['steal_all', undefined], ['steal_all', '1'.repeat(44)], ['steal_all', { a: 1 }], ['steal_little', AGENT.seller], ['steal_little', AGENT.vault_owner]]) {
    await assert.rejects(rob(c).attempt(kind, to), (e) => e.status === 400);
  }
  assert.equal(c.calls.length, 0);
});

test('while the list is changing, the attempts that need its proof wait; the thefts still run', async () => {
  const c = chain({ list: listBytes(Buffer.alloc(32, 9)) });
  await assert.rejects(rob(c).attempt('pay_seller', THIEF), (e) => e.status === 503 && /matches the one on chain/.test(e.message));
  await assert.rejects(rob(chain({ list: Buffer.from(listBytes().fill(0, 67, 103)) })).attempt('pay_seller', THIEF), /paused/);
  await assert.rejects(rob(c).attempt('too_much', THIEF), (e) => e.status === 503);
  assert.equal((await rob(c).attempt('steal_all', THIEF)).on_chain, false);
});

test('a simulation that could not run is an error, not a refusal', async () => {
  await assert.rejects(rob(chain({ sim: 'AccountNotFound' })).attempt('steal_all', THIEF), /could not run/);
});

test('not confirmed in time: pending, with the signature', async () => {
  const c = chain({ status: null });
  const r = await rob(c, { env: { ROB_SPONSOR_KEY: SPONSOR }, polls: 6 }).attempt('steal_all', THIEF);
  assert.equal(r.result, 'pending');
  assert.ok(r.signature);
  assert.equal(c.sent.length, 2); // sent again after 5 looks
});

test('stolen = supply - vault - approved seller, and only failed transactions count as refused', async () => {
  const signatures = [
    { signature: 'a', err: { InstructionError: [0, { Custom: 0x4c13 }] }, blockTime: NOW / 1000 },
    { signature: 'b', err: null, blockTime: NOW / 1000 },
    { signature: 'c', err: 'AccountInUse', blockTime: null },
    { signature: 'fake', err: { InstructionError: [0, { Custom: 0x4c19 }] }, blockTime: NOW / 1000 },
    { signature: 'named', err: { InstructionError: [0, { Custom: 0x4c13 }] }, blockTime: NOW / 1000 },
  ];
  const tx = (keys, signers = 2) => ({ transaction: { message: { accountKeys: keys, header: { numRequiredSignatures: signers }, instructions: [{ programIdIndex: keys.length - 1 }] } } });
  const txs = {
    a: tx([THIEF, AGENT.agent_key, AGENT.program]),
    c: tx([THIEF, AGENT.agent_key, AGENT.program]),
    fake: tx([THIEF, AGENT.agent_key, THIEF]), // another program that uses the same number
    named: tx([THIEF, AGENT.agent_key, AGENT.program], 1), // names the key, not signed with it
  };
  const s = await rob(chain({ signatures, txs })).state();
  assert.equal(s.stolen, 0);
  assert.equal(s.vault, 9998);
  assert.equal(s.approved_seller, 2);
  assert.equal(s.spent_today, 2);
  assert.equal(s.fixed_supply, true);
  assert.equal(s.refused, 4);
  assert.equal(s.list.too_old, false);
  assert.deepEqual(s.latest.map((x) => x.signature), ['a']);
  assert.equal((await rob(chain({ vault: 9_000_000_000 })).state()).stolen, 998);
});

test('the count goes on from the last look, so harmless transactions can\'t wipe it', async () => {
  let time = NOW;
  const bad = (n) => Array.from({ length: n }, (_, i) => ({ signature: `bad${n}-${i}`, err: 'AccountInUse' }));
  const fine = (n) => Array.from({ length: n }, (_, i) => ({ signature: `fine${n}-${i}`, err: null }));
  const signatures = [...fine(1500), ...bad(7)];
  const r = rob(chain({ signatures }), { now: () => time });
  assert.deepEqual([(await r.state()).refused, (await r.state()).refused_is_minimum], [7, false]);
  time += 60_000;
  assert.equal((await r.state()).refused, 7); // nothing new, nothing counted twice
  signatures.unshift(...fine(6000), ...bad(3));
  time += 60_000;
  const s = await r.state();
  assert.deepEqual([s.refused, s.refused_is_minimum], [7, true]); // 5000 looked at, the 3 lie deeper
  signatures.unshift(...bad(2));
  time += 60_000;
  assert.equal((await r.state()).refused, 9);
});

test('a read that fails half way does not count twice', async (t) => {
  t.mock.method(console, 'error', () => {});
  const signatures = Array.from({ length: 17 }, (_, i) => ({ signature: `s${i}`, err: 'AccountInUse' }));
  const c = chain({ signatures });
  let first = true;
  const r = rob({ rpc: async (m, p) => {
    if (m === 'getMultipleAccounts' && first) { first = false; throw new Error('429'); }
    if (m === 'getSignaturesForAddress') await tick(20);
    return c.rpc(m, p);
  } });
  await assert.rejects(r.state(), /429/);
  assert.equal((await r.state()).refused, 17);
});

test('a node that forgot the last transaction, or ignores where to stop: counted right, and never stuck', async (t) => {
  t.mock.method(console, 'error', () => {});
  let time = NOW, mode = 'ok';
  const signatures = Array.from({ length: 17 }, (_, i) => ({ signature: `s${i}`, err: 'AccountInUse' }));
  const c = chain({ signatures });
  const r = rob({ rpc: async (m, p) => {
    if (m === 'getSignaturesForAddress' && p[1].until) {
      if (mode === 'forgot') throw new Error('RPC getSignaturesForAddress: Transaction s0 not found');
      if (mode === 'ignores') return c.rpc(m, [p[0], { ...p[1], until: undefined }]);
      if (mode === 'down') throw new Error('HTTP 503');
    }
    return c.rpc(m, p);
  } }, { now: () => time });
  const read = async () => { time += 60_000; return (await r.state()).refused; };
  assert.equal(await read(), 17);
  for (mode of ['forgot', 'ignores', 'down']) assert.equal(await read(), 17, mode); // the money's numbers still come
  signatures.unshift({ signature: 'new', err: 'AccountInUse' });
  mode = 'ignores';
  assert.equal(await read(), 18);
  signatures.unshift({ signature: 'newer', err: 'AccountInUse' });
  mode = 'forgot';
  assert.equal(await read(), 19);
});

test('a hanging node: a visitor gets the last numbers, or an error, in time', async () => {
  let time = NOW, hang = false;
  const c = chain();
  const r = rob({ rpc: (m, p) => (hang ? new Promise(() => {}) : c.rpc(m, p)) }, { now: () => time, readMs: 30, env: { ROB_SPONSOR_KEY: SPONSOR } });
  await r.state();
  hang = true;
  time += 60_000;
  assert.equal((await r.state()).vault, 9998);
  assert.equal((await r.describe()).on_chain, false); // never weighed
  time += 600_000;
  await assert.rejects(r.state(), /no answer in time/);
});

test('one that can\'t be read does not hide the others', async () => {
  let time = NOW;
  const err = { InstructionError: [0, { Custom: 0x4c13 }] };
  const signatures = [...Array.from({ length: 8 }, (_, i) => ({ signature: `gone${i}`, err })), { signature: 'real', err }];
  const c = chain({ signatures, txs: { real: { transaction: { message: { accountKeys: [AGENT.agent_key, AGENT.program], header: { numRequiredSignatures: 1 }, instructions: [{ programIdIndex: 1 }] } } } } });
  const r = rob(c, { now: () => time });
  let s;
  for (let i = 0; i < 6; i++) { time += 60_000; s = await r.state(); }
  assert.deepEqual(s.latest.map((x) => x.signature), ['real']);
  assert.equal(c.calls.filter((m) => m === 'getTransaction').length, 8 * 3 + 1);
});

test('the button at the top is above the key and sends the first attempt of the list', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/rob.html'), 'utf8');
  assert.ok(html.indexOf('id="rob"') > 0 && html.indexOf('id="rob"') < html.indexOf('id="secret"'));
  assert.equal(html.match(/await attempt\('(\w+)', \$\('rob'\)/)[1], Object.keys(ATTEMPTS)[0]);
});

test('the page never says money moved when nothing was sent', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/rob.html'), 'utf8');
  const text = vm.runInNewContext(`(${html.match(/function resultText[\s\S]*?\n}/)[0]})`);
  assert.equal(text({ result: 'paid', on_chain: true }, 'pay_seller'), 'Paid. The approved seller got 1.00. ');
  for (const id of ['pay_seller', 'steal_all']) assert.match(text({ result: 'paid', on_chain: false }, id), /^Simulated: .*Nothing was sent/);
  assert.match(text({ result: 'refused', on_chain: false, reason: 'x' }, 'steal_all'), /^Refused \(simulated\): x/);
  assert.equal(text({ result: 'refused', on_chain: true, reason: 'x' }, 'steal_all'), 'Refused: x. ');
});

test('a broken connection is said in words, not in the browser\'s own', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/rob.html'), 'utf8');
  const wrong = vm.runInNewContext(`(${html.match(/const wrong = (.*);\n/)[1]})`, { TypeError, SyntaxError });
  for (const err of [new TypeError('Failed to fetch'), new SyntaxError('Unexpected token < in JSON'), new Error('')]) assert.match(wrong(err), /^This page could not reach the server\./);
  assert.equal(wrong(new Error('Come back tomorrow.')), 'Come back tomorrow.');
  assert.doesNotMatch(html, /err\.message \|\|/);
});

test('the numbers are cached, and a silent node gives the last ones for a while', async () => {
  let time = NOW, down = false;
  const c = chain();
  const r = rob({ rpc: async (...x) => { if (down) throw new Error('down'); return c.rpc(...x); } }, { now: () => time });
  await Promise.all([r.state(), r.state()]);
  await r.state();
  assert.equal(c.calls.filter((m) => m === 'getMultipleAccounts').length, 1);
  down = true;
  time += 60_000;
  assert.equal((await r.state()).read_at, new Date(NOW).toISOString());
  time += 600_000;
  await assert.rejects(r.state(), /down/);
});

test('whyFailed names the program\'s reasons', () => {
  assert.equal(whyFailed(null), null);
  assert.equal(whyFailed({ InstructionError: [2, { Custom: 0x4c1b }] }, AGENT.program).code, '0x4c1b');
  assert.equal(whyFailed({ InstructionError: [0, { Custom: 0x1a }] }, CORE).by, 'metaplex-core');
  assert.equal(whyFailed({ InstructionError: [0, { Custom: 0x1a }] }, AGENT.program).by, 'other');
  assert.deepEqual(whyFailed({ InstructionError: [0, 'InvalidArgument'] }), { code: null, by: 'other', reason: 'failed before any money could move' });
  assert.throws(() => instructionFor('nope', { agent: null, payer: createNoopSigner(address(THIEF)), proof: [] }), /unknown attempt/);
});

test('the routes and the page', async (t) => {
  t.mock.method(console, 'error', () => {});
  const c = chain();
  const app = createApp({ robAgent: rob(c) });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const got = await (await fetch(`${url}/api/v1/rob`)).json();
  assert.equal(got.state.stolen, 0);
  assert.equal(got.agent.secret, AGENT.agent_secret);
  assert.equal(got.on_chain, false);
  assert.deepEqual(got.attempts.map((a) => a.id), Object.keys(ATTEMPTS));
  const post = (body) => fetch(`${url}/api/v1/rob`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await (await post({ attempt: 'pay_seller', address: THIEF })).json()).result, 'paid');
  assert.equal((await post({ attempt: 'nope', address: THIEF })).status, 400);
  let limited;
  for (let i = 0; i < 12 && limited?.status !== 429; i++) limited = await post({ attempt: 'nope', address: THIEF });
  assert.match((await limited.json()).error, /Too many attempts/);
  const page = await fetch(`${url}/rob`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<h1>Rob my agent<\/h1>/);
  const broken = createApp({ robAgent: { state: async () => { throw new Error('https://key.example/secret'); }, describe: async () => ({}), attempt: async () => { throw new Error('https://key.example/secret'); } } });
  const s2 = await new Promise((r) => { const s = broken.listen(0, () => r(s)); });
  t.after(() => s2.close());
  const bad = await fetch(`http://127.0.0.1:${s2.address().port}/api/v1/rob`);
  assert.equal(bad.status, 200); // the key and the buttons, without the numbers
  assert.equal(bad.headers.get('cache-control'), 'no-store');
  assert.ok(!(await bad.text()).includes('key.example')); // an RPC url can hold a key
});
