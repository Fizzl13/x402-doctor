// Do the public nodes payment-rail.js reads still answer the way it needs? Read-only: one recent payment per network that
// somebody else made, and what the code says about it.
//
//   node live-chain.mjs [folder with payment-rail.js]      default: this repository's lib. Behind a proxy: NODE_USE_ENV_PROXY=1
//
// For every node: that payment is "landed" with its own transaction; the same one for another amount is "never" (its nonce
// went to another transfer); an unused authorization is "never" long after validBefore and "open" before it.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const lib = path.resolve(process.argv[2] || fileURLToPath(new URL("../../../../lib", import.meta.url)));
const { createRail, RPCS } = await import(pathToFileURL(path.join(lib, "payment-rail.js")));
const { NETWORKS } = createRequire(import.meta.url)("../../../../lib/networks");
const USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5"; // AuthorizationUsed(address,bytes32)
const hex = (n) => `0x${n.toString(16)}`;

async function look(network, url) {
  const said = [], asset = NETWORKS[network]?.usdc;
  const ask = async (method, params) => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(8000) });
    const { result, error } = await res.json();
    if (error) throw new Error(`${method}: ${error.message}`);
    return result;
  };
  try {
    if (!asset) throw new Error("no stablecoin for this network in lib/networks.js");
    const head = Number(await ask("eth_blockNumber", []));
    // Some nodes read 100 blocks at a time, so back in steps of that; a quiet network may have none.
    let used;
    for (let step = 0; step < 30 && !used; step++) [used] = await ask("eth_getLogs", [{ address: asset, topics: [USED], fromBlock: hex(head - step * 100 - 99), toBlock: hex(head - step * 100) }]);
    const rail = createRail({ rpcs: { [network]: [url] }, timeoutMs: 8000, log: { warn: (m) => said.push(m) } });
    const now = Math.floor(Date.now() / 1000), word = (c) => `0x${c.repeat(20)}`;
    const unused = { network, asset: asset.toLowerCase(), from: word("a1"), to: word("b2"), value: "10000", nonce: `0x${"ab".repeat(32)}` };
    const late = await rail.outcome({ ...unused, validBefore: now - 300 }, (now - 600) * 1000);
    const still = await rail.outcome({ ...unused, validBefore: now + 300 }, now * 1000);
    let good = late.state === "never" && still.state === "open";
    const text = [`expired: ${late.state}`, `valid: ${still.state}`];
    if (used) {
      const receipt = await ask("eth_getTransactionReceipt", [used.transactionHash]);
      const transfer = receipt.logs.find((l) => Number(l.logIndex) === Number(used.logIndex) + 1);
      const block = Number((await ask("eth_getBlockByNumber", [used.blockNumber, false])).timestamp);
      const payment = { ...unused, from: `0x${used.topics[1].slice(26)}`, to: `0x${transfer.topics[2].slice(26)}`, value: BigInt(transfer.data).toString(), nonce: used.topics[2], validBefore: block + 200 };
      const real = await rail.outcome(payment, (block - 20) * 1000);
      const other = await rail.outcome({ ...payment, value: String(BigInt(payment.value) + 1n) }, (block - 20) * 1000);
      good &&= real.state === "landed" && real.tx === used.transactionHash && ["never", "open"].includes(other.state);
      text.push(`paid: ${real.state}`, `other amount: ${other.state}`); // "open" when that payment is less than a minute old: the margin
    } else text.push("no payment in its last 3,000 blocks to read");
    return { network, url, good, text: [...text, ...said].join(", ") };
  } catch (err) { return { network, url, good: false, text: [err.message.slice(0, 140), ...said].join(", ") }; }
}
const looks = await Promise.all(Object.entries(RPCS).flatMap(([network, urls]) => urls.map((url) => look(network, url))));
for (const l of looks) console.log(`${l.good ? "good" : "BAD "} ${l.network} ${new URL(l.url).host}: ${l.text}`);
// One node may be down: the code goes on to the next. A network without a good one can't be read at all.
const lost = Object.keys(RPCS).filter((n) => !looks.some((l) => l.network === n && l.good));
if (lost.length) console.log(`no node can be read for: ${lost.join(", ")}`);
process.exit(lost.length ? 1 : 0);
