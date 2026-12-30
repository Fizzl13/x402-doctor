// The page /vault on this machine, with X Layer replaced by the EVM in memory: to try it by hand or with a browser script. Not a test itself.
//   node tests/page-server.mjs [port] [--not-deployed]      then http://127.0.0.1:4610/vault
// JSON-RPC for the page and for a stand-in wallet is at /rpc; the browser has to be told to use it instead of rpc.xlayer.tech.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { bytesToHex, createAddressFromString } from "@ethereumjs/util";
import { keccak256, toHex } from "viem";
import * as V from "../vault.mjs";
import { AgentVaultFactory, HOME, MockToken, usd, world } from "./world.mjs";

const port = Number(process.argv[2]) || 4610, deployed = !process.argv.includes("--not-deployed");
const w = await world({ rules: { perPayment: usd(0.01), perDay: 3 } });
w.now = Math.floor(Date.now() / 1000);
const code = (await w.call(AgentVaultFactory, w.factory, "code")).result;
await w.publish({ sequence: 2, scanDay: Math.floor(w.now / V.DAY) });
await w.call(MockToken, w.token, "mint", [HOME, usd(100)]);
const sent = new Map();
let turn = Promise.resolve();
const answer = async (method, [a]) => {
  w.now = Math.floor(Date.now() / 1000);
  const at = a && createAddressFromString, state = w.evm.stateManager;
  if (method === "eth_chainId") return "0xc4";
  if (method === "eth_requestAccounts") return [HOME];
  if (method === "wallet_switchEthereumChain") return null;
  if (method === "eth_getBlockByNumber") return { number: toHex(sent.size + 1), timestamp: toHex(w.now) };
  if (method === "eth_getCode") return bytesToHex(await state.getCode(at(a)));
  if (method === "eth_getBalance") return toHex((await state.getAccount(at(a)))?.balance ?? 0n);
  if (method === "eth_getTransactionReceipt") return sent.get(a) ?? null;
  const send = method === "eth_sendTransaction";
  if (!send && method !== "eth_call") throw Object.assign(new Error(`no ${method} here`), { code: -32601 });
  if (!send) await state.checkpoint();
  const r = await w.raw(a.to, a.data, a.from ? { caller: createAddressFromString(a.from), origin: createAddressFromString(a.from) } : {}), data = bytesToHex(r.execResult.returnValue);
  if (!send) await state.revert();
  if (send) { const hash = keccak256(toHex(`${sent.size}${a.data}`)); sent.set(hash, { status: r.execResult.exceptionError ? "0x0" : "0x1" }); return hash; }
  if (r.execResult.exceptionError) throw Object.assign(new Error("execution reverted"), { code: 3, data });
  return data;
};
const PUBLIC = new URL("../../../public/", import.meta.url);
const list = () => ({
  on_chain: { network: "eip155:196", list: w.list, sequence: 2, root: w.sellers.root, total: w.sellers.total, tested: new Date().toISOString().slice(0, 10) }, token: V.USDT.address, known: true,
  factory: w.factory, vault_code: code, demo: { vault: w.vault, agent_key: `0x${"b2".repeat(32)}` }, sellers: w.sellers.sellers.map((s) => ({ pay_to: s, hosts: ["shop.example"], proof: w.sellers.proof(s) })), off: [],
});
const TYPES = { html: "text/html", js: "text/javascript", css: "text/css", woff2: "font/woff2", webp: "image/webp", jpg: "image/jpeg" };
createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://x"), json = (status, body) => { res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "*" }); res.end(JSON.stringify(body)); };
  if (pathname === "/api/v1/vault/list") return deployed ? json(200, list()) : json(503, { error: "not_deployed", message: "There is no seller list on X Layer yet." });
  if (pathname === "/rpc") {
    if (req.method === "OPTIONS") return json(200, {});
    let text = ""; for await (const c of req) text += c;
    const { id, method, params = [] } = JSON.parse(text);
    try { return json(200, { jsonrpc: "2.0", id, result: await (turn = turn.catch(() => {}).then(() => answer(method, params))) }); } catch (e) { return json(200, { jsonrpc: "2.0", id, error: { code: e.code ?? -32000, message: e.message, data: e.data } }); }
  }
  const file = new URL(`.${pathname === "/vault" ? "/vault.html" : pathname}`, PUBLIC);
  if (!file.href.startsWith(PUBLIC.href) || !existsSync(file) || pathname === "/") { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": TYPES[pathname === "/vault" ? "html" : pathname.split(".").pop()] ?? "application/octet-stream" }); res.end(readFileSync(file));
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/vault  demo vault ${w.vault}`));
