// Puts the day's seller list on X Layer. x402 Doctor signs it (GET /api/v1/vault/list/next); this only sends what it gives, once it is
// sure that it is that: a publish() on the list contract, with no coins in it. The contract checks the rest.
//   node scripts/publish-list.mjs [--dry-run] [--patient]
// It ends well only when the list on chain is of today or yesterday and leaves out every seller that is blocked here: a list that stands
// still would stop every vault some days later. --patient: something just changed (a scan, the blocklist), so wait for the server to know.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decodeFunctionData } from "viem";
import { connect, fail, gasAccount, line, send, wait } from "./chain.mjs";

const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const { SellerList } = json("../out/contracts.json").contracts, { list } = json("../deployments.json").xlayer;
const URL_NEXT = process.env.VAULT_LIST_URL ?? "https://x402-doctor.fizzl.eu/api/v1/vault/list/next", cap = 200_000_000_000_000n; // 0.0002 OKB; it takes about 0.00001
const blocklist = createHash("sha256").update(JSON.stringify(Object.keys(json("../../../lib/seller-list-blocked.json")).sort())).digest("hex"); // as lib/vault-list.js
const day = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

const account = gasAccount(), client = await connect(), tries = process.argv.includes("--patient") ? 14 : 4;
let answer;
for (let i = 1; ; i++) {
  const res = await fetch(URL_NEXT, { signal: AbortSignal.timeout(30_000) }).catch((e) => ({ ok: false, status: e.message })), body = await res.json?.().catch(() => ({})) ?? {};
  const old = body.blocklist !== blocklist, last = i === tries;
  const not = !res.ok ? `x402 Doctor gave no list: ${body.message ?? res.status}` : old ? "x402 Doctor doesn't have the blocklist of this commit yet" : null;
  // The list on chain can be yesterday's because the server has not seen today's scan yet: then look again, and at the end that is fine.
  const soon = !not && body.current && body.on_chain.tested < day(0);
  if (!not && !(soon && !last && tries > 4)) { answer = body; break; }
  // Before the very first list there may be no scan that made one yet. Once there was one, a list that is gone is a fault.
  if (body.error === "no_file" && await client.readContract({ address: list, abi: SellerList.abi, functionName: "sequence" }) === 0n) {
    console.log("::notice::no scan has made a list for X Layer yet: nothing published"); process.exit(0);
  }
  if (last) fail(not);
  console.log(line(`${not ?? `the list on chain is of ${body.on_chain.tested}`}: looking again in a minute`));
  await wait(60);
}
if (answer.current) {
  const { sequence, total, tested } = answer.on_chain;
  if (!(tested >= day(1))) fail(`the list on chain is of ${tested}: vaults stop paying when it gets too old`);
  console.log(line(`up to date: version ${sequence}, ${total} sellers, tested ${tested}`)); process.exit(0);
}
const { to, data, value } = answer.transaction;
if (to.toLowerCase() !== list.toLowerCase() || value !== "0") fail("this is not a call to the list contract");
const { functionName, args } = decodeFunctionData({ abi: SellerList.abi, data });
if (functionName !== "publish") fail(`this is ${functionName}, not publish`);
const was = await client.readContract({ address: list, abi: SellerList.abi, functionName: "total" });
if (was >= 10 && args[2] < was / 2) console.log(`::warning::the seller list shrinks from ${was} to ${args[2]}`);
const tested = new Date(args[3] * 86_400_000).toISOString().slice(0, 10);
const sent = await send(client, account, { to: list, data }, { what: `version ${args[0]}, ${args[2]} sellers, tested ${tested}`, cap, dryRun: process.argv.includes("--dry-run") });
if (sent && !sent.receipt.logs.some((l) => l.address.toLowerCase() === list.toLowerCase())) fail("the list said nothing");
console.log(sent ? `published: version ${args[0]}, root ${args[1]}` : "dry run: nothing sent");
if (tested < day(1)) fail(`published without the blocked seller, but its scan is of ${tested}: vaults stop paying when it gets too old`);
