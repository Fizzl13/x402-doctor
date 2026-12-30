// Puts the contracts on X Layer: the seller list (with x402 Doctor's ML-DSA-65 key) and the factory (which makes the shared vault code).
//   node scripts/deploy.mjs --address     the account that pays the gas
//   node scripts/deploy.mjs --dry-run     estimates, sends nothing
//   node scripts/deploy.mjs               deploys, checks the code on chain, prints deployments.json
// Started by hand only (.github/workflows/agent-vault-deploy.yml). Nobody, this account included, has any power over the contracts after.
import { readFileSync, writeFileSync } from "node:fs";
import { encodeDeployData, getAddress, keccak256, toHex } from "viem";
import { compile } from "../build.mjs";
import { connect, fail, gasAccount, send } from "./chain.mjs";

// keccak256 of x402 Doctor's ML-DSA-65 public key (https://x402-doctor.fizzl.eu/.well-known/fizzl-pq-keys.json), as read on 30 December 2026.
export const LIST_KEY_HASH = "0x646d19634d92ac555b47826403bc5480b2297df8346e26da35f62bb47e47398a";

const account = gasAccount(), dryRun = process.argv.includes("--dry-run");
if (process.argv.includes("--address")) { console.log(`gas account on X Layer: ${account.address}`); process.exit(0); }

const committed = JSON.parse(readFileSync(new URL("../out/contracts.json", import.meta.url), "utf8")), { SellerList, AgentVaultFactory, AgentVault } = compile().contracts;
if (committed.contracts.SellerList.bytecode !== SellerList.bytecode || committed.contracts.AgentVaultFactory.bytecode !== AgentVaultFactory.bytecode) fail("out/contracts.json is not what src/ gives");
const res = await fetch("https://x402-doctor.fizzl.eu/.well-known/fizzl-pq-keys.json");
const key = (await res.json()).keys?.find((k) => k.status === "current")?.publicKeyBase64Url ?? "";
if (keccak256(toHex(Buffer.from(key, "base64url"))) !== LIST_KEY_HASH) fail("x402 Doctor's published key is not the one named here: look first");

const chain = await connect(), { client } = chain;
const list = await send(chain, account, { data: encodeDeployData({ abi: SellerList.abi, bytecode: SellerList.bytecode, args: [LIST_KEY_HASH] }) }, { what: "seller list", dryRun });
const factory = await send(chain, account, { data: AgentVaultFactory.bytecode }, { what: "factory and vault code", dryRun });
if (dryRun) { console.log("dry run: nothing sent"); process.exit(0); }

// What stands there is what was meant.
const read = (address, abi, functionName) => client.readContract({ address, abi, functionName, blockNumber: factory.blockNumber });
const code = await read(factory.contractAddress, AgentVaultFactory.abi, "code");
if ((await read(list.contractAddress, SellerList.abi, "keyHash")) !== LIST_KEY_HASH) fail("the list on chain has another key");
if (((await client.getCode({ address: code }))?.length ?? 0) / 2 - 1 !== AgentVault.size) fail("the vault code on chain has another size");
const out = JSON.stringify({ xlayer: { list: getAddress(list.contractAddress), factory: getAddress(factory.contractAddress), code: getAddress(code), block: Number(list.blockNumber), transactions: [list.transactionHash, factory.transactionHash] } }, null, 2) + "\n";
writeFileSync(new URL("../deployments.json", import.meta.url), out);
console.log(out);
