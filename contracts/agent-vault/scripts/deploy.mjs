// Puts the contracts on X Layer: the seller list (with the ML-DSA-65 key x402 Doctor has for it) and the factory (which makes the shared vault code).
//   node scripts/deploy.mjs --address     the account that pays the gas
//   node scripts/deploy.mjs <key hash> --dry-run     estimates, sends nothing
//   node scripts/deploy.mjs <key hash>               deploys, checks the code on chain, prints deployments.json
// <key hash>: key_hash of https://x402-doctor.fizzl.eu/api/v1/vault/list/key, read beforehand by whoever starts this. The two must be the same:
// with another key nobody could ever publish the list, and with somebody else's they could.
// Started by hand only (.github/workflows/agent-vault-deploy.yml). Nobody, this account included, has any power over the contracts after.
import { readFileSync, writeFileSync } from "node:fs";
import { encodeDeployData, getAddress, keccak256 } from "viem";
import { compile } from "../build.mjs";
import { connect, fail, gasAccount, send } from "./chain.mjs";

const account = gasAccount(), dryRun = process.argv.includes("--dry-run");
if (process.argv.includes("--address")) { console.log(`gas account on X Layer: ${account.address}`); process.exit(0); }

const committed = JSON.parse(readFileSync(new URL("../out/contracts.json", import.meta.url), "utf8")), { SellerList, AgentVaultFactory, AgentVault } = compile().contracts;
if (committed.contracts.SellerList.bytecode !== SellerList.bytecode || committed.contracts.AgentVaultFactory.bytecode !== AgentVaultFactory.bytecode) fail("out/contracts.json is not what src/ gives");
const keyHash = process.argv.find((a) => /^0x[0-9a-f]{64}$/.test(a)) ?? fail("say which key: 0x and 64 hex");
const key = await (await fetch(process.env.VAULT_KEY_URL ?? "https://x402-doctor.fizzl.eu/api/v1/vault/list/key")).json();
if ((key.public_key?.length ?? 0) !== 2 + 2 * 1952 || keccak256(key.public_key) !== keyHash) fail("that is not the key x402 Doctor has for the list now");

const chain = await connect(), { client } = chain;
const list = await send(chain, account, { data: encodeDeployData({ abi: SellerList.abi, bytecode: SellerList.bytecode, args: [keyHash] }) }, { what: "seller list", dryRun });
const factory = await send(chain, account, { data: AgentVaultFactory.bytecode }, { what: "factory and vault code", dryRun });
if (dryRun) { console.log("dry run: nothing sent"); process.exit(0); }

// What stands there is what was meant.
const read = (address, abi, functionName) => client.readContract({ address, abi, functionName, blockNumber: factory.blockNumber });
const code = await read(factory.contractAddress, AgentVaultFactory.abi, "code");
if ((await read(list.contractAddress, SellerList.abi, "keyHash")) !== keyHash) fail("the list on chain has another key");
if (((await client.getCode({ address: code }))?.length ?? 0) / 2 - 1 !== AgentVault.size) fail("the vault code on chain has another size");
const out = JSON.stringify({ xlayer: { list: getAddress(list.contractAddress), factory: getAddress(factory.contractAddress), code: getAddress(code), block: Number(list.blockNumber), transactions: [list.transactionHash, factory.transactionHash] } }, null, 2) + "\n";
writeFileSync(new URL("../deployments.json", import.meta.url), out);
console.log(out);
