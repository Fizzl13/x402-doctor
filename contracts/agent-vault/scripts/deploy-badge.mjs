// Puts VaultBadge on X Layer, next to the contracts that are there already (deployments.json), for vaults of that code.
//   node scripts/deploy-badge.mjs --dry-run     estimates, sends nothing
//   node scripts/deploy-badge.mjs               deploys, compares the code on chain, prints deployments.json
// Started by hand only (.github/workflows/vault-badge-deploy.yml). Nobody, this account included, has any power over the contract after.
import { readFileSync, writeFileSync } from "node:fs";
import { encodeDeployData, getContractAddress } from "viem";
import { compile } from "../build.mjs";
import { connect, fail, gasAccount, nodes, send, wait } from "./chain.mjs";
import { problems } from "./check.mjs";

const account = gasAccount(), dryRun = process.argv.includes("--dry-run"), cap = 2_000_000_000_000_000n; // 0.002 OKB; it takes far less
const file = new URL(process.env.VAULT_DEPLOYMENTS ?? "../deployments.json", import.meta.url), all = JSON.parse(readFileSync(file, "utf8")), where = all.xlayer;
if (where.badge) fail(`there is a badge contract already: ${where.badge}`);
const committed = JSON.parse(readFileSync(new URL("../out/contracts.json", import.meta.url), "utf8")), { contracts } = compile("src", { code: true }), { VaultBadge } = contracts;
if (committed.contracts.VaultBadge.bytecode !== VaultBadge.bytecode) fail("out/contracts.json is not what src/ gives");

const client = await connect();
// The vaults it is for must be there, with the code of src/.
const before = await problems(where, { contracts });
if (before.length) fail(before.join("; "));
// deployments.json only knows of a badge contract after a pull request. The chain knows at once.
for (const node of nodes()) {
  const n = await node.getTransactionCount({ address: account.address });
  if (await node.getTransactionCount({ address: account.address, blockTag: "pending" }) > n) fail("a transaction of this account is still on its way: it can be this very deployment. Look at the account on the explorer, and try again when it is in a block");
  for (let i = Math.max(0, n - 100); i < n; i++) {
    const badge = getContractAddress({ from: account.address, nonce: BigInt(i) });
    if (((await node.getCode({ address: badge })) ?? "0x") !== "0x" && !(await problems({ ...where, badge }, { contracts, clients: [node] })).length) fail(`there is a badge contract already, and deployments.json doesn't have it yet: ${badge}`);
  }
}
const made = await send(client, account, { data: encodeDeployData({ abi: VaultBadge.abi, bytecode: VaultBadge.bytecode, args: [where.code] }) }, { what: "badge", cap, dryRun });
if (dryRun) { console.log("dry run: nothing sent"); process.exit(0); }

where.badge = made.address; where.transactions.push(made.hash);
const out = JSON.stringify(all, null, 2) + "\n";
let wrong, silent;
for (let i = 0; i < 5; i++) { // a node can be some blocks behind
  try { wrong = await problems(where, { contracts }); silent = null; } catch (e) { silent = e; }
  if (!silent && !wrong.length) break;
  // No code at all: that node has not seen it yet, and that says nothing against the contract.
  if (!silent && wrong.every((w) => /\(0 bytes there/.test(w))) silent = new Error(wrong.join("; "));
  await wait(10);
}
if (silent) { console.log(out); fail(`It is there, but could not be compared (${silent.shortMessage ?? silent.message}). Don't deploy again: put the lines above in deployments.json and run scripts/check.mjs`); }
if (wrong.length) fail(`Don't use it. Deployed at ${made.address}, but ${wrong.join("; ")}`);
writeFileSync(file, out);
console.log(out);
console.log("Don't run this again. Put these lines in deployments.json with a pull request.");
