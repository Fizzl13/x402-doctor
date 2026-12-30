// The contracts in an EVM in memory. X Layer's precompile is stood in for by the same check in JavaScript (@noble/post-quantum); that the
// real one answers the same is scripts/on-x-layer.mjs. No network, no real key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCustomCommon, Mainnet } from "@ethereumjs/common";
import { createEVM } from "@ethereumjs/evm";
import { createAddressFromString, createAccount, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { decodeErrorResult, decodeEventLog, decodeFunctionResult, encodeAbiParameters, encodeDeployData, keccak256, toHex, sha256, zeroAddress, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { compile } from "../build.mjs";
import * as V from "../vault.mjs";

const built = JSON.parse(readFileSync(new URL("../out/contracts.json", import.meta.url), "utf8"));
const { AgentVault, AgentVaultFactory, SellerList } = built.contracts;
const { MockToken } = compile("tests").contracts;
const PRE = "0x786c617965720000000000000000000000000100";
const ANYONE = privateKeyToAccount(`0x${"a1".repeat(32)}`).address;
const agent = privateKeyToAccount(`0x${"b2".repeat(32)}`), thief = privateKeyToAccount(`0x${"c3".repeat(32)}`);
const owner = V.ownerKey(new Uint8Array(32).fill(1)), other = V.ownerKey(new Uint8Array(32).fill(2)), listKey = V.ownerKey(new Uint8Array(32).fill(3));
const [SHOP, SHOP2, SHOP3, CROOK, HOME] = ["51", "52", "53", "66", "77"].map((b) => privateKeyToAccount(`0x${b.repeat(32)}`).address);
const T0 = 20820 * 86400 + 3600, CHAIN = V.X_LAYER;
const usd = (n) => BigInt(Math.round(n * 1e6));

async function world({ precompile = true, rules = {} } = {}) {
  const evm = await createEVM({
    common: createCustomCommon({ chainId: CHAIN }, Mainnet),
    ...(precompile ? { customPrecompiles: [{ address: createAddressFromString(PRE), function: ({ data }) => {
      const ok = data.length >= 5261 && (() => { try { return ml_dsa65.verify(data.slice(1952, 5261), data.slice(5261), data.slice(0, 1952)); } catch { return false; } })();
      return { executionGasUsed: 9000n + 6n * BigInt(Math.ceil(data.length / 32)), returnValue: hexToBytes(toHex(ok ? 1n : 0n, { size: 32 })) };
    } }] } : {}),
  });
  await evm.stateManager.putAccount(createAddressFromString(ANYONE), createAccount({ balance: 10n ** 18n }));
  const w = { now: T0 };
  const header = () => ({ header: { number: 1n, timestamp: BigInt(w.now), gasLimit: 30_000_000n, baseFeePerGas: 1n, difficulty: 0n, cliqueSigner: () => createAddressFromString(zeroAddress), coinbase: createAddressFromString(zeroAddress), prevRandao: new Uint8Array(32), getBlobGasPrice: () => 1n } });
  const raw = (to, data, extra = {}) => evm.runCall({ caller: createAddressFromString(ANYONE), to: to ? createAddressFromString(to) : undefined, data: hexToBytes(data), gasLimit: 20_000_000n, block: header(), ...extra });
  const deploy = async (c, args = []) => { const r = await raw(null, encodeDeployData({ abi: c.abi, bytecode: c.bytecode, args })); assert.equal(r.execResult.exceptionError, undefined); return r.createdAddress.toString(); };
  // { ok, result } or { error }
  w.call = async (c, at, fn, args = []) => {
    const r = await raw(at, V.call(c.abi, fn, args)), data = bytesToHex(r.execResult.returnValue);
    if (r.execResult.exceptionError) {
      let error = "revert";
      try { const e = decodeErrorResult({ abi: [...c.abi, ...AgentVault.abi, ...SellerList.abi], data }); error = e.errorName === "Error" ? e.args[0] : e.errorName; } catch { /* no reason given */ }
      return { error };
    }
    w.said = (r.execResult.logs ?? []).map(([, topics, d]) => { try { return decodeEventLog({ abi: [...AgentVaultFactory.abi, ...AgentVault.abi, ...SellerList.abi], topics: topics.map((t) => bytesToHex(t)), data: bytesToHex(d) }); } catch { return null; } });
    return { ok: true, gas: r.execResult.executionGasUsed, result: data === "0x" ? undefined : decodeFunctionResult({ abi: c.abi, functionName: fn, data }) };
  };
  w.raw = raw; w.evm = evm;
  w.token = await deploy(MockToken); w.token2 = await deploy(MockToken);
  w.list = await deploy(SellerList, [listKey.hash]);
  w.factory = await deploy(AgentVaultFactory);
  w.sellers = V.listOf([SHOP, SHOP2, SHOP3]);
  w.publish = async ({ sequence = 1, root = w.sellers.root, total = w.sellers.total, scanDay = Math.floor(w.now / 86400), key = listKey, signed = {} } = {}) =>
    w.call(SellerList, w.list, "publish", [BigInt(sequence), root, total, scanDay, key.publicKey, V.signDigest(key, V.listDigest({ chainId: CHAIN, list: w.list, sequence, root, total, scanDay, ...signed }))]);
  w.rules = { agent: agent.address, token: w.token, list: w.list, perPayment: usd(0.05), perDay: 3, maxListAge: 2 * 86400, ...rules };
  w.create = (rules_ = w.rules, salt = zeroHash, key = owner, over = {}) =>
    w.call(AgentVaultFactory, w.factory, "create", [rules_, salt, key.publicKey, key.sign(V.createMessage({ chainId: CHAIN, factory: w.factory, ownerHash: key.hash, rules: rules_, salt, ...over }))]);
  w.balance = async (who, token = w.token) => (await w.call(MockToken, token, "balanceOf", [who])).result;
  // The agent pays, as a facilitator would send it.
  w.pay = async ({ to = SHOP, value = usd(0.01), n = 0, nonce = V.dayNonce(w.now, n), by = agent, proof = w.sellers.proof(to) ?? [], token = w.token, chainId = CHAIN, change = {}, validAfter = w.now - 60, validBefore = w.now + 60 } = {}) => {
    const p = await V.signPayment(by, { chainId, vault: w.vault, token: { address: token, name: "Test dollar", version: "1" }, to, value, nonce, validAfter, validBefore, proof });
    const a = { ...p.authorization, ...change };
    return w.call(MockToken, token, "transferWithAuthorization", [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, p.signature]);
  };
  // Something only the owner may do.
  w.owner = async (fn, args, { key = owner, action, nonce, deadline = w.now + 600, vault = w.vault, chainId = CHAIN } = {}) => {
    const have = (await w.call(AgentVault, w.vault, "ownerNonce")).result;
    return w.call(AgentVault, w.vault, fn, [...args, V.approve(key, { chainId, vault, nonce: nonce ?? have, deadline, action })]);
  };
  w.vault = precompile ? (await w.create()).result : null;
  if (w.vault) { await w.publish(); await w.call(MockToken, w.token, "mint", [w.vault, usd(10)]); }
  return w;
}

test("what is committed in out/ is what src/ gives", () => assert.deepEqual(JSON.parse(JSON.stringify(compile())), built));

test("the agent pays a listed seller inside the rules, up to the day's number, and again the next day", async () => {
  const w = await world();
  for (let n = 0; n < 3; n++) assert.equal((await w.pay({ n })).ok, true, `payment ${n}`);
  assert.equal(await w.balance(SHOP), usd(0.03));
  assert.equal((await w.pay({ n: 0 })).error, "used");
  assert.equal((await w.pay({ n: 3 })).error, "signature"); // the fourth
  w.now += 86400;
  assert.equal((await w.pay({ n: 0 })).ok, true);
  assert.equal((await w.pay({ nonce: V.dayNonce(w.now - 86400, 2) })).error, "used");
  assert.equal(await w.balance(w.vault), usd(9.96));
});

test("a stolen agent key: no other seller, no more a payment, no more a day, no other day's numbers", async () => {
  const w = await world();
  const no = async (o, want = "signature") => assert.equal((await w.pay(o)).error, want, JSON.stringify(o, (_, v) => (typeof v === "bigint" ? String(v) : v)));
  await no({ to: CROOK });
  await no({ to: CROOK, proof: w.sellers.proof(SHOP) });
  await no({ value: usd(0.05) + 1n });
  await no({ nonce: V.dayNonce(w.now + 86400, 0) });
  await no({ nonce: V.dayNonce(w.now - 86400, 0) });
  await no({ nonce: `0x01${V.dayNonce(w.now, 0).slice(4)}` }); // the same number with something above it
  await no({ nonce: keccak256("0x01") });
  await no({ by: thief });
  await no({ chainId: 1 });
  // Another transfer than the one signed.
  await no({ change: { to: CROOK } });
  await no({ change: { value: String(usd(0.02)) } });
  await no({ change: { nonce: V.dayNonce(w.now, 1) } });
  await no({ change: { validBefore: String(w.now + 6000) } });
  assert.equal(await w.balance(w.vault), usd(10));
  assert.equal((await w.pay({ value: usd(0.05) })).ok, true); // exactly the limit
});

test("the vault signs for nothing but a transfer in its own token", async () => {
  const w = await world();
  await w.call(MockToken, w.token2, "mint", [w.vault, usd(5)]);
  assert.equal((await w.pay({ token: w.token2 })).error, "signature");
  const p = await V.signPayment(agent, { chainId: CHAIN, vault: w.vault, token: { address: w.token, name: "Test dollar", version: "1" }, to: SHOP, value: usd(0.01), nonce: V.dayNonce(w.now, 0), validAfter: 0, validBefore: w.now + 60, proof: w.sellers.proof(SHOP) });
  assert.equal((await w.call(AgentVault, w.vault, "isValidSignature", [keccak256("0x1234"), p.signature])).result, "0xffffffff");
  assert.equal((await w.call(AgentVault, w.vault, "isValidSignature", [keccak256("0x1234"), await agent.sign({ hash: keccak256("0x1234") })])).error, "revert"); // an ordinary signature
  // The mirrored signature (n - s) of a good payment is not taken either.
  const s = BigInt(`0x${p.signature.slice(2).match(/.{64}/g)[8]}`), N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n, v = p.signature.slice(2).match(/.{64}/g)[9];
  const flipped = p.signature.replace(toHex(s, { size: 32 }).slice(2) + v, toHex(N - s, { size: 32 }).slice(2) + toHex(55n - BigInt(`0x${v}`), { size: 32 }).slice(2));
  assert.notEqual(flipped, p.signature);
  const a = p.authorization, send = (sig) => w.call(MockToken, w.token, "transferWithAuthorization", [a.from, a.to, BigInt(a.value), 0n, BigInt(a.validBefore), a.nonce, sig]);
  assert.equal((await send(flipped)).error, "signature");
  assert.equal((await send(p.signature)).ok, true);
});

test("the list: an old one, a paused one and a seller taken off stop the payments", async () => {
  const w = await world();
  assert.equal((await w.pay({ to: SHOP2, n: 0 })).ok, true);
  // SHOP2 comes off: the old proof is worth nothing.
  const old = w.sellers.proof(SHOP2);
  w.sellers = V.listOf([SHOP, SHOP3]);
  assert.equal((await w.publish({ sequence: 2 })).ok, true);
  assert.equal((await w.pay({ to: SHOP2, n: 1, proof: old })).error, "signature");
  assert.equal((await w.pay({ to: SHOP, n: 1 })).ok, true);
  // Paused.
  const { root, total } = w.sellers;
  assert.equal((await w.publish({ sequence: 3, root: zeroHash, total: 0 })).ok, true);
  assert.equal((await w.pay({ n: 2 })).error, "signature");
  assert.equal((await w.publish({ sequence: 4, root, total })).ok, true);
  assert.equal((await w.pay({ n: 2 })).ok, true);
  // The list ages: two days after the start of the day of the tests, to the second.
  const day = Math.floor(T0 / 86400) * 86400;
  w.now = day + 2 * 86400;
  assert.equal((await w.pay({ n: 0 })).ok, true);
  w.now += 1;
  assert.equal((await w.pay({ n: 1 })).error, "signature");
});

test("the list changes only with the list's ML-DSA-65 key, in order, and never back in time", async () => {
  const w = await world();
  const day = Math.floor(w.now / 86400);
  const no = async (o, want) => assert.equal((await w.publish(o)).error, want, JSON.stringify(o));
  await no({ sequence: 1 }, "BadSequence");
  await no({ sequence: 3 }, "BadSequence");
  await no({ sequence: 2, scanDay: day - 1 }, "BadDay");
  await no({ sequence: 2, scanDay: day + 1 }, "BadDay");
  await no({ sequence: 2, total: 0 }, "BadList");
  await no({ sequence: 2, root: zeroHash }, "BadList");
  await no({ sequence: 2, key: other }, "BadSignature");
  for (const signed of [{ sequence: 1 }, { total: 4 }, { root: keccak256("0x01") }, { scanDay: day - 1 }, { chainId: 1 }, { list: w.factory }]) await no({ sequence: 2, signed }, "BadSignature");
  const change = async (sequence, by, next, proofBy = next) => {
    const d = V.listKeyDigest({ chainId: CHAIN, list: w.list, sequence, newHash: next.hash });
    return w.call(SellerList, w.list, "changeKey", [BigInt(sequence), by.publicKey, V.signDigest(by, d), next.publicKey, V.signDigest(proofBy, d)]);
  };
  assert.equal((await change(2, other, other)).error, "BadSignature");
  assert.equal((await change(2, listKey, other, listKey)).error, "BadSignature"); // the new key must sign too
  assert.equal((await change(3, listKey, other)).error, "BadSequence");
  const elsewhere = V.listKeyDigest({ chainId: 1, list: w.list, sequence: 2, newHash: other.hash });
  assert.equal((await w.call(SellerList, w.list, "changeKey", [2n, listKey.publicKey, V.signDigest(listKey, elsewhere), other.publicKey, V.signDigest(other, elsewhere)])).error, "BadSignature");
  assert.equal((await change(2, listKey, other)).ok, true);
  assert.deepEqual(w.said, [{ eventName: "KeyChanged", args: { keyHash: other.hash } }]);
  await no({ sequence: 3 }, "BadSignature");
  assert.equal((await w.publish({ sequence: 3, key: other })).ok, true);
  assert.equal((await w.pay()).ok, true);
});

test("only the owner's ML-DSA-65 key changes the rules, once per signature", async () => {
  const w = await world();
  const next = { ...w.rules, perPayment: usd(1), perDay: 1 };
  const action = V.actions.setRules(next), set = (o) => w.owner("setRules", [next], { action, ...o });
  assert.equal((await set({ key: other })).error, "BadSignature");
  assert.equal((await set({ nonce: 1n })).error, "BadSignature");
  assert.equal((await set({ vault: w.list })).error, "BadSignature");
  assert.equal((await set({ chainId: 1 })).error, "BadSignature");
  assert.equal((await set({ action: V.actions.setRules(w.rules) })).error, "BadSignature");
  assert.equal((await set({ deadline: w.now - 1 })).error, "Expired");
  // Another deadline than the one signed.
  const signed = V.approve(owner, { chainId: CHAIN, vault: w.vault, nonce: 0n, deadline: w.now - 1, action });
  assert.equal((await w.call(AgentVault, w.vault, "setRules", [next, { ...signed, deadline: BigInt(w.now + 600) }])).error, "BadSignature");
  assert.equal((await w.call(AgentVault, w.vault, "rules")).result.perPayment, usd(0.05));
  assert.equal((await set({ nonce: 0n, deadline: w.now })).ok, true); // the deadline itself still counts
  assert.equal(w.said[0].eventName, "RulesChanged");
  assert.equal(w.said[0].args.rules.perPayment, usd(1));
  assert.equal((await set({ nonce: 0n })).error, "BadSignature"); // again
  const have = (await w.call(AgentVault, w.vault, "rules")).result;
  assert.deepEqual({ ...have, token: have.token.toLowerCase(), list: have.list.toLowerCase() }, next);
  assert.equal((await w.pay({ value: usd(1) })).ok, true);
  assert.equal((await w.pay({ n: 1 })).error, "signature");
  for (const bad of [{ ...next, token: HOME }, { ...next, list: HOME }]) assert.equal((await w.owner("setRules", [bad], { action: V.actions.setRules(bad) })).error, "BadRules");
  // The agent's key is taken away: nobody can pay, not even with a signature that recovers to nothing.
  const none = { ...next, agent: zeroAddress };
  assert.equal((await w.owner("setRules", [none], { action: V.actions.setRules(none) })).ok, true);
  w.now += 86400;
  assert.equal((await w.pay({ value: usd(1) })).error, "signature");
  const p = await V.signPayment(agent, { chainId: CHAIN, vault: w.vault, token: { address: w.token, name: "Test dollar", version: "1" }, to: SHOP, value: usd(1), nonce: V.dayNonce(w.now, 0), validAfter: w.now - 60, validBefore: w.now + 60, proof: w.sellers.proof(SHOP) });
  const words = p.signature.slice(2).match(/.{64}/g); words[9] = toHex(5n, { size: 32 }).slice(2);
  const a = p.authorization;
  assert.equal((await w.call(MockToken, w.token, "transferWithAuthorization", [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, `0x${words.join("")}`])).error, "signature");
});

test("only the owner takes money out; a token that says no is an error", async () => {
  const w = await world();
  const out = (o = {}, to = HOME, amount = usd(4), token = w.token) => w.owner("withdraw", [token, to, amount], { action: V.actions.withdraw(token, to, amount), ...o });
  assert.equal((await out({ key: other })).error, "BadSignature");
  assert.equal((await out({ action: V.actions.withdraw(w.token, HOME, usd(1)) })).error, "BadSignature");
  assert.equal((await out({ action: V.actions.withdraw(w.token, CROOK, usd(4)) })).error, "BadSignature");
  assert.equal((await out({ action: V.actions.withdraw(w.token2, HOME, usd(4)) })).error, "BadSignature");
  assert.equal((await out({ nonce: 0n })).ok, true);
  assert.deepEqual([w.said[0].eventName, w.said[0].args.token.toLowerCase(), w.said[0].args.to, w.said[0].args.amount], ["Withdrawn", w.token, HOME, usd(4)]);
  assert.equal((await out({ nonce: 0n })).error, "BadSignature");
  assert.deepEqual([await w.balance(HOME), await w.balance(w.vault)], [usd(4), usd(6)]);
  assert.equal((await out({}, HOME, usd(7))).error, "TransferFailed");
  assert.equal((await out({}, HOME, 1n, SHOP)).error, "TransferFailed"); // no contract there
  await w.call(MockToken, w.token, "setRefuse", [true]);
  assert.equal((await out()).error, "TransferFailed");
});

test("OKB that was sent before the vault was made can be taken out, by the owner only", async () => {
  const w = await world();
  const salt = keccak256("0x08"), coins = async (a) => (await w.evm.stateManager.getAccount(createAddressFromString(a)))?.balance ?? 0n;
  const where = V.vaultAddress({ factory: w.factory, code: (await w.call(AgentVaultFactory, w.factory, "code")).result, ownerHash: owner.hash, rules: w.rules, salt });
  await w.raw(where, "0x", { value: 1000n });
  assert.equal((await w.create(w.rules, salt)).ok, true);
  w.vault = where;
  const out = (amount, o = {}, to = HOME) => w.owner("withdraw", [zeroAddress, to, amount], { action: V.actions.withdraw(zeroAddress, to, amount), ...o });
  assert.equal((await out(400n, { key: other })).error, "BadSignature");
  assert.equal((await out(1001n)).error, "TransferFailed");
  assert.equal((await out(1n, {}, w.list)).error, "TransferFailed"); // it takes no coins
  assert.equal((await out(400n)).ok, true);
  assert.deepEqual([await coins(HOME), await coins(where)], [400n, 600n]);
});

test("a withdrawal that failed can be sent again until its deadline, and only as it was signed", async () => {
  const w = await world();
  const args = [w.token, HOME, usd(20)], deadline = w.now + 600, approval = V.approve(owner, { chainId: CHAIN, vault: w.vault, nonce: 0n, deadline, action: V.actions.withdraw(...args) });
  const send = () => w.call(AgentVault, w.vault, "withdraw", [...args, approval]);
  assert.equal((await send()).error, "TransferFailed"); // it has 10
  await w.call(MockToken, w.token, "mint", [w.vault, usd(15)]);
  w.now = deadline + 1;
  assert.equal((await send()).error, "Expired");
  w.now = deadline;
  assert.equal((await send()).ok, true);
  assert.equal((await send()).error, "BadSignature");
});

test("another owner's key takes over only when both keys sign", async () => {
  const w = await world();
  const action = V.actions.changeOwner(other.hash), deadline = w.now + 600;
  const change = async (by, proofBy) => {
    const nonce = (await w.call(AgentVault, w.vault, "ownerNonce")).result, at = { chainId: CHAIN, vault: w.vault, nonce, deadline, action };
    return w.call(AgentVault, w.vault, "changeOwner", [other.publicKey, proofBy.sign(V.ownerMessage(at)), V.approve(by, at)]);
  };
  assert.equal((await change(other, other)).error, "BadSignature");
  assert.equal((await change(owner, owner)).error, "BadSignature");
  assert.equal((await change(owner, other)).ok, true);
  assert.deepEqual(w.said, [{ eventName: "OwnerChanged", args: { ownerKeyHash: other.hash } }]);
  const next = { ...w.rules, perDay: 0 };
  assert.equal((await w.owner("setRules", [next], { action: V.actions.setRules(next) })).error, "BadSignature");
  assert.equal((await w.owner("setRules", [next], { action: V.actions.setRules(next), key: other })).ok, true);
  assert.equal((await w.pay()).error, "signature"); // 0 a day
});

test("a vault is made only with its owner's signature, where vaultOf says, once", async () => {
  const w = await world();
  const salt = keccak256("0x07");
  assert.equal((await w.create()).error, "CreateFailed"); // there already
  assert.equal((await w.create(w.rules, salt, owner, { salt: zeroHash })).error, "BadSignature");
  assert.equal((await w.create(w.rules, salt, owner, { ownerHash: other.hash })).error, "BadSignature");
  assert.equal((await w.create(w.rules, salt, owner, { factory: w.list })).error, "BadSignature");
  assert.equal((await w.create(w.rules, salt, owner, { chainId: 1 })).error, "BadSignature");
  assert.equal((await w.create(w.rules, salt, owner, { rules: { ...w.rules, perDay: 4 } })).error, "BadSignature");
  const where = (await w.call(AgentVaultFactory, w.factory, "vaultOf", [owner.hash, w.rules, salt])).result;
  assert.equal(V.vaultAddress({ factory: w.factory, code: (await w.call(AgentVaultFactory, w.factory, "code")).result, ownerHash: owner.hash, rules: w.rules, salt }), where);
  const made = await w.create(w.rules, salt);
  assert.equal(made.result, where);
  assert.deepEqual(w.said.map((e) => e.eventName), ["Created", "RulesChanged", "VaultCreated"]);
  assert.deepEqual(w.said[2].args, { vault: where, ownerKeyHash: owner.hash, agent: agent.address });
  assert.equal((await w.call(AgentVault, where, "ownerKeyHash")).result, owner.hash);
  const code = (await w.call(AgentVaultFactory, w.factory, "code")).result;
  for (const at of [where, code]) assert.equal((await w.call(AgentVault, at, "setup", [other.hash, w.rules])).error, "AlreadySetUp");
  assert.equal((await w.raw(where, "0x", { value: 1n })).execResult.exceptionError?.error, "revert"); // no coins by accident
  assert.equal((await w.create({ ...w.rules, token: HOME }, salt)).error, "BadRules");
});

test("a key or signature of another length is refused, also when the joined bytes are right", async () => {
  const w = await world();
  const next = { ...w.rules, perDay: 9 }, at = { chainId: CHAIN, vault: w.vault, nonce: 0, deadline: w.now + 60, action: V.actions.setRules(next) };
  const good = V.approve(owner, at), message = V.ownerMessage(at);
  const set = (a) => w.call(AgentVault, w.vault, "setRules", [next, { ...good, ...a }]);
  assert.equal((await set({ signature: good.signature.slice(0, -2) })).error, "BadSignature");
  assert.equal((await set({ signature: good.signature + message.slice(2) })).error, "BadSignature");
  assert.equal((await set({ publicKey: good.publicKey + good.signature.slice(2, 4), signature: `0x${good.signature.slice(4)}` })).error, "BadSignature");
  assert.equal((await set({ signature: "0x" })).error, "BadSignature");
  assert.equal((await set({})).ok, true);
  // Whoever picks the key can shift the borders: a signature over X || message, with X tucked behind the signature …
  const salt = keccak256("0x09"), create = (publicKey, signature) => w.call(AgentVaultFactory, w.factory, "create", [w.rules, salt, publicKey, signature]);
  const about = (ownerHash) => `0x07${V.createMessage({ chainId: CHAIN, factory: w.factory, ownerHash, rules: w.rules, salt }).slice(2)}`;
  assert.equal((await create(owner.publicKey, `${owner.sign(about(owner.hash))}07`)).error, "BadSignature");
  // … and the signature's first byte behind the key, so that only the key's length is wrong.
  const key = `${owner.publicKey}2a`, text = about(keccak256(key));
  let s; do s = owner.sign(text); while (s.slice(2, 4) !== "2a");
  assert.equal((await create(key, `0x${s.slice(4)}07`)).error, "BadSignature");
});

test("on a chain without the precompile nothing verifies", async () => {
  const w = await world({ precompile: false });
  assert.equal((await w.create()).error, "BadSignature");
  assert.equal((await w.publish()).error, "BadSignature");
});

test("a key that nobody could keep is not made, and a payment number stays inside its day", () => {
  for (const seed of [undefined, null, "11".repeat(32), new Uint8Array(31), new Uint8Array(33)]) assert.throws(() => V.ownerKey(seed), /seed of 32 bytes/);
  for (const n of [-1, 2 ** 32, 1.5, "1", undefined]) assert.throws(() => V.dayNonce(T0, n), /payment number/);
  assert.equal(BigInt(V.dayNonce(T0, 2 ** 32 - 1)), (20820n << 32n) + 0xffffffffn);
});

test("listOf: a proof for every seller at every size, none for others, the order doesn't matter", async () => {
  const w = await world();
  // The form of the tree, written out: sha256(0x00 || address), sha256(0x01 || lower || higher).
  const leaf = (a) => sha256(`0x00${a.slice(2)}`), [lo, hi] = [leaf(SHOP), leaf(SHOP2)].sort();
  assert.deepEqual([V.listOf([SHOP]).root, V.listOf([SHOP, SHOP2]).root], [leaf(SHOP), sha256(`0x01${lo.slice(2)}${hi.slice(2)}`)]);
  assert.equal((await w.publish({ sequence: 2, root: leaf(SHOP), total: 1 })).ok, true);
  assert.deepEqual(w.said, [{ eventName: "Published", args: { sequence: 2n, root: leaf(SHOP), total: 1, scanDay: 20820 } }]);
  const some = Array.from({ length: 9 }, (_, i) => privateKeyToAccount(toHex(1000 + i, { size: 32 })).address);
  for (let size = 1; size <= 9; size++) {
    const l = V.listOf(some.slice(0, size)), scanDay = Math.floor(w.now / 86400);
    assert.equal(V.listOf(some.slice(0, size).reverse()).root, l.root);
    assert.equal((await w.publish({ sequence: size + 2, root: l.root, total: l.total, scanDay })).ok, true);
    for (const [i, a] of some.entries()) {
      const { result } = await w.call(SellerList, w.list, "listed", [a, 86400n, l.proof(a) ?? l.proof(some[0])]);
      assert.equal(result, i < size, `size ${size}, seller ${i}`);
    }
  }
});
