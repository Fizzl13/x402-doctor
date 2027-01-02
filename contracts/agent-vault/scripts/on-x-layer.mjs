// The whole life of a vault on the real X Layer, without sending anything: one eth_call that makes the contracts, publishes a list, and
// lets the agent pay in the real USDT, with X Layer's own ML-DSA-65 check. The keys are made up here and thrown away; the vault's
// dollars exist only inside the call (a state override). Run: node scripts/on-x-layer.mjs   (behind a proxy: NODE_USE_ENV_PROXY=1)
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createPublicClient, decodeErrorResult, decodeFunctionResult, encodeAbiParameters, encodeDeployData, encodeFunctionData, getContractAddress, http, keccak256, parseAbi, toHex, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { compile } from "../build.mjs";
import * as V from "../vault.mjs";

const { AgentVault, AgentVaultFactory, SellerList, VaultBadge } = JSON.parse(readFileSync(new URL("../out/contracts.json", import.meta.url), "utf8")).contracts;
const { Rehearsal } = compile("tests").contracts;
const client = createPublicClient({ transport: http(process.env.XLAYER_RPC ?? "https://rpc.xlayer.tech") });
const chainId = await client.getChainId();
if (chainId !== V.X_LAYER) throw new Error(`chain ${chainId}, not X Layer`);
const usdt = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,bytes signature)",
  "function permit(address owner,address spender,uint256 value,uint256 deadline,bytes signature)",
]);
const TOKEN = V.USDT, money = (n) => BigInt(Math.round(n * 1e6)), someAddress = () => privateKeyToAccount(generatePrivateKey()).address;

const at = someAddress(); // where the rehearsal stands
const list = getContractAddress({ from: at, nonce: 1n }), factory = getContractAddress({ from: at, nonce: 2n }), badge = getContractAddress({ from: at, nonce: 3n });
const owner = V.ownerKey(new Uint8Array(randomBytes(32))), listKey = V.ownerKey(new Uint8Array(randomBytes(32))), agent = privateKeyToAccount(generatePrivateKey());
const shops = Array.from({ length: 22 }, someAddress), stranger = someAddress(), home = someAddress();
const now = Number((await client.getBlock()).timestamp), scanDay = Math.floor(now / V.DAY);
const rules = { agent: agent.address, token: TOKEN.address, list, perPayment: money(0.05), perDay: 3, maxListAge: 2 * V.DAY };
const code = getContractAddress({ from: factory, nonce: 1n });
const vault = V.vaultAddress({ factory, code, ownerHash: owner.hash, rules, salt: zeroHash });

const L = V.listOf(shops), listMessage = V.listDigest({ chainId, list, sequence: 1, root: L.root, total: L.total, scanDay });
const pay = async (o) => {
  const p = await V.signPayment(agent, { chainId, vault, token: TOKEN, to: shops[3], value: money(0.01), nonce: V.dayNonce(now, 0), validAfter: now - 60, validBefore: now + 600, proof: L.proof(shops[3]), ...o });
  const a = p.authorization;
  return { to: TOKEN.address, data: encodeFunctionData({ abi: usdt, functionName: "transferWithAuthorization", args: [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, p.signature] }) };
};
const one = { ...rules, perDay: 1 };
const own = (fn, args, action, nonce, key = owner) => ({ to: vault, data: V.call(AgentVault.abi, fn, [...args, V.approve(key, { chainId, vault, nonce, deadline: now + 600, action })]) });
const out = own("withdraw", [TOKEN.address, home, money(1)], V.actions.withdraw(TOKEN.address, home, money(1)), 1);
// The badge: the owner and an ordinary wallet sign for each other.
const wallet = privateKeyToAccount(generatePrivateKey()), badgeNo = (number, action) => V.approveBadge(owner, { chainId, badge, number, deadline: now + 600, action });
const claim = async (by, number) => ({ to: badge, data: V.call(VaultBadge.abi, "claim", [vault, wallet.address, await by.signTypedData(V.badgeForWallet({ chainId, badge, wallet: wallet.address, vault, ownerHash: owner.hash, number, deadline: now + 600 })), badgeNo(number, V.badgeActions.claim(vault, wallet.address))]) });
const steps = [ // what, whether it should work, the call
  ["the seller list is published", true, { to: list, data: V.call(SellerList.abi, "publish", [1n, L.root, L.total, scanDay, listKey.publicKey, V.signDigest(listKey, listMessage)]) }],
  ["a vault is made", true, { to: factory, data: V.call(AgentVaultFactory.abi, "create", [rules, zeroHash, owner.publicKey, owner.sign(V.createMessage({ chainId, factory, ownerHash: owner.hash, rules, salt: zeroHash }))]) }],
  ["the agent pays a listed seller $0.01", true, await pay({})],
  ["the same payment again", false, await pay({})],
  ["a seller that is not on the list", false, await pay({ to: stranger, nonce: V.dayNonce(now, 1) })],
  ["$0.06, above the limit per payment", false, await pay({ value: money(0.06), nonce: V.dayNonce(now, 1) })],
  ["the day's second payment", true, await pay({ nonce: V.dayNonce(now, 1) })],
  ["the day's third payment", true, await pay({ nonce: V.dayNonce(now, 2) })],
  ["a fourth payment that day", false, await pay({ nonce: V.dayNonce(now, 3) })],
  ["a permit signed by the agent", false, { to: TOKEN.address, data: encodeFunctionData({ abi: usdt, functionName: "permit", args: [vault, agent.address, 1n, BigInt(now + 600), await agent.sign({ hash: keccak256("0x01") })] }) }],
  ["the rules changed with another ML-DSA-65 key", false, own("setRules", [one], V.actions.setRules(one), 0, listKey)],
  ["the rules changed by the owner", true, own("setRules", [one], V.actions.setRules(one), 0)],
  ["the owner takes $1 out", true, out],
  ["the same withdrawal again", false, out],
  ["a badge in a wallet that didn't sign", false, await claim(agent, 0)],
  ["a badge in a wallet that did", true, await claim(wallet, 0)],
  ["the same signatures again", false, await claim(wallet, 0)],
  ["what a wallet shows of it", true, { to: badge, data: V.call(VaultBadge.abi, "tokenURI", [BigInt(vault)]) }],
  ["the badge sent on to somebody else", false, { to: badge, data: V.call(VaultBadge.abi, "transferFrom", [wallet.address, stranger, BigInt(vault)]) }],
  ["the owner takes the badge back", true, { to: badge, data: V.call(VaultBadge.abi, "drop", [vault, badgeNo(1, V.badgeActions.drop(vault))]) }],
  ...[["vault", vault], ["seller", shops[3]], ["owner", home]].map(([name, who]) => [`balance of the ${name}`, true, { to: TOKEN.address, data: encodeFunctionData({ abi: usdt, functionName: "balanceOf", args: [who] }) }]),
];

// Where USDT keeps its balances: the slot that changes what balanceOf says.
const slotOf = (who, n) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [who, BigInt(n)]));
const holds = async (n) => (await client.readContract({ address: TOKEN.address, abi: usdt, functionName: "balanceOf", args: [vault], stateOverride: [{ address: TOKEN.address, stateDiff: [{ slot: slotOf(vault, n), value: toHex(7n, { size: 32 }) }] }] })) === 7n;
let slot = null;
for (let n = 0; n < 120 && slot === null; n++) if (await holds(n)) slot = n;
if (slot === null) throw new Error("did not find where USDT keeps its balances");

const { data } = await client.call({
  account: someAddress(), to: at, gas: 30_000_000n,
  data: encodeFunctionData({ abi: Rehearsal.abi, functionName: "run", args: [[encodeDeployData({ abi: SellerList.abi, bytecode: SellerList.bytecode, args: [listKey.hash] }), AgentVaultFactory.bytecode, encodeDeployData({ abi: VaultBadge.abi, bytecode: VaultBadge.bytecode, args: [code] })], steps.map((s) => s[2])] }),
  stateOverride: [{ address: at, code: Rehearsal.runtime, nonce: 1 }, { address: TOKEN.address, stateDiff: [{ slot: slotOf(vault, slot), value: toHex(money(5), { size: 32 }) }] }],
});
const [made, results] = decodeFunctionResult({ abi: Rehearsal.abi, functionName: "run", data });
let bad = made[0] !== list || made[1] !== factory || made[2] !== badge;
const why = (o) => { try { const e = decodeErrorResult({ abi: [...AgentVault.abi, ...SellerList.abi, ...VaultBadge.abi], data: o }); return e.errorName === "Error" ? e.args[0] : e.errorName; } catch { return o.slice(0, 10); } };
results.forEach((r, i) => {
  const [what, want] = steps[i];
  if (r.ok !== want) bad = true;
  console.log(`${r.ok === want ? "ok " : "BAD"} ${what}: ${!r.ok ? `refused (${why(r.out)})` : what.startsWith("balance") ? `$${Number(BigInt(r.out)) / 1e6}` : `done, ${r.gas} gas`}`);
});
console.log(bad ? "NOT as expected" : `all as expected on X Layer (chain ${chainId}), ${new Date(now * 1000).toISOString()}; nothing was sent`);
process.exitCode = bad ? 1 : 0;
