// What an agent runs (cli.mjs, served as /vault-agent.mjs): against the contracts in the EVM in memory and a made-up shop. No network, no real key.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { FIZZL_PAY, vaultPayer } from "../agent.mjs";
import { main, openAgentFile } from "../cli.mjs";
import { newOwner } from "../wallet.mjs";
import { b64, KEY, scene as made, xlayer, base } from "./cli-scene.mjs";
import { SHOP, usd } from "./world.mjs";

const dir = mkdtempSync(`${tmpdir()}/vault-cli-`); after(() => rmSync(dir, { recursive: true }));
async function scene(how) {
  const x = await made(`${dir}/${Math.random()}.json`, how), { node, fetchImpl } = x;
  const run = async (...argv) => { const how = typeof argv.at(-1) === "object" ? argv.pop() : {}; const out = [], said = [], order = []; const exit = await main(argv, { ask: node, fetchImpl, out: (b) => { order.push("out"); out.push(Buffer.from(b)); }, say: (s) => { if (s.startsWith("Sending ")) { assert.equal(said.length, 0); return; } order.push("say"); said.push(s); }, pause: 0, ...how }); return { exit, order, out: Buffer.concat(out), said: said.join("\n") }; };
  return { ...x, run };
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

test("a seller that answers badly after the payment: said, with 2", async () => {
  const x = await scene({ answer: () => new Response("broken\n::error::x", { status: 500 }) }), r = await x.run(x.file, URL_); assert.equal(r.exit, 2); assert.match(r.said, /^Paid: .*\nHTTP 500$/);
  const y = await scene({ answer: () => { throw new Error("socket\nhang up"); } }), lost = await y.run(y.file, URL_); assert.equal(lost.exit, 2); assert.match(lost.said, /^Paid: .*\nNo answer: socket hang up$/); assert.equal(await y.w.balance(SHOP), usd(0.01));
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
  const y = await scene({ answer: () => cutShort("half") }); r = await y.run(y.file, URL_); assert.equal(r.exit, 2); assert.equal(String(r.out), "half"); assert.match(r.said, /^Paid: .*\nThe answer stopped halfway: terminated$/); assert.equal(await y.w.balance(SHOP), usd(0.01));
});

test("the answer comes before the wait for the money, and the wait has an end, whatever this clock says", async () => {
  const x = await scene({ collects: false }), r = await x.run(x.file, URL_); assert.equal(String(r.out), String(Buffer.from([0, 255, 10]))); assert.equal(r.exit, 3);
  assert.match(r.said, /^Sent, and not known yet if it was paid: \$0\.01, payment 1 of 3 today\.\nThat is the seller's answer\. Waiting to know if it was paid, (6[0-5]) seconds at most\.\nStill not known if it was paid\.$/);
  assert.deepEqual(r.order, ["say", "out", "say", "say"]);
});

test("a vault that follows another list: it doesn't show the sellers of this one", async () => {
  const x = await scene({ otherList: true }); assert.match(String((await x.run(x.file)).out), /follows another seller list/);
});

// ---- what the second review found

// A shop that writes its own bytes, asked with the real fetch.
async function raw(write) { const s = createServer((c) => { c.on("error", () => {}); c.once("data", () => write(c)); }); await new Promise((r) => s.listen(0, "127.0.0.1", r)); after(() => s.close()); return () => fetch(`http://127.0.0.1:${s.address().port}/`); }
const line = (status) => raw((c) => c.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 4\r\n\r\nbody`, "latin1"));

test("whatever status line a seller sends after the payment, it is said that it was paid", async () => {
  for (const [status, exit, said] of [["200 caf\u00e9", 0, /^Paid: [^\n]*$/], ["600 Odd", 2, /^Paid: .*\nHTTP 600$/], ["999 No", 2, /^Paid: .*\nHTTP 999$/]]) {
    const x = await scene({ answer: await line(status) }), r = await x.run(x.file, URL_); assert.equal(r.exit, exit, status); assert.match(r.said, said); assert.equal(String(r.out), "body"); assert.equal(await x.w.balance(SHOP), usd(0.01));
  }
  const x = await scene({ collects: false, answer: await line("999 No") }), r = await x.run(x.file, URL_); assert.equal(r.exit, 3); assert.match(r.said, /^Sent, and not known yet/);
});

test("a seller that never stops is left, and that it was paid was said before", async () => {
  const slow = await raw((c) => { c.write("HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n"); const i = setInterval(() => c.write("x"), 10); c.on("close", () => clearInterval(i)); });
  let x = await scene({ answer: slow }), r = await x.run(x.file, URL_, { answerMs: 200 }); assert.equal(r.exit, 2); assert.match(r.said, /^Paid: .*\nThe answer stopped halfway: the seller was not done after 0\.2 seconds$/); assert.match(String(r.out), /^x+$/); assert.equal(x.seen.filter((s) => s.paid).length, 1);
  const flood = await raw((c) => { c.write("HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n"); const more = () => { while (!c.destroyed && c.write("y".repeat(65536))); }; c.on("drain", more); more(); });
  x = await scene({ answer: flood }); r = await x.run(x.file, URL_, { answerBytes: 2 ** 20 }); assert.equal(r.exit, 2); assert.match(r.said, /the answer is longer than 1 MB$/); assert.ok(r.out.length < 2 ** 21); assert.equal(r.order[0], "say");
});

test("half an answer isn't thrown away for \"you paid already\", nor the transaction", async () => {
  const tx = `0x${"cd".repeat(32)}`, first = () => { const a = cutShort("half"); a.headers.set("payment-response", b64({ transaction: tx })); return a; };
  let n = 0; const x = await scene({ answer: () => (n++ ? new Response("already", { status: 402 }) : first()) }), r = await x.run(x.file, URL_); assert.equal(n, 2); assert.equal(String(r.out), "half"); assert.equal(r.exit, 2); assert.ok(r.said.includes(tx));
  // Not known if it was paid while the first half came, known with the second try: the transaction of the first is still there.
  let k = 0; const z = await scene({ collects: false, answer: () => (k++ ? new Response("already", { status: 402 }) : first()) }); const got = await vaultPayer({ vault: z.w.vault, key: KEY, code: openAgentFile(readFileSync(z.file, "utf8")).code, ask: z.node, fetchImpl: z.fetchImpl, pause: 0 }).finish(URL_, {}, { max: "0.01" }); assert.equal(got.payment.transaction, tx);
  let m = 0; const y = await scene({ answer: () => (m++ ? new Response("whole") : new Response(cutShort("no").body, { status: 500 })) }), s = await y.run(y.file, URL_); assert.deepEqual([String(s.out), s.exit], ["whole", 0]);
});

test("when this program itself fails after the payment, the end still says so", async () => {
  const x = await scene(); let n = 0; const exit = await main([x.file, URL_], { ask: x.node, fetchImpl: x.fetchImpl, pause: 0, out: () => { throw new Error("EPIPE"); }, say: () => { n++; } }); assert.equal(exit, 2); assert.ok(n >= 2);
});

// ---- what the third review found

test("before the payment goes out it is said, and the end is 3 until more is known", async () => {
  const x = await scene(); let ends = null, done; const said = [], silent = new Promise((r) => { done = r; });
  const run = main([x.file, URL_], { ask: x.node, pause: 0, out: () => {}, say: (s) => said.push([s, ends()]), watch: (f) => { ends = f; }, fetchImpl: async (u, i) => { const a = await x.fetchImpl(u, i); if (new Headers(i?.headers).get("payment-signature")) await silent; return a; } });
  for (let i = 0; i < 300 && !said.length; i++) await new Promise((r) => setTimeout(r, 10)); assert.deepEqual(said, [["Sending $0.01, payment 1 of 3 today. Don't buy it again before this says how it ended.", 3]]); await new Promise((r) => setTimeout(r, 50)); assert.equal(said.length, 1);
  done(); assert.equal(await run, 0); assert.equal(ends(), 2); // paid: whatever goes wrong from here on, it isn't 1
});

test("the program itself, with its output closed halfway: it still doesn't end with \"nothing was paid\"", () => {
  // The built file as it runs, in a process of its own: the shop and X Layer answer from memory, and the reader leaves after ten bytes.
  const helper = `${dir}/closed.mjs`, at = (f) => JSON.stringify(new URL(f, import.meta.url).href), file = JSON.stringify(fileURLToPath(new URL("../../../public/vault-agent.mjs", import.meta.url)));
  writeFileSync(helper, `import { scene } from ${at("./cli-scene.mjs")};
const x = await scene(${JSON.stringify(`${dir}/closed.json`)}, { answer: () => new Response("x".repeat(2 ** 21)) });
globalThis.fetch = async (url, init) => {
  if (!/xlayer/.test(new URL(url).hostname)) return x.fetchImpl(url, init);
  const { id, method, params } = JSON.parse(init.body);
  try { return Response.json({ jsonrpc: "2.0", id, result: await x.node(method, params) }); } catch (e) { return Response.json({ jsonrpc: "2.0", id, error: { code: e.code ?? -32000, message: e.message, data: e.data } }); }
};
process.argv[1] = ${file}; process.argv[2] = x.file; process.argv[3] = "https://shop.example/data"; await import(${at("../../../public/vault-agent.mjs")});`);
  const r = spawnSync("bash", ["-c", `set -o pipefail; "${process.execPath}" "${helper}" 2>"${dir}/closed.txt" | head -c 10 >/dev/null`], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  const said = readFileSync(`${dir}/closed.txt`, "utf8"); assert.match(said, /^Sending \$0\.01.*\nPaid: \$0\.01/); assert.equal(r.status, 2, said);
});

test("a body that is in use by somebody else can't make it fail after the payment", async () => {
  const x = await scene({ answer: () => { const a = new Response("taken"); a.body.getReader(); return a; } }), r = await x.run(x.file, URL_); assert.equal(r.exit, 2); assert.match(r.said, /^Paid: .*\nThe answer stopped halfway: /);
});
