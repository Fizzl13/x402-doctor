// What a program needs around the contracts: the owner's ML-DSA-65 key and signatures, the agent's x402 payments, and the seller list.
// Used by the tests, the scripts and the page. No network in here.
import { createHash } from "node:crypto";
import { concatHex, encodeAbiParameters, encodeFunctionData, getAddress, getContractAddress, keccak256, parseSignature, stringToHex, toHex } from "viem";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

export const X_LAYER = 196;
export const USDT = { address: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", name: "USD₮0", version: "1", decimals: 6 };

const RULES = { type: "tuple", components: [{ name: "agent", type: "address" }, { name: "token", type: "address" }, { name: "list", type: "address" }, { name: "perPayment", type: "uint128" }, { name: "perDay", type: "uint32" }, { name: "maxListAge", type: "uint32" }] };
const PAYMENT = { type: "tuple", components: [{ name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }, { name: "proof", type: "bytes32[]" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" }, { name: "v", type: "uint8" }] };
const t = (...types) => types.map((type) => (typeof type === "string" ? { type } : type));
const enc = (types, values) => encodeAbiParameters(t(...types), values);

// ---- the owner

export function ownerKey(seed) { // 32 random bytes that only the owner has
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  return { publicKey: toHex(publicKey), hash: keccak256(toHex(publicKey)), sign: (message) => toHex(ml_dsa65.sign(hexBytes(message), secretKey)) };
}
const hexBytes = (h) => Uint8Array.from(h.slice(2).match(/../g) ?? [], (x) => parseInt(x, 16));

export const actions = {
  setRules: (rules) => keccak256(enc(["string", RULES], ["setRules", rules])),
  withdraw: (token, to, amount) => keccak256(enc(["string", "address", "address", "uint256"], ["withdraw", token, to, amount])),
  changeOwner: (newHash) => keccak256(enc(["string", "bytes32"], ["changeOwner", newHash])),
};
export const ownerMessage = ({ chainId, vault, nonce, deadline, action }) =>
  concatHex([stringToHex("fizzl-agent-vault/1:"), keccak256(enc(["uint256", "address", "uint256", "uint256", "bytes32"], [BigInt(chainId), vault, BigInt(nonce), BigInt(deadline), action]))]);
export const approve = (key, at) => ({ deadline: BigInt(at.deadline), publicKey: key.publicKey, signature: key.sign(ownerMessage(at)) });
export const createMessage = ({ chainId, factory, ownerHash, rules, salt }) =>
  concatHex([stringToHex("fizzl-agent-vault-create/1:"), keccak256(enc(["uint256", "address", "bytes32", RULES, "bytes32"], [BigInt(chainId), factory, ownerHash, rules, salt]))]);

/** Where the factory makes a vault (its vaultOf), without asking it. `code` is the factory's code(). */
export const vaultAddress = ({ factory, code, ownerHash, rules, salt }) => getContractAddress({
  opcode: "CREATE2", from: factory, salt: keccak256(enc(["bytes32", RULES, "bytes32"], [ownerHash, rules, salt])),
  bytecode: concatHex(["0x3d602d80600a3d3981f3363d3d373d3d3d363d73", code, "0x5af43d82803e903d91602b57fd5bf3"]),
});

// ---- the agent

export const DAY = 86400;
/** The nonce of today's payment number n (0, 1, 2 …): the only nonces the vault takes. */
export const dayNonce = (seconds, n) => toHex((BigInt(Math.floor(seconds / DAY)) << 32n) | BigInt(n), { size: 32 });
const TYPES = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] };

/** An x402 "exact" payload out of the vault: { signature, authorization }. `agent` is a viem account, `proof` the seller's (listOf). */
export async function signPayment(agent, { chainId, vault, token, to, value, nonce, validAfter, validBefore, proof }) {
  const message = { from: vault, to: getAddress(to), value: BigInt(value), validAfter: BigInt(validAfter), validBefore: BigInt(validBefore), nonce };
  const sig = parseSignature(await agent.signTypedData({ domain: { name: token.name, version: token.version, chainId, verifyingContract: token.address }, types: TYPES, primaryType: "TransferWithAuthorization", message }));
  const { from, ...payment } = message;
  return {
    signature: enc([PAYMENT], [{ ...payment, proof, r: sig.r, s: sig.s, v: Number(sig.v ?? 27n + BigInt(sig.yParity)) }]),
    authorization: { from, to: message.to, value: String(message.value), validAfter: String(message.validAfter), validBefore: String(message.validBefore), nonce },
  };
}

// ---- the seller list

const sha = (...parts) => createHash("sha256").update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();
/** { root, total, proof(address) } of a set of payout addresses. */
export function listOf(addresses) {
  const all = [...new Set(addresses.map((a) => getAddress(a).toLowerCase()))].sort();
  if (!all.length) return { root: toHex(0n, { size: 32 }), total: 0, sellers: [], proof: () => null };
  const levels = [all.map((a) => sha([0], hexBytes(a)))];
  while (levels.at(-1).length > 1) {
    const l = levels.at(-1), next = [];
    for (let i = 0; i < l.length; i += 2) next.push(i + 1 === l.length ? l[i] : sha([1], ...(Buffer.compare(l[i], l[i + 1]) < 0 ? [l[i], l[i + 1]] : [l[i + 1], l[i]])));
    levels.push(next);
  }
  return {
    root: toHex(levels.at(-1)[0]), total: all.length, sellers: all,
    proof(address) {
      let i = all.indexOf(String(address).toLowerCase());
      if (i < 0) return null;
      const out = [];
      for (const l of levels.slice(0, -1)) { const j = i ^ 1; if (j < l.length) out.push(toHex(l[j])); i >>= 1; }
      return out;
    },
  };
}
const listKeyMessage = (digest) => stringToHex(`agent-os-pq-attestation-v1:${digest.slice(2)}`);
export const listDigest = ({ chainId, list, sequence, root, total, scanDay }) =>
  toHex(sha(hexBytes(enc(["string", "uint256", "address", "uint64", "bytes32", "uint32", "uint32"], ["fizzl-seller-list/evm-1", BigInt(chainId), list, BigInt(sequence), root, total, scanDay]))));
export const listKeyDigest = ({ chainId, list, sequence, newHash }) =>
  toHex(sha(hexBytes(enc(["string", "uint256", "address", "uint64", "bytes32"], ["fizzl-seller-list-key/evm-1", BigInt(chainId), list, BigInt(sequence), newHash]))));
export const signDigest = (key, digest) => key.sign(listKeyMessage(digest));

export const call = (abi, functionName, args) => encodeFunctionData({ abi, functionName, args });
