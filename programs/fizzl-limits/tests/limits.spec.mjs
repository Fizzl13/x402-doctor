// Runs the built fizzl-limits program (`npm test` in this folder; named .spec so the repo's own `node --test` skips it) (../target/deploy/fizzl_limits.so, from `cargo-build-sbf`) in LiteSVM: no
// network, no Core program. Every check that comes before the Core CPI is covered here, plus init, update and close;
// a payment that passes them all is shown to reach the Core CPI. The full payment through Core runs on devnet
// (scripts/metaplex-devnet/limits.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LiteSVM } from 'litesvm';
import {
  address, appendTransactionMessageInstructions, createTransactionMessage, generateKeyPairSigner, getAddressEncoder,
  getProgramDerivedAddress, lamports, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners, AccountRole,
} from '@solana/kit';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SO = path.join(HERE, '..', 'target', 'deploy', 'fizzl_limits.so');
const PROGRAM = address('HJXqJq92JvqqXENBsRVMYw6tv6eLFSoGpdGuRExnRM1Q');
const CORE = address('CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d');
const TOKEN = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const SYSTEM = address('11111111111111111111111111111111');
const enc = getAddressEncoder();
const POLICY_LEN = 291;
// The program's error codes (0x4c10 + n), apart from any token program error.
const E = { payment: 0x4c11, day: 0x4c12, seller: 0x4c13, mint: 0x4c14, agent: 0x4c15, owner: 0x4c16, account: 0x4c17, data: 0x4c18 };
const DAY = 86_400n;

const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return [...b]; };
const limitsData = (perPayment, perDay, sellers) => [...u64(perPayment), ...u64(perDay), sellers.length, ...sellers.flatMap((s) => [...enc.encode(s)])];
const ro = (a) => ({ address: a, role: AccountRole.READONLY });
const w = (a) => ({ address: a, role: AccountRole.WRITABLE });
const s = (signer) => ({ address: signer.address, role: AccountRole.READONLY_SIGNER, signer });
const ws = (signer) => ({ address: signer.address, role: AccountRole.WRITABLE_SIGNER, signer });

async function world() {
  const svm = new LiteSVM();
  svm.addProgramFromFile(PROGRAM, SO);
  const payer = await generateKeyPairSigner();
  const owner = await generateKeyPairSigner();
  const agent = await generateKeyPairSigner();
  const stranger = await generateKeyPairSigner();
  for (const k of [payer, owner, agent, stranger]) svm.airdrop(k.address, lamports(1_000_000_000n));
  const asset = (await generateKeyPairSigner()).address;
  const mint = (await generateKeyPairSigner()).address;
  const sellers = [(await generateKeyPairSigner()).address, (await generateKeyPairSigner()).address];
  const notListed = (await generateKeyPairSigner()).address;
  const [assetSigner, record, source] = await Promise.all([1, 2, 3].map(async () => (await generateKeyPairSigner()).address));
  // A Core asset account as Core writes it: Key::AssetV1 (1), then the owner.
  const assetData = new Uint8Array(200); assetData[0] = 1; assetData.set(enc.encode(owner.address), 1);
  svm.setAccount({ address: asset, programAddress: CORE, lamports: lamports(10_000_000n), data: assetData, executable: false, space: 200n });
  // A token mint (82 bytes, decimals at 44 = 6).
  const mintData = new Uint8Array(82); mintData[44] = 6; mintData[45] = 1;
  svm.setAccount({ address: mint, programAddress: TOKEN, lamports: lamports(10_000_000n), data: mintData, executable: false, space: 82n });
  const [policy] = await getProgramDerivedAddress({ programAddress: PROGRAM, seeds: ['policy', enc.encode(asset)] });
  const [executive] = await getProgramDerivedAddress({ programAddress: PROGRAM, seeds: ['executive'] });
  const send = async (accounts, data, feePayer = payer) => {
    const ix = { programAddress: PROGRAM, accounts, data: Uint8Array.from(data) };
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1_000_000n }, m),
      (m) => appendTransactionMessageInstructions([ix], m),
    );
    const tx = await signTransactionMessageWithSigners(msg);
    const r = svm.sendTransaction(tx);
    svm.expireBlockhash(); // a fresh blockhash for the next transaction, so identical ones are not duplicates
    const failed = typeof r.err === 'function';
    const code = failed ? r.err()?.err?.()?.code : undefined;
    const logs = (failed ? r.meta() : r).logs();
    return { ok: !failed, code, logs, text: failed ? r.toString() : '' };
  };
  const init = (signer = owner, perPayment = 20_000, perDay = 60_000, list = sellers, agentKey = agent.address) =>
    send([w(policy), ws(signer), ro(asset), ro(agentKey), ro(mint), ro(SYSTEM)], [1, ...limitsData(perPayment, perDay, list)]);
  const pay = (amount, destination, signer = agent, opts = {}) => send([
    w(policy), s(signer), ro(opts.executive || executive), ro(opts.core || CORE), w(asset), ro(assetSigner),
    ws(payer), ro(SYSTEM), ro(opts.token || TOKEN), ro(record), w(source), ro(opts.mint || mint), w(destination),
  ], opts.proof ? [4, ...u64(amount), opts.proof.length, ...opts.proof.flatMap((x) => [...x])] : [4, ...u64(amount)]);
  const policyAccount = () => svm.getAccount(policy);
  return { svm, payer, owner, agent, stranger, asset, mint, sellers, notListed, policy, executive, record, source, send, init, pay, policyAccount };
}

test('init_policy: only the asset owner; writes the policy; a second init is refused', async () => {
  const t = await world();
  assert.equal((await t.init(t.stranger)).code, E.owner, 'a stranger cannot write the policy');
  const r = await t.init();
  assert.ok(r.ok, r.text);
  const acc = t.policyAccount();
  assert.equal(acc.exists, true);
  assert.equal(acc.programAddress, PROGRAM);
  assert.equal(acc.data.length, POLICY_LEN);
  assert.equal(acc.data[0], 1);
  assert.equal((await t.init()).code, E.account, 'exists: use update_policy');
});

test('init_policy works when someone pre-funded the policy address (the old DoS)', async () => {
  const t = await world();
  t.svm.airdrop(t.policy, lamports(1_000n)); // a plain system account now sits at the PDA
  const r = await t.init();
  assert.ok(r.ok, r.text);
  const acc = t.policyAccount();
  assert.equal(acc.programAddress, PROGRAM);
  assert.equal(acc.data.length, POLICY_LEN);
  assert.ok(acc.lamports >= t.svm.minimumBalanceForRentExemption(BigInt(POLICY_LEN)), 'topped up to rent');
});

test('bad limits are refused (no sellers, day below payment, zero)', async () => {
  const t = await world();
  assert.equal((await t.init(t.owner, 20_000, 60_000, [])).code, E.data);
  assert.equal((await t.init(t.owner, 20_000, 10_000)).code, E.data);
  assert.equal((await t.init(t.owner, 0, 10_000)).code, E.data);
});

test('pay: every refusal comes before anything is signed', async () => {
  const t = await world();
  assert.ok((await t.init()).ok);
  assert.equal((await t.pay(30_000, t.sellers[0])).code, E.payment, 'over the per-payment limit');
  assert.equal((await t.pay(0, t.sellers[0])).code, E.payment, 'zero');
  assert.equal((await t.pay(10_000, t.notListed)).code, E.seller, 'seller not on the list');
  assert.equal((await t.pay(10_000, t.sellers[0], t.stranger)).code, E.agent, "a stranger's key");
  const otherMint = (await generateKeyPairSigner()).address;
  const md = new Uint8Array(82); md[44] = 6;
  t.svm.setAccount({ address: otherMint, programAddress: TOKEN, lamports: lamports(10_000_000n), data: md, executable: false, space: 82n });
  assert.equal((await t.pay(10_000, t.sellers[0], t.agent, { mint: otherMint })).code, E.mint, 'another token');
  const fakeExec = (await generateKeyPairSigner()).address;
  assert.equal((await t.pay(10_000, t.sellers[0], t.agent, { executive: fakeExec })).code, E.account, 'not the executive PDA');
  const fakeCore = (await generateKeyPairSigner()).address;
  assert.equal((await t.pay(10_000, t.sellers[0], t.agent, { core: fakeCore })).code, E.account, 'not the Core program');
});

test('pay: a payment inside the policy passes every check and reaches the Core CPI', async () => {
  const t = await world();
  assert.ok((await t.init()).ok);
  const r = await t.pay(20_000, t.sellers[0]);
  // Core is not loaded here, so the CPI itself fails; the program's own checks all passed.
  assert.equal(r.ok, false);
  assert.equal(r.code, undefined, `no fizzl-limits error expected, got ${r.code}: ${r.text}`);
  assert.ok(!r.logs.some((l) => l.includes('fizzl-limits:')), r.logs.join('\n'));
});

test('day limit counts per UTC day and resets the next day', async () => {
  const t = await world();
  assert.ok((await t.init(t.owner, 20_000, 60_000)).ok);
  // Write "spent 0.05 today" straight into the policy (a successful pay needs Core).
  const clock = t.svm.getClock();
  const today = clock.unixTimestamp / DAY;
  const acc = t.policyAccount();
  const d = new Uint8Array(acc.data);
  new DataView(d.buffer).setBigInt64(146, today, true);
  new DataView(d.buffer).setBigUint64(154, 50_000n, true);
  t.svm.setAccount({ ...acc, address: t.policy, data: d });
  assert.equal((await t.pay(20_000, t.sellers[0])).code, E.day, '0.05 + 0.02 > 0.06');
  const ok = await t.pay(10_000, t.sellers[0]);
  assert.equal(ok.code, undefined, '0.05 + 0.01 = 0.06 is allowed');
  clock.unixTimestamp += DAY;
  t.svm.setClock(clock);
  assert.equal((await t.pay(20_000, t.sellers[0])).code, undefined, 'a new day starts from zero');
});

test('update_policy: only the owner; close_policy: only the owner, then every pay is refused', async () => {
  const t = await world();
  assert.ok((await t.init()).ok);
  const update = (signer, perPayment) => t.send([w(t.policy), s(signer), ro(t.agent.address)], [2, ...limitsData(perPayment, 100_000, t.sellers)]);
  assert.equal((await update(t.stranger, 50_000)).code, E.owner);
  assert.ok((await update(t.owner, 50_000)).ok);
  assert.equal((await t.pay(30_000, t.sellers[0])).code, undefined, '0.03 is inside the new limit');
  assert.equal((await t.send([w(t.policy), ws(t.stranger)], [3])).code, E.owner, 'a stranger cannot close it');
  const before = t.svm.getBalance(t.owner.address);
  assert.ok((await t.send([w(t.policy), ws(t.owner)], [3])).ok);
  assert.ok(t.svm.getBalance(t.owner.address) > before, 'rent back to the owner');
  assert.equal((await t.pay(10_000, t.sellers[0])).code, E.account, 'no policy any more');
});

test('register refuses a wrong agent-tools program', async () => {
  const t = await world();
  const fake = (await generateKeyPairSigner()).address;
  const profile = (await generateKeyPairSigner()).address;
  assert.equal((await t.send([ro(t.executive), w(profile), ws(t.payer), ro(fake), ro(SYSTEM)], [0])).code, E.account);
});

// Policy v2: a Merkle root of seller token accounts (any number) instead of a list of four.
import { createHash } from 'node:crypto';
const sha = (...parts) => createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();
const leaf = (a) => sha([0], enc.encode(a));
const node = (a, b) => (Buffer.compare(a, b) <= 0 ? sha([1], a, b) : sha([1], b, a));
const up = (l) => Array.from({ length: Math.ceil(l.length / 2) }, (_, i) => (l[2 * i + 1] ? node(l[2 * i], l[2 * i + 1]) : l[2 * i]));
const rootOf = (keys) => { let l = keys.map(leaf); while (l.length > 1) l = up(l); return l[0]; };
const proofOf = (keys, index) => { let l = keys.map(leaf); let i = index; const p = []; while (l.length > 1) { if ((i ^ 1) < l.length) p.push(l[i ^ 1]); l = up(l); i >>= 1; } return p; };
const v2Data = (perPayment, perDay, root, total) => { const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, total, true); return [...u64(perPayment), ...u64(perDay), ...root, ...t]; };

async function worldV2(count = 300) {
  const t = await world();
  const many = await Promise.all(Array.from({ length: count }, async () => (await generateKeyPairSigner()).address));
  many[3] = t.sellers[0];
  many[250] = t.sellers[1];
  const initV2 = (signer = t.owner, perPayment = 20_000, perDay = 60_000, root = rootOf(many), total = many.length) =>
    t.send([w(t.policy), ws(signer), ro(t.asset), ro(t.agent.address), ro(t.mint), ro(SYSTEM)], [5, ...v2Data(perPayment, perDay, root, total)]);
  return { ...t, many, initV2 };
}

test('v2: the owner writes a 198-byte version-2 policy; a v1 update can\'t touch it', async () => {
  const t = await worldV2();
  assert.equal((await t.initV2(t.stranger)).code, E.owner);
  assert.equal((await t.initV2(t.owner, 20_000, 60_000, new Uint8Array(32), 300)).code, E.data, 'empty root');
  assert.equal((await t.initV2(t.owner, 20_000, 60_000, rootOf(t.many), 0)).code, E.data, 'no sellers');
  const r = await t.initV2();
  assert.ok(r.ok, r.text);
  const acct = t.policyAccount();
  assert.equal(acct.data.length, 198);
  assert.equal(acct.data[0], 2);
  assert.deepEqual([...acct.data.slice(162, 194)], [...rootOf(t.many)]);
  assert.equal(new DataView(acct.data.buffer, acct.data.byteOffset).getUint32(194, true), 300);
  const v1Update = await t.send([w(t.policy), s(t.owner), ro(t.agent.address)], [2, ...limitsData(20_000, 60_000, t.sellers)]);
  assert.equal(v1Update.code, E.account, 'update_policy (v1) refuses a v2 account');
  const v2Update = await t.send([w(t.policy), s(t.owner), ro(t.agent.address)], [6, ...v2Data(10_000, 50_000, rootOf(t.many), 300)]);
  assert.ok(v2Update.ok, v2Update.text);
  const closed = await t.send([w(t.policy), ws(t.owner)], [3]);
  assert.ok(closed.ok, 'close works for v2 too');
  assert.equal(t.policyAccount()?.data?.length ?? 0, 0);
});

test('v2 pay: a listed seller with its proof reaches the Core CPI; a borrowed or missing proof, or over the limit, is refused first', async () => {
  const t = await worldV2();
  assert.ok((await t.initV2()).ok);
  const payProof = (amount, destination, proof, signer = t.agent) => t.pay(amount, destination, signer, { proof });
  const good = await payProof(10_000, t.sellers[1], proofOf(t.many, 250));
  assert.ok(!good.ok, 'no Core program in LiteSVM');
  // Core is not loaded here, so the CPI itself fails (ExecuteV1 is in the inner instructions); every check passed.
  assert.equal(good.code, undefined, `no fizzl-limits error expected, got ${good.code}: ${good.text}`);
  assert.ok(!good.logs.some((l) => l.includes('fizzl-limits:')), good.logs.join('\n'));
  assert.equal((await payProof(10_000, t.notListed, proofOf(t.many, 250))).code, E.seller, 'another seller\'s proof');
  assert.equal((await payProof(10_000, t.sellers[0], proofOf(t.many, 250))).code, E.seller, 'a proof for the wrong position');
  assert.equal((await payProof(30_000, t.sellers[0], proofOf(t.many, 3))).code, E.payment);
  assert.equal((await t.pay(10_000, t.sellers[0])).code, E.data, 'v1-style pay data (no proof) on a v2 policy');
  assert.equal((await payProof(10_000, t.sellers[0], Array(17).fill(new Uint8Array(32)))).code, E.data, 'a proof longer than 16');
});

// Policy v3: a live seller list. The policy names a list account; its updater publishes a new Merkle root and `pay`
// reads the root of that moment.
const L = { stale: 0x4c1a, paused: 0x4c1b, listKey: 0x4c1c };
const LIST_LEN = 119;
const u32 = (n) => { const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, n, true); return [...t]; };

async function worldV3(count = 40) {
  const t = await world();
  const [admin, updater] = await Promise.all([1, 2].map(() => generateKeyPairSigner()));
  t.svm.airdrop(admin.address, lamports(1_000_000_000n));
  const all = await Promise.all(Array.from({ length: count }, async () => (await generateKeyPairSigner()).address));
  all[3] = t.sellers[0];
  all[30] = t.sellers[1];
  const listPda = async (who, id = 0) => (await getProgramDerivedAddress({ programAddress: PROGRAM, seeds: ['list', enc.encode(who), new Uint8Array([id])] }))[0];
  const list = await listPda(admin.address);
  const rootData = (keys) => (keys.length ? [...rootOf(keys), ...u32(keys.length)] : [...new Uint8Array(32), ...u32(0)]);
  const initList = (signer = admin, keys = all, at = list, id = 0, upd = updater.address) => t.send([w(at), ws(signer), ro(upd), ro(SYSTEM)], [7, id, ...rootData(keys)]);
  const publish = (sequence, keys, signer = updater, at = list) => t.send([w(at), s(signer)], [8, ...u64(sequence), ...rootData(keys)]);
  const v3Data = (perPayment, perDay, maxAge) => [...u64(perPayment), ...u64(perDay), ...u64(maxAge)];
  const initV3 = (signer = t.owner, { perPayment = 20_000, perDay = 60_000, maxAge = 86_400, follow = list } = {}) =>
    t.send([w(t.policy), ws(signer), ro(t.asset), ro(t.agent.address), ro(t.mint), ro(SYSTEM), ro(follow)], [10, ...v3Data(perPayment, perDay, maxAge)]);
  const updateV3 = (signer = t.owner, { perPayment = 20_000, perDay = 60_000, maxAge = 86_400, follow = list } = {}) =>
    t.send([w(t.policy), s(signer), ro(t.agent.address), ro(follow)], [11, ...v3Data(perPayment, perDay, maxAge)]);
  const pay = (amount, destination, proof, { signer = t.agent, follow = list } = {}) => t.send([
    w(t.policy), s(signer), ro(t.executive), ro(CORE), w(t.asset), ro(t.record), ws(t.payer), ro(SYSTEM), ro(TOKEN), ro(t.record),
    w(t.source), ro(t.mint), w(destination), ...(follow ? [ro(follow)] : []),
  ], [4, ...u64(amount), proof.length, ...proof.flatMap((x) => [...x])]);
  const later = (seconds) => { const c = t.svm.getClock(); c.unixTimestamp += BigInt(seconds); t.svm.setClock(c); };
  return { ...t, admin, updater, all, listPda, list, initList, publish, initV3, updateV3, pay, later };
}
// Core isn't loaded in LiteSVM: a payment that passes every check of ours fails in the Core CPI, without our error.
const reachesCore = (r, why) => { assert.ok(!r.ok); assert.equal(r.code, undefined, `${why}: ${r.text}`); assert.ok(!r.logs.some((l) => l.includes('fizzl-limits:')), r.logs.join('\n')); };

async function worldV3Ready() {
  const t = await worldV3();
  let r = await t.initList(); assert.ok(r.ok, r.text);
  r = await t.initV3(); assert.ok(r.ok, r.text);
  return t;
}

test('live list: only the PDA of the signer, only once, also on a pre-funded address; the updater publishes in order', async () => {
  const t = await worldV3();
  assert.equal((await t.initList(t.stranger)).code, E.account, "a stranger can't create the admin's list");
  assert.equal((await t.initList(t.admin, t.all, t.list, 1)).code, E.account, 'another id is another address');
  t.svm.airdrop(t.list, lamports(1_000n));
  const r = await t.initList();
  assert.ok(r.ok, r.text);
  const acct = t.svm.getAccount(t.list);
  assert.equal(acct.data.length, LIST_LEN);
  assert.equal(acct.data[0], 'L'.charCodeAt(0));
  assert.deepEqual([...acct.data.slice(67, 99)], [...rootOf(t.all)]);
  assert.equal((await t.initList()).code, E.account, 'exists');
  assert.equal((await t.publish(2, t.all, t.stranger)).code, L.listKey);
  assert.equal((await t.publish(2, t.all, t.admin)).code, L.listKey, 'the admin publishes only as updater');
  assert.equal((await t.publish(1, t.all)).code, E.data, 'an old sequence number');
  assert.equal((await t.publish(3, t.all)).code, E.data, 'a skipped sequence number');
  assert.ok((await t.publish(2, t.all.slice(0, 5))).ok);
  assert.equal((await t.publish(2, t.all)).code, E.data, 'the same number twice');
  // The updater's key leaked: the admin names another one, and only the admin can.
  const setUpdater = (signer, next) => t.send([w(t.list), s(signer), ro(next)], [9]);
  assert.equal((await setUpdater(t.updater, t.stranger.address)).code, L.listKey);
  assert.ok((await setUpdater(t.admin, t.stranger.address)).ok);
  const paused = t.svm.getAccount(t.list).data;
  assert.ok([...paused.slice(67, 103)].every((x) => x === 0), 'root and total are gone: the last root may be the thief\'s');
  assert.equal(new DataView(paused.buffer, paused.byteOffset).getBigUint64(103, true), 2n, 'the sequence goes on');
  assert.equal((await t.publish(3, t.all)).code, L.listKey, 'the old updater is out');
  assert.ok((await t.publish(3, t.all, t.stranger)).ok);
});

test('v3 policy: only the owner, only with a real list, and a sane maximum age; other versions leave it alone', async () => {
  const t = await worldV3();
  assert.equal((await t.initV3()).code, E.account, 'the list does not exist yet');
  assert.ok((await t.initList()).ok);
  assert.equal((await t.initV3(t.stranger)).code, E.owner);
  assert.equal((await t.initV3(t.owner, { maxAge: 3_599 })).code, E.data);
  assert.equal((await t.initV3(t.owner, { maxAge: 30 * 86_400 + 1 })).code, E.data);
  assert.equal((await t.initV3(t.owner, { follow: t.asset })).code, E.account, 'not a list');
  // A look-alike list that another program owns.
  const real = t.svm.getAccount(t.list);
  const fake = (await generateKeyPairSigner()).address;
  t.svm.setAccount({ ...real, address: fake, programAddress: TOKEN });
  assert.equal((await t.initV3(t.owner, { follow: fake })).code, E.account);
  const r = await t.initV3();
  assert.ok(r.ok, r.text);
  assert.equal(t.policyAccount().data.length, 202);
  assert.equal(t.policyAccount().data[0], 3);
  assert.equal((await t.send([w(t.policy), s(t.owner), ro(t.agent.address)], [2, ...limitsData(20_000, 60_000, t.sellers)])).code, E.account);
  assert.equal((await t.send([w(t.policy), s(t.owner), ro(t.agent.address)], [6, ...v2Data(20_000, 60_000, rootOf(t.all), 40)])).code, E.account);
  assert.equal((await t.updateV3(t.stranger)).code, E.owner);
  assert.equal((await t.updateV3(t.owner, { follow: t.policy })).code, E.account, 'a policy is no list');
  assert.ok((await t.updateV3(t.owner, { perPayment: 10_000 })).ok);
  assert.equal((await t.send([w(t.list), ws(t.admin)], [3])).code, E.account, 'close_policy does not touch a list');
  assert.ok((await t.send([w(t.policy), ws(t.owner)], [3])).ok, 'close works for v3 too');
});

test('v3 pay: a dropped seller is refused at once, also with a stolen agent key; after a repair it is paid again', async () => {
  const t = await worldV3Ready();
  const [bad, good] = t.sellers;
  reachesCore(await t.pay(10_000, bad, proofOf(t.all, 3)), 'on the list');
  // The seller goes bad and drops off the next list. The owner signs nothing.
  const without = t.all.filter((a) => a !== bad);
  assert.ok((await t.publish(2, without)).ok);
  assert.equal((await t.pay(10_000, bad, proofOf(t.all, 3))).code, E.seller, 'its old proof');
  assert.equal((await t.pay(10_000, bad, proofOf(without, 5))).code, E.seller, "another seller's proof");
  assert.equal((await t.pay(10_000, bad, [])).code, E.seller, 'no proof');
  reachesCore(await t.pay(10_000, good, proofOf(without, without.indexOf(good))), 'the others keep working');
  // Repaired and tested again: back on the list, paid again.
  assert.ok((await t.publish(3, t.all)).ok);
  reachesCore(await t.pay(10_000, bad, proofOf(t.all, 3)), 'back after the repair');
});

test('v3 pay: too old, paused, the wrong list or no list is refused; the owner\'s limits and key still hold', async () => {
  const t = await worldV3Ready();
  const seller = t.sellers[0];
  const proof = proofOf(t.all, 3);
  assert.equal((await t.pay(30_000, seller, proof)).code, E.payment);
  assert.equal((await t.pay(10_000, seller, proof, { signer: t.stranger })).code, E.agent);
  assert.equal((await t.pay(10_000, t.notListed, proof)).code, E.seller);
  const noList = await t.pay(10_000, seller, proof, { follow: null });
  assert.ok(!noList.ok && /insufficient account keys|NotEnoughAccountKeys/i.test(noList.text + noList.logs.join()), noList.text);
  // A list of the thief's own, with the thief's account on it: a real list, but not the one the owner follows.
  const own = await t.listPda(t.stranger.address);
  const made = await t.initList(t.stranger, [t.notListed], own, 0, t.stranger.address);
  assert.ok(made.ok, made.text);
  assert.equal((await t.pay(10_000, t.notListed, [], { follow: own })).code, E.account);
  assert.equal((await t.pay(10_000, t.notListed, [], { follow: t.policy })).code, E.account);
  t.later(86_400);
  reachesCore(await t.pay(10_000, seller, proof), 'a day old is still allowed');
  t.later(1);
  assert.equal((await t.pay(10_000, seller, proof)).code, L.stale);
  assert.ok((await t.publish(2, t.all)).ok);
  reachesCore(await t.pay(10_000, seller, proof), 'fresh again');
  assert.ok((await t.publish(3, [])).ok, 'the updater pauses the list');
  assert.equal((await t.pay(10_000, seller, proof)).code, L.paused);
});

// Policy v4: trust steps. The list also carries each seller's number of good days, and sellers with few of them share a
// small limit a day.
const TRUST = 0x4c1d;
const trustLeaf = (a, days) => sha([2], enc.encode(a), [days]);
const place = ({ a, days }) => node(leaf(a), trustLeaf(a, days));
const trustTree = (all) => { const levels = [all.map(place)]; while (levels.at(-1).length > 1) levels.push(up(levels.at(-1))); return levels; };
const trustProof = (levels, index) => { let i = index; const p = []; for (const l of levels.slice(0, -1)) { if ((i ^ 1) < l.length) p.push(l[i ^ 1]); i >>= 1; } return p; };

// 0.02 a payment, 0.10 a day; under 14 good days 0.01 a day, under 28 good days 0.03 a day.
async function worldV4() {
  const t = await worldV3(1);
  const all = await Promise.all([8, 9, 20, 30, 14, 28, 13].map(async (days) => ({ a: (await generateKeyPairSigner()).address, days })));
  const levels = trustTree(all);
  const rootData = (l) => [...l.at(-1)[0], ...u32(l[0].length)];
  const made = await t.send([w(t.list), ws(t.admin), ro(t.updater.address), ro(SYSTEM)], [7, 0, ...rootData(levels)]);
  assert.ok(made.ok, made.text);
  const data = ({ days = [14, 28], max = [10_000, 30_000], perDay = 100_000 } = {}) => [...u64(20_000), ...u64(perDay), ...u64(86_400), ...days, ...max.flatMap(u64)];
  const init = (o, signer = t.owner) => t.send([w(t.policy), ws(signer), ro(t.asset), ro(t.agent.address), ro(t.mint), ro(SYSTEM), ro(t.list)], [12, ...data(o)]);
  const update = (o, signer = t.owner) => t.send([w(t.policy), s(signer), ro(t.agent.address), ro(t.list)], [13, ...data(o)]);
  const raw = (destination, bytes, signer = t.agent) => t.send([
    w(t.policy), s(signer), ro(t.executive), ro(CORE), w(t.asset), ro(t.record), ws(t.payer), ro(SYSTEM), ro(TOKEN), ro(t.record),
    w(t.source), ro(t.mint), w(destination), ro(t.list),
  ], [4, ...bytes]);
  const pay = (amount, i, { days = all[i].days, proof = trustProof(levels, i), signer } = {}) => raw(all[i].a, [...u64(amount), days, proof.length, ...proof.flatMap((x) => [...x])], signer);
  // What was spent today, written straight into the policy: a payment that goes through needs Core.
  const spent = (total, under) => {
    const acc = t.policyAccount(), d = new Uint8Array(acc.data), v = new DataView(d.buffer);
    v.setBigInt64(146, t.svm.getClock().unixTimestamp / DAY, true); v.setBigUint64(154, BigInt(total), true);
    under.forEach((n, i) => v.setBigUint64(220 + i * 8, BigInt(n), true));
    t.svm.setAccount({ ...acc, address: t.policy, data: d });
  };
  return { ...t, all, levels, initV4: init, updateV4: update, raw, pay, spent };
}

test('v4 policy: only the owner, steps that go up, 236 bytes; the other versions leave it alone', async () => {
  const t = await worldV4();
  assert.equal((await t.initV4({}, t.stranger)).code, E.owner);
  for (const bad of [{ days: [28, 14] }, { days: [0, 14] }, { max: [30_000, 10_000] }, { max: [10_000, 100_001] }]) assert.equal((await t.initV4(bad)).code, E.data, JSON.stringify(bad));
  const r = await t.initV4();
  assert.ok(r.ok, r.text);
  const { data } = t.policyAccount(), v = new DataView(data.buffer, data.byteOffset);
  assert.deepEqual([data.length, data[0], data[202], data[203], v.getBigUint64(204, true), v.getBigUint64(212, true)], [236, 4, 14, 28, 10_000n, 30_000n]);
  assert.ok([...data.slice(220)].every((x) => x === 0));
  t.spent(30_000, [10_000, 30_000]);
  assert.equal((await t.updateV3()).code, E.account);
  assert.equal((await t.updateV4({}, t.stranger)).code, E.owner);
  assert.ok((await t.updateV4({ max: [20_000, 40_000] })).ok);
  const after = new DataView(t.policyAccount().data.buffer, t.policyAccount().data.byteOffset);
  assert.deepEqual([after.getBigUint64(204, true), after.getBigUint64(220, true), after.getBigUint64(228, true)], [20_000n, 10_000n, 30_000n], 'new limits, the same spending');
  assert.ok((await t.send([w(t.policy), ws(t.owner)], [3])).ok, 'close works for v4 too');
});

test('v4 pay: new sellers share a small limit, known ones a larger one, proven ones the whole day', async () => {
  const t = await worldV4();
  assert.ok((await t.initV4()).ok);
  const [fresh, fresh2, known, proven, d14, d28, d13] = t.all.keys();
  reachesCore(await t.pay(10_000, fresh), 'up to the first step');
  for (const i of [fresh, fresh2, d13]) assert.equal((await t.pay(10_001, i)).code, TRUST);
  for (const i of [known, d14]) reachesCore(await t.pay(20_000, i), 'under the second step');
  for (const i of [proven, d28]) reachesCore(await t.pay(20_000, i), 'above both');
  assert.equal((await t.pay(20_001, proven)).code, E.payment);
  t.spent(10_000, [10_000, 10_000]); // one new seller had its 0.01
  assert.equal((await t.pay(1, fresh2)).code, TRUST, 'another new shop of the same thief gets nothing more');
  reachesCore(await t.pay(20_000, known), 'a known one still has 0.02');
  t.spent(30_000, [0, 30_000]);
  for (const i of [fresh, known]) assert.equal((await t.pay(1, i)).code, TRUST);
  reachesCore(await t.pay(20_000, proven), 'a proven one is not held up by the others');
  t.spent(90_000, [0, 0]);
  assert.equal((await t.pay(20_000, proven)).code, E.day);
  t.later(86_400);
  assert.ok((await t.send([w(t.list), s(t.updater)], [8, ...u64(2), ...t.levels.at(-1)[0], ...u32(7)])).ok);
  reachesCore(await t.pay(10_000, fresh), 'a new day');
});

test('v4 pay: the agent can not make a seller older than the list says, and v3 still works on the same list', async () => {
  const t = await worldV4();
  assert.ok((await t.initV4()).ok);
  for (const days of [0, 7, 9, 28, 30, 255]) assert.equal((await t.pay(10_000, 0, { days })).code, E.seller, `${days} days`);
  assert.equal((await t.pay(10_000, 0, { proof: trustProof(t.levels, 3), days: 30 })).code, E.seller, 'the proof of a proven seller');
  assert.equal((await t.pay(10_000, 0, { signer: t.stranger })).code, E.agent);
  const proof = trustProof(t.levels, 0), bytes = proof.flatMap((x) => [...x]);
  assert.equal((await t.raw(t.all[0].a, [...u64(10_000), proof.length, ...bytes])).code, E.data, 'v3 pay data, without the days');
  assert.equal((await t.raw(t.all[0].a, u64(10_000))).code, E.data);
  assert.ok((await t.send([w(t.policy), ws(t.owner)], [3])).ok);
  assert.ok((await t.initV3()).ok);
  const v3 = [trustLeaf(t.all[0].a, 8), ...proof];
  reachesCore(await t.raw(t.all[0].a, [...u64(20_000), v3.length, ...v3.flatMap((x) => [...x])]), 'v3: the trust leaf first');
  assert.equal((await t.raw(t.all[0].a, [...u64(20_000), proof.length, ...bytes])).code, E.seller);
});
