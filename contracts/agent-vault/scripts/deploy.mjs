// Puts the contracts on X Layer: the seller list (with the ML-DSA-65 key x402 Doctor has for it) and the factory (which makes the shared vault code).
//   node scripts/deploy.mjs --address     the account that pays the gas
//   node scripts/deploy.mjs <key hash> --dry-run     estimates, sends nothing
//   node scripts/deploy.mjs <key hash>               deploys, compares the code on chain, prints deployments.json
// <key hash>: key_hash of https://x402-doctor.fizzl.eu/api/v1/vault/list/key, read beforehand by whoever starts this. The two must be the same:
// with another key nobody could ever publish the list, and with somebody else's they could.
// Started by hand only (.github/workflows/agent-vault-deploy.yml). Nobody, this account included, has any power over the contracts after.
import { readFileSync, writeFileSync } from "node:fs";
import { encodeDeployData, getContractAddress, keccak256 } from "viem";
import { compile } from "../build.mjs";
import { connect, fail, gasAccount, send, wait } from "./chain.mjs";
import { KEY_URL, problems } from "./check.mjs";

const account = gasAccount(), dryRun = process.argv.includes("--dry-run"), cap = 2_000_000_000_000_000n; // 0.002 OKB each; it takes far less
if (process.argv.includes("--address")) { console.log(`gas account on X Layer: ${account.address}`); process.exit(0); }

const committed = JSON.parse(readFileSync(new URL("../out/contracts.json", import.meta.url), "utf8")), { contracts } = compile("src", { code: true }), { SellerList, AgentVaultFactory } = contracts;
if (committed.contracts.SellerList.bytecode !== SellerList.bytecode || committed.contracts.AgentVaultFactory.bytecode !== AgentVaultFactory.bytecode) fail("out/contracts.json is not what src/ gives");
const keyHash = process.argv.find((a) => /^0x[0-9a-f]{64}$/.test(a)) ?? fail("say which key: 0x and 64 hex");
const key = await (await fetch(KEY_URL)).json();
if ((key.public_key?.length ?? 0) !== 2 + 2 * 1952 || keccak256(key.public_key) !== keyHash) fail("that is not the key x402 Doctor has for the list now");

const client = await connect();
const list = await send(client, account, { data: encodeDeployData({ abi: SellerList.abi, bytecode: SellerList.bytecode, args: [keyHash] }) }, { what: "seller list", cap, dryRun });
const factory = await send(client, account, { data: AgentVaultFactory.bytecode }, { what: "factory and vault code", cap, dryRun });
if (dryRun) { console.log("dry run: nothing sent"); process.exit(0); }

const where = { list: list.address, factory: factory.address, code: getContractAddress({ from: factory.address, nonce: 1n }) };
let wrong;
for (let i = 0; i < 5; i++) { // a node can be some blocks behind
  wrong = await problems(where, { keyHash, contracts }).catch((e) => [e.shortMessage ?? e.message]);
  if (!wrong.length) break;
  await wait(10);
}
if (wrong.length) fail(`Don't use it. Deployed at ${JSON.stringify(where)}, but ${wrong.join("; ")}`);
const out = JSON.stringify({ xlayer: { ...where, block: Number(list.receipt.blockNumber), transactions: [list.hash, factory.hash] } }, null, 2) + "\n";
writeFileSync(new URL("../deployments.json", import.meta.url), out);
console.log(out);
