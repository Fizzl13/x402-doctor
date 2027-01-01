// What an agent runs (cli.mjs, served as /vault-agent.mjs): against the contracts in the EVM in memory and a made-up shop. No network, no real key.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { FIZZL_PAY } from "../agent.mjs";
import { main, openAgentFile } from "../cli.mjs";
import * as V from "../vault.mjs";
import { newOwner } from "../wallet.mjs";
import { chain, listAnswer } from "./chain.mjs";
import { AgentVaultFactory, MockToken, SHOP, SHOP2, T0, usd, world } from "./world.mjs";

const dir = mkdtempSync(`${tmpdir()}/vault-cli-`); after(() => rmSync(dir, { recursive: true }));
const KEY = `0x${"b2".repeat(32)}`, b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64"), unb64 = (s) => JSON.parse(Buffer.from(s, "base64").toString());
const xlayer = (over = {}) => ({ scheme: "exact", network: "eip155:196", asset: V.USDT.address, amount: "10000", payTo: SHOP, maxTimeoutSeconds: 60, extra: { name: "USD₮0", version: "1" }, ...over });
const base = { scheme: "exact", network: "eip155:8453", asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", amount: "10000", payTo: SHOP2, maxTimeoutSeconds: 60 };
async function scene({ rules = {}, accepts = [xlayer()], collects = true, otherList = false, answer = () => new Response(new Uint8Array([0, 255, 10])) } = {}) {
  const w = await world({ rules }), code = (await w.call(AgentVaultFactory, w.factory, "code")).result, node = chain(w, () => T0), seen = [], file = `${dir}/${Math.random()}.json`;
  writeFileSync(file, JSON.stringify({ what: "x", vault: w.vault, agent_key: KEY, code }));
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/vault/list")) { const a = listAnswer(w, code); return Response.json(otherList ? { ...a, on_chain: { ...a.on_chain, list: SHOP } } : a); }
    const paid = new Headers(init.headers).get("payment-signature"), fizzl = String(url).startsWith(FIZZL_PAY); seen.push({ url: String(url), method: init.method ?? "GET", body: init.body, paid: Boolean(paid) });
    if (!paid) return new Response("{}", { status: 402, headers: { "payment-required": b64({ x402Version: 2, accepts: fizzl ? [xlayer({ amount: "12000" })] : accepts }) } });
    const p = unb64(paid).payload, a = p.authorization; if (collects) await node("eth_sendTransaction", [{ to: w.token, data: V.call(MockToken.abi, "transferWithAuthorization", [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, p.signature]) }]);
    return answer();
  };
  const run = async (...argv) => { const out = [], said = [], order = []; const exit = await main(argv, { ask: node, fetchImpl, out: (b) => { order.push("out"); out.push(Buffer.from(b)); }, say: (s) => { order.push("say"); said.push(s); }, pause: 0 }); return { exit, order, out: Buffer.concat(out), said: said.join("\n") }; };
  return { w, run, seen, file };
}
const URL_ = "https://shop.example/data";

test("without an address it shows the vault, what is left of today and the sellers, and sends nothing", async () => {
  const x = await scene(), r = await x.run(x.file); assert.equal(r.exit, 0); assert.match(String(r.out), /has \$10\.00\.\nIt pays at most \$0\.05 at a time, 3 times a day \(UTC\)\. Used today: 0\.\nIt may pay these sellers directly:\n {2}shop\.example\n/);
  assert.equal(x.seen.length, 0); const stopped = await scene({ rules: { perDay: 0 } }); assert.match(String((await stopped.run(stopped.file)).out), /owner stopped it/);
  const no = await stopped.run(stopped.file, URL_); assert.equal(no.exit, 1); assert.match(no.said, /stopped this vault/); assert.equal(stopped.seen.length, 0);
});

test("with one it buys: the answer byte for byte on its own, what was paid beside it", async () => {
  const x = await scene(), r = await x.run(x.file, URL_, "--max", "0.01", "--body", "{\"q\":1}");
  assert.deepEqual([r.exit, [...r.out]], [0, [0, 255, 10]]); assert.match(r.said, /^Paid: \$0\.01, payment 1 of 3 today\.$/); assert.equal(await x.w.balance(SHOP), usd(0.01));
  assert.deepEqual(x.seen.map((s) => [s.method, s.body, s.paid]), [["POST", "{\"q\":1}", false], ["POST", "{\"q\":1}", true]]);
  const f = `${dir}/answer`; assert.equal((await x.run(x.file, URL_, "--out", f)).exit, 0); assert.deepEqual([...readFileSync(f)], [0, 255, 10]); // no --max: the vault's own limit
});

test("it doesn't pay more than --max or the vault's limit, and a dry run pays nothing", async () => {
  const x = await scene(); let r = await x.run(x.file, URL_, "--max", "0.005"); assert.equal(r.exit, 1); assert.match(r.said, /Nothing was paid \(too_much\)/);
  r = await x.run(x.file, URL_, "--dry-run"); assert.equal(r.exit, 0); assert.match(r.said, /would let this through: \$0\.01, payment 1 of 3 today\. Nothing was paid/); assert.equal(await x.w.balance(SHOP), 0n);
  const dear = await scene({ accepts: [xlayer({ amount: "60000" })] }); r = await dear.run(dear.file, URL_); assert.match(r.said, /too_much/); assert.equal(dear.seen.filter((s) => s.paid).length, 0);
});

test("a seller on Base goes through Fizzl Pay, unless --direct-only", async () => {
  const x = await scene({ accepts: [base] }), r = await x.run(x.file, URL_); assert.equal(r.exit, 0); assert.match(r.said, /Paid: \$0\.012 \(Fizzl Pay, for the seller\)/);
  const y = await scene({ accepts: [base] }), no = await y.run(y.file, URL_, "--direct-only"); assert.equal(no.exit, 1); assert.match(no.said, /no_option/); assert.equal(y.seen.filter((s) => s.paid || s.url.startsWith(FIZZL_PAY)).length, 0);
});

test("a seller that answers badly after the payment: said, with 1", async () => {
  const x = await scene({ answer: () => new Response("broken\n::error::x", { status: 500 }) }), r = await x.run(x.file, URL_); assert.equal(r.exit, 1); assert.match(r.said, /^Paid: .*\nHTTP 500$/);
  const y = await scene({ answer: () => { throw new Error("socket\nhang up"); } }), lost = await y.run(y.file, URL_); assert.equal(lost.exit, 1); assert.match(lost.said, /^Paid: .*\nNo answer: socket hang up$/); assert.equal(await y.w.balance(SHOP), usd(0.01));
});

test("the owner's file is refused by name, and a key never appears in what it says", async () => {
  assert.throws(() => openAgentFile(newOwner().file), /owner's key file/); for (const t of ["", "{}", "null", JSON.stringify({ vault: SHOP, code: SHOP, agent_key: "0x1" })]) assert.throws(() => openAgentFile(t), /not the file/);
  const x = await scene(); for (const argv of [[], [x.file, "nonsense"], [x.file, URL_, "more"], [x.file, "--nope"], [`${dir}/none.json`], [x.file, URL_, "--max", "1,000"]]) { const r = await x.run(...argv); assert.equal(r.exit, 1, argv.join(" ")); assert.ok(!(r.said + r.out).includes(KEY.slice(2, 30))); }
});

test("the one file that is served runs on its own", () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("../../../public/vault-agent.mjs", import.meta.url)), "--help"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0); assert.match(r.stderr, /^node vault-agent\.mjs/); assert.equal(r.stdout, "");
});

// ---- what the first review found

test("the file of --out is there before the payment: a wrong place or a file that exists costs nothing", async () => {
  const x = await scene(); let r = await x.run(x.file, URL_, "--out", `${dir}/nowhere/a`); assert.equal(r.exit, 1); assert.match(r.said, /^Nothing was paid: .* can't be made \(ENOENT\)/);
  const key = readFileSync(x.file, "utf8"); r = await x.run(x.file, URL_, "--out", x.file); assert.equal(r.exit, 1); assert.match(r.said, /^Nothing was paid: .* is there already/); assert.equal(readFileSync(x.file, "utf8"), key);
  assert.equal(await x.w.balance(SHOP), 0n); const f = `${dir}/refused`; r = await x.run(x.file, URL_, "--max", "0.005", "--out", f); assert.equal(r.exit, 1); assert.throws(() => readFileSync(f)); // nothing left behind
});

const cutShort = (text) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); }, pull(c) { c.error(new Error("terminated")); } }));
test("an answer that stops halfway: the same payment once more, and if need be the half that came", async () => {
  let n = 0; const x = await scene({ answer: () => (n++ ? new Response("whole") : cutShort("wh")) }); let r = await x.run(x.file, URL_).catch((e) => e);
  assert.equal(r.exit, 0); assert.equal(String(r.out), "whole"); assert.equal(await x.w.balance(SHOP), usd(0.01), "paid once");
  const y = await scene({ answer: () => cutShort("half") }); r = await y.run(y.file, URL_); assert.equal(r.exit, 1); assert.equal(String(r.out), "half"); assert.match(r.said, /^Paid: .*\nThe answer stopped halfway: terminated$/); assert.equal(await y.w.balance(SHOP), usd(0.01));
});

test("the answer comes before the wait for the money, and the wait has an end, whatever this clock says", async () => {
  const x = await scene({ collects: false }), r = await x.run(x.file, URL_); assert.equal(String(r.out), String(Buffer.from([0, 255, 10]))); assert.equal(r.exit, 1);
  assert.match(r.said, /^That is the seller's answer\. It is not known yet if \$0\.01 was paid\. Waiting for that, (6[0-5]) seconds at most\. .*\nNot known if it was paid: /);
  assert.equal(r.order.indexOf("out") < r.order.indexOf("say"), true);
});

test("a vault that follows another list: it doesn't show the sellers of this one", async () => {
  const x = await scene({ otherList: true }); assert.match(String((await x.run(x.file)).out), /follows another seller list/);
});
