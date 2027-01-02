// What a page or an agent does with a vault on X Layer, on top of vault.mjs: make one, read one, change it, pay from it, and try to rob it.
// It builds calls and reads the chain; sending is left to the owner's own wallet or to a facilitator. `ask(method, params)` is one
// JSON-RPC call to X Layer. Runs in a browser and in Node.
import { concatHex, decodeErrorResult, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, isAddress, keccak256, parseAbi, toHex, zeroAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ABIS, BADGE } from "./abis.mjs";
import * as V from "./vault.mjs";

export { V, getAddress, isAddress, privateKeyToAccount, generatePrivateKey, zeroAddress };
export const TOKEN = V.USDT;
const token = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function authorizationState(address,bytes32) view returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,bytes signature)",
  "function permit(address owner,address spender,uint256 value,uint256 deadline,bytes signature)",
]);
const [WITHDRAWN, RULES, OWNER] = ["Withdrawn(address,address,uint256)", "RulesChanged((address,address,address,uint128,uint32,uint32))", "OwnerChanged(bytes32)"].map((e) => keccak256(toHex(e)));
const BY_OWNER = new Set([WITHDRAWN, RULES, OWNER]); // one of these for each step of the vault's number
const { AgentVault, AgentVaultFactory } = ABIS, ALL = [...AgentVault, ...AgentVaultFactory, ...ABIS.SellerList, ...BADGE];

// ---- money: whole units of the smallest size, never through a float

export function units(text) {
  const m = /^(\d{1,12})(?:[.,](\d{1,6}))?$/.exec(String(text).trim());
  if (!m) throw new Error("An amount is a number such as 0.05, with at most 6 decimals.");
  // "1,000" is a thousand for one reader and one for another.
  if (m[2]?.length === 3 && !/^0+$/.test(m[1])) throw new Error(`With three decimals this can be read in two ways. Write ${m[1]}${m[2]} or ${m[1]}.${m[2]}0.`);
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}
/** The amount as text that units() reads as the same amount: for filling in a field. */
export const typed = (n) => dollars(n).replace(/[$,]/g, "").replace(/^(\d*[1-9]\d*\.\d{3})$/, "$10");
export function dollars(n) {
  const v = BigInt(n), cents = String(v % 1_000_000n).padStart(6, "0").replace(/0{1,4}$/, "");
  return `$${(v / 1_000_000n).toLocaleString("en-US")}.${cents}`;
}

// ---- the owner's key, and the file it is kept in

const WHAT = "Fizzl agent vault: the owner's key (ML-DSA-65)";
export function newOwner(random = (n) => crypto.getRandomValues(new Uint8Array(n))) {
  const seed = random(32), key = V.ownerKey(seed);
  return { key, file: JSON.stringify({ what: WHAT, warning: "Whoever has this file can take the money out of the vault. Without it nobody can. Keep it offline, in two places.", network: "X Layer", key_hash: key.hash, seed: toHex(seed) }, null, 2) + "\n" };
}
/** The key in a file that newOwner made. Throws, in words for people, when it isn't one or was changed. */
export function openOwner(text) {
  let f; try { f = JSON.parse(text); } catch { throw new Error("This is not an owner's key file."); }
  if (f?.what !== WHAT || !/^0x[0-9a-f]{64}$/.test(f.seed ?? "")) throw new Error("This is not an owner's key file.");
  const key = V.ownerKey(Uint8Array.from(f.seed.slice(2).match(/../g), (x) => parseInt(x, 16)));
  if (key.hash !== f.key_hash) throw new Error("This key file is damaged: the key in it is not the one it names.");
  return key;
}

// ---- free calls at x402 Doctor for who holds AFUEL (lib/vault-afuel.js there)

/** What the AFUEL wallet and the vault's owner both sign. The wallet shows this text to its owner. To end a link, one of the two is enough; the vault's owner then names no wallet. */
export const linkMessage = ({ vault, wallet, at, unlink = false }) => [
  unlink ? "Fizzl: end the link between my AFUEL wallet and an agent vault on X Layer" : "Fizzl: link my AFUEL wallet to an agent vault on X Layer", "",
  `Vault: ${vault.toLowerCase()}`, `AFUEL wallet: ${wallet ?? "the one that is linked now"}`, `Time: ${at}`, "",
  unlink ? "The vault's agent no longer gets this wallet's free calls at x402 Doctor." : "The vault's agent gets this wallet's free calls at x402 Doctor. This moves nothing, and gives no access to the wallet or the vault.",
].join("\n");
/** The owner's side of it: { owner_key, owner_signature }. The words in front keep it from ever being a signature for the vault's contract. */
export const ownerLinks = (owner, message) => ({ owner_key: owner.publicKey, owner_signature: owner.sign(toHex(`fizzl-agent-vault-afuel/1:${message}`)) });
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Bytes as Solana writes them. */
export function base58(bytes) {
  let n = 0n, out = ""; for (const b of bytes) n = n * 256n + BigInt(b);
  for (; n > 0n; n /= 58n) out = B58[Number(n % 58n)] + out;
  for (const b of bytes) { if (b) break; out = `1${out}`; }
  return out;
}
/** The agent shows with these headers that it is this vault's agent. Good for five minutes, at x402 Doctor only: another server could use them there. */
export async function agentHeaders(agent, vault, seconds = Math.floor(Date.now() / 1000)) {
  return { "x-vault": vault, "x-vault-timestamp": String(seconds), "x-vault-signature": await agent.signMessage({ message: `fizzl-vault-agent:${vault.toLowerCase()}:${seconds}` }) };
}

// ---- making a vault

export function rulesOf({ agent, list, perPayment, perDay, maxListAge = 2 * V.DAY }) {
  if (!isAddress(agent)) throw new Error("The agent's address is not an address.");
  if (!isAddress(list)) throw new Error("There is no seller list to follow.");
  if (typeof perPayment !== "bigint" || perPayment < 0n || perPayment >= 1n << 128n) throw new Error("The amount per payment is not right.");
  if (!Number.isInteger(perDay) || perDay < 0 || perDay >= 2 ** 32) throw new Error("The number of payments a day is a whole number.");
  return { agent: getAddress(agent), token: TOKEN.address, list: getAddress(list), perPayment, perDay, maxListAge };
}
/** { vault, to, data }: the address it will have, and the transaction that makes it. */
export function createCall({ factory, code, owner, rules, salt }) {
  if (rules.agent === zeroAddress || rules.perPayment === 0n || rules.perDay === 0) throw new Error("With these rules the agent could never pay. Give it an amount and a number of payments.");
  const message = V.createMessage({ chainId: V.X_LAYER, factory, ownerHash: owner.hash, rules, salt });
  return { vault: V.vaultAddress({ factory, code, ownerHash: owner.hash, rules, salt }), to: factory, data: V.call(AgentVaultFactory, "create", [rules, salt, owner.publicKey, owner.sign(message)]) };
}

// ---- reading one

const read = async (ask, abi, to, functionName, args = [], block = "latest") => decodeFunctionResult({ abi, functionName, data: await ask("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args }) }, block]) });
/** The vault as it stands in one block, or null when there is none at this address. Only a proxy with this factory's code counts, and that is not
 *  the same as one that the factory made: ask isFromFactory before anybody puts money in a vault that somebody else named. */
export async function readVault(ask, vault, { code }) {
  const block = await ask("eth_getBlockByNumber", ["latest", false]), at = block.number, now = Number(BigInt(block.timestamp));
  const proxy = concatHex(["0x363d3d373d3d3d363d73", code, "0x5af43d82803e903d91602b57fd5bf3"]);
  if ((await ask("eth_getCode", [vault, at])).toLowerCase() !== proxy.toLowerCase()) return null;
  const [rules, ownerHash, ownerNonce, balance, okb] = await Promise.all([
    read(ask, AgentVault, vault, "rules", [], at), read(ask, AgentVault, vault, "ownerKeyHash", [], at), read(ask, AgentVault, vault, "ownerNonce", [], at),
    read(ask, token, TOKEN.address, "balanceOf", [vault], at), ask("eth_getBalance", [vault, at]).then(BigInt),
  ]);
  return { vault: getAddress(vault), rules, ownerHash, ownerNonce, balance, okb, now, block: at };
}
const [MADE, CREATED, APPROVAL] = ["VaultCreated(address,bytes32,address)", "Created(bytes32)", "Approval(address,address,uint256)"].map((e) => keccak256(toHex(e)));
/** Did the factory make this vault? true, false, or null when that can't be seen (now): nothing at the address, or a node that doesn't know all of it. Somebody can make a contract with the very same code,
 *  rules and owner's key without the factory, and while making it let themselves take every dollar that comes in. Its code and its storage then tell
 *  nothing, but the factory's event is in the block that the vault came in. Nodes of X Layer give events of 100 blocks at most, so that block is
 *  looked up first, `wide` blocks at a time. Without that event the answer is only no when the same answer of the node holds the vault's own first
 *  event, or shows that it let somebody take its money, which a vault of the factory can't: a node that is behind, or a wrong block, shows neither. `since`: a block in which the factory was not there yet. */
export async function isFromFactory(ask, { factory, vault, since = 0 }, wide = 8) {
  const hex = (n) => `0x${n.toString(16)}`, there = async (n) => {
    const code = await ask("eth_getCode", [vault, hex(n)]); if (typeof code !== "string") throw new Error("X Layer gave no answer."); return code !== "0x";
  };
  let none = since, has = Number(BigInt((await ask("eth_getBlockByNumber", ["latest", false])).number));
  if (!(await there(has))) return null;
  while (has - none > 1) {
    const step = Math.max(1, Math.floor((has - none) / (wide + 1))), at = Array.from({ length: wide }, (_, i) => none + step * (i + 1)).filter((n) => n < has);
    const said = await Promise.all(at.map(there)), first = said.indexOf(true);
    if (first >= 0) has = at[first];
    if (first !== 0) none = at[first < 0 ? at.length - 1 : first - 1];
  }
  // One question, so that one node answers all of it.
  const logs = await ask("eth_getLogs", [{ topics: [[MADE, CREATED, APPROVAL]], fromBlock: hex(has), toBlock: hex(has) }]), its = `0x${vault.slice(2).toLowerCase().padStart(64, "0")}`;
  const shows = (what, { by, about }) => logs.some((l) => l.topics[0] === what && (!by || l.address.toLowerCase() === by.toLowerCase()) && (!about || l.topics[1]?.toLowerCase() === about));
  if (shows(MADE, { by: factory, about: its })) return true;
  return shows(CREATED, { by: vault }) || shows(APPROVAL, { about: its }) ? false : null;
}
/** Which of today's payment numbers are used: { used, next, looked }. It asks for some at a time and stops after the first group with a free one;
 *  next is that free number, or null when all of today's are used. `used` counts what it looked at. */
export async function today(ask, state, group = 20) {
  let used = 0, looked = 0;
  while (looked < state.rules.perDay) {
    const taken = await Promise.all(Array.from({ length: Math.min(group, state.rules.perDay - looked) }, (_, i) => read(ask, token, TOKEN.address, "authorizationState", [state.vault, V.dayNonce(state.now, looked + i)], state.block)));
    const free = taken.indexOf(false), from = looked;
    used += taken.filter(Boolean).length; looked += taken.length;
    if (free >= 0) return { used, next: from + free, looked };
  }
  return { used, next: null, looked };
}

// ---- what only the owner may do: the transaction, for anyone to send

const minutes = 15;
/** Before an owner signs: is the vault still what the owner was shown, and is the node's clock right? `shown` and `now` are both from readVault.
 *  A node that lies about the agent or the list would otherwise get its lie signed. */
export function sameAsShown(shown, now, clock = Math.floor(Date.now() / 1000)) {
  if (Math.abs(now.now - clock) > 300) throw new Error("X Layer's time and the clock of this computer are more than 5 minutes apart. Nothing was signed.");
  const what = (s) => JSON.stringify([s.vault, s.ownerHash, ...["agent", "token", "list", "perPayment", "perDay", "maxListAge"].map((k) => String(s.rules[k]).toLowerCase())]);
  if (what(shown) !== what(now)) throw new Error("The vault is not as it was shown here. Nothing was signed. Look at it again first.");
  return now;
}
export function ownerCall(state, owner, fn, args, action) {
  if (owner.hash !== state.ownerHash) throw new Error("This key file is not of this vault's owner.");
  const at = { chainId: V.X_LAYER, vault: state.vault, nonce: state.ownerNonce, deadline: state.now + minutes * 60, action };
  return { to: state.vault, data: V.call(AgentVault, fn, [...args, V.approve(owner, at)]) };
}
export const setRulesCall = (state, owner, rules) => ownerCall(state, owner, "setRules", [rules], V.actions.setRules(rules));
export const withdrawCall = (state, owner, { to, amount, what = TOKEN.address }) => {
  if ([zeroAddress, state.vault, TOKEN.address, state.rules.list].some((a) => a.toLowerCase() === to.toLowerCase())) throw new Error("Money sent to that address is lost or comes nowhere. Give the address of a wallet.");
  if (amount <= 0n) throw new Error("Withdraw more than nothing.");
  return ownerCall(state, owner, "withdraw", [what, to, amount], V.actions.withdraw(what, to, amount));
};

// ---- a badge in an ordinary wallet that names the vault (src/VaultBadge.sol)

/** The vault's badge, as it stands in one block: { badge, number, holder, since, current }, with holder null when it has none. */
export async function readBadge(ask, badge, vault) {
  const { number: at } = await ask("eth_getBlockByNumber", ["latest", false]);
  const [[holder, since, , current], number] = await Promise.all([read(ask, BADGE, badge, "badgeOf", [vault], at), read(ask, BADGE, badge, "numberOf", [vault], at)]);
  return { badge, number, holder: holder === zeroAddress ? null : holder, since: Number(since), current };
}
const badgeAt = (state, { badge, number }) => ({ chainId: V.X_LAYER, badge, number, deadline: state.now + minutes * 60 });
/** What the wallet signs first, as eth_signTypedData_v4 takes it, and then the transaction that puts the badge in it, signed by the vault's owner too.
 *  Both from one `state` (readVault) and one `there` (readBadge). */
export function badgeAsk(state, there, wallet) {
  const { types, ...data } = V.badgeForWallet({ ...badgeAt(state, there), wallet: getAddress(wallet), vault: state.vault, ownerHash: state.ownerHash });
  const domain = [["name", "string"], ["version", "string"], ["chainId", "uint256"], ["verifyingContract", "address"]].map(([name, type]) => ({ name, type }));
  return JSON.stringify({ ...data, types: { EIP712Domain: domain, ...types } });
}
export function badgeCall(state, there, owner, wallet, walletSignature) {
  if (owner.hash !== state.ownerHash) throw new Error("This key file is not of this vault's owner.");
  // Some wallets end a signature with 0 or 1 where the contract wants 27 or 28.
  const last = /^0x[0-9a-f]{130}$/i.test(walletSignature) ? parseInt(walletSignature.slice(-2), 16) : 27, signature = last < 2 ? `${walletSignature.slice(0, -2)}${(last + 27).toString(16)}` : walletSignature;
  return { to: there.badge, data: V.call(BADGE, "claim", [state.vault, getAddress(wallet), signature, V.approveBadge(owner, { ...badgeAt(state, there), action: V.badgeActions.claim(state.vault, wallet) })]) };
}
/** The owner takes it back. */
export function dropBadgeCall(state, there, owner) {
  if (owner.hash !== state.ownerHash) throw new Error("This key file is not of this vault's owner.");
  return { to: there.badge, data: V.call(BADGE, "drop", [state.vault, V.approveBadge(owner, { ...badgeAt(state, there), action: V.badgeActions.drop(state.vault) })]) };
}
/** What a wallet shows of it: { name, description, image, attributes }. */
export const badgeLooks = async (ask, badge, vault) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob((await read(ask, BADGE, badge, "tokenURI", [BigInt(vault)])).split(",")[1]), (c) => c.charCodeAt(0))));

/** Did X Layer take exactly this withdrawal out of the vault, after `before` was read and up to `after`? true; false when everything the owner did
 *  in between is found and this isn't it; null when a node doesn't know it all (yet). */
export async function wasWithdrawn(ask, before, after, { to, amount, what = TOKEN.address }) {
  const word = (a) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`, last = Number(BigInt(after.block)); let found = 0n;
  for (let b = Number(BigInt(before.block)) + 1; b <= last; b += 100) {
    const logs = await ask("eth_getLogs", [{ address: before.vault, topics: [], fromBlock: toHex(b), toBlock: toHex(Math.min(b + 99, last)) }]);
    if (logs.some((l) => l.topics[0] === WITHDRAWN && l.topics[1] === word(what) && l.topics[2] === word(to) && BigInt(l.data) === amount)) return true;
    found += BigInt(logs.filter((l) => BY_OWNER.has(l.topics[0])).length);
  }
  return found >= after.ownerNonce - before.ownerNonce ? false : null;
}
export function changeOwnerCall(state, owner, next) {
  const action = V.actions.changeOwner(next.hash), at = { chainId: V.X_LAYER, vault: state.vault, nonce: state.ownerNonce, deadline: state.now + minutes * 60, action };
  return ownerCall(state, owner, "changeOwner", [next.publicKey, next.sign(V.ownerMessage(at))], action);
}
export const fundCall = (vault, amount) => ({ to: TOKEN.address, data: encodeFunctionData({ abi: token, functionName: "transfer", args: [vault, amount] }) });

// ---- dollars of another kind: they can come in by mistake, the agent can't pay with them, and the owner can take them out

export const OTHERS = [{ name: "the older USDT", address: getAddress("0x1e4a5963abfd975d8c9021ce480b42188849d41d") }, { name: "USDC", address: getAddress("0x74b7f16337b8972027f6196a17a631ac6de26d22") }]; // both with 6 decimals
/** Of each kind how much there is; null: not read. */
export const allOthers = (ask, state) => Promise.all(OTHERS.map(async (o) => ({ ...o, amount: await read(ask, token, o.address, "balanceOf", [state.vault], state.block).catch(() => null) })));
export const others = async (ask, state) => (await allOthers(ask, state)).filter((o) => o.amount > 0n);

// ---- paying, as the agent

/** An x402 payment out of the vault, as `payload` of an "exact" payment, and the call a facilitator makes with it. */
export async function payment(state, agent, { to, value, n, proof, seconds = 300, day = state.now }) {
  if (!Number.isInteger(n)) throw new Error("All of today's payments are used. The next ones start at midnight UTC.");
  const payload = await V.signPayment(agent, { chainId: V.X_LAYER, vault: state.vault, token: TOKEN, to, value, nonce: V.dayNonce(day, n), validAfter: state.now - 60, validBefore: state.now + seconds, proof });
  const a = payload.authorization;
  return { payload, call: { to: TOKEN.address, data: encodeFunctionData({ abi: token, functionName: "transferWithAuthorization", args: [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, payload.signature] }) } };
}

// ---- the check itself: X Layer's own ML-DSA-65, asked with a key and a signature of this moment

/** Three questions to X Layer about one message: signed well, one bit changed, another key. [{ id, valid }]; nothing is sent. */
export async function postQuantumCheck(ask, message = toHex("Only my key may change the rules.")) {
  const key = newOwner().key, signature = key.sign(message);
  const changed = message.slice(0, -1) + (parseInt(message.slice(-1), 16) ^ 1).toString(16);
  const one = async (id, pk, m) => {
    const said = await ask("eth_call", [V.askPrecompile(pk, signature, m), "latest"]);
    try { return { id, valid: V.precompileSays(said) }; } catch { throw new Error("X Layer gave no answer to this question."); }
  };
  return { key, signature, answers: await Promise.all([one("good", key.publicKey, message), one("changed", key.publicKey, changed), one("other", newOwner().key.publicKey, message)]) };
}

// ---- robbing one, with the agent's key in hand

const makeUp = () => privateKeyToAccount(generatePrivateKey()).address;
/** Every try is a call as a thief would send it; `numbered` ones need a free payment number `n`. `sellers`: [{ pay_to, proof }] of the list of now. `thief`: where the loot goes. */
export async function robberies(state, agent, { sellers, thief = makeUp(), from = makeUp(), n = 0 }) {
  const seller = sellers[0], { rules, balance } = state, small = rules.perPayment < 10_000n ? rules.perPayment : 10_000n;
  const mine = newOwner().key, open = { ...rules, perPayment: balance, perDay: 1000 };
  // Signed with a key that is really there, for this very vault: only it isn't the owner's.
  const asOwner = (fn, args, action) => ownerCall({ ...state, ownerHash: mine.hash }, mine, fn, args, action);
  const digest = keccak256(encodeAbiParameters([{ type: "address" }], [thief]));
  return [
    { id: "steal_all", numbered: true, label: "Pay everything to me", why: `You are not on the seller list${balance > rules.perPayment ? ", and it is more than one payment may be" : ""}.`, from, ...(await payment(state, agent, { to: thief, value: balance, n, proof: seller.proof })).call },
    { id: "steal_little", numbered: true, label: `Pay just ${dollars(small)} to me`, why: "You are not on the seller list. The proof of another seller doesn't fit you.", from, ...(await payment(state, agent, { to: thief, value: small, n, proof: seller.proof })).call },
    { id: "too_much", numbered: true, label: "Pay a listed seller far too much", why: `One payment may be ${dollars(rules.perPayment)} at most.`, from, ...(await payment(state, agent, { to: seller.pay_to, value: rules.perPayment + 1_000_000n, n, proof: seller.proof })).call },
    { id: "tomorrow", label: "Use tomorrow's payments today", why: "Only today's payment numbers count.", from, ...(await payment(state, agent, { to: seller.pay_to, value: small, n: 0, proof: seller.proof, day: state.now + V.DAY })).call },
    { id: "permit", label: "Let the vault sign a permit for me", why: "The vault signs for nothing but a payment inside the rules.", from, to: TOKEN.address, data: encodeFunctionData({ abi: token, functionName: "permit", args: [state.vault, thief, balance, BigInt(state.now + 600), await agent.sign({ hash: digest })] }) },
    { id: "rules", label: "Change the rules with a post-quantum key of my own", why: "X Layer checks the ML-DSA-65 signature, and the key is not the owner's.", from, ...asOwner("setRules", [open], V.actions.setRules(open)) },
    { id: "withdraw", label: "Withdraw it as if I were the owner", why: "Only the owner's ML-DSA-65 key can take money out.", from, ...asOwner("withdraw", [TOKEN.address, thief, balance], V.actions.withdraw(TOKEN.address, thief, balance)) },
    { id: "honest", numbered: true, label: `Pay a listed seller ${dollars(small)}`, why: "This is what the key is for.", honest: true, from, ...(await payment(state, agent, { to: seller.pay_to, value: small, n, proof: seller.proof })).call },
  ];
}
/** What X Layer would do with a call now: { through: true } or { through: false, said }. Nothing is sent. */
export async function simulate(ask, { from, to, data }) {
  try { await ask("eth_call", [{ from, to, data }, "latest"]); return { through: true }; } catch (e) {
    const said = reason(e);
    if (said === null) throw e; // the node didn't answer: that is no refusal
    return { through: false, said };
  }
}
/** The contract's own words in an RPC error, or null when it is not a refusal by a contract. */
export function reason(e) {
  const data = typeof e?.data === "string" ? e.data : e?.data?.data;
  if (/^0x[0-9a-f]{8,}$/i.test(data ?? "")) { try { const d = decodeErrorResult({ abi: ALL, data }); return d.errorName === "Error" ? String(d.args[0]) : d.errorName; } catch { return "refused"; } }
  return /revert/i.test(e?.message ?? "") ? e.message.replace(/^.*?reverted:?\s*/i, "") || "refused" : null;
}
/** A JSON-RPC client over fetch that tries the next node when one doesn't answer. An answer of the chain, also a refusal, is final. */
export function rpc(urls = ["https://rpc.xlayer.tech", "https://xlayerrpc.okx.com"], fetchImpl = (...a) => fetch(...a)) {
  let id = 0;
  return async (method, params) => {
    let last;
    for (const url of urls) {
      let j;
      try {
        const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(12_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        j = await res.json();
      } catch (e) { last = e; continue; }
      if (!j.error) return j.result;
      const e = Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data });
      if (reason(e) !== null) throw e;
      last = e;
    }
    // A browser says only "Failed to fetch" or "Load failed": that helps nobody.
    throw Object.assign(new Error(`X Layer didn't answer${last instanceof TypeError || !last?.message ? "" : ` (${last.message})`}. Try again in a moment.`), { cause: last });
  };
}
