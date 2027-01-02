// The EVM of world.mjs as a node and a browser wallet see it: JSON-RPC methods with X Layer's errors. For the page, on this machine and in tests.
import { bytesToHex, createAccount, createAddressFromString as at } from "@ethereumjs/util";
import { concatHex, decodeFunctionData, encodeAbiParameters, encodeFunctionResult, keccak256, pad, parseAbi, parseTransaction, recoverTransactionAddress, toFunctionSelector, toHex } from "viem";
import * as V from "../vault.mjs";
import { privateKeyToAccount } from "viem/accounts";
import { HOME } from "./world.mjs";

const MADE = keccak256(toHex("VaultCreated(address,bytes32,address)")), RULES = keccak256(toHex("RulesChanged((address,address,address,uint128,uint32,uint32))"));
const BY_OWNER = [RULES, ...["Withdrawn(address,address,uint256)", "OwnerChanged(bytes32)"].map((e) => keccak256(toHex(e)))], USED = keccak256(toHex("AuthorizationUsed(address,bytes32)"));
// Multicall3 and the questions about an old block that contracts/agent-vault/history.mjs asks: answered from the events, as the EVM in memory has no past.
const MULTICALL = "0xca11bde05977b3631167028862be2a173976ca11", MULTI = parseAbi(["function aggregate3((address target,bool allowFailure,bytes callData)[] calls) view returns ((bool success,bytes returnData)[])", "function authorizationState(address,bytes32) view returns (bool)"]);
const NONCE = toFunctionSelector("ownerNonce()"), ITS_RULES = toFunctionSelector("rules()");
export const HOME_KEY = privateKeyToAccount(`0x${"77".repeat(32)}`); // of the wallet in the browser

// `charges`: who sends a signed transaction needs the OKB for it, and pays. Off for the tests of lib/vault-send.js, which have a balance of their own.
export function chain(w, clock = () => Math.floor(Date.now() / 1000), { charges = false } = {}) {
  const sent = new Map(), state = w.evm.stateManager, numbers = new Map(), came = new Map(); // numbers: how many transactions each account sent. came: the block in which the factory made a vault
  const times = new Map([[1n, w.now]]), logs = () => [...sent.values()].flatMap((r) => r.logs);
  // What was in the world before: the factory made its vault in block 1.
  if (w.vault) {
    const vault = w.vault.toLowerCase(), r = w.rules, at1 = (address, topics, data, i) => ({ address, topics, data, logIndex: toHex(i), transactionHash: "before", blockNumber: "0x1" });
    came.set(vault, 1n);
    sent.set("before", { status: "0x1", logs: [at1(vault, [keccak256(toHex("Created(bytes32)")), pad("0x1")], "0x", 0), at1(vault, [RULES], concatHex([r.agent, r.token, r.list, r.perPayment, r.perDay, r.maxListAge].map((x) => encodeAbiParameters([{ type: typeof x === "string" ? "address" : "uint256" }], [typeof x === "string" ? x : BigInt(x)]))), 1), at1(w.factory.toLowerCase(), [MADE, pad(vault)], "0x", 2)] });
  }
  const nonceAt = (vault, b) => (b < (came.get(vault) ?? 1n) ? null : logs().filter((l) => l.address === vault && BY_OWNER.includes(l.topics[0]) && BigInt(l.blockNumber) <= b).length - 1);
  const usedAt = (vault, nonce, b) => logs().some((l) => l.topics[0] === USED && l.topics[1] === pad(vault.toLowerCase()) && l.topics[2] === nonce && BigInt(l.blockNumber) <= b);
  const answer = async (method, arguments_ = []) => {
    const [a] = arguments_;
    w.now = clock();
    if (method === "eth_chainId") return "0xc4";
    if (method === "eth_requestAccounts") return [HOME];
    if (method === "wallet_switchEthereumChain") return null;
    if (method === "eth_signTypedData_v4") return HOME_KEY.signTypedData(JSON.parse(arguments_[1]));
    if (method === "eth_getBlockByNumber" && a !== "latest") return times.has(BigInt(a)) ? { number: a, timestamp: toHex(times.get(BigInt(a))) } : null;
    if (method === "eth_getBlockByNumber") return { number: toHex(sent.size + 1), timestamp: toHex(w.now) };
    const past = method === "eth_call" && /^0x/.test(arguments_[1] ?? "") ? BigInt(arguments_[1]) : null;
    if (past !== null && a.to.toLowerCase() === MULTICALL) return encodeFunctionResult({ abi: MULTI, functionName: "aggregate3", result: decodeFunctionData({ abi: MULTI, data: a.data }).args[0].map((c) => { const [vault, nonce] = decodeFunctionData({ abi: MULTI, data: c.callData }).args; return { success: true, returnData: pad(usedAt(vault, nonce, past) ? "0x1" : "0x0") }; }) });
    if (past !== null && past < BigInt(sent.size + 1) && a.data === NONCE) { const n = nonceAt(a.to.toLowerCase(), past); return n === null ? "0x" : toHex(n, { size: 32 }); }
    if (past !== null && past < BigInt(sent.size + 1) && a.data === ITS_RULES) return logs().filter((l) => l.address === a.to.toLowerCase() && l.topics[0] === RULES && BigInt(l.blockNumber) <= past).at(-1)?.data ?? "0x";
    if (method === "eth_getCode" && /^0x/.test(arguments_[1] ?? "") && BigInt(arguments_[1]) < (came.get(a.toLowerCase()) ?? 1n)) return "0x";
    if (method === "eth_getCode") return bytesToHex(await state.getCode(at(a)));
    if (method === "eth_getBalance") return toHex((await state.getAccount(at(a)))?.balance ?? 0n);
    if (method === "eth_getTransactionReceipt") return sent.get(a) ?? null;
    if (method === "eth_getLogs") {
      if (Number(BigInt(a.toBlock) - BigInt(a.fromBlock)) >= 100) throw Object.assign(new Error("block range greater than 100 max"), { code: -32602 });
      return logs().filter((l) => BigInt(l.blockNumber) >= BigInt(a.fromBlock) && BigInt(l.blockNumber) <= BigInt(a.toBlock) && (!a.address || l.address.toLowerCase() === a.address.toLowerCase()) && (a.topics ?? []).every((t, i) => [t].flat().some((x) => x.toLowerCase() === l.topics[i]?.toLowerCase())));
    }
    if (method === "eth_gasPrice") return "0x1312d01";
    if (method === "eth_getTransactionCount") return toHex(numbers.get(a.toLowerCase()) ?? 0);
    if (method === "eth_getTransactionByHash") return sent.has(a) ? { hash: a } : null;
    if (method === "eth_sendRawTransaction") { // signed by somebody else than the wallet of this page: lib/vault-send.js
      const tx = parseTransaction(a), from = (await recoverTransactionAddress({ serializedTransaction: a })).toLowerCase(), hash = keccak256(a), n = numbers.get(from) ?? 0;
      if (tx.chainId !== 196 || (tx.nonce ?? 0) !== n) throw Object.assign(new Error((tx.nonce ?? 0) < n ? "nonce too low" : "nonce too high"), { code: -32000 });
      const has = async () => (await state.getAccount(at(from)))?.balance ?? 0n, most = tx.gas * tx.gasPrice + (tx.value ?? 0n);
      if (charges && (await has()) < most) throw Object.assign(new Error("insufficient funds for gas * price + value"), { code: -32000 });
      numbers.set(from, n + 1); const gas = await run({ from, to: tx.to, data: tx.data ?? "0x", value: tx.value }, hash);
      if (charges) await state.putAccount(at(from), createAccount({ balance: (await has()) - gas * tx.gasPrice }));
      return hash;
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
    const r = await w.raw(a.to, a.data, a.from ? { caller: at(a.from), origin: at(a.from), ...(typeof a.value === "bigint" && { value: a.value }) } : {}), block = toHex(sent.size + 2);
    times.set(BigInt(block), w.now);
    const its = r.execResult.exceptionError ? [] : (r.execResult.logs ?? []).map(([to, topics, d], i) => ({ address: bytesToHex(to), topics: topics.map((t) => bytesToHex(t)), data: bytesToHex(d), logIndex: toHex(i), transactionHash: hash, blockNumber: block }));
    for (const l of its) if (l.topics[0] === MADE) came.set(`0x${l.topics[1].slice(26)}`, BigInt(block));
    sent.set(hash, { status: r.execResult.exceptionError ? "0x0" : "0x1", logs: its });
    return r.execResult.executionGasUsed + 21_000n + BigInt(a.data.length) * 8n;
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
