// What a program needs around the contracts: the owner's ML-DSA-65 key and signatures, the agent's x402 payments, and the seller list.
// Used by the tests, the scripts and the page. No network in here, and nothing that a browser lacks.
import { concatHex, encodeAbiParameters, encodeFunctionData, getAddress, getContractAddress, keccak256, parseSignature, sha256, stringToHex, toHex } from "viem";
import * as sdk from "./xlayer-pqc/ml-dsa/index.js"; // X Layer's own post-quantum SDK, unchanged (xlayer-pqc/README.md)

export const X_LAYER = 196;
export const USDT = { address: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", name: "USD₮0", version: "1", decimals: 6 };

/** Where X Layer checks ML-DSA-65: public key, signature and message in, 32 bytes with 1 or 0 out. */
export const PRECOMPILE = getAddress(sdk.ML_DSA_PRECOMPILE_ADDRESS_HEX);
/** The question to it, as an eth_call; and its answer, true or false. Anything else than a 1 or a 0 throws. */
export const askPrecompile = (publicKey, signature, message) => sdk.ethCallRequest(sdk.encodeVerifyInput(sdk.fromHex(publicKey), sdk.fromHex(signature), sdk.fromHex(message)));
export const precompileSays = (output) => sdk.decodeOutput(output);

const RULES = { type: "tuple", components: [{ name: "agent", type: "address" }, { name: "token", type: "address" }, { name: "list", type: "address" }, { name: "perPayment", type: "uint128" }, { name: "perDay", type: "uint32" }, { name: "maxListAge", type: "uint32" }] };
const PAYMENT = { type: "tuple", components: [{ name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }, { name: "proof", type: "bytes32[]" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" }, { name: "v", type: "uint8" }] };
const t = (...types) => types.map((type) => (typeof type === "string" ? { type } : type));
const enc = (types, values) => encodeAbiParameters(t(...types), values);

// ---- the owner

/** `seed`: 32 random bytes that only the owner has, and must keep. Without them there is no way to the money. */
export function ownerKey(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error("ownerKey needs a seed of 32 bytes: keep it, it is the only way to the vault");
  const { publicKey, secretKey } = sdk.keygenFromSeed(seed);
  return { publicKey: toHex(publicKey), hash: keccak256(toHex(publicKey)), sign: (message) => toHex(sdk.sign(secretKey, hexBytes(message))) };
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

// ---- the badge (VaultBadge): the vault's owner and an ordinary wallet sign for each other

export const badgeActions = {
  claim: (vault, wallet) => keccak256(enc(["string", "address", "address"], ["claim", vault, wallet])),
  drop: (vault) => keccak256(enc(["string", "address"], ["drop", vault])),
};
export const badgeMessage = ({ chainId, badge, number, deadline, action }) =>
  concatHex([stringToHex("fizzl-vault-badge/1:"), keccak256(enc(["uint256", "address", "uint256", "uint256", "bytes32"], [BigInt(chainId), badge, BigInt(number), BigInt(deadline), action]))]);
export const approveBadge = (key, at) => ({ deadline: BigInt(at.deadline), publicKey: key.publicKey, signature: key.sign(badgeMessage(at)) });
/** What the wallet signs, as EIP-712 data: for eth_signTypedData_v4, or an account of viem. */
export const badgeForWallet = ({ chainId, badge, wallet, vault, ownerHash, number, deadline }) => ({
  domain: { name: "Fizzl Vault Badge", version: "1", chainId, verifyingContract: badge }, primaryType: "Badge",
  types: { Badge: [["statement", "string"], ["wallet", "address"], ["vault", "address"], ["ownerKey", "bytes32"], ["number", "uint256"], ["deadline", "uint256"]].map(([name, type]) => ({ name, type })) },
  message: { statement: "Put a badge in this wallet that names my agent vault. Everybody can see it. It moves no money and can't be transferred.", wallet, vault, ownerKey: ownerHash, number: String(number), deadline: String(deadline) },
});

// ---- the agent

export const DAY = 86400;
/** The nonce of today's payment number n (0, 1, 2 …): the only nonces the vault takes. */
export const dayNonce = (seconds, n) => {
  if (!Number.isInteger(n) || n < 0 || n >= 2 ** 32) throw new Error("a payment number is 0 to 2^32 - 1");
  return toHex((BigInt(Math.floor(seconds / DAY)) << 32n) | BigInt(n), { size: 32 });
};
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

/** { root, total, proof(address) } of a set of payout addresses. */
export function listOf(addresses) {
  const all = [...new Set(addresses.map((a) => getAddress(a).toLowerCase()))].sort();
  if (!all.length) return { root: toHex(0n, { size: 32 }), total: 0, sellers: [], proof: () => null };
  const levels = [all.map((a) => sha256(concatHex(["0x00", a])))];
  while (levels.at(-1).length > 1) {
    const l = levels.at(-1), next = [];
    for (let i = 0; i < l.length; i += 2) next.push(i + 1 === l.length ? l[i] : sha256(concatHex(["0x01", ...[l[i], l[i + 1]].sort()])));
    levels.push(next);
  }
  return {
    root: levels.at(-1)[0], total: all.length, sellers: all,
    proof(address) {
      let i = all.indexOf(String(address).toLowerCase());
      if (i < 0) return null;
      const out = [];
      for (const l of levels.slice(0, -1)) { const j = i ^ 1; if (j < l.length) out.push(l[j]); i >>= 1; }
      return out;
    },
  };
}
const listKeyMessage = (digest) => stringToHex(`agent-os-pq-attestation-v1:${digest.slice(2)}`);
export const listDigest = ({ chainId, list, sequence, root, total, scanDay }) =>
  sha256(enc(["string", "uint256", "address", "uint64", "bytes32", "uint32", "uint32"], ["fizzl-seller-list/evm-1", BigInt(chainId), list, BigInt(sequence), root, total, scanDay]));
export const listKeyDigest = ({ chainId, list, sequence, newHash }) =>
  sha256(enc(["string", "uint256", "address", "uint64", "bytes32"], ["fizzl-seller-list-key/evm-1", BigInt(chainId), list, BigInt(sequence), newHash]));
export const signDigest = (key, digest) => key.sign(listKeyMessage(digest));

export const call = (abi, functionName, args) => encodeFunctionData({ abi, functionName, args });
