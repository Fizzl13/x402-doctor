// What the deploy, check and publish scripts share: X Layer, the account that pays the gas, and sending one transaction with a cap on its price.
// VAULT_GAS_KEY: 64 hex, a GitHub secret. It holds a little OKB for gas and has no other power: not over the list (that is the
// ML-DSA-65 key) and not over any vault.
import { createPublicClient, defineChain, fallback, formatEther, getContractAddress, http, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const URLS = (process.env.XLAYER_RPC_URLS ?? "https://rpc.xlayer.tech https://xlayerrpc.okx.com").split(" ");
export const xLayer = defineChain({ id: 196, name: "X Layer", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 }, rpcUrls: { default: { http: URLS } } });
// Words of a server or a node on one line: at the start of a line, "::" is an order to GitHub.
export const line = (s) => String(s).replace(/[\r\n\u2028\u2029]+/g, " ").slice(0, 500);
export const fail = (msg) => { console.error(`::error::${line(msg)}`); process.exit(1); };
export const wait = (seconds) => new Promise((r) => setTimeout(r, seconds * 1000 * (Number(process.env.TEST_SPEED) || 1)));

export function gasAccount(raw = process.env.VAULT_GAS_KEY) {
  const key = String(raw ?? "").trim().replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(key)) return fail("VAULT_GAS_KEY is not set, or not 64 hex characters");
  try { return privateKeyToAccount(`0x${key}`); } catch { return fail("VAULT_GAS_KEY is not a key"); }
}
const node = (transport) => createPublicClient({ chain: xLayer, transport });
// Every node by itself: what is checked must be so on all of them.
export const nodes = () => URLS.map((u) => node(http(u, { timeout: 20_000 })));
export async function connect() {
  const client = node(fallback(URLS.map((u) => http(u, { timeout: 20_000 }))));
  const id = await client.getChainId().catch((e) => fail(`X Layer doesn't answer: ${e.shortMessage ?? e.message}`));
  if (id !== xLayer.id) fail(`the server is on chain ${id}, not X Layer (${xLayer.id})`);
  return client;
}
// { to, data } or { data } (a new contract), at most `cap` wei for the gas. Dry run: the price only, null. Otherwise signed here, sent, and
// waited for: { hash, receipt, address }. The address of a new contract follows from the account and its number, not from what a node says.
export async function send(client, account, tx, { what, cap, dryRun = false }) {
  // Asked without a price: a price makes the node look at the balance, and a dry run may have none.
  const asked = await client.request({ method: "eth_estimateGas", params: [{ from: account.address, ...tx }] }).catch((e) => fail(`${what}: ${e.details ?? e.shortMessage ?? e.message}`));
  const gas = BigInt(asked) * 12n / 10n, gasPrice = (await client.getGasPrice()) * 2n;
  const balance = await client.getBalance({ address: account.address });
  console.log(line(`${what}: at most ${formatEther(gas * gasPrice)} OKB (gas ${gas}); ${account.address} has ${formatEther(balance)} OKB`));
  if (gas * gasPrice > cap) fail(`that is above the cap of ${formatEther(cap)} OKB`);
  if (dryRun) return null;
  if (balance < gas * gasPrice) fail(`not enough OKB on X Layer at ${account.address}`);
  const nonce = await client.getTransactionCount({ address: account.address, blockTag: "pending" });
  const signed = await account.signTransaction({ ...tx, chainId: xLayer.id, nonce, gas, gasPrice, type: "legacy" }), hash = keccak256(signed);
  console.log(`sending: https://www.oklink.com/x-layer/tx/${hash}`);
  // A node can take it and still answer with an error: whether it is in a block decides.
  const said = await client.sendRawTransaction({ serializedTransaction: signed }).then(() => null, (e) => e.details ?? e.shortMessage ?? e.message);
  if (said) console.log(line(`the node said: ${said}`));
  let receipt = null;
  for (let i = 0; i < 60 && !receipt; i++) { await wait(3); receipt = await client.getTransactionReceipt({ hash }).catch(() => null); }
  if (!receipt) fail(`${what}: not in a block after three minutes. Look at the link above before you try again`);
  if (receipt.status !== "success") fail(`${what}: in block ${receipt.blockNumber}, but it failed`);
  return { hash, receipt, address: tx.to ? null : getContractAddress({ from: account.address, nonce: BigInt(nonce) }) };
}
