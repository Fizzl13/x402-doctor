// lib/pay-once.js against shops on this machine: one that does it right, one that does it right in other words, and shops that each
// get one thing wrong. And who may be checked: only a shop whose own host says so.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { paymentMiddleware, x402ResourceServer } = require("@x402/express");
const { ExactEvmScheme } = require("@x402/evm/exact/server");
const { generatePrivateKey } = require("viem/accounts");
const { createPaymentRetry, paymentIdentifierExtension } = require("../lib/payment-retry");
const { createRail } = require("../lib/payment-rail");
const { createSpotWallet } = require("../lib/spot-wallet");
const { createSafeFetch } = require("../lib/safe-fetch");
const { look, viewOf, payOnce, buyOnce, guardedFetch, FILE } = require("../lib/pay-once");

const BASE = "eip155:8453", PAY_TO = "0x1111111111111111111111111111111111111111", HOST = "https://shop.example";
const quiet = { warn() {}, error() {}, log() {} };
const headerOf = (req) => { const h = req.get("payment-signature"); return h && JSON.parse(Buffer.from(h, "base64")); };

// What the facilitator settled, with a block for every look and time that passes only in wait().
function ledger() {
  const used = new Map(), sent = [];
  let number = 1000, time = Math.floor(Date.now() / 1000);
  return {
    sent, wait: async (ms) => { time += ms / 1000; number += Math.ceil(ms / 200); },
    settle(p) {
      const { from, to, value, nonce } = p.payload.authorization, tx = `0x${String(sent.length + 1).padStart(64, "0")}`;
      if (used.has(nonce)) return { success: false, errorReason: "nonce_already_used", transaction: "", network: BASE };
      used.set(nonce, tx); sent.push({ from, to, units: Number(value), tx, number });
      return { success: true, transaction: tx, network: BASE, payer: from };
    },
    chain: { latest: async () => ({ number, time: Math.floor(time) }), used: async (_from, nonce) => used.has(nonce), sent: async (from, first) => sent.filter((t) => t.from === from && t.number >= first).map(({ to, units, tx }) => ({ to, units, tx })), balance: async () => 0 },
  };
}
// keeps: with our payment retry and lock; else a shop that only takes payments. wrap: what stands before all of it. broke: this payer has no money.
async function shop({ keeps = true, price = "$0.01", otherPrice = price, declares = true, wrap = null, seconds, file = {} } = {}) {
  const book = ledger(), payer = createSpotWallet({ key: generatePrivateKey(), capUsd: 0.1, eip3009Only: true }), app = express();
  const server = new x402ResourceServer({
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} }),
    verify: async (p) => (p.payload.authorization.from === payer.address ? { isValid: true, payer: payer.address } : { isValid: false, invalidReason: "insufficient_funds", payer: p.payload.authorization.from }),
    settle: async (p) => book.settle(p),
  }).register(BASE, new ExactEvmScheme());
  const retry = createPaymentRetry({ rail: createRail({ rpcs: {} }), log: quiet });
  let served = 0;
  app.use(express.json());
  app.get(FILE, (_req, res) => (file === null ? res.status(404).end() : res.json({ allow: "x402-doctor.fizzl.eu", payTo: PAY_TO, checks: [{ request: { url: `${HOST}/report/utrecht` }, other: { url: `${HOST}/report/delft` } }, { request: { url: `${HOST}/ask`, body: { q: "a" } }, other: { url: `${HOST}/ask`, body: { q: "b" } } }], ...file })));
  if (wrap) app.use(wrap);
  if (keeps) { retry.attach(server); app.use(retry.middleware); }
  const paid = (p) => ({ accepts: [{ scheme: "exact", price: p, network: BASE, payTo: PAY_TO, ...(seconds && { maxTimeoutSeconds: seconds }) }], description: "test", mimeType: "application/json", ...(declares ? { extensions: { ...paymentIdentifierExtension } } : {}) });
  app.use(paymentMiddleware({ "GET /report/utrecht": paid(price), "GET /report/delft": paid(otherPrice), "POST /ask": paid(price) }, server, undefined, undefined, true));
  app.get("/report/:city", (req, res) => { served++; res.json({ city: req.params.city, n: served }); });
  app.post("/ask", (req, res) => { served++; res.json({ asked: req.body.q, n: served }); });
  const http = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); }), there = `http://127.0.0.1:${http.address().port}`;
  const real = createSafeFetch({ allowPrivate: true }), at = (url) => { assert.ok(url.startsWith(`${HOST}/`), url); return url.replace(HOST, there); };
  const safeFetch = (url, how) => real(at(url), how);
  const plain = async (url, init) => { const res = await fetch(at(url), init), text = await res.text(); return { status: res.status, headers: res.headers, text: async () => text }; };
  const options = { wallet: payer, stranger: createSpotWallet({ key: generatePrivateKey(), capUsd: 0.1, eip3009Only: true }), chain: book.chain, fetch: plain };
  return { book, safeFetch, options, served: () => served, look: (url = `${HOST}/report/utrecht`) => look({ url }, { safeFetch }), close: () => { http.closeAllConnections(); http.close(); } };
}
async function whole(options, url) {
  const s = await shop(options);
  try {
    const seen = await s.look(url);
    assert.deepEqual(seen.problems, []);
    // The waits for the chain go by at once; those for the shop are short.
    const result = await payOnce(seen, { ...s.options, sleep: async (ms) => { await s.book.wait(ms); await new Promise((ok) => setTimeout(ok, 20)); } });
    return { ...result, wrong: result.steps.filter((x) => x.ok === false).map((x) => x.step), served: s.served(), book: s.book };
  } finally { s.close(); }
}
const GOOD = { "V6-01": "pass", "V6-02": "pass", "V6-03": "pass", "V6-04": "not_tried", "V6-05": "pass", "V6-06": "pass" };

test("a shop that keeps its answers passes, is paid once and works once", async () => {
  const r = await whole();
  assert.deepEqual([r.result, r.charged_times, r.wrong, r.served, r.cases], ["pass", 1, [], 1, GOOD], JSON.stringify(r.steps));
  assert.deepEqual(r.steps.map((s) => s.step), ["bought", "pair", "again", "resigned", "mismatch", "used", "stranger", "kept", "not_charged", "left"]);
  assert.deepEqual(r.transactions, [r.book.sent[0].tx]);
});

test("a POST with a body: the other request differs only in its body", async () => {
  const r = await whole({}, `${HOST}/ask`);
  assert.deepEqual([r.result, r.charged_times, r.served, r.cases], ["pass", 1, 1, GOOD], JSON.stringify(r.steps));
});

test("a shop with refusals of its own passes too: a second signature may be refused, and any clear no will do", async () => {
  // Answers the same payment with the same answer, and says 409 or 403 in its own words to the rest.
  const kept = new Map(), own = (req, res, next) => {
    const p = headerOf(req), id = p?.extensions?.["payment-identifier"]?.info?.id, nonce = p?.payload.authorization.nonce;
    if (!id) return next();
    const old = kept.get(id);
    if (old && old.from !== p.payload.authorization.from) return res.status(404).json({ error: "not_found" });
    if (old?.nonce === nonce && old.url === req.url) return old.body ? res.set("payment-response", old.receipt).json(old.body) : res.status(409).set("retry-after", "1").json({ error: "busy" });
    if (old) return res.status(409).json({ error: "payment_identifier_conflict" });
    if ([...kept.values()].some((k) => k.nonce === nonce)) return res.status(403).json({ error: "spent" });
    const mine = { nonce, url: req.url, from: p.payload.authorization.from }, json = res.json; kept.set(id, mine);
    res.json = function (body) { res.on("finish", () => Object.assign(mine, { body, receipt: res.getHeader("payment-response") })); return json.call(res, body); };
    next();
  };
  const r = await whole({ keeps: false, wrap: own });
  assert.deepEqual([r.result, r.charged_times, r.cases], ["pass", 1, GOOD], JSON.stringify(r.steps));
  assert.match(r.steps.find((s) => s.step === "resigned").saw, /refused: 409/);
});

test("a shop that forgets what it sold charges the second signature, and that is said", async () => {
  const r = await whole({ keeps: false });
  assert.deepEqual([r.result, r.charged_times, r.book.sent.length, r.cases["V6-01"], r.cases["V6-02"]], ["fail", 2, 2, "fail", "fail"], JSON.stringify(r.steps));
  assert.ok(r.wrong.includes("not_charged"));
  assert.match(r.steps.find((s) => s.step === "again").saw, /told to pay again/);
});

test("a shop that looks only at the payment id gives the answer to a stranger and for another request", async () => {
  const kept = new Map(), byId = (req, res, next) => {
    const id = headerOf(req)?.extensions?.["payment-identifier"]?.info?.id, old = id && kept.get(id);
    if (old) return res.set("payment-response", old.receipt).json(old.body);
    const json = res.json; res.json = function (body) { res.on("finish", () => { if (id && res.statusCode === 200) kept.set(id, { body, receipt: res.getHeader("payment-response") }); }); return json.call(res, body); };
    next();
  };
  const r = await whole({ keeps: false, wrap: byId });
  assert.deepEqual([r.result, r.cases["V6-03"], r.cases["V6-06"], r.cases["V6-01"]], ["fail", "fail", "fail", "pass"], JSON.stringify(r.steps));
  assert.ok(r.wrong.includes("mismatch") && r.wrong.includes("stranger"));
});

test("a shop that takes a used payment for something else", async () => {
  const seen = new Map(), generous = (req, res, next) => {
    const nonce = headerOf(req)?.payload.authorization.nonce, id = headerOf(req)?.extensions?.["payment-identifier"]?.info?.id;
    if (nonce && seen.has(nonce) && seen.get(nonce) !== id) return res.json({ free: true });
    if (nonce) seen.set(nonce, id);
    next();
  };
  const r = await whole({ wrap: generous });
  assert.deepEqual([r.result, r.wrong, r.cases["V6-05"]], ["fail", ["used"], "fail"], JSON.stringify(r.steps));
});

test("another answer the second time, and an answer without its transaction, are wrong; trouble is not known", async () => {
  let n = 0;
  const restless = await whole({ wrap: (_req, res, next) => { const send = res.send; res.send = function (b) { return send.call(res, res.statusCode === 200 && typeof b === "string" ? `${b}${" ".repeat(++n)}` : b); }; next(); } });
  assert.deepEqual([restless.result, restless.cases["V6-01"], restless.charged_times], ["fail", "fail", 1]);
  const mute = await whole({ wrap: (_req, res, next) => { const set = res.setHeader; res.setHeader = function (k, v) { return /payment-response/i.test(k) ? this : set.call(this, k, v); }; next(); } });
  assert.ok(mute.wrong.includes("bought"), JSON.stringify(mute.steps));
  // Out of order for a stranger's request only: that can't be judged, and the rest is still good.
  const down = await whole({ wrap: (req, res, next) => (headerOf(req) && req.url.includes("delft") ? res.status(503).end() : next()) });
  assert.deepEqual([down.result, down.wrong, down.cases["V6-05"], down.cases["V6-03"]], ["incomplete", [], "incomplete", "incomplete"], JSON.stringify(down.steps));
});

test("a shop that takes the payment and gives nothing gets no second signature", async () => {
  const r = await whole({ wrap: (req, res, next) => { if (!headerOf(req)) return next(); const send = res.end; res.end = function (...a) { res.statusCode = 500; return send.apply(res, a); }; next(); } });
  assert.equal(r.result, "fail", JSON.stringify(r.steps));
  assert.deepEqual([r.steps[0].step, r.steps[0].ok, r.book.sent.length], ["bought", false, 1]);
  assert.ok(!r.steps.some((s) => s.step === "resigned"));
});

test("only a shop whose own host allows it, for the requests it names and the address it is paid on", async () => {
  const get = async (options, url) => { const s = await shop(options); try { return viewOf(await s.look(url)); } finally { s.close(); } };
  const ok = await get();
  assert.deepEqual([ok.ready, ok.payment_id, ok.price_usd, ok.pay_to, ok.file.ok, ok.problems], [true, "offered", 0.01, PAY_TO, true, []]);
  const other = { url: `${HOST}/report/delft` }, request = { url: `${HOST}/report/utrecht` };
  for (const [what, file, code, why] of [
    ["no file", null, "no_file", /answers 404/],
    ["someone else is allowed", { allow: "other.example" }, "file_wrong", /"allow" must be/],
    ["no address", { payTo: "0x12" }, "file_wrong", /"payTo"/],
    ["this url is not in it", { checks: [{ request: other, other: request }] }, "file_wrong", /none of "checks"/],
    ["another host", { checks: [{ request, other: { url: "https://bank.example/pay" } }] }, "file_wrong", /another host/],
    ["another port", { checks: [{ request, other: { url: `${HOST}:8443/report/delft` } }] }, "file_wrong", /another host/],
    ["the same request twice", { checks: [{ request, other: request }] }, "file_wrong", /the same as/],
    ["no other request", { checks: [{ request }] }, "file_wrong", /"other" is missing/],
    ["a method of its own", { checks: [{ request, other: { ...other, method: "DELETE" } }] }, "file_wrong", /another method/],
    ["a large body", { checks: [{ request, other: { ...other, body: "x".repeat(9000) } }] }, "file_wrong", /over 8192 bytes/],
    ["too many", { checks: Array(21).fill({ request, other }) }, "file_wrong", /list of 1 to 20/],
  ]) {
    const v = await get({ file });
    assert.deepEqual([v.ready, v.file.ok, v.problems[0].code], [false, false, code], what);
    assert.match(v.problems[0].message, why, what);
    assert.equal(v.payment_id, "offered", what); // the free look says what it can without the file
    assert.ok(v.file.example.checks.length);
  }
});

test("what the 402 has to ask: said for each request, before anything is signed", async () => {
  const codes = async (options, url) => { const s = await shop(options); try { return (await s.look(url)).problems.map((p) => p.code); } finally { s.close(); } };
  assert.deepEqual(await codes({ declares: false, keeps: false }), ["no_payment_id", "no_payment_id"]);
  assert.deepEqual(await codes({ price: "$0.11" }), ["too_dear", "too_dear"]);
  assert.deepEqual(await codes({ otherPrice: "$0.02" }), ["other_price"]);
  assert.deepEqual(await codes({ seconds: 601 }), ["long_signature", "long_signature"]);
  assert.deepEqual(await codes({ file: { payTo: "0x2222222222222222222222222222222222222222" } }), ["other_pay_to", "other_pay_to"]);
  assert.deepEqual(await codes({ file: { checks: [{ request: { url: `${HOST}/free` }, other: { url: `${HOST}/report/delft` } }] } }, `${HOST}/free`), ["no_402"]);
});

test("addresses that are never looked at", async () => {
  const never = () => { throw new Error("asked"); };
  for (const [url, why] of [["http://shop.example/x", /https/], ["https://x402-doctor.fizzl.eu/api/v1/preflight", /fizzl\.eu/], ["https://fizzl.eu./x", /fizzl\.eu/], ["https://a:b@shop.example/", /password/], ["nothing", /valid/], [["https://a.example", "https://b.example"], /one url/], [undefined, /one url/]]) {
    assert.match((await look({ url }, { safeFetch: never })).error, why, String(url));
  }
});

test("the shop asks something else once it is really paid, or can't be signed for: nothing is sent", async () => {
  const s = await shop();
  try {
    const seen = await s.look(), out = await buyOnce({ ...seen, here: { ...seen.here, offer: { ...seen.here.offer, amount: "200000" } } }, s.options);
    assert.deepEqual([out.steps.map((x) => [x.step, x.ok]), out.signed, s.book.sent], [[["stopped", null]], [], []]);
  } finally { s.close(); }
});

test("a shop's address is resolved when connecting, and a private one is refused", async () => {
  await assert.rejects(guardedFetch()("http://127.0.0.1:4321/", {}), (err) => /local\/internal/.test(String(err.cause?.message ?? err.message)));
});
