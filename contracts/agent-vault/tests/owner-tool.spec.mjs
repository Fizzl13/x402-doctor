// The owner's tool as an owner uses it, without a browser: the file as it is served, against the real bytecode in memory, with nodes that can be
// silent, behind, or say no. And never a word to anybody but X Layer. What it looks like, and that it opens from a disk, is tried by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createAccount, createAddressFromString as at } from "@ethereumjs/util";
import { keccak256, parseTransaction } from "viem";
import * as V from "../vault.mjs";
import * as W from "../wallet.mjs";
import { URLS, deliver, feeAccount, okb, prepare } from "../owner-tool.mjs";
import { chain } from "./chain.mjs";
import { AgentVault, MockToken, SHOP, thief, usd, world } from "./world.mjs";

const HTML = readFileSync(new URL("../../../public/vault-owner-tool.html", import.meta.url), "utf8"), SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(HTML)[1], POLICY = /Security-Policy" content="([^"]+)"/.exec(HTML)[1];
const LIVE = JSON.parse(readFileSync(new URL("../deployments.json", import.meta.url), "utf8")).xlayer, CODE = LIVE.code;
const fileOf = (n) => W.newOwner(() => new Uint8Array(32).fill(n)).file, KEY = fileOf(1), FEE = feeAccount(KEY).address, TO = "0x1111111111111111111111111111111111111111", OKB = 10n ** 18n;

// The vault of world.mjs (its owner's seed is 32 times 1; $10 in it), with the code that the file expects.
// `on`: an earlier page, of which this is the same file opened once more.
async function open({ okb: has = OKB / 1000n, hook = async (_url, _method, _params, honest) => honest(), on } = {}) {
  const w = on?.w ?? await world(), answer = on?.answer ?? chain(w, undefined, { charges: true }), p = { w, answer, hook, asked: [], raws: [], later: [], copied: [] };
  w.now = Math.floor(Date.now() / 1000);
  const state = w.evm.stateManager, real = "0x363d3d373d3d3d363d73", proxy = (c) => `${real}${c.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;
  p.fund = (n) => answer.alone(async () => state.putAccount(at(FEE), createAccount({ balance: n }))); if (!on) { await p.fund(has); await answer.alone(async () => { for (const o of W.OTHERS) await state.putCode(at(o.address), await state.getCode(at(w.token))); }); }
  const els = new Map([...HTML.replace(SCRIPT, "").matchAll(/<(\w+)\b([^>]*?)\bid="([^"]+)"([^>]*)>/g)].map(([, , a, id, b]) => [id, { id, hidden: /\bhidden\b/.test(a + b), v: /\bvalue="([^"]*)"/.exec(a + b)?.[1] ?? "", get value() { return this.v; }, set value(x) { this.v = String(x); }, textContent: "", className: "", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }]));
  els.get("kind").value = "0";
  p.$ = (id) => els.get(id) ?? assert.fail(`no #${id}`); p.text = (id) => p.$(id).textContent;
  p.press = (id) => p.$(id).onclick({ preventDefault() {} });
  p.key = async (text) => { p.$("keyfile").files = [{ text: async () => text }]; await p.$("keyfile").onchange(); };
  const fetch = async (url, init) => {
    const { id, method, params } = JSON.parse(init.body); p.asked.push({ url, method });
    if (method === "eth_sendRawTransaction") p.raws.push(params[0]);
    const honest = async () => { const said = await answer(method, params); return method === "eth_getCode" && said.startsWith(real) ? proxy(CODE) : said; };
    let body; try { body = { result: (await p.hook(url, method, params, honest)) ?? null }; } catch (e) { if (e.silent) throw e.silent; body = { error: { code: e.code ?? -32000, message: e.message, data: e.data } }; }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
  };
  const box = vm.createContext({ TextEncoder, TextDecoder, crypto, AbortSignal, Response, console, URL, fetch, navigator: { clipboard: { writeText: async (t) => { p.copied.push(t); } } }, document: { getElementById: p.$ }, setTimeout: (f, ms) => (ms === 10_000 ? p.later.push(f) : setTimeout(f, ms === 4000 ? 1500 : 0).unref()) });
  vm.runInContext(SCRIPT, box);
  p.look = async (key = KEY) => { p.$("at").value = w.vault; await p.key(key); };
  p.state = () => W.readVault(answer, w.vault, { code: w.code }); p.dollars = (who, token) => answer.alone(() => w.balance(who, token));
  p.different = () => new Set(p.raws).size;
  p.out = async (amount, to = TO) => { p.$("to").value = to; if (amount) p.$("by").value = amount; await p.press("take"); };
  return p;
}
const silent = () => { throw { silent: new TypeError("Failed to fetch") }; }, slow = () => { throw { silent: new DOMException("The operation timed out", "TimeoutError") }; }, no = (message) => { throw Object.assign(new Error(message), { code: -32000 }); };

test("one file: no other script, no address to load from, and it asks X Layer's nodes and nobody else", async () => {
  assert.equal(HTML.match(/<script/g).length, 1); assert.doesNotMatch(HTML.replace(SCRIPT, ""), /\b(?:src|href)="|url\(|@import/);
  const sha = (s) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
  assert.ok(POLICY.startsWith(`default-src 'none'; script-src ${sha(SCRIPT)}; style-src ${sha(/<style>([\s\S]*?)<\/style>/.exec(HTML)[1])}; img-src data:;`), POLICY);
  assert.doesNotMatch(readFileSync(new URL("../owner-tool.mjs", import.meta.url), "utf8"), /localStorage|sessionStorage|indexedDB|cookie|innerHTML|fizzl\.eu/);
  const p = await open(); await p.look(); await p.out("1"); await p.press("take"); await p.press("stop"); p.$("backto").value = TO; await p.press("back"); await p.press("back");
  assert.match(p.text("backsays"), /^The OKB went/);
  assert.deepEqual([...new Set(p.asked.map((a) => a.url))].sort(), [...URLS].sort());
});

test("all the money out: the amount is filled in, asked first, and the owner needs nothing but the key file and a little OKB", async () => {
  const p = await open({ okb: 0n }); await p.look();
  assert.equal(p.text("holds"), "$10.00 in this vault."); assert.match(p.text("rules"), /at most \$0\.05 a payment, 3 payments a day/); assert.equal(p.$("by").value, "10.00");
  assert.match(p.text("feesays"), /^It has 0 OKB\. Send it 0\.001 OKB over the network X Layer/); assert.deepEqual([p.$("fund").hidden, p.$("rest").hidden, p.text("feeat")], [false, true, FEE]); assert.match(p.$("feeqr").src, /^data:image\/svg/);
  await p.press("copyfee"); assert.deepEqual(p.copied, [FEE]);
  await p.out(); assert.match(p.text("takesays"), /has 0 OKB, and this takes up to about 0\.0000\d+ OKB\. Nothing was sent/); assert.equal(p.raws.length, 0);
  await p.press("look"); assert.equal(p.later.length, 1); await p.later.shift()(); assert.equal(p.later.length, 1); // still nothing: it looks again later
  await p.fund(OKB / 1000n); await p.later.shift()(); assert.match(p.text("feesays"), /0\.001 OKB\. That is enough/); assert.deepEqual([p.later.length, p.$("fund").hidden], [0, true]);
  await p.press("take"); assert.match(p.text("takesays"), /^Send \$10\.00 of USD₮0 over X Layer to 0x1{40}\? The network fee is at most about 0\.0000\d+ OKB\. Press Take it out again/); assert.equal(p.raws.length, 0);
  await p.press("take"); assert.match(p.text("takesays"), /^\$10\.00 of USD₮0 went to/); assert.equal(p.$("takesays").className, "ok");
  assert.deepEqual([await p.dollars(TO), await p.dollars(p.w.vault), p.text("holds"), p.$("by").value], [usd(10), 0n, "$0.00 in this vault.", ""]);
  assert.equal(p.$("tx").href, `https://www.oklink.com/x-layer/tx/${keccak256(p.raws[0])}`); assert.equal(p.$("txrow").hidden, false);
  const tx = parseTransaction(p.raws[0]); assert.deepEqual([tx.chainId, tx.to.toLowerCase(), tx.nonce ?? 0], [196, p.w.vault.toLowerCase(), 0]); assert.ok(tx.gas * tx.gasPrice < OKB / 50_000n); assert.equal(tx.gasPrice, (0x1312d01n * 3n) / 2n); // half more than X Layer asks
});

test("part of it, twice, and the agent stopped: each its own question, its own number", async () => {
  const p = await open(); await p.look();
  await p.out("1.25"); p.$("by").value = "2"; await p.press("take"); assert.match(p.text("takesays"), /^Send \$2\.00/); assert.equal(p.raws.length, 0); // another amount: asked again
  p.$("to").value = SHOP; await p.press("take"); assert.match(p.text("takesays"), new RegExp(`to ${SHOP}\\?`)); assert.equal(p.raws.length, 0); // and another address
  await p.press("take"); assert.equal(await p.dollars(SHOP), usd(2)); assert.equal(p.$("by").value, "8.00");
  await p.press("stop"); assert.match(p.text("stopsays"), /^Stopped/); assert.match(p.text("rules"), /is stopped/); assert.equal(p.$("stop").hidden, true); // no question: that can't wait
  const s = await p.state(); assert.deepEqual([s.rules.perDay, s.rules.perPayment, s.ownerNonce], [0, usd(0.05), 2n]);
  await p.out("8"); await p.press("take"); assert.equal(await p.dollars(p.w.vault), 0n); assert.deepEqual(p.raws.map((r) => parseTransaction(r).nonce ?? 0).filter((n, i, all) => all.indexOf(n) === i), [0, 1, 2]);
});

test("the very same order again, or after another look, is a new question", async () => {
  const p = await open(); await p.look(); await p.out("1"); await p.press("take"); assert.equal(await p.dollars(TO), usd(1));
  await p.out("1"); assert.match(p.text("takesays"), /^Send \$1\.00/); assert.equal(await p.dollars(TO), usd(1)); await p.press("look"); await p.out("1"); assert.match(p.text("takesays"), /^Send \$1\.00/); assert.equal(await p.dollars(TO), usd(1));
  await p.press("take"); assert.equal(await p.dollars(TO), usd(2));
});

test("dollars of another kind come out too", async () => {
  const p = await open(), old = W.OTHERS[0].address;
  await p.answer.alone(async () => { await p.w.call(MockToken, old, "mint", [p.w.vault, usd(3)]); });
  await p.look(); assert.equal(p.text("holds"), "$10.00 in this vault, and $3.00 of the older USDT."); assert.equal(p.$("kindrow").hidden, false);
  p.$("kind").value = "1"; p.$("kind").onchange(); assert.equal(p.$("by").value, "3.00"); await p.out("4"); assert.match(p.text("takesays"), /^There is \$3\.00 of the older USDT/);
  await p.out("3"); await p.press("take"); assert.match(p.text("takesays"), /^\$3\.00 of the older USDT went/); assert.deepEqual([await p.dollars(TO, old), await p.dollars(TO), await p.dollars(p.w.vault)], [usd(3), 0n, usd(10)]);
  assert.deepEqual([p.$("kind").value, p.$("kindrow").hidden, p.$("by").value], ["0", true, "10.00"]);
});

test("the OKB that is left goes back, all but the fee", async () => {
  const p = await open({ okb: OKB }); await p.look(); p.$("backto").value = p.w.vault; await p.press("back"); assert.match(p.text("backsays"), /is lost or comes nowhere/);
  p.$("backto").value = FEE; await p.press("back"); assert.match(p.text("backsays"), /is lost or comes nowhere/);
  p.$("backto").value = W.OTHERS[1].address; await p.press("back"); assert.match(p.text("backsays"), /is lost or comes nowhere/);
  p.$("backto").value = TO; await p.press("back"); assert.match(p.text("backsays"), /^Send all the OKB that is left/); await p.press("back"); assert.match(p.text("backsays"), /^The OKB went to/);
  const got = BigInt(await p.answer("eth_getBalance", [TO, "latest"])); assert.ok(got > (OKB * 98n) / 100n && got < OKB, String(got)); assert.equal((await p.state()).ownerNonce, 0n);
});

test("a wrong key, a wrong address, a wrong amount: said in words, and nothing is signed", async () => {
  const p = await open(); await p.press("look"); assert.match(p.text("looksays"), /Open your key file first/);
  await p.key("{}"); assert.match(p.text("keysays"), /not an owner's key file/); await p.look(fileOf(2)); assert.match(p.text("looksays"), /not of this vault's owner/); assert.equal(p.$("vault").hidden, true);
  await p.look(); assert.equal(p.$("vault").hidden, false); p.$("at").oninput(); assert.equal(p.$("vault").hidden, true); // another address: what was shown is gone
  p.$("at").value = "0x12"; await p.press("look"); assert.match(p.text("looksays"), /not the address of a vault/); p.$("at").value = SHOP; await p.press("look"); assert.match(p.text("looksays"), /no Fizzl Agent Vault at this address/);
  await p.look(); for (const [to, amount, says] of [["0x12", "1", /Fill in the address/], [TO, "11", /^There is \$10\.00/], [TO, "0", /more than nothing/], [TO, "x", /An amount is a number/], [FEE, "1", /own account for the fee/], [p.w.vault, "1", /is lost/], [V.USDT.address, "1", /is lost/], [W.zeroAddress, "1", /is lost/]]) { await p.out(amount, to); assert.match(p.text("takesays"), says); }
  p.$("paste").value = KEY; await p.$("paste").onchange(); assert.equal(p.$("paste").value, ""); assert.match(p.text("keysays"), /is open/); await p.key("oops"); assert.equal(p.$("vault").hidden, true); await p.press("look"); assert.match(p.text("looksays"), /Open your key file first/);
  assert.equal(p.raws.length, 0);
});

test("a vault that changed after it was shown, or a clock that is off: not signed", async () => {
  const p = await open(); await p.look(); const s = await p.state(), call = W.setRulesCall(s, W.openOwner(KEY), { ...s.rules, perDay: 9 });
  await p.answer("eth_sendTransaction", [{ from: TO, ...call }]); await p.press("stop"); assert.match(p.text("stopsays"), /not as it was shown/);
  await p.press("look"); p.hook = async (_u, m, _p, honest) => { const r = await honest(); return m === "eth_getBlockByNumber" ? { ...r, timestamp: `0x${(BigInt(r.timestamp) - 400n).toString(16)}` } : r; };
  await p.press("stop"); assert.match(p.text("stopsays"), /more than 5 minutes apart/); assert.equal(p.raws.length, 0);
});

test("X Layer would refuse it: nothing is sent", async () => {
  const p = await open(); await p.look(); p.hook = async (_u, m, _p, honest) => { if (m === "eth_estimateGas") throw Object.assign(new Error("execution reverted"), { code: 3, data: "0x90b8ec18" }); return honest(); };
  await p.press("stop"); assert.match(p.text("stopsays"), /^X Layer would refuse this now \(TransferFailed\)\. Nothing was sent/); assert.equal(p.raws.length, 0);
});

test("the answer gets lost: the same transaction is looked up and given again, never a second one", async () => {
  const p = await open(); await p.look(); await p.out("4"); let quiet = true;
  p.hook = async (_u, m, _p, honest) => { if (m === "eth_sendRawTransaction") { await honest().catch(() => {}); return slow(); } if (quiet && m === "eth_getTransactionReceipt") return null; if (quiet && p.raws.length && m === "eth_getBlockByNumber") return silent(); return honest(); };
  await p.press("take"); assert.match(p.text("takesays"), /has not confirmed it yet, and it can still happen/); assert.equal(await p.dollars(TO), usd(4)); // it did happen
  await p.press("take"); assert.match(p.text("takesays"), /not confirmed it yet/); quiet = false; await p.press("take"); assert.match(p.text("takesays"), /^\$4\.00 of USD₮0 went/);
  assert.deepEqual([p.different(), await p.dollars(TO)], [1, usd(4)]); await p.look(fileOf(1)); assert.equal(p.text("holds"), "$6.00 in this vault.");
});

test("a transaction that nobody took up is given again, and when its time is over that is said", async () => {
  const p = await open(); await p.look(); await p.out("4"); const drop = async (_u, m, _p, honest) => (m === "eth_sendRawTransaction" ? "0x" : honest()); p.hook = drop;
  await p.press("take"); assert.match(p.text("takesays"), /can still happen/); p.hook = async (_u, m, _p, honest) => (m === "eth_sendRawTransaction" ? no("transaction underpriced") : honest()); // it may still be somewhere
  await p.press("take"); assert.match(p.text("takesays"), /can still happen/); p.hook = async (...a) => { const said = await drop(...a); return a[1] === "eth_getBlockByNumber" ? { ...said, timestamp: `0x${(BigInt(said.timestamp) + 1020n).toString(16)}` } : said; };
  await p.press("take"); assert.match(p.text("takesays"), /did not go through, and now it can't any more/); assert.equal(await p.dollars(TO), 0n);
  let n = 0; p.hook = async (_u, m, _p, honest) => (m === "eth_sendRawTransaction" && ++n <= 3 ? "0x" : honest()); // all three nodes forget it once
  await p.out("3"); await p.press("take"); assert.match(p.text("takesays"), /^\$3\.00 of USD₮0 went/); assert.deepEqual([p.different(), await p.dollars(TO)], [2, usd(3)]);
});

test("a node that is behind: what is shown after is the vault as it is then", async () => {
  const p = await open(); await p.look(); await p.out("4"); const before = await p.answer("eth_getBlockByNumber", ["latest", false]); let n = 0; const old = new Map();
  p.hook = async (_u, m, params, honest) => { const k = m + JSON.stringify(params); if (!p.raws.length) { const said = await honest(); old.set(k, said); return said; } if (m === "eth_getBlockByNumber" && ++n <= 2) return before; return params[1] === before.number && old.has(k) ? old.get(k) : honest(); };
  await p.press("take"); assert.match(p.text("takesays"), /went to/); assert.equal(p.text("holds"), "$6.00 in this vault."); assert.ok(n >= 3);
});

test("stopping while a withdrawal is unclear: that one is brought to an end first, and then the agent is stopped", async () => {
  const p = await open(); await p.look(); await p.out("4"); p.hook = async (_u, m, _p, honest) => (m === "eth_sendRawTransaction" ? slow() : honest());
  await p.press("take"); assert.match(p.text("takesays"), /can still happen/); await p.key(fileOf(2)); assert.match(p.text("keysays"), /still on its way with the other key/);
  p.hook = (_u, _m, _p, honest) => honest(); await p.press("stop"); assert.match(p.text("stopsays"), /^Stopped/); assert.deepEqual([p.different(), await p.dollars(TO), (await p.state()).rules.perDay], [2, usd(4), 0]);
});

test("another vault of the same owner is opened while the first is unclear: the first is looked up as itself, and the other one stays as it is shown", async () => {
  const p = await open(), { w } = p, first = w.vault, second = await p.answer.alone(async () => { const v = (await w.create({ ...w.rules, perDay: 9 })).result; await w.call(MockToken, w.token, "mint", [v, usd(7)]); return v; });
  await p.look(); await p.out("4"); p.hook = async (_u, m, params, honest) => { if (m !== "eth_sendRawTransaction") return honest(); if (p.raws.length < 4) await (p.before ??= (({ to, data }) => p.answer("eth_sendTransaction", [{ from: thief.address, to, data }]))(parseTransaction(params[0]))); return slow(); };
  await p.press("take"); assert.match(p.text("takesays"), /went to/); // sent by somebody else, and seen in the vault itself
  p.hook = async (_u, m, _p, honest) => (m === "eth_sendRawTransaction" ? slow() : honest()); await p.out("1"); await p.press("take"); assert.match(p.text("takesays"), /can still happen/);
  p.$("at").value = second; await p.press("look"); assert.match(p.text("holds"), /^\$7\.00/); let n = 0;
  p.hook = async (_u, m, params, honest) => { if (m === "eth_sendRawTransaction") { if (!n++) { const { to, data } = parseTransaction(params[0]); await p.answer("eth_sendTransaction", [{ from: thief.address, to, data }]); } return slow(); } return honest(); };
  await p.press("take"); assert.match(p.text("takesays"), /^\$1\.00 of USD₮0 went/); assert.match(p.text("holds"), /^\$7\.00/); assert.deepEqual([await p.dollars(first), await p.dollars(second)], [usd(5), usd(7)]);
});

test("the key, the vault and the node can't be changed while something is on its way", async () => {
  const p = await open(), ids = ["keyfile", "paste", "at", "kind", "node"], held = []; await p.look(); p.hook = async (_u, _m, _p, honest) => { held.push(ids.every((i) => p.$(i).disabled)); return honest(); };
  await p.press("stop"); assert.ok(held.length > 5 && held.every(Boolean)); assert.ok(ids.every((i) => !p.$(i).disabled));
});

test("every node says no: not sent, and it can be tried again at once. One that stays silent: it may have it", async () => {
  const p = await open(); await p.look(); p.hook = async (_u, m, _p, honest) => (m === "eth_sendRawTransaction" ? no("transaction underpriced") : honest());
  await p.press("stop"); assert.match(p.text("stopsays"), /nodes did not take it\. Press Look/); p.hook = (_u, _m, _p, honest) => honest(); await p.press("stop"); assert.match(p.text("stopsays"), /^Stopped/);
  const pause = (ms) => new Promise((f) => setTimeout(f, ms === 4000 ? 200 : 0)), raw = p.raws[0], run = (say, o) => deliver([1, 2].map((i) => async (m) => (m === "eth_getTransactionReceipt" ? null : say(i))), raw, { pause, ...o });
  const cause = (e) => { throw Object.assign(new Error("X Layer didn't answer"), { cause: e }); }, says = (t) => cause(Object.assign(new Error(t), { code: -32000 }));
  let k = 0; assert.equal(await deliver([async (m) => (m === "eth_getTransactionReceipt" ? (++k > 6 ? { status: "0x1" } : null) : says("nonce too low"))], raw, { pause }), "done"); // in a block already, and the node is slow to show it
  for (const [say, end, o] of [[() => says("insufficient funds"), "not_sent"], [() => says("nonce too low"), "other"], [() => says("replacement transaction underpriced"), "other"], [(i) => (i === 1 ? says("underpriced") : cause(new TypeError("Failed to fetch"))), "not_sent"], [(i) => says(i === 1 ? "underpriced" : "nonce too low"), "other"], [(i) => (i === 1 ? says("underpriced") : new Promise(() => {})), "not_sent"],
    [() => cause(new DOMException("timed out", "TimeoutError")), "unclear"], [() => says("request timed out"), "unclear"], [() => says("already known"), "unclear"], [(i) => (i === 1 ? says("underpriced") : "0x"), "unclear"], [() => says("underpriced"), "unclear", { open: true }]]) assert.equal(await run(say, o), end, String(say));
});

test("somebody else sent what the owner signed: ours is refused, and it happened", async () => {
  const p = await open(); await p.look(); await p.out("4");
  p.hook = async (_u, m, params, honest) => { if (m === "eth_sendRawTransaction") await (p.before ??= (({ to, data }) => p.answer("eth_sendTransaction", [{ from: thief.address, to, data }]))(parseTransaction(params[0]))); return honest(); }; // before any node has ours
  await p.press("take"); assert.match(p.text("takesays"), /^\$4\.00 of USD₮0 went/); assert.equal(await p.dollars(TO), usd(4));
  // Ours was refused, as the owner did something else meanwhile: that is not this withdrawal.
  const o = await open(); await o.look(); await o.out("4"); o.hook = async (_u, m, _p, honest) => { if (m === "eth_sendRawTransaction") await (o.before ??= o.state().then((s) => o.answer("eth_sendTransaction", [{ from: TO, ...W.setRulesCall(s, W.openOwner(KEY), { ...s.rules, perDay: 0 }) }]))); return honest(); };
  await o.press("take"); assert.match(o.text("takesays"), /^X Layer refused it/); assert.equal(await o.dollars(TO), 0n);
  // Refused, and nobody did it: that is said, and the next press starts afresh.
  const q = await open(); await q.look(); q.hook = async (_u, m, _p, honest) => (m === "eth_getTransactionReceipt" ? { status: "0x0" } : m === "eth_sendRawTransaction" ? "0x" : honest());
  await q.press("stop"); assert.match(q.text("stopsays"), /^X Layer refused it/); q.hook = (_u, _m, _p, honest) => honest(); await q.press("stop"); assert.match(q.text("stopsays"), /^Stopped/);
});

test("nodes that don't answer: the next one is asked, one of your own comes first, and a node of another chain is not believed", async () => {
  const p = await open(); p.hook = (url, _m, _p, honest) => (url === URLS[2] ? honest() : silent()); await p.look(); assert.match(p.text("holds"), /^\$10\.00/); await p.press("stop"); assert.match(p.text("stopsays"), /^Stopped/);
  const q = await open(), own = "http://localhost:8545"; q.$("node").value = own; q.hook = (url, _m, _p, honest) => (url === own ? honest() : silent()); await q.look(); assert.match(q.text("holds"), /^\$10\.00/); assert.ok(q.asked.every((a) => a.url === own)); await q.press("stop"); assert.match(q.text("stopsays"), /^Stopped/);
  q.hook = (_u, m, _p, honest) => (m === "eth_chainId" ? "0x1" : honest()); await q.press("look"); assert.match(q.text("looksays"), /not one of X Layer/); q.$("node").value = "node.example"; await q.press("look"); assert.match(q.text("looksays"), /starts with https/);
  const r = await open({ hook: silent }); await r.look(); assert.match(r.text("looksays"), /X Layer didn't answer/);
});

test("the fee doubled since it was asked: asked again", async () => {
  const p = await open(); await p.look(); await p.out("1"); p.hook = async (_u, m, _p, honest) => (m === "eth_gasPrice" ? "0x5f5e100" : honest());
  await p.press("take"); assert.match(p.text("takesays"), /^Send \$1\.00/); assert.equal(p.raws.length, 0); await p.press("take"); assert.match(p.text("takesays"), /^\$1\.00 of/);
});

test("two presses at once are one", async () => {
  const p = await open(); await p.look(); await p.out("1"); await Promise.all([p.press("take"), p.press("take"), p.press("back")]); assert.deepEqual([p.different(), await p.dollars(TO), (await p.state()).rules.perDay], [1, usd(1), 3]); assert.match(p.text("takesays"), /went to/); assert.match(p.text("backsays"), /^One moment/);
});

// ---- what the review found

const down = (...methods) => async (_u, m, _p, honest) => (methods.includes(m) ? silent() : honest());
const hold = async (_u, m, _p, honest) => (m === "eth_sendRawTransaction" ? "0x" : honest()); // taken, and not in a block yet

test("X Layer stops answering right after the money went: it stays said, and the same again isn't signed on what was shown before", async () => {
  const p = await open(); await p.look(); await p.out("4"); p.hook = async (...a) => (p.raws.length ? down("eth_gasPrice")(...a) : a[3]()); await p.press("take");
  assert.match(p.text("takesays"), /^\$4\.00 of USD₮0 went to/); assert.equal(p.$("takesays").className, "ok"); assert.equal(p.text("holds"), "$6.00 in this vault.");
  // Now nothing at all answers after the receipt. The old amount still stands there, and can't be used.
  const q = await open(); await q.look(); await q.out("4"); let gone = false; q.hook = async (_u, m, _p, honest) => { if (gone && m !== "eth_getTransactionReceipt") return silent(); const said = await honest(); if (m === "eth_getTransactionReceipt" && said) gone = true; return said; };
  await q.press("take"); assert.match(q.text("takesays"), /says that it went through, but doesn't show it in the vault yet/); gone = false; q.hook = (_u, _m, _p, honest) => honest();
  await q.out("4"); assert.match(q.text("takesays"), /^The vault changed since it was shown/); assert.equal(q.text("holds"), "$6.00 in this vault."); assert.equal(await q.dollars(TO), usd(4));
  await q.out("4"); assert.match(q.text("takesays"), /^Send \$4\.00/); // on purpose, after another look: asked as any other
});

test("the page is closed while something is on its way, and opened again: not paid twice", async () => {
  const p = await open({ hook: undefined }); await p.look(); await p.out("4"); p.hook = hold; await p.press("take"); assert.match(p.text("takesays"), /can still happen\. Keep this page open/);
  const q = await open({ on: p }); await q.look(); assert.equal(q.text("holds"), "$10.00 in this vault."); await q.out("4"); q.hook = async (_u, m, _p, honest) => (m === "eth_sendRawTransaction" ? no("replacement transaction underpriced") : honest());
  await q.press("take"); assert.match(q.text("takesays"), /^Another transaction of this tool is on its way/); await p.answer("eth_sendRawTransaction", [p.raws[0]]); q.hook = (_u, _m, _p, honest) => honest(); // the first one lands
  await q.out("4"); assert.match(q.text("takesays"), /^The vault changed since it was shown/); assert.equal(await q.dollars(TO), usd(4)); assert.equal(q.text("holds"), "$6.00 in this vault.");
});

test("somebody sent it, and X Layer doesn't give the events: that is not called failed", async () => {
  const p = await open(); await p.look(); await p.out("4"); p.hook = async (u, m, params, honest) => { if (m === "eth_getLogs") return silent(); if (m === "eth_sendRawTransaction") { await (p.before ??= (({ to, data }) => p.answer("eth_sendTransaction", [{ from: thief.address, to, data }]))(parseTransaction(params[0]))); return slow(); } return honest(); };
  await p.press("take"); assert.match(p.text("takesays"), /^The vault changed, and X Layer doesn't show whether it was by this/); assert.equal(await p.dollars(TO), usd(4));
  // The same, and the events show that the owner did something else: then it is over, and was not this.
  const q = await open(); await q.look(); await q.out("4"); q.hook = async (_u, m, _p, honest) => { if (m !== "eth_sendRawTransaction") return honest(); await (q.before ??= q.state().then((s) => q.answer("eth_sendTransaction", [{ from: TO, ...W.setRulesCall(s, W.openOwner(KEY), { ...s.rules, perDay: 0 }) }]))); return slow(); };
  await q.press("take"); assert.match(q.text("takesays"), /did not go through, and now it can't any more/); assert.equal(await q.dollars(TO), 0n);
});

test("OKB on its way back never keeps the agent from being stopped, and ends when its number is used", async () => {
  const p = await open(); await p.look(); p.$("backto").value = TO; await p.press("back"); p.hook = hold; await p.press("back"); assert.match(p.text("backsays"), /can still happen/);
  p.hook = (_u, _m, _p, honest) => honest(); await p.press("stop"); assert.match(p.text("stopsays"), /^Stopped/); assert.match(p.text("backsays"), /never confirmed this/); assert.equal((await p.state()).rules.perDay, 0);
  const [a, b] = [p.raws[0], p.raws.at(-1)].map(parseTransaction); assert.equal(a.nonce ?? 0, b.nonce ?? 0); assert.ok(b.gasPrice * 10n >= a.gasPrice * 11n); // the same number, and enough more for the nodes to take it instead
  await p.press("back"); p.hook = hold; await p.press("back"); p.hook = (_u, _m, _p, honest) => honest(); await p.out("1"); assert.match(p.text("takesays"), /^Send \$1\.00/); await p.press("take"); assert.match(p.text("takesays"), /went to/); // asked first, and still with the higher price
  const [c, d] = p.raws.slice(-4).map(parseTransaction).filter((x, i, all) => !i || all[i - 1].gasPrice !== x.gasPrice); assert.equal(c.nonce, d.nonce); assert.ok(d.gasPrice * 10n >= c.gasPrice * 11n);
  await p.press("back"); p.hook = hold; await p.press("back"); const q = await open({ on: p }); await q.look(); q.$("backto").value = SHOP; await q.press("back"); await q.press("back"); assert.match(q.text("backsays"), /^The OKB went/); // from another page
  p.hook = async (_u, m, _p, honest) => (m === "eth_sendRawTransaction" ? no("nonce too low") : honest()); await p.press("back"); assert.match(p.text("backsays"), /^Another transaction of this tool/);
});

test("Stop pressed while money is on its way: the agent is stopped right after, also when the other one never lands", async () => {
  const p = await open(); await p.look(); await p.out("1"); const both = Promise.all([p.press("take"), p.press("stop")]); assert.match(p.text("stopsays"), /stopped right after the one before/); await both;
  for (let i = 0; i < 400 && !/^Stopped/.test(p.text("stopsays")); i++) await new Promise((f) => setTimeout(f, 10)); assert.match(p.text("takesays"), /went to/); assert.deepEqual([await p.dollars(TO), (await p.state()).rules.perDay], [usd(1), 0]);
  const q = await open(); await q.look(); await q.out("1"); q.hook = async (u, m, params, honest) => (m === "eth_sendRawTransaction" && parseTransaction(params[0]).gasPrice === (0x1312d01n * 3n) / 2n ? "0x" : honest()); await Promise.all([q.press("take"), q.press("stop")]);
  for (let i = 0; i < 400 && !/^Stopped/.test(q.text("stopsays")); i++) await new Promise((f) => setTimeout(f, 10)); assert.match(q.text("stopsays"), /^Stopped/); assert.match(q.text("takesays"), /never confirmed this/); assert.ok(q.asked.filter((a) => a.method === "eth_getTransactionReceipt").length < 60); assert.deepEqual([await q.dollars(TO), (await q.state()).rules.perDay], [0n, 0]);
  await q.out("1"); assert.match(q.text("takesays"), /^Send \$1\.00/); // what is shown is the vault after the stop
});

test("only stopping goes past something that isn't confirmed, and past a vault that changed by a payment out", async () => {
  const p = await open(); await p.look(); await p.out("1"); p.hook = hold; await p.press("take"); p.$("backto").value = TO; await p.press("back"); assert.match(p.text("backsays"), /^The one before is not confirmed yet/);
  const n = p.different(); await p.press("take"); assert.match(p.text("takesays"), /can still happen/); assert.equal(p.different(), n); // it is still the same one
  const q = await open(); await q.look(); const { to, data } = W.withdrawCall(await q.state(), W.openOwner(KEY), { to: TO, amount: usd(1) }); await q.answer("eth_sendTransaction", [{ from: thief.address, to, data }]); await q.press("stop"); assert.match(q.text("stopsays"), /^Stopped/);
});

test("sending all the OKB needs more than the fee and the one percent", async () => {
  const has = (n) => async (m) => ({ eth_gasPrice: "0x2", eth_getTransactionCount: "0x0", eth_getBalance: `0x${n.toString(16)}`, eth_estimateGas: "0x64" })[m], go = (n) => prepare(has(n), { address: FEE }, { to: TO, all: true }); // a fee of 100 × 1.2 × 3
  for (const n of [0, 359, 360, 363]) await assert.rejects(go(n), /Nothing was sent/, String(n)); assert.equal((await go(1000)).value, 630n);
});

test("a node that hangs is not waited for", async () => {
  const p = await open(); await p.look(); p.hook = (u, m, _p, honest) => (u === URLS[2] && /Receipt|sendRaw/.test(m) ? new Promise(() => {}) : honest()); const t = Date.now(); await p.press("stop"); assert.match(p.text("stopsays"), /^Stopped/); assert.ok(Date.now() - t < 6000);
  let n = 0; assert.equal(await deliver([async (m) => (m === "eth_getTransactionReceipt" ? null : "0x"), () => { n++; return new Promise(() => {}); }], p.raws[0], { pause: (ms) => new Promise((f) => setTimeout(f, ms === 4000 ? 50 : 0)), rounds: 12 }), "unclear"); assert.equal(n, 1); // and not asked again while it hangs
});

test("everything that is in the vault is told: also OKB, and what X Layer didn't show", async () => {
  const p = await open(); await p.answer.alone(async () => { await p.w.evm.stateManager.putAccount(at(p.w.vault), Object.assign(await p.w.evm.stateManager.getAccount(at(p.w.vault)), { balance: 5n * OKB + 1n })); });
  p.hook = async (_u, m, params, honest) => (m === "eth_call" && params[0].to.toLowerCase() === W.OTHERS[1].address.toLowerCase() ? silent() : honest()); await p.look();
  assert.equal(p.text("holds"), "$10.00 in this vault, and 5 OKB."); assert.match(p.text("unread"), /^X Layer didn't show whether there is also USDC in it/); assert.match(p.text("agent"), /0x[0-9a-fA-F]{40}$/);
  p.$("kind").value = "2"; p.$("kind").onchange(); await p.out("1"); assert.match(p.text("takesays"), /didn't show how much USDC/); p.$("kind").value = "3"; p.$("kind").onchange(); assert.equal(p.$("by").value, "5.000000000000000001"); await p.out("1e3"); assert.match(p.text("takesays"), /An amount of OKB is a number/); await p.out("6"); assert.match(p.text("takesays"), /^There is 5 OKB/);
  await p.out("5,000000000000000001"); assert.match(p.text("takesays"), /^Send 5\.000000000000000001 OKB over X Layer/); await p.press("take"); assert.match(p.text("takesays"), /OKB went to/); assert.equal(BigInt(await p.answer("eth_getBalance", [TO, "latest"])), 5n * OKB + 1n);
  p.hook = (_u, _m, _p, honest) => honest(); await p.press("look"); assert.deepEqual([p.text("unread"), p.text("holds")], ["", "$10.00 in this vault."]); for (const to of [...W.OTHERS.map((o) => o.address), p.w.list, LIVE.factory, LIVE.list, LIVE.code, LIVE.badge]) { await p.out("1", to); assert.match(p.text("takesays"), /is lost or comes nowhere/, to); }
});

test("a receipt is not believed alone, a node that wants a little more OKB gets it, and who is done is not asked for more", async () => {
  const p = await open(); await p.look(); p.hook = async (_u, m, _p, honest) => (m === "eth_sendRawTransaction" ? "0x" : m === "eth_getTransactionReceipt" ? { status: "0x1" } : honest()); await p.press("stop"); assert.match(p.text("stopsays"), /says that it went through, but doesn't show it/); assert.equal((await p.state()).rules.perDay, 3);
  p.hook = async (_u, m, params, honest) => { if (m === "eth_sendRawTransaction") { const tx = parseTransaction(params[0]); if (BigInt(await p.answer("eth_getBalance", [FEE, "latest"])) < tx.gas * tx.gasPrice + tx.value + 10n ** 10n) return no("insufficient funds for L1 fee"); } return honest(); };
  p.$("backto").value = TO; await p.press("back"); await p.press("back"); assert.match(p.text("backsays"), /^The OKB went/); assert.match(p.text("feesays"), /left, and you are done/); assert.equal(p.$("fund").hidden, true); await p.press("look"); assert.match(p.text("feesays"), /Send it 0\.001 OKB/); assert.equal(p.$("fund").hidden, false);
  p.$("keyfile").files = []; await p.$("keyfile").onchange(); assert.equal(p.$("vault").hidden, false); // the choice of a file was called off
});

test("the account for the fee: the same for the same key, another for another, and not the owner's or a key that is used elsewhere", () => {
  assert.equal(feeAccount(KEY).address, FEE); assert.equal(FEE, "0x01db66F916AB581a27Dcb6451267d900f37D7460"); // it holds money of owners: this must never change
  assert.notEqual(feeAccount(fileOf(2)).address, FEE); assert.notEqual(W.privateKeyToAccount(JSON.parse(KEY).seed).address, FEE); assert.throws(() => feeAccount(KEY.replace(/"0x01/, '"0x02')), /damaged/);
  assert.deepEqual([okb(0n), okb(OKB), okb(OKB / 1000n), okb(1n), okb(1n, true), okb(12_345_678_901_234_567n)], ["0", "1", "0.001", "0", "0.00000001", "0.01234567"]);
});
