// The EVM of world.mjs as a node and a browser wallet see it: JSON-RPC methods with X Layer's errors. For the page, on this machine and in tests.
import { bytesToHex, createAddressFromString as at } from "@ethereumjs/util";
import { keccak256, pad, parseTransaction, recoverTransactionAddress, toHex } from "viem";
import * as V from "../vault.mjs";
import { privateKeyToAccount } from "viem/accounts";
import { HOME } from "./world.mjs";

const MADE = keccak256(toHex("VaultCreated(address,bytes32,address)"));
export const HOME_KEY = privateKeyToAccount(`0x${"77".repeat(32)}`); // of the wallet in the browser

export function chain(w, clock = () => Math.floor(Date.now() / 1000)) {
  const sent = new Map(), state = w.evm.stateManager, numbers = new Map(), came = new Map(); // numbers: how many transactions each account sent. came: the block in which the factory made a vault
  // What was in the world before: the factory made its vault in block 1.
  if (w.vault) { came.set(w.vault.toLowerCase(), 1n); sent.set("before", { status: "0x1", logs: [{ address: w.factory.toLowerCase(), topics: [MADE, pad(w.vault.toLowerCase())], data: "0x", logIndex: "0x0", transactionHash: "before", blockNumber: "0x1" }] }); }
  const answer = async (method, arguments_ = []) => {
    const [a] = arguments_;
    w.now = clock();
    if (method === "eth_chainId") return "0xc4";
    if (method === "eth_requestAccounts") return [HOME];
    if (method === "wallet_switchEthereumChain") return null;
    if (method === "eth_signTypedData_v4") return HOME_KEY.signTypedData(JSON.parse(arguments_[1]));
    if (method === "eth_getBlockByNumber") return { number: toHex(sent.size + 1), timestamp: toHex(w.now) };
    if (method === "eth_getCode" && /^0x/.test(arguments_[1] ?? "") && BigInt(arguments_[1]) < (came.get(a.toLowerCase()) ?? 1n)) return "0x";
    if (method === "eth_getCode") return bytesToHex(await state.getCode(at(a)));
    if (method === "eth_getBalance") return toHex((await state.getAccount(at(a)))?.balance ?? 0n);
    if (method === "eth_getTransactionReceipt") return sent.get(a) ?? null;
    if (method === "eth_getLogs") {
      if (Number(BigInt(a.toBlock) - BigInt(a.fromBlock)) >= 100) throw Object.assign(new Error("block range greater than 100 max"), { code: -32602 });
      return [...sent.values()].flatMap((r) => r.logs).filter((l) => BigInt(l.blockNumber) >= BigInt(a.fromBlock) && BigInt(l.blockNumber) <= BigInt(a.toBlock) && (!a.address || l.address.toLowerCase() === a.address.toLowerCase()) && a.topics.every((t, i) => [t].flat().some((x) => x.toLowerCase() === l.topics[i]?.toLowerCase())));
    }
    if (method === "eth_gasPrice") return "0x1312d01";
    if (method === "eth_getTransactionCount") return toHex(numbers.get(a.toLowerCase()) ?? 0);
    if (method === "eth_getTransactionByHash") return sent.has(a) ? { hash: a } : null;
    if (method === "eth_sendRawTransaction") { // signed by somebody else than the wallet of this page: lib/vault-send.js
      const tx = parseTransaction(a), from = (await recoverTransactionAddress({ serializedTransaction: a })).toLowerCase(), hash = keccak256(a), n = numbers.get(from) ?? 0;
      if (tx.chainId !== 196 || (tx.nonce ?? 0) !== n) throw Object.assign(new Error((tx.nonce ?? 0) < n ? "nonce too low" : "nonce too high"), { code: -32000 });
      numbers.set(from, n + 1); await run({ from, to: tx.to, data: tx.data }, hash); return hash;
    }
    const send = method === "eth_sendTransaction", estimate = method === "eth_estimateGas";
    if (!send && !estimate && method !== "eth_call") throw Object.assign(new Error(`no ${method} here`), { code: -32601 });
    if (send) { const hash = keccak256(toHex(`${sent.size}${a.data}`)); await run(a, hash); return hash; }
    await state.checkpoint();
    const r = await w.raw(a.to, a.data, a.from ? { caller: at(a.from), origin: at(a.from) } : {}), data = bytesToHex(r.execResult.returnValue);
    await state.revert();
    if (r.execResult.exceptionError) throw Object.assign(new Error("execution reverted"), { code: 3, data });
    return estimate ? toHex(r.execResult.executionGasUsed + 21_000n + BigInt(a.data.length) * 8n) : data;
  };
  // In a block: what it did, and its logs.
  async function run(a, hash) {
    const r = await w.raw(a.to, a.data, a.from ? { caller: at(a.from), origin: at(a.from) } : {}), block = toHex(sent.size + 2);
    const logs = r.execResult.exceptionError ? [] : (r.execResult.logs ?? []).map(([to, topics, d], i) => ({ address: bytesToHex(to), topics: topics.map((t) => bytesToHex(t)), data: bytesToHex(d), logIndex: toHex(i), transactionHash: hash, blockNumber: block }));
    for (const l of logs) if (l.topics[0] === MADE) came.set(`0x${l.topics[1].slice(26)}`, BigInt(block));
    sent.set(hash, { status: r.execResult.exceptionError ? "0x0" : "0x1", logs });
  }
  let turn = Promise.resolve(); // one at a time: the EVM in memory has one state
  const next = (what) => (turn = turn.catch(() => {}).then(what));
  // alone: something the test itself does to the EVM, not in the middle of a question of the page (which is taken back after)
  // made: a vault that came without the factory, in block 1, with the event that its first code gives
  const made = (vault) => { came.set(vault.toLowerCase(), 1n); sent.set(vault, { status: "0x1", logs: [{ address: vault.toLowerCase(), topics: [keccak256(toHex("Created(bytes32)")), pad("0x1")], data: "0x", logIndex: "0x0", transactionHash: vault, blockNumber: "0x1" }] }); };
  return Object.assign((...q) => next(() => answer(...q)), { alone: next, made });
}

/** What x402 Doctor's /api/v1/vault/list would say about this world. The key of the demo's agent is the one of world.mjs. */
export const listAnswer = (w, code) => ({
  on_chain: { network: "eip155:196", list: w.list, sequence: 2, root: w.sellers.root, total: w.sellers.total, tested: new Date(w.now * 1000).toISOString().slice(0, 10) }, token: V.USDT.address, known: true,
  factory: w.factory, vault_code: code, vault_badge: w.badge, demo: { vault: w.vault, agent_key: `0x${"b2".repeat(32)}` }, sellers: w.sellers.sellers.map((s) => ({ pay_to: s, hosts: ["shop.example"], proof: w.sellers.proof(s) })), off: [],
});
