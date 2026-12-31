// An agent that buys with a vault (agent.mjs): against a made-up seller and facilitator, the contracts in the EVM in memory, and x402 Doctor's
// answer made up too. The seller sends what the agent signed to the token, as a facilitator does. No network, no real key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { recoverMessageAddress } from "viem";
import { FIZZL_PAY, NotPaid, askedBy, vaultPayer } from "../agent.mjs";
import * as V from "../vault.mjs";
import { rpc } from "../wallet.mjs";
import { chain, listAnswer } from "./chain.mjs";
import { AgentVaultFactory, CROOK, MockToken, SHOP, SHOP2, T0, agent, thief, usd, world } from "./world.mjs";

const KEY = `0x${"b2".repeat(32)}`, CROOKED = `0x${"c3".repeat(32)}`, URL_ = "https://shop.example/data";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64"), open = (s) => JSON.parse(Buffer.from(s, "base64").toString());
const option = (over = {}) => ({ scheme: "exact", network: "eip155:196", asset: V.USDT.address, amount: "10000", payTo: SHOP, maxTimeoutSeconds: 60, extra: { name: "USD₮0", version: "1" }, ...over });

// A shop on this chain. `shop` changes what it does; `seen` is what it got.
async function scene({ rules = {}, shop = {}, list = {} } = {}) {
  const w = await world({ rules }), code = (await w.call(AgentVaultFactory, w.factory, "code")).result, seen = [], asked = [];
  w.at = T0;
  const node = chain(w, () => w.at), ask = async (m, p) => { asked.push(m); return node(m, p); };
  const s = { accepts: [option()], settle: true, ...shop };
  // Through the same node, so that what several programs do at once stays one thing after the other.
  const settle = async (p) => {
    const a = p.payload.authorization, hash = await node("eth_sendTransaction", [{ to: w.token, data: V.call(MockToken.abi, "transferWithAuthorization", [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, p.payload.signature]) }]);
    return { ok: (await node("eth_getTransactionReceipt", [hash])).status === "0x1" };
  };
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/api/v1/vault/list")) return s.noList ? new Response("busy", { status: 503 }) : Response.json({ ...listAnswer(w, code), ...list });
    assert.equal(init.redirect, "manual", "a payment never follows a redirect to somebody else");
    const headers = new Headers(init.headers), paid = headers.get("payment-signature");
    seen.push({ url: String(url), method: init.method ?? "GET", body: init.body, headers, paid });
    if (s.onlyBase && !String(url).startsWith(FIZZL_PAY)) return new Response("{}", { status: 402, headers: { "payment-required": b64({ x402Version: 2, accepts: s.onlyBase }) } });
    if (s.free) return new Response("free");
    if (!paid) return new Response("{}", { status: s.status ?? 402, headers: s.header === null ? {} : { "payment-required": s.header ?? b64({ x402Version: 2, resource: { url: URL_ }, accepts: s.accepts }) } });
    if (s.before) await s.before(w);
    const r = s.settle ? await settle(open(paid)) : { ok: false };
    if (s.lost) throw new Error("socket hang up");
    return r.ok ? new Response("the data", { headers: { "payment-response": b64({ success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:196" }) } }) : new Response("{}", { status: 402 });
  };
  const pay = vaultPayer({ vault: w.vault, key: KEY, code, ask, fetchImpl, pause: 0 });
  return { w, s, pay, seen, asked, code, ask, fetchImpl, has: (who) => w.balance(who) };
}
const refuses = async (x, code, url = URL_, init, opts = { max: "0.05" }) => {
  const before = x.seen.filter((c) => c.paid).length;
  await assert.rejects(x.pay(url, init, opts), (e) => { assert.ok(e instanceof NotPaid, e.stack); assert.equal(e.code, code, e.message); return true; });
  assert.equal(x.seen.filter((c) => c.paid).length, before, "nothing was sent");
};

test("a listed seller is paid out of the vault, with the numbers of the day in order", async () => {
  const x = await scene();
  const one = await x.pay(URL_, { method: "POST", body: "{\"q\":1}", headers: { "content-type": "application/json" } }, { max: "0.01" });
  assert.equal(one.response.status, 200); assert.equal(await one.response.text(), "the data");
  assert.deepEqual([one.payment.paid, one.payment.n, one.payment.value, one.payment.transaction], [true, 0, 10_000n, `0x${"ab".repeat(32)}`]);
  assert.equal(await x.has(SHOP), 10_000n);
  // Both times the same request; the second with the payment, for the option the seller gave.
  assert.deepEqual(x.seen.map((c) => [c.method, c.body, c.headers.get("content-type"), Boolean(c.paid)]), [["POST", "{\"q\":1}", "application/json", false], ["POST", "{\"q\":1}", "application/json", true]]);
  const sent = open(x.seen[1].paid);
  assert.deepEqual([sent.x402Version, sent.accepted, sent.resource, sent.payload.authorization.from.toLowerCase()], [2, option(), { url: URL_ }, x.w.vault.toLowerCase()]);
  assert.equal(Number(sent.payload.authorization.validBefore) - T0, 60);
  assert.equal((await x.pay(URL_, {}, { max: "0.01" })).payment.n, 1);
  assert.equal((await x.pay(URL_, {}, { max: "0.01" })).payment.n, 2);
  await refuses(x, "used_up");
  x.w.at += V.DAY; // the next day there are new ones
  assert.equal((await x.pay(URL_, {}, { max: "0.01" })).payment.n, 0);
  assert.equal(await x.has(SHOP), 40_000n);
});

test("another program with the same key has used numbers: they are skipped", async () => {
  const x = await scene();
  await x.w.pay({ n: 0 });
  assert.equal((await x.pay(URL_, {}, { max: "0.01" })).payment.n, 1);
});

test("several at once each get a number of their own", async () => {
  const x = await scene();
  const all = await Promise.all([1, 2, 3].map(() => x.pay(URL_, {}, { max: "0.01" })));
  assert.deepEqual(all.map((r) => r.payment.n).sort(), [0, 1, 2]);
  assert.equal(await x.has(SHOP), 30_000n);
});

test("what the vault would not pay is never sent", async () => {
  const x = await scene({ rules: { perPayment: usd(0.02) } });
  x.s.accepts = [option({ payTo: CROOK })]; await refuses(x, "not_listed");
  x.s.accepts = [option({ amount: "20001" })]; await refuses(x, "too_much");
  x.s.accepts = [option({ amount: "20000" })]; await refuses(x, "too_much", URL_, {}, { max: "0.01" });
  x.s.accepts = [option({ amount: "0" })]; await refuses(x, "not_x402");
  x.s.accepts = [option({ amount: "0.01" })]; await refuses(x, "not_x402");
  x.s.accepts = [option({ payTo: "0x12" })]; await refuses(x, "not_x402");
  x.s.accepts = [option()]; await refuses(x, "no_max", URL_, {}, {});
  await refuses(x, "no_https", "http://shop.example/data");
  await refuses(x, "body", URL_, { method: "POST", body: new Uint8Array(3) });
  x.w.at = T0 + V.DAY - (T0 % V.DAY) - 10; await refuses(x, "midnight");
  x.s.accepts = [option({ maxTimeoutSeconds: 300 })]; x.w.at -= 250; await refuses(x, "midnight"); // this seller may take five minutes
  x.s.accepts = [option()]; assert.equal((await x.pay.look(URL_, {}, { max: "0.01" })).payment.n, 0);
  x.w.at = T0 + 3 * V.DAY; await refuses(x, "refused"); // the list is too old for this vault
});

test("the wrong vault, the wrong key, an empty vault and a list that can't be read", async () => {
  const x = await scene();
  const other = (o) => ({ ...x, pay: vaultPayer({ vault: x.w.vault, key: KEY, code: x.code, ask: x.ask, fetchImpl: x.fetchImpl, pause: 0, ...o }) });
  await refuses(other({ key: CROOKED }), "not_the_agent");
  await refuses(other({ vault: x.w.token }), "no_vault");
  await refuses(await scene({ list: { known: false } }), "no_list");
  await refuses(await scene({ list: { on_chain: { list: CROOK } } }), "other_list");
  await refuses(await scene({ shop: { noList: true } }), "no_list");
  const y = await scene({ rules: { perPayment: usd(100) }, shop: { accepts: [option({ amount: "10000001" })] } });
  await refuses(y, "empty", URL_, {}, { max: "50" });
  assert.notEqual(agent.address, thief.address);
});

test("a proof that is wrong for this seller is refused by X Layer before anything is sent", async () => {
  const x = await scene(), l = listAnswer(x.w, x.code);
  const y = await scene({ list: { sellers: l.sellers.map((s) => ({ ...s, proof: [] })) } });
  await refuses(y, "refused");
});

test("only an exact payment in this dollar on X Layer is taken, and the first that fits", async () => {
  const answer = (accepts, x402Version = 2) => new Response("{}", { status: 402, headers: { "payment-required": b64({ x402Version, accepts }) } });
  const fits = option({ asset: V.USDT.address.toLowerCase(), amount: "3000" });
  assert.equal((await askedBy(answer([option({ network: "eip155:8453" }), option({ scheme: "upto" }), option({ scheme: "aggr_deferred" }), option({ asset: CROOK }), option({ extra: { ...option().extra, assetTransferMethod: "permit2" } }), option({ extra: { name: "USD Coin", version: "2" } }), fits, option()]))).option.amount, "3000");
  await assert.rejects(askedBy(answer([option({ network: "eip155:8453" })])), { code: "no_option" });
  await assert.rejects(askedBy(answer([option()], 1)), { code: "not_x402" });
  await assert.rejects(askedBy(new Response("pay up", { status: 402 })), { code: "not_x402" });
  await assert.rejects(askedBy(new Response("{}", { status: 402, headers: { "payment-required": "%%%" } })), { code: "not_x402" });
  assert.equal((await askedBy(Response.json({ x402Version: 2, accepts: [fits] }, { status: 402 }))).option.amount, "3000", "a seller that puts it in the body");
});

test("nothing asked, nothing paid", async () => {
  const x = await scene({ shop: { free: true } }), r = await x.pay(URL_, {}, { max: "0.01" });
  assert.equal(r.payment, null); assert.equal(await r.response.text(), "free"); assert.deepEqual(x.asked, []);
});

test("the answer got lost: the chain says that the money moved, and the same payment again costs nothing", async () => {
  const x = await scene({ shop: { lost: true } }), r = await x.pay(URL_, {}, { max: "0.01" });
  assert.equal(r.response, null); assert.match(r.error.message, /hang up/); assert.equal(r.payment.paid, true);
  x.s.lost = false;
  const again = await x.pay.again(r.payment);
  assert.equal(x.seen.at(-1).paid, r.payment.header, "the very same payment");
  assert.equal(again.payment.paid, true); assert.equal(await x.has(SHOP), 10_000n);
});

test("not settled: open until it runs out, and then surely not paid", async () => {
  const x = await scene({ shop: { settle: false } }), r = await x.pay(URL_, {}, { max: "0.01" });
  assert.equal(r.response.status, 402); assert.equal(r.payment.paid, null, "a facilitator can still send it");
  x.s.settle = true;
  const next = await x.pay(URL_, {}, { max: "0.01" });
  assert.equal(next.payment.n, 1, "a number that may still be used is not given out again");
  x.s.settle = false; x.w.at += 61;
  assert.equal((await x.pay.again(r.payment)).payment.paid, false);
});

test("the seller goes off the list between signing and settling: not paid", async () => {
  const x = await scene({ shop: { before: async (w) => { const l = V.listOf([SHOP2]); assert.ok((await w.publish({ sequence: 2, root: l.root, total: l.total })).ok); } } });
  const r = await x.pay(URL_, {}, { max: "0.01" });
  assert.equal(r.response.status, 402); assert.equal(r.payment.paid, null); assert.equal(await x.has(SHOP), 0n);
});

test("a look signs and sends nothing", async () => {
  const x = await scene(), { payment } = await x.pay.look(URL_, {}, { max: "0.01" });
  assert.equal(payment.n, 0); assert.equal(x.seen.length, 1); assert.equal(await x.has(SHOP), 0n);
});

test("X Layer doesn't answer: that is no refusal, and nothing is sent", async () => {
  const x = await scene(), silent = rpc(["https://a.example"], async () => { throw new Error("no route"); });
  const pay = vaultPayer({ vault: x.w.vault, key: KEY, code: x.code, ask: silent, fetchImpl: x.fetchImpl, pause: 0 });
  await assert.rejects(pay(URL_, {}, { max: "0.01" }), (e) => !(e instanceof NotPaid) && /didn't answer/.test(e.message));
  assert.equal(x.seen.filter((c) => c.paid).length, 0);
});

test("another payment took the number: this one is not called paid", async () => {
  const x = await scene({ shop: { settle: false } }), other = async (o) => vaultPayer({ vault: x.w.vault, key: KEY, code: x.code, ask: x.ask, fetchImpl: x.fetchImpl, pause: 0 })(URL_, {}, { max: "0.05", ...o });
  const slow = await other(); assert.deepEqual([slow.payment.n, slow.payment.paid], [0, null]); // the first seller has not settled yet
  // A second program can't know that, and takes the same number. Then the first payment settles after all.
  x.s.accepts = [option({ payTo: SHOP2, amount: "20000" })];
  const a = slow.payment.authorization, settle = () => x.ask("eth_sendTransaction", [{ to: x.w.token, data: V.call(MockToken.abi, "transferWithAuthorization", [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, slow.payment.payload.signature]) }]);
  x.s.before = settle; const second = await other();
  assert.deepEqual([second.payment.n, second.response.status, second.payment.paid], [0, 402, false]);
  assert.equal(await x.pay.landed(slow.payment), true);
  assert.deepEqual([await x.has(SHOP), await x.has(SHOP2)], [10_000n, 0n]);
  // The same seller with another amount is another payment too; and with no record of it, nothing is claimed.
  assert.equal(await x.pay.landed({ ...slow.payment, authorization: { ...a, value: "10001" } }), false);
  assert.equal(await x.pay.landed({ ...slow.payment, authorization: { ...a, to: SHOP2 } }), false);
  const from = { vault: x.w.vault, key: KEY, code: x.code, fetchImpl: x.fetchImpl, pause: 0 }, odd = vaultPayer({ ...from, ask: async (m, q) => { const r = await x.ask(m, q); return m === "eth_getTransactionReceipt" ? { ...r, logs: r.logs.map((l) => (l.topics.length === 3 && l.data !== "0x" ? { ...l, topics: [l.topics[0], l.topics[2], l.topics[2]] } : l)) } : r; } });
  assert.equal(await odd.landed(slow.payment), null, "a move out of another account says nothing about this one");
  const blind = vaultPayer({ vault: x.w.vault, key: KEY, code: x.code, fetchImpl: x.fetchImpl, pause: 0, ask: async (m, q) => { if (m === "eth_getLogs") throw new Error("busy"); return x.ask(m, q); } });
  assert.equal(await blind.landed(slow.payment), null);
  x.w.at += 400; assert.equal(await blind.landed(slow.payment), null, "used, and by whom is not known: also later");
});

test("found when it lies more than a hundred blocks on, X Layer's most for one question", async () => {
  const x = await scene(), far = async (m, q) => {
    if (m === "eth_getBlockByNumber") { const b = await x.ask(m, q); return { ...b, number: `0x${(Number(b.number) + (x.w.later ?? 0)).toString(16)}` }; }
    if (m !== "eth_getLogs") return x.ask(m, q);
    assert.ok(Number(q[0].toBlock) - Number(q[0].fromBlock) < 100);
    return Number(q[0].fromBlock) > 200 ? x.ask(m, [{ ...q[0], fromBlock: "0x0", toBlock: "0x50" }]) : [];
  };
  const pay = vaultPayer({ vault: x.w.vault, key: KEY, code: x.code, ask: far, fetchImpl: x.fetchImpl, pause: 0 });
  x.s.before = async () => { x.w.later = 290; };
  assert.equal((await pay(URL_, {}, { max: "0.01" })).payment.paid, true);
});

test("an id of its own goes along where the seller keeps answers by one, the same id when it is sent again", async () => {
  const x = await scene(), ext = { info: { required: false }, schema: { type: "object" } };
  x.s.header = b64({ x402Version: 2, accepts: [option()], extensions: { "payment-identifier": ext, bazaar: { info: {} } } });
  const one = await x.pay(URL_, {}, { max: "0.01" }), two = await x.pay(URL_, {}, { max: "0.01" }); await x.pay.again(one.payment);
  const ids = x.seen.filter((c) => c.paid).map((c) => open(c.paid).extensions), id = ids[0]["payment-identifier"].info.id;
  assert.match(id, /^[a-zA-Z0-9_-]{16,128}$/); assert.deepEqual(ids[0], { "payment-identifier": { ...ext, info: { required: false, id } } });
  assert.notEqual(ids[1]["payment-identifier"].info.id, id); assert.deepEqual(ids[2], ids[0]); assert.equal(two.payment.n, 1);
  x.s.header = undefined; await x.pay(URL_, {}, { max: "0.01" }); assert.equal(open(x.seen.at(-1).paid).extensions, undefined);
});

test("what the seller says about the transaction is shown only when it is one", async () => {
  const x = await scene(), fetchImpl = async (u, i) => { const r = await x.fetchImpl(u, i); return r.ok && r.headers.has("payment-response") ? new Response("the data", { headers: { "payment-response": b64({ transaction: "0x12\n::error::" }) } }) : r; };
  const r = await vaultPayer({ vault: x.w.vault, key: KEY, code: x.code, ask: x.ask, fetchImpl, pause: 0 })(URL_, {}, { max: "0.01" });
  assert.deepEqual([r.payment.paid, r.payment.transaction], [true, null]);
});

test("a vault for another token is not paid from", async () => {
  const x = await scene(), { result: vault } = await x.w.create({ ...x.w.rules, token: x.w.token2 });
  await refuses({ ...x, pay: vaultPayer({ vault, key: KEY, code: x.code, ask: x.ask, fetchImpl: x.fetchImpl, pause: 0 }) }, "other_token");
});

const BASE = { scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "10000", payTo: CROOK, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
test("a seller that only takes Base: through Fizzl Pay when asked for, which is what the vault pays", async () => {
  const x = await scene({ shop: { onlyBase: [BASE], accepts: [option({ amount: "12000" })] } });
  await refuses(x, "no_option");
  const r = await x.pay(`${URL_}?a=1&b=2`, { method: "POST", body: "{\"q\":1}", headers: { "x-secret": "of the seller" } }, { max: "0.02", through: FIZZL_PAY });
  assert.deepEqual([r.payment.paid, r.payment.value, r.payment.to], [true, 12_000n, SHOP]);
  const [asked, sent] = x.seen.slice(-2), u = new URL(sent.url);
  assert.deepEqual([u.origin + u.pathname, u.searchParams.get("url"), u.searchParams.get("method"), sent.method, sent.body], [FIZZL_PAY, `${URL_}?a=1&b=2`, "POST", "POST", "{\"q\":1}"]);
  assert.deepEqual([asked.url, asked.paid, sent.headers.get("x-secret")], [sent.url, null, null]);
  assert.equal(await x.has(CROOK), 0n);
  const get = await x.pay(URL_, {}, { max: "0.02", through: FIZZL_PAY }), v = new URL(x.seen.at(-1).url);
  assert.deepEqual([get.payment.n, v.searchParams.get("method"), x.seen.at(-1).method, x.seen.at(-1).body], [1, "GET", "POST", undefined]);
  await refuses(x, "too_much", URL_, {}, { max: "0.01", through: FIZZL_PAY }); // the fee counts too
});

test("{ direct: false } leaves a seller's own X Layer option alone and goes through Fizzl Pay, or nowhere", async () => {
  const x = await scene({ shop: { onlyBase: [option(), BASE], accepts: [option({ amount: "12000" })] } });
  const r = await x.pay(URL_, {}, { max: "0.02", through: FIZZL_PAY, direct: false }), u = new URL(x.seen.at(-1).url);
  assert.deepEqual([r.payment.paid, r.payment.value, u.origin + u.pathname, u.searchParams.get("url")], [true, 12_000n, FIZZL_PAY, URL_]);
  const n = x.seen.length, look = await x.pay.look(URL_, {}, { max: "0.02", through: FIZZL_PAY, direct: false });
  assert.deepEqual([look.payment.value, x.seen.slice(n).some((s) => s.paid)], [12_000n, false]);
  const here = await x.pay.look(URL_, {}, { max: "0.02", through: FIZZL_PAY }); // not asked for: the seller itself, on X Layer
  assert.deepEqual([here.payment.value, here.payment.request.url], [BigInt(option().amount), URL_]);
  await refuses(x, "no_way", URL_, {}, { max: "0.02", direct: false });
  for (const direct of ["false", null, 0]) await refuses(x, "no_way", URL_, {}, { max: "0.02", through: FIZZL_PAY, direct });
  await refuses(x, "no_option", URL_, { method: "PUT" }, { max: "0.02", through: FIZZL_PAY, direct: false });
  x.s.onlyBase = [option()]; const m = x.seen.length; // nothing on Base: never quietly paid directly after all
  await refuses(x, "no_option", URL_, {}, { max: "0.02", through: FIZZL_PAY, direct: false });
  assert.equal(x.seen.length, m + 1, "Fizzl Pay is not asked");
  await assert.rejects(x.pay(URL_, {}, { max: "0.02", through: FIZZL_PAY, direct: false }), /takes no USDC on Base/);
  x.s.onlyBase = [option(), BASE]; x.s.accepts = [BASE]; // Fizzl Pay doesn't take it from X Layer: its reason, not one about the seller
  await assert.rejects(x.pay(URL_, {}, { max: "0.02", through: FIZZL_PAY, direct: false }), (e) => e.code === "no_option" && /^Fizzl Pay takes no payment from X Layer/.test(e.message));
});

test("Fizzl Pay has no X Layer option for a seller it won't take: said, and nothing is sent", async () => {
  const x = await scene({ shop: { onlyBase: [BASE], accepts: [BASE] } });
  await refuses(x, "no_option", URL_, {}, { max: "0.02", through: FIZZL_PAY });
  x.s.onlyBase = [{ ...BASE, network: "eip155:137" }]; const n = x.seen.length;
  await refuses(x, "no_option", URL_, {}, { max: "0.02", through: FIZZL_PAY });
  assert.equal(x.seen.length, n + 1, "Fizzl Pay is not asked for a seller that isn't on Base");
});

test("free checks for who holds AFUEL: the agent shows who it is at x402 Doctor, and nowhere else", async () => {
  const x = await scene({ shop: { free: true } }), doctor = "https://x402-doctor.fizzl.eu";
  const last = async (url, opts) => { await x.pay(url, { headers: { a: "b" } }, { max: "0.01", ...opts }); return x.seen.at(-1).headers; };
  const h = await last(`${doctor}/api/v1/preflight?url=x`, { afuel: true });
  assert.deepEqual([h.get("a"), h.get("x-vault")], ["b", x.w.vault]);
  assert.equal(await recoverMessageAddress({ message: `fizzl-vault-agent:${x.w.vault.toLowerCase()}:${h.get("x-vault-timestamp")}`, signature: h.get("x-vault-signature") }), agent.address);
  assert.ok(Math.abs(Number(h.get("x-vault-timestamp")) - Date.now() / 1000) < 5);
  for (const [url, opts] of [[`${doctor}/api/v1/preflight`, {}], [URL_, { afuel: true }], ["https://x402-doctor.fizzl.eu.example/x", { afuel: true }], [`${doctor}:444/x`, { afuel: true }]]) assert.equal((await last(url, opts)).get("x-vault"), null, url);
  await x.pay.look(`${doctor}/api/v1/preflight`, {}, { max: "0.01", afuel: true }); assert.equal(x.seen.at(-1).headers.get("x-vault"), null, "only looking uses up no free call");
  // Used up: the server asks money after all, and the payment goes without them.
  x.s.free = false; const r = await x.pay(`${doctor}/api/v1/preflight`, {}, { max: "0.01", afuel: true });
  assert.deepEqual([r.payment.paid, x.seen.at(-1).headers.get("x-vault")], [true, null]);
});
