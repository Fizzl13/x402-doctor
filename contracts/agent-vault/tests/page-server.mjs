// The page /vault on this machine, with X Layer replaced by the EVM in memory: to try it by hand or with a browser script. Not a test itself.
//   node tests/page-server.mjs [port] [--not-deployed] [--no-sender]      then http://127.0.0.1:4610/vault
// JSON-RPC for the page and for a stand-in wallet is at /rpc; the browser has to be told to use it instead of rpc.xlayer.tech.
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import * as V from "../vault.mjs";
import { chain, listAnswer } from "./chain.mjs";
import { AgentVaultFactory, HOME, MockToken, usd, world } from "./world.mjs";

const port = Number(process.argv[2]) || 4610, deployed = !process.argv.includes("--not-deployed");
const w = await world({ rules: { perPayment: usd(0.01), perDay: 3 } });
w.now = Math.floor(Date.now() / 1000);
const code = (await w.call(AgentVaultFactory, w.factory, "code")).result;
await w.publish({ sequence: 2, scanDay: Math.floor(w.now / V.DAY) });
await w.call(MockToken, w.token, "mint", [HOME, usd(100)]);
const answer = chain(w);
// The real lib/vault-send.js, with a key made for this run. Needs the packages of the repository's root too.
const KEY = `0x${"5a".repeat(32)}`, { createVaultSend, SendError } = createRequire(import.meta.url)("../../../lib/vault-send.js");
const node = async (_url, init) => { const { id, method, params } = JSON.parse(init.body); if (method === "eth_getBalance") return Response.json({ id, result: "0x38d7ea4c68000" }); try { return Response.json({ id, result: await answer(method, params) }); } catch (e) { return Response.json({ id, error: { code: e.code ?? -32000, message: e.message, data: e.data } }); } };
const sender = createVaultSend({ env: process.argv.includes("--no-sender") ? {} : { VAULT_SEND_KEY: KEY }, fetchImpl: node, contracts: { factory: w.factory, list: w.list, code, badge: w.badge } });
const PUBLIC = new URL("../../../public/", import.meta.url);
const list = () => listAnswer(w, code);
const TYPES = { html: "text/html", js: "text/javascript", css: "text/css", woff2: "font/woff2", webp: "image/webp", jpg: "image/jpeg", svg: "image/svg+xml" };
createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://x"), json = (status, body) => { res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "*" }); res.end(JSON.stringify(body)); };
  if (pathname === "/api/v1/vault/list") return deployed ? json(200, list()) : json(503, { error: "not_deployed", message: "There is no seller list on X Layer yet." });
  if (pathname === "/api/v1/vault/send") {
    if (req.method === "GET") return json(200, await sender.status());
    let text = ""; for await (const c of req) text += c;
    try { return json(200, await sender.send(JSON.parse(text), "me")); } catch (e) { return json(e instanceof SendError ? e.status : 500, { error: e.code, message: e.message }); }
  }
  if (pathname === "/rpc") {
    if (req.method === "OPTIONS") return json(200, {});
    let text = ""; for await (const c of req) text += c;
    const { id, method, params = [] } = JSON.parse(text);
    try { return json(200, { jsonrpc: "2.0", id, result: await answer(method, params) }); } catch (e) { return json(200, { jsonrpc: "2.0", id, error: { code: e.code ?? -32000, message: e.message, data: e.data } }); }
  }
  const file = new URL(`.${pathname === "/vault" ? "/vault.html" : pathname}`, PUBLIC);
  if (!file.href.startsWith(PUBLIC.href) || !existsSync(file) || pathname === "/") { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": TYPES[pathname === "/vault" ? "html" : pathname.split(".").pop()] ?? "application/octet-stream" }); res.end(readFileSync(file));
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/vault  demo vault ${w.vault}`));
