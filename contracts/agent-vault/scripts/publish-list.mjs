// Puts the day's seller list on X Layer. x402 Doctor signs it (GET /api/v1/vault/list/next); this only sends what it gives, once it is
// sure that it is that: a publish() on the list contract, with no coins in it. The contract checks the rest.
//   node scripts/publish-list.mjs [--dry-run]
import { readFileSync } from "node:fs";
import { decodeFunctionData } from "viem";
import { connect, fail, gasAccount, send } from "./chain.mjs";

const { SellerList } = JSON.parse(readFileSync(new URL("../out/contracts.json", import.meta.url), "utf8")).contracts;
const { list } = JSON.parse(readFileSync(new URL("../deployments.json", import.meta.url), "utf8")).xlayer;
const url = process.env.VAULT_LIST_URL ?? "https://x402-doctor.fizzl.eu/api/v1/vault/list/next";

const account = gasAccount(), chain = await connect();
const ask = async () => {
  for (let i = 0; ; i++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) }).catch((e) => ({ ok: false, status: e.message, json: async () => ({}) })), body = await res.json().catch(() => ({}));
    if (res.ok) return body;
    if (i === 4) fail(`x402 Doctor gave no list: ${body.message ?? res.status}`);
    await new Promise((r) => setTimeout(r, 30_000));
  }
};
const answer = await ask();
if (answer.current) { console.log(`up to date: version ${answer.on_chain.sequence}, ${answer.on_chain.total} sellers, tested ${answer.on_chain.tested}`); process.exit(0); }
const { to, data, value } = answer.transaction;
if (to.toLowerCase() !== list.toLowerCase() || value !== "0") fail("this is not a call to the list contract");
const { functionName, args } = decodeFunctionData({ abi: SellerList.abi, data });
if (functionName !== "publish") fail(`this is ${functionName}, not publish`);
const read = (functionName) => chain.client.readContract({ address: list, abi: SellerList.abi, functionName });
const was = await read("total");
if (was >= 10 && args[2] < was / 2) console.log(`::warning::the seller list shrinks from ${was} to ${args[2]}`);
const receipt = await send(chain, account, { to: list, data }, { what: `version ${args[0]}, ${args[2]} sellers, tested ${answer.next.tested}`, dryRun: process.argv.includes("--dry-run") });
if (receipt && !receipt.logs.some((l) => l.address.toLowerCase() === list.toLowerCase())) fail("the list said nothing");
console.log(receipt ? `published: version ${args[0]}, root ${args[1]}` : "dry run: nothing sent");
