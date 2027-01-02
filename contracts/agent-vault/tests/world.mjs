// The contracts in an EVM in memory, for the tests. X Layer's precompile is stood in for by the same check in JavaScript (@noble/post-quantum);
// that the real one answers the same is scripts/on-x-layer.mjs. No network, no real key.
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

export const built = JSON.parse(readFileSync(new URL("../out/contracts.json", import.meta.url), "utf8"));
export const { AgentVault, AgentVaultFactory, SellerList, VaultBadge } = built.contracts;
export const { MockToken, Trap } = compile("tests").contracts;
const PRE = "0x786c617965720000000000000000000000000100";
const ANYONE = privateKeyToAccount(`0x${"a1".repeat(32)}`).address;
export const agent = privateKeyToAccount(`0x${"b2".repeat(32)}`), thief = privateKeyToAccount(`0x${"c3".repeat(32)}`);
export const owner = V.ownerKey(new Uint8Array(32).fill(1)), other = V.ownerKey(new Uint8Array(32).fill(2)), listKey = V.ownerKey(new Uint8Array(32).fill(3));
export const [SHOP, SHOP2, SHOP3, CROOK, HOME] = ["51", "52", "53", "66", "77"].map((b) => privateKeyToAccount(`0x${b.repeat(32)}`).address);
export const T0 = 20820 * 86400 + 3600, CHAIN = V.X_LAYER;
export const usd = (n) => BigInt(Math.round(n * 1e6));

export async function world({ precompile = true, rules = {} } = {}) {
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
  w.call = async (c, at, fn, args = [], extra = {}) => {
    const r = await raw(at, V.call(c.abi, fn, args), extra), data = bytesToHex(r.execResult.returnValue);
    if (r.execResult.exceptionError) {
      let error = "revert";
      try { const e = decodeErrorResult({ abi: [...c.abi, ...AgentVault.abi, ...SellerList.abi], data }); error = e.errorName === "Error" ? e.args[0] : e.errorName; } catch { /* no reason given */ }
      return { error };
    }
    w.said = (r.execResult.logs ?? []).map(([, topics, d]) => { try { return decodeEventLog({ abi: [...AgentVaultFactory.abi, ...AgentVault.abi, ...SellerList.abi, ...VaultBadge.abi], topics: topics.map((t) => bytesToHex(t)), data: bytesToHex(d) }); } catch { return null; } });
    return { ok: true, gas: r.execResult.executionGasUsed, result: data === "0x" ? undefined : decodeFunctionResult({ abi: c.abi, functionName: fn, data }) };
  };
  w.from = (who) => ({ caller: createAddressFromString(who) });
  w.raw = raw; w.evm = evm;
  // The dollar stands at the real one's address.
  await evm.stateManager.putCode(createAddressFromString(V.USDT.address), hexToBytes(MockToken.runtime));
  w.token = V.USDT.address.toLowerCase(); w.token2 = await deploy(MockToken);
  w.list = await deploy(SellerList, [listKey.hash]);
  w.factory = await deploy(AgentVaultFactory);
  w.deploy = deploy;
  w.code = (await w.call(AgentVaultFactory, w.factory, "code")).result;
  w.badge = await deploy(VaultBadge, [w.code]);
  w.sellers = V.listOf([SHOP, SHOP2, SHOP3]);
  w.publish = async ({ sequence = 1, root = w.sellers.root, total = w.sellers.total, scanDay = Math.floor(w.now / 86400), key = listKey, signed = {} } = {}) =>
    w.call(SellerList, w.list, "publish", [BigInt(sequence), root, total, scanDay, key.publicKey, V.signDigest(key, V.listDigest({ chainId: CHAIN, list: w.list, sequence, root, total, scanDay, ...signed }))]);
  w.rules = { agent: agent.address, token: w.token, list: w.list, perPayment: usd(0.05), perDay: 3, maxListAge: 2 * 86400, ...rules };
  w.create = (rules_ = w.rules, salt = zeroHash, key = owner, over = {}) =>
    w.call(AgentVaultFactory, w.factory, "create", [rules_, salt, key.publicKey, key.sign(V.createMessage({ chainId: CHAIN, factory: w.factory, ownerHash: key.hash, rules: rules_, salt, ...over }))]);
  w.balance = async (who, token = w.token) => (await w.call(MockToken, token, "balanceOf", [who])).result;
  // The agent pays, as a facilitator would send it.
  w.pay = async ({ to = SHOP, value = usd(0.01), n = 0, nonce = V.dayNonce(w.now, n), by = agent, proof = w.sellers.proof(to) ?? [], token = w.token, chainId = CHAIN, change = {}, validAfter = w.now - 60, validBefore = w.now + 60 } = {}) => {
    const p = await V.signPayment(by, { chainId, vault: w.vault, token: { address: token, name: V.USDT.name, version: "1" }, to, value, nonce, validAfter, validBefore, proof });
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
