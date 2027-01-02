// Is what stands on X Layer what src/ says? Compiles the sources and compares every byte, on every node it knows. Needs no key; anyone can run it:
//   node scripts/check.mjs
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getContractAddress, isAddressEqual, keccak256 } from "viem";
import { compile } from "../build.mjs";
import { fail, line, nodes } from "./chain.mjs";

export const KEY_URL = process.env.VAULT_KEY_URL ?? "https://x402-doctor.fizzl.eu/api/v1/vault/list/key";

// The key x402 Doctor has for the list now, as its hash. Without a whole key there is no hash: a comparison with nothing would always be right.
export async function doctorsKey() {
  const key = await (await fetch(KEY_URL)).json().catch(() => ({}));
  return key.public_key?.length === 2 + 2 * 1952 ? keccak256(key.public_key) : null;
}

// What is wrong, as sentences; [] = all as it should be. keyHash: the key the list must have (left out: not looked at).
export async function problems({ list, factory, code, badge }, { keyHash, clients = nodes(), contracts = compile("src", { code: true }).contracts } = {}) {
  const wrong = [];
  // The factory makes the vault code itself, as its first contract, and keeps its address in its own code.
  if (!isAddressEqual(code, getContractAddress({ from: factory, nonce: 1n }))) wrong.push("the vault code is not the one this factory made");
  const filled = ({ runtime, immutables }) => immutables.reduce((hex, { start, length }) => hex.slice(0, 2 + 2 * start) + code.slice(2).toLowerCase().padStart(2 * length, "0") + hex.slice(2 + 2 * (start + length)), runtime);
  for (const client of clients) {
    const at = client.transport.url;
    for (const [name, address] of [["SellerList", list], ["AgentVaultFactory", factory], ["AgentVault", code], ...(badge ? [["VaultBadge", badge]] : [])]) {
      const there = await client.getCode({ address }) ?? "0x";
      if (there.toLowerCase() !== filled(contracts[name])) wrong.push(`${name} at ${address} is not what src/ gives (${there.length / 2 - 1} bytes there, by ${at})`);
    }
    if (keyHash && !wrong.length && (await client.readContract({ address: list, abi: contracts.SellerList.abi, functionName: "keyHash" })) !== keyHash) wrong.push(`the list has another key, by ${at}`);
  }
  return wrong;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = new URL("../deployments.json", import.meta.url);
  if (!existsSync(file)) fail("there is no deployments.json: nothing is deployed yet");
  const where = JSON.parse(readFileSync(file, "utf8")).xlayer, keyHash = await doctorsKey();
  if (!keyHash) fail("x402 Doctor doesn't give its key now: nothing compared, try again later");
  const wrong = await problems(where, { keyHash });
  for (const w of wrong) console.error(line(w));
  if (wrong.length) process.exit(1);
  console.log(`The code at ${where.list} (seller list), ${where.factory} (factory)${where.badge ? `, ${where.badge} (badge)` : ""} and ${where.code} (vault) is what src/ gives, and the list has the key of x402 Doctor.`);
}
