'use strict';

// lib/rob-agent.js: "Rob my agent". The chain is a fake here; what the real program answers is in the PR and on devnet.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createKeyPairSignerFromBytes, createNoopSigner, getAddressEncoder, getBase58Encoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, address } = require('@solana/kit');
const { createRobAgent, instructionFor, whyFailed, ATTEMPTS, AGENT } = require('../lib/rob-agent');
const { accountsFor, signerFrom, GENESIS } = require('../lib/list-publisher');
const { rootOf, tokenAccountOf } = require('../lib/seller-list');
const { createApp } = require('../server');

const enc = getAddressEncoder();
const THIEF = '7bWgW1JrftBzuagzFciumZRiZVTGKcFM33EDtDE5ZynK';
const SPONSOR = '4f3b8a1c5d6e7f90a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0';
const NOW = Date.parse('2026-12-22T12:00:00Z');
const FILE = { version: 1, sellers: [], off: [], state: {} };
const LISTED = accountsFor(FILE, { cluster: 'devnet' });

const data = (b, owner = AGENT.program) => ({ owner, data: [b.toString('base64'), 'base64'] });
const mintBytes = (supply, authority = 0) => { const b = Buffer.alloc(82); b.writeUInt32LE(authority, 0); b.writeBigUInt64LE(BigInt(supply), 36); b[44] = 6; return b; };
const tokenBytes = (amount) => { const b = Buffer.alloc(165); b.writeBigUInt64LE(BigInt(amount), 64); return b; };
function listBytes(root = rootOf(LISTED), sequence = 11n) {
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
function chain({ genesis = GENESIS.devnet, vault = 9_998_000_000, seller = 2_000_000, list = listBytes(), sim = null, status = { err: null, confirmationStatus: 'confirmed' }, signatures = [] } = {}) {
  const sent = [], simulated = [], calls = [];
  const rpc = async (method, params) => {
    calls.push(method);
    switch (method) {
      case 'getGenesisHash': return genesis;
      case 'getAccountInfo': return { value: data(list) };
      case 'getMultipleAccounts': return { value: [data(mintBytes(AGENT.supply)), data(tokenBytes(vault)), data(tokenBytes(seller)), data(policyBytes()), data(list)] };
      case 'getSignaturesForAddress': return signatures;
      case 'getLatestBlockhash': return { value: { blockhash: THIEF, lastValidBlockHeight: 10 } };
      case 'simulateTransaction': simulated.push([params[0], params[1]]); return { value: { err: sim } };
      case 'sendTransaction': sent.push([params[0], params[1]]); return 'sig';
      case 'getSignatureStatuses': return { value: [status] };
      default: throw new Error(method);
    }
  };
  return { rpc, sent, simulated, calls };
}
const fetchImpl = async () => ({ ok: true, status: 200, json: async () => FILE });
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
  assert.ok(LISTED.includes(AGENT.seller_account)); // the robot keeps it on the devnet list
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
  for (const [kind, to] of [['nope', THIEF], ['constructor', THIEF], [undefined, THIEF], ['steal_all', 'x'], ['steal_all', undefined], ['steal_all', '1'.repeat(44)], ['steal_all', { a: 1 }]]) {
    await assert.rejects(rob(c).attempt(kind, to), (e) => e.status === 400);
  }
  assert.equal(c.calls.length, 0);
});

test('while the list is changing, the attempts that need its proof wait; the thefts still run', async () => {
  const c = chain({ list: listBytes(Buffer.alloc(32, 9)) });
  await assert.rejects(rob(c).attempt('pay_seller', THIEF), (e) => e.status === 503 && /updated right now/.test(e.message));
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
  ];
  const s = await rob(chain({ signatures })).state();
  assert.equal(s.stolen, 0);
  assert.equal(s.vault, 9998);
  assert.equal(s.approved_seller, 2);
  assert.equal(s.spent_today, 2);
  assert.equal(s.fixed_supply, true);
  assert.equal(s.refused, 2);
  assert.equal(s.list.too_old, false);
  assert.deepEqual(s.latest.map((x) => x.code), ['0x4c13', null]);
  assert.equal((await rob(chain({ vault: 9_000_000_000 })).state()).stolen, 998);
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
  assert.equal(whyFailed({ InstructionError: [2, { Custom: 0x4c1b }] }).code, '0x4c1b');
  assert.equal(whyFailed({ InstructionError: [0, { Custom: 0x1a }] }).by, 'metaplex-core');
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
  const page = await fetch(`${url}/rob`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<h1>Rob my agent<\/h1>/);
  const broken = createApp({ robAgent: { state: async () => { throw new Error('https://key.example/secret'); }, describe: async () => ({}), attempt: async () => { throw new Error('https://key.example/secret'); } } });
  const s2 = await new Promise((r) => { const s = broken.listen(0, () => r(s)); });
  t.after(() => s2.close());
  const bad = await fetch(`http://127.0.0.1:${s2.address().port}/api/v1/rob`);
  assert.equal(bad.status, 502);
  assert.ok(!(await bad.text()).includes('key.example')); // an RPC url can hold a key
});
