// An agent that buys with a vault (agent.mjs): against a made-up seller and facilitator, the contracts in the EVM in memory, and x402 Doctor's
// answer made up too. The seller sends what the agent signed to the token, as a facilitator does. No network, no real key.
import { test } from "node:test";
import assert from "node:assert/strict";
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

test("Fizzl Pay has no X Layer option for a seller it won't take: said, and nothing is sent", async () => {
  const x = await scene({ shop: { onlyBase: [BASE], accepts: [BASE] } });
  await refuses(x, "no_option", URL_, {}, { max: "0.02", through: FIZZL_PAY });
  x.s.onlyBase = [{ ...BASE, network: "eip155:137" }]; const n = x.seen.length;
  await refuses(x, "no_option", URL_, {}, { max: "0.02", through: FIZZL_PAY });
  assert.equal(x.seen.length, n + 1, "Fizzl Pay is not asked for a seller that isn't on Base");
});
