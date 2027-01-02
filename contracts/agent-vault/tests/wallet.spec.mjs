// wallet.mjs, which the page and the agents use, against the contracts in memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex, createAddressFromString } from "@ethereumjs/util";
import { decodeFunctionData, keccak256, toHex, zeroAddress } from "viem";
import * as W from "../wallet.mjs";
import * as V from "../vault.mjs";
import { AgentVault, AgentVaultFactory, HOME, MockToken, SHOP, SHOP2, SellerList, agent, other, usd, world } from "./world.mjs";

// JSON-RPC onto the EVM in memory, with errors as X Layer gives them.
async function setup(o) {
  const w = await world(o);
  const run = (tx, extra) => w.raw(tx.to, tx.data, extra);
  // One at a time: the EVM in memory has one state.
  let turn = Promise.resolve();
  w.ask = (...q) => (turn = turn.catch(() => {}).then(() => answer(...q)));
  const answer = async (method, [a]) => {
    if (method === "eth_getBlockByNumber") return { number: "0x1", timestamp: toHex(w.now) };
    if (method === "eth_getCode") return bytesToHex(await w.evm.stateManager.getCode(createAddressFromString(a)));
    if (method === "eth_getBalance") return toHex((await w.evm.stateManager.getAccount(createAddressFromString(a)))?.balance ?? 0n);
    assert.equal(method, "eth_call");
    await w.evm.stateManager.checkpoint();
    const r = await run(a);
    await w.evm.stateManager.revert();
    const data = bytesToHex(r.execResult.returnValue);
    if (r.execResult.exceptionError) throw Object.assign(new Error("execution reverted"), { code: 3, data });
    return data;
  };
  w.send = async (tx) => !(await run(tx)).execResult.exceptionError; // whoever sends it
  w.code = (await w.call(AgentVaultFactory, w.factory, "code")).result;
  w.listed = w.sellers.sellers.map((s) => ({ pay_to: s, proof: w.sellers.proof(s) }));
  w.read = () => W.readVault(w.ask, w.vault, { code: w.code });
  return w;
}

test("a new vault, from the key file to the first payment, and back to the owner", async () => {
  const w = await setup();
  const made = W.newOwner(), owner = W.openOwner(made.file);
  assert.equal(owner.hash, made.key.hash);
  const rules = W.rulesOf({ agent: agent.address, list: w.list, perPayment: W.units("0.05"), perDay: 3 });
  const tx = W.createCall({ factory: w.factory, code: w.code, owner, rules, salt: keccak256("0x01") });
  assert.equal(await W.readVault(w.ask, tx.vault, { code: w.code }), null);
  assert.equal(await w.send(tx), true);
  w.vault = tx.vault;
  await w.call(MockToken, w.token, "mint", [HOME, usd(1)]);
  await w.call(MockToken, w.token, "mint", [w.vault, usd(2)]);
  let s = await w.read();
  assert.deepEqual([s.vault, s.balance, s.ownerHash, s.ownerNonce, s.rules.perPayment, s.rules.maxListAge, s.okb], [w.vault, usd(2), owner.hash, 0n, usd(0.05), 172800, 0n]);
  assert.deepEqual(await W.today(w.ask, s), { used: 0, next: 0, looked: 3 });
  for (const n of [0, 1]) {
    const { payload, call } = await W.payment(s, agent, { to: SHOP, value: usd(0.01), n, proof: w.sellers.proof(SHOP) });
    assert.equal(payload.authorization.from, w.vault);
    assert.equal(await w.send(call), true);
  }
  assert.deepEqual(await W.today(w.ask, await w.read()), { used: 2, next: 2, looked: 3 });
  assert.equal(await w.send((await W.payment(s, agent, { to: SHOP2, value: usd(0.01), n: 2, proof: w.sellers.proof(SHOP2) })).call), true);
  assert.deepEqual(await W.today(w.ask, await w.read()), { used: 3, next: null, looked: 3 });
  // The owner: other rules, money out, another key.
  assert.throws(() => W.setRulesCall(s, other, rules), /not of this vault's owner/);
  assert.equal(await w.send(W.setRulesCall(s, owner, { ...rules, agent: zeroAddress })), true);
  assert.equal(await w.send(W.setRulesCall(s, owner, rules)), false); // an old number
  s = await w.read();
  assert.deepEqual([s.rules.agent, s.ownerNonce], [zeroAddress, 1n]);
  assert.equal(await w.send(W.withdrawCall(s, owner, { to: HOME, amount: s.balance })), true);
  assert.equal(await w.balance(HOME), usd(1) + usd(1.97));
  assert.equal(await w.send(W.changeOwnerCall(await w.read(), owner, other)), true);
  assert.equal((await w.read()).ownerHash, other.hash);
});

test("every robbery is refused with the chain's own words, and the honest payment goes through", async () => {
  const w = await setup(), s = await w.read();
  const tries = await W.robberies(s, agent, { sellers: w.listed, thief: HOME });
  assert.deepEqual(tries.map((t) => t.id), ["steal_all", "steal_little", "too_much", "tomorrow", "permit", "rules", "withdraw", "honest"]);
  for (const t of tries) {
    const r = await W.simulate(w.ask, t);
    assert.deepEqual(r, t.honest ? { through: true } : { through: false, said: ["rules", "withdraw"].includes(t.id) ? "BadSignature" : "signature" }, t.id);
  }
  // Each try fails for the reason it names: with that one rule out of the way it would work.
  const agentOwner = { ...w.rules, perPayment: usd(10), perDay: 3 };
  assert.equal(await w.send(W.setRulesCall(s, W.openOwner(JSON.stringify({ what: "Fizzl agent vault: the owner's key (ML-DSA-65)", seed: `0x${"01".repeat(32)}`, key_hash: s.ownerHash })), agentOwner)), true);
  assert.deepEqual(await W.simulate(w.ask, tries[2]), { through: true }); // too much is not too much now
  const own = V.listOf([HOME]);
  await w.publish({ sequence: 2, root: own.root, total: 1 });
  const again = await W.robberies(await w.read(), agent, { sellers: [{ pay_to: HOME, proof: own.proof(HOME) }], thief: HOME });
  assert.deepEqual(await W.simulate(w.ask, again[0]), { through: true }); // a thief on the list
  w.now += V.DAY;
  assert.deepEqual(await W.simulate(w.ask, { ...again[3], ...(await W.payment({ ...s, now: w.now }, agent, { to: HOME, value: 1n, n: 0, proof: own.proof(HOME) })).call }), { through: true });
});

test("only a vault of this factory is read as one", async () => {
  const w = await setup();
  assert.equal(await W.readVault(w.ask, w.list, { code: w.code }), null);
  assert.equal(await W.readVault(w.ask, HOME, { code: w.code }), null);
  assert.equal(await W.readVault(w.ask, w.vault, { code: w.list }), null);
});

test("a key file that was changed or is something else says so", () => {
  const { file } = W.newOwner(), f = JSON.parse(file);
  assert.throws(() => W.openOwner("hello"), /not an owner's key file/);
  assert.throws(() => W.openOwner(JSON.stringify({ ...f, what: "x" })), /not an owner's key file/);
  assert.throws(() => W.openOwner(JSON.stringify({ ...f, seed: f.seed.slice(0, -2) })), /not an owner's key file/);
  assert.throws(() => W.openOwner(JSON.stringify({ ...f, seed: `0x${"07".repeat(32)}` })), /damaged/);
  assert.notEqual(W.newOwner().key.hash, W.newOwner().key.hash);
});

test("amounts are read and written without rounding", () => {
  assert.deepEqual(["0.05", "0,05", "1", "12.345678", "0.000001"].map(W.units), [50000n, 50000n, 1000000n, 12345678n, 1n]);
  for (const bad of ["", "-1", "1e3", "0.1234567", "abc", ".5", "1 000"]) assert.throws(() => W.units(bad), /An amount/);
  assert.deepEqual([50000n, 1000000n, 12345678n, 1n, 0n, 1234567890000n].map(W.dollars), ["$0.05", "$1.00", "$12.345678", "$0.000001", "$0.00", "$1,234,567.89"]);
  for (const bad of [{ agent: "0x1" }, { perPayment: -1n }, { perPayment: 1n << 128n }, { perDay: 1.5 }, { perDay: -1 }, { list: null }]) assert.throws(() => W.rulesOf({ agent: agent.address, list: HOME, perPayment: 1n, perDay: 1, ...bad }));
});

test("a node that doesn't answer is no refusal; the next node is asked; a refusal is final", async () => {
  const asked = [];
  const client = (answers) => W.rpc(["https://a", "https://b"], async (url) => { asked.push(url); const a = answers[url]; if (a instanceof Error) throw a; return new Response(JSON.stringify(a)); });
  assert.equal(await client({ "https://a": new Error("down"), "https://b": { result: "0x01" } })("eth_call", []), "0x01");
  assert.equal(await client({ "https://a": { error: { code: -32000, message: "busy" } }, "https://b": { result: "0x02" } })("eth_call", []), "0x02");
  const no = { error: { code: 3, message: "execution reverted: TetherToken: invalid signature", data: `0x08c379a0${toHex(32, { size: 32 }).slice(2)}${toHex(2, { size: 32 }).slice(2)}${"6e6f".padEnd(64, "0")}` } };
  asked.length = 0;
  assert.deepEqual(await W.simulate(client({ "https://a": no, "https://b": { result: "0x" } }), {}), { through: false, said: "no" });
  assert.deepEqual(asked, ["https://a"]);
  assert.deepEqual(await W.simulate(client({ "https://a": { error: { code: 3, message: "execution reverted: used" } } }), {}), { through: false, said: "used" });
  await assert.rejects(W.simulate(client({ "https://a": new Error("down"), "https://b": new Error("down") }), {}), /didn't answer/);
});

test("the page's question to X Layer itself: one signature is valid, one bit further or with another key it isn't, and no answer is no answer", async () => {
  const w = await setup(), r = await W.postQuantumCheck(w.ask);
  assert.deepEqual(r.answers, [{ id: "good", valid: true }, { id: "changed", valid: false }, { id: "other", valid: false }]);
  assert.deepEqual([r.key.publicKey.length, r.signature.length], [2 + 2 * 1952, 2 + 2 * 3309]);
  for (const said of ["0x", null, `0x${"0".repeat(63)}2`]) await assert.rejects(W.postQuantumCheck(async () => said), /no answer/);
});

test("what wallet.mjs refuses before anything is signed", async () => {
  const w = await setup(), s = await w.read(), code = w.code, key = W.newOwner().key, salt = `0x${"00".repeat(32)}`;
  for (const text of ["1,000", "1.000", "12.345", "", "-1", "1e3", "0.0000001"]) assert.throws(() => W.units(text), undefined, text);
  assert.deepEqual([W.units("0.005"), W.units("0,125"), W.units("1000"), W.units("1.5")], [5000n, 125000n, 1000000000n, 1500000n]);
  for (const n of [0n, 1n, 5000n, 125000n, 1234000n, 1000000n, 1234567n, 1234n * 10n ** 6n, 1234100n, 10000n]) assert.equal(W.units(W.typed(n)), n, String(n)); // what a field is filled with is read as the same amount
  assert.throws(() => W.units("1.234"), /Write 1234 or 1\.2340\./);
  const rules = W.rulesOf({ agent: agent.address, list: w.list, perPayment: 1n, perDay: 1 });
  for (const bad of [{ agent: zeroAddress }, { perPayment: 0n }, { perDay: 0 }]) assert.throws(() => W.createCall({ factory: w.factory, code, owner: key, rules: { ...rules, ...bad }, salt }), /never pay/);
  await assert.rejects(W.payment(s, agent, { to: SHOP, value: 1n, n: null, proof: [] }), /used/);
  for (const to of [zeroAddress, s.vault, W.TOKEN.address, w.list]) assert.throws(() => W.withdrawCall({ ...s, ownerHash: key.hash }, key, { to, amount: 1n }), /lost/);
  assert.throws(() => W.withdrawCall({ ...s, ownerHash: key.hash }, key, { to: HOME, amount: 0n }), /more than nothing/);
  for (const [k, v] of [["agent", HOME], ["list", HOME], ["token", HOME], ["maxListAge", 1], ["perDay", 9], ["perPayment", 1n]]) assert.throws(() => W.sameAsShown(s, { ...s, rules: { ...s.rules, [k]: v } }, s.now), /not as it was shown/, k);
  assert.throws(() => W.sameAsShown(s, s, s.now - 301), /5 minutes/); assert.equal(W.sameAsShown(s, s, s.now + 299), s);
});

test("whether the factory made a vault is in its event, in the block the vault came in, however long ago that is", async () => {
  const factory = `0x${"fa".repeat(20)}`, vault = W.getAddress(`0x${"ab".repeat(20)}`), own = { address: vault, topics: [keccak256(toHex("Created(bytes32)")), "0x3"] }, event = (a = vault, at = factory) => ({ address: at, topics: [keccak256(toHex("VaultCreated(address,bytes32,address)")), `0x${a.slice(2).toLowerCase().padStart(64, "0")}`, "0x1", "0x2"] });
  const APPROVAL = keccak256(toHex("Approval(address,address,uint256)")), approval = (from) => ({ address: W.TOKEN.address, topics: [APPROVAL, `0x${from.slice(2).toLowerCase().padStart(64, "0")}`, "0x4"] });
  const node = (came, latest, logs, asked = []) => async (m, [a, at]) => {
    asked.push(m);
    if (m === "eth_getBlockByNumber") return { number: toHex(latest) };
    if (m === "eth_getCode") return came !== null && Number(at) >= came ? "0x36" : "0x";
    assert.equal(m, "eth_getLogs"); assert.equal(a.fromBlock, a.toBlock); return Number(a.fromBlock) === came ? logs.filter((l) => a.topics[0].includes(l.topics[0])) : a.topics[0].includes(APPROVAL) ? [approval(factory)] : []; // every other block has events of others
  };
  for (const latest of [1, 2, 9, 10, 11, 100, 5000]) for (const since of [0, 1, 7]) for (let came = since + 1; came <= latest; came += latest < 200 ? 1 : 97) assert.equal(await W.isFromFactory(node(came, latest, [event()]), { factory, vault, since }), true, `${since} ${came} ${latest}`);
  const asked = []; assert.equal(await W.isFromFactory(node(80_100_123, 80_127_830, [event()], asked), { factory, vault, since: 79_864_869 }), true); assert.ok(asked.length < 60, String(asked.length));
  for (const logs of [[own], [own, event(factory)], [approval(vault)], [approval(factory), approval(vault)]]) assert.equal(await W.isFromFactory(node(50, 100, logs), { factory, vault }), false);
  for (const logs of [[], [event(factory)], [event(vault, vault)], [approval(factory)], [{ ...own, address: factory }]]) assert.equal(await W.isFromFactory(node(50, 100, logs), { factory, vault }), null, "a node that knows nothing of that block says nothing");
  // One wrong answer about one block, of a node that is behind, is never a no for a vault that the factory did make.
  for (const odd of ["0x", null]) for (let i = 0; i < 60; i++) {
    let k = 0; const honest = node(700, 1000, [own, event()]), ask = async (m, p) => (m === "eth_getCode" && k++ === i ? odd : honest(m, p));
    assert.notEqual(await W.isFromFactory(ask, { factory, vault }).catch(() => null), false, `${odd} ${i}`);
  }
  assert.equal(await W.isFromFactory(node(null, 100, []), { factory, vault }), null);
  await assert.rejects(W.isFromFactory(async (m) => { if (m === "eth_getLogs") throw new Error("busy"); return m === "eth_getCode" ? "0x36" : { number: "0x5" }; }, { factory, vault }), /busy/);
});

test("a badge is read from one block", async () => {
  const w = await world(), at = []; let n = 5;
  const ask = async (m, [a, block]) => { if (m === "eth_getBlockByNumber") return { number: toHex(n++) }; at.push(block); return bytesToHex((await w.raw(a.to, a.data)).execResult.returnValue); };
  assert.deepEqual([(await W.readBadge(ask, w.badge, w.vault)).holder, at], [null, ["0x5", "0x5"]]);
});
