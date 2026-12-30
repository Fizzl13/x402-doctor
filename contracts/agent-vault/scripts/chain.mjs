// What the deploy and publish scripts share: X Layer, the account that pays the gas, and sending one transaction with a cap on its price.
// VAULT_GAS_KEY: 64 hex, a GitHub secret. It holds a little OKB for gas and has no other power: not over the list (that is the
// ML-DSA-65 key) and not over any vault.
import { createPublicClient, createWalletClient, defineChain, fallback, formatEther, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const xLayer = defineChain({ id: 196, name: "X Layer", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.xlayer.tech", "https://xlayerrpc.okx.com"] } } });
export const FEE_CAP = 2_000_000_000_000_000n; // wei: 0.002 OKB for one transaction; a deployment takes far less
export const fail = (msg) => { console.error(`::error::${msg}`); process.exit(1); };

export function gasAccount(raw = process.env.VAULT_GAS_KEY) {
  const key = String(raw ?? "").trim().replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(key)) return fail("VAULT_GAS_KEY is not set, or not 64 hex characters");
  return privateKeyToAccount(`0x${key}`);
}
export async function connect(transport = fallback(xLayer.rpcUrls.default.http.map((u) => http(u, { timeout: 20_000 })))) {
  const client = createPublicClient({ chain: xLayer, transport });
  const id = await client.getChainId();
  if (id !== xLayer.id) fail(`the server is on chain ${id}, not X Layer (${xLayer.id})`);
  return { client, transport };
}
// { to, data } or { data } (a new contract). Dry run: the price only. Otherwise sent once, and waited for.
export async function send({ client, transport }, account, tx, { what, dryRun = false }) {
  // Asked without a price: a price makes the node look at the balance, and a dry run may have none.
  const asked = await client.request({ method: "eth_estimateGas", params: [{ from: account.address, ...tx }] }).catch((e) => fail(`${what}: ${e.details ?? e.shortMessage ?? e.message}`));
  const gas = BigInt(asked) * 12n / 10n, gasPrice = (await client.getGasPrice()) * 2n;
  const balance = await client.getBalance({ address: account.address });
  console.log(`${what}: at most ${formatEther(gas * gasPrice)} OKB (gas ${gas}); ${account.address} has ${formatEther(balance)} OKB`);
  if (gas * gasPrice > FEE_CAP) fail(`that is above the cap of ${formatEther(FEE_CAP)} OKB`);
  if (dryRun) return null;
  if (balance < gas * gasPrice) fail(`not enough OKB on X Layer at ${account.address}`);
  const wallet = createWalletClient({ account, chain: xLayer, transport });
  const hash = await wallet.sendTransaction({ ...tx, gas, gasPrice, type: "legacy" });
  console.log(`sent: https://www.oklink.com/x-layer/tx/${hash}`);
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== "success") fail(`${what}: in block ${receipt.blockNumber}, but it failed`);
  return receipt;
}
