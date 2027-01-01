// A vault in an EVM in memory, a made-up shop and the agent's file: what cli.spec.mjs runs the program against, also in a process of its own.
import { writeFileSync } from "node:fs";
import { FIZZL_PAY } from "../agent.mjs";
import * as V from "../vault.mjs";
import { chain, listAnswer } from "./chain.mjs";
import { AgentVaultFactory, MockToken, SHOP, SHOP2, T0, usd, world } from "./world.mjs";

export const KEY = `0x${"b2".repeat(32)}`;
export const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64"), unb64 = (s) => JSON.parse(Buffer.from(s, "base64").toString());
export const xlayer = (over = {}) => ({ scheme: "exact", network: "eip155:196", asset: V.USDT.address, amount: "10000", payTo: SHOP, maxTimeoutSeconds: 60, extra: { name: "USD₮0", version: "1" }, ...over });
export const base = { scheme: "exact", network: "eip155:8453", asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", amount: "10000", payTo: SHOP2, maxTimeoutSeconds: 60 };
export async function scene(file, { rules = {}, accepts = [xlayer()], collects = true, otherList = false, answer = () => new Response(new Uint8Array([0, 255, 10])) } = {}) {
  const w = await world({ rules }), code = (await w.call(AgentVaultFactory, w.factory, "code")).result, node = chain(w, () => T0), seen = [];
  writeFileSync(file, JSON.stringify({ what: "x", vault: w.vault, agent_key: KEY, code }));
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/vault/list")) { const a = listAnswer(w, code); return Response.json(otherList ? { ...a, on_chain: { ...a.on_chain, list: SHOP } } : a); }
    const paid = new Headers(init.headers).get("payment-signature"), fizzl = String(url).startsWith(FIZZL_PAY); seen.push({ url: String(url), method: init.method ?? "GET", body: init.body, paid: Boolean(paid) });
    if (!paid) return new Response("{}", { status: 402, headers: { "payment-required": b64({ x402Version: 2, accepts: fizzl ? [xlayer({ amount: "12000" })] : accepts }) } });
    const p = unb64(paid).payload, a = p.authorization; if (collects) await node("eth_sendTransaction", [{ to: w.token, data: V.call(MockToken.abi, "transferWithAuthorization", [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, p.signature]) }]);
    return answer();
  };
  return { w, code, seen, file, node, fetchImpl };
}
