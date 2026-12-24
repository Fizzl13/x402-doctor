// lib/live-check.js against shops on this machine: one that does it right, and shops that each get one thing wrong. A check that
// says "good" of a shop that charges twice would be worse than none.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const express = require("express");
const { paymentMiddleware, x402ResourceServer } = require("@x402/express");
const { ExactEvmScheme } = require("@x402/evm/exact/server");
const { generatePrivateKey } = require("viem/accounts");
const { createPaymentRetry, paymentIdentifierExtension } = require("../lib/payment-retry");
const { createRail } = require("../lib/payment-rail");
const { createSpotWallet, notePayment } = require("../lib/spot-wallet");
const { createBuyApp, routesFor } = require("../buy-server");
const { createQuotes } = require("../lib/buy/pay-url");
const { createBudget } = require("../lib/buy/purchase");
const { main, outcomeOf } = require("../scripts/live-payments");
const { SELLERS, payOnceCheck, elsewhere, checkSettled, createBaseChain, worstCase } = require("../lib/live-check");

const BASE = "eip155:8453", PAY_TO = "0x6B0F4651eD42893ab58139938175E4a69f175F25", OTHER = "0x4998D0F55E97598E1711faC4EB196EC318d8e08c";
const quiet = { warn() {}, error() {}, log() {} };

// The chain of these tests: what the facilitators settled. A block for every look, with time that passes only in wait().
function ledger() {
  const used = new Map(), sent = [];
  let number = 1000, time = Math.floor(Date.now() / 1000);
  return {
    used, sent, wait: async (ms) => { time += ms / 1000; number += Math.ceil(ms / 200); },
    settle(payload, charge = payload.payload.authorization.nonce) {
      const { from, to, value } = payload.payload.authorization, tx = `0x${String(sent.length + 1).padStart(64, "0")}`;
      if (used.has(charge)) return { success: false, errorReason: "nonce_already_used", transaction: "", network: BASE };
      used.set(charge, tx); sent.push({ to, units: Number(value), tx, number });
      return { success: true, transaction: tx, network: BASE, payer: from };
    },
    chain: { latest: async () => ({ number, time: Math.floor(time) }), used: async (_from, nonce) => used.has(nonce), sent: async (_from, first) => sent.filter((t) => t.number >= first).map(({ to, units, tx }) => ({ to, units, tx })), balance: async () => 5_000_000 - sent.reduce((n, t) => n + t.units, 0) },
  };
}
// keeps: with our payment retry and lock, as the services have; else a shop that only takes payments. wrap: changes what goes out.
async function shop(book, { keeps = true, retry = null, payTo = PAY_TO, price = "$0.01", declares = true, wrap = null, serves = () => 200, slowMs = 0 } = {}) {
  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} }),
    verify: async (p) => ({ isValid: true, payer: p.payload.authorization.from }),
    settle: async (p) => book.settle(p),
  };
  const server = new x402ResourceServer(facilitator).register(BASE, new ExactEvmScheme()), app = express();
  let served = 0;
  if (keeps) { retry ??= createPaymentRetry({ rail: createRail({ rpcs: {} }), log: quiet }); retry.attach(server); }
  if (wrap) app.use(wrap);
  if (keeps) app.use(retry.middleware);
  app.use(paymentMiddleware({ "GET /signal/:pair": { accepts: [{ scheme: "exact", price, network: BASE, payTo }], description: "test", mimeType: "application/json", ...(declares ? { extensions: { ...paymentIdentifierExtension } } : {}) } }, server));
  app.get("/signal/:pair", async (req, res) => { if (slowMs) await new Promise((ok) => setTimeout(ok, slowMs)); const status = serves(req); served++; res.status(status).json({ pair: req.params.pair, n: served }); });
  const http = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); }), base = `http://127.0.0.1:${http.address().port}`;
  return { retry, close: () => { http.closeAllConnections(); http.close(); }, served: () => served, seller: { name: "shop", url: `${base}/signal/BTC-USDT`, other: `${base}/signal/ETH-USDT`, about: "BTC-USDT", payTo: PAY_TO, units: 10000 } };
}
const wallet = () => createSpotWallet({ key: generatePrivateKey(), capUsd: 0.012, eip3009Only: true, allowPrivate: true });
const opts = (book, w = wallet()) => ({ wallet: w, userAgent: "test", sleep: async () => new Promise((ok) => setTimeout(ok, 5)), hangUpMs: 20, tries: 60 });
const wrongOf = (steps) => steps.filter((s) => s.ok === false).map((s) => s.step);
async function whole(book, s, seller = s.seller) {
  const o = opts(book), result = await payOnceCheck(seller, o), end = await checkSettled([result], { wallet: o.wallet, chain: book.chain, fromBlock: 0, sleep: book.wait });
  return { result, end, wrong: [...wrongOf(result.steps), ...wrongOf(end)] };
}

test("a service that keeps answers and payments apart: every step is good, and one purchase leaves the wallet", async () => {
  const book = ledger(), s = await shop(book, { slowMs: 30 });
  try {
    const { result, end, wrong } = await whole(book, s);
    assert.deepEqual(wrong, []);
    assert.deepEqual(result.steps.map((x) => x.step), ["offer", "bought", "pair", "again", "resigned", "mismatch", "used"]);
    assert.deepEqual(end.map((x) => x.step), ["not_charged", "left"]);
    assert.deepEqual([book.sent.length, s.served(), result.signed.map((x) => x.mayLand)], [1, 1, [true, false]]);
    assert.deepEqual(result.steps.slice(-2).map((x) => x.saw), ["409 request_mismatch", "409 payment_already_used"]);
  } finally { s.close(); }
});

test("a buyer who hangs up gets the answer afterwards, and it is one more purchase", async () => {
  const book = ledger(), s = await shop(book, { slowMs: 60 });
  try {
    const { result, wrong } = await whole(book, s, { ...s.seller, hangUp: true });
    assert.deepEqual(wrong, []);
    assert.match(result.steps.at(-1).saw, /^hung up after \d+ ms, not seen as charged, then an answer/, "without a chain to ask");
    assert.deepEqual([book.sent.length, s.served()], [2, 2]);
  } finally { s.close(); }
});

test("a payment used at one service is refused at the next one that shares what was used; one with another price isn't tried", async () => {
  const book = ledger(), a = await shop(book), b = await shop(book, { retry: a.retry }), dear = await shop(book, { price: "$0.009" });
  try {
    const o = opts(book), bought = await payOnceCheck(a.seller, o);
    assert.deepEqual([(await elsewhere(bought, { ...b.seller, name: "next" }, o)).ok, b.served()], [true, 0]);
    assert.equal((await elsewhere(bought, dear.seller, o)).ok, null);
    assert.equal((await elsewhere({ name: "x", payment: null }, b.seller, o)).ok, null);
  } finally { a.close(); b.close(); dear.close(); }
});

test("a shop that forgets what it sold: the second signature is charged, and that is said", async () => {
  const book = ledger(), s = await shop(book, { keeps: false });
  try {
    const { wrong, end } = await whole(book, s);
    assert.equal(book.sent.length, 2, "it charged twice");
    for (const step of ["resigned", "not_charged", "left"]) assert.ok(wrong.includes(step), step);
    assert.match(end.find((x) => x.step === "not_charged").saw, /WAS charged/);
  } finally { s.close(); }
});

test("a shop that gives the first answer for another request, or another answer for the same one", async () => {
  // It looks only at the payment id, whatever is asked.
  const kept = new Map(), byId = (req, res, next) => {
    const h = req.get("payment-signature"), id = h && JSON.parse(Buffer.from(h, "base64")).extensions["payment-identifier"].info.id, old = id && kept.get(id);
    if (old) return res.set("payment-response", old.receipt).json(old.body);
    const json = res.json; res.json = function (body) { res.on("finish", () => { if (id && res.statusCode === 200) kept.set(id, { body, receipt: res.getHeader("payment-response") }); }); return json.call(res, body); };
    next();
  };
  const book = ledger(), s = await shop(book, { keeps: false, wrap: byId });
  let n = 0;
  const restless = await shop(ledger(), { wrap: (_req, res, next) => { const send = res.send; res.send = function (b) { return send.call(res, res.statusCode === 200 && typeof b === "string" ? `${b}${" ".repeat(++n)}` : b); }; next(); } });
  try {
    assert.ok(wrongOf((await payOnceCheck(s.seller, opts(book))).steps).includes("mismatch"));
    const steps = (await payOnceCheck(restless.seller, opts(book))).steps;
    assert.ok(wrongOf(steps).includes("again"), JSON.stringify(steps));
  } finally { s.close(); restless.close(); }
});

test("a shop that takes a used payment for something else, or answers twice while it is still being paid", async () => {
  const nonceOf = (req) => { const h = req.get("payment-signature"); return h && JSON.parse(Buffer.from(h, "base64")).payload.authorization.nonce; };
  // Knows a payment only by what it was used for: the same one for another request, or at the shop next door, gets an answer.
  const seen = new Map(), generous = (door) => (req, res, next) => { const nonce = nonceOf(req), what = door + req.path; if (nonce && seen.has(nonce) && seen.get(nonce) !== what) return res.json({ free: true }); if (nonce) res.on("finish", () => { if (res.statusCode === 200) seen.set(nonce, seen.get(nonce) ?? what); }); next(); };
  const book = ledger(), a = await shop(book, { wrap: generous("a") }), b = await shop(book, { wrap: generous("b") });
  // A second request with a payment that is on its way gets an answer of its own.
  const busy = new Set(), twice = await shop(ledger(), { slowMs: 60, wrap: (req, res, next) => { const nonce = nonceOf(req); if (nonce && busy.has(nonce)) return res.json({ another: true }); if (nonce) { busy.add(nonce); res.on("finish", () => busy.delete(nonce)); } next(); } });
  try {
    const o = opts(book), bought = await payOnceCheck(a.seller, o);
    assert.deepEqual(wrongOf(bought.steps), ["mismatch", "used"]);
    assert.equal((await elsewhere(bought, { ...b.seller, name: "next" }, o)).ok, false);
    assert.deepEqual(wrongOf((await payOnceCheck(twice.seller, opts(book))).steps), ["pair"]);
  } finally { a.close(); b.close(); twice.close(); }
});

test("nothing is signed for another address, a higher price, another price for the other request, or a 402 without payment ids", async () => {
  const book = ledger();
  for (const [what, options, why] of [["address", { payTo: OTHER }, /another address/], ["price", { price: "$0.011" }, /another price than from 1 to 10000/], ["ids", { declares: false, keeps: false }, /payment id/]]) {
    const s = await shop(book, options);
    try {
      const { result, end } = await whole(book, s);
      assert.deepEqual([result.steps.map((x) => [x.step, x.ok]), result.signed, end], [[["offer", false]], [], []], what);
      assert.match(result.steps[0].saw, why);
    } finally { s.close(); }
  }
  const a = await shop(book), b = await shop(book, { price: "$0.009" });
  try {
    assert.match((await payOnceCheck({ ...a.seller, other: b.seller.url }, opts(book))).steps[0].saw, /another price/);
    assert.match((await payOnceCheck({ ...a.seller, url: `${a.seller.url.replace("/signal/", "/none/")}` }, opts(book))).steps[0].saw, /404 without a payment/);
  } finally { a.close(); b.close(); }
  assert.equal(book.sent.length, 0);
});

test("a wallet that can't sign, or a shop that is gone: said, and what was signed before it is still looked up", async () => {
  const book = ledger(), s = await shop(book), w = wallet();
  let signs = 0;
  const once = { ...w, createPayment: (r) => { if (signs++) throw new Error("no key"); return w.createPayment(r); } };
  try {
    const result = await payOnceCheck(s.seller, opts(book, once));
    assert.deepEqual([result.steps.at(-1), result.signed.length], [{ step: "stopped", ok: false, saw: "no key" }, 1]);
    assert.deepEqual(wrongOf(await checkSettled([result], { wallet: w, chain: book.chain, fromBlock: 0, sleep: book.wait })), []);
  } finally { s.close(); }
  const gone = await payOnceCheck(s.seller, opts(book));
  assert.deepEqual([gone.steps.map((x) => [x.step, x.ok]), gone.signed], [[["offer", false]], []]);
});

test("a shop that takes the payment and gives nothing: no second signature, and the chain says what it took", async () => {
  // It settles, and then the answer is an error of its own.
  const book = ledger(), s = await shop(book, { keeps: false, wrap: (_req, res, next) => { const head = res.writeHead; res.writeHead = function (status, ...rest) { if (status !== 200) return head.call(res, status, ...rest); res.removeHeader("payment-response"); return head.call(res, 500, ...rest); }; next(); } });
  try {
    const { result, end, wrong } = await whole(book, s);
    assert.deepEqual([result.steps.map((x) => x.step), result.signed.length, book.sent.length], [["offer", "bought"], 1, 1]);
    assert.deepEqual(wrong, ["bought", "left"], JSON.stringify(end));
  } finally { s.close(); }
  // One that takes nothing either: only the purchase is wrong.
  const none = await shop(book, { serves: () => 500 });
  try {
    const { wrong, end } = await whole(ledger(), none);
    assert.deepEqual([wrong, end.map((x) => x.saw)], [["bought"], ["the payment was not used: nothing was charged", "0 transfers, $0; 0 purchases"]]);
  } finally { none.close(); }
});

test("Fizzl Pay itself: two purchases are paid for and made at the seller, whatever else is tried", async () => {
  const book = ledger(), quotes = createQuotes(), target = (pair) => `https://seller.test/signal/${pair}`;
  for (const pair of ["BTC", "ETH"]) quotes.set({ url: target(pair), method: "GET", seller_usd: 0.01, fee_usd: 0.002, total_usd: 0.012 });
  const env = { PUBLIC_URL: "https://buy.test", AGENT_PAYOUT_WALLET: OTHER, XRPL_XRP: "off", DELIVERY_RECORDS: "off" };
  const facilitator = { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} }), verify: async (p) => ({ isValid: true, payer: p.payload.authorization.from }), settle: async (p) => book.settle(p) };
  const resourceServer = new x402ResourceServer(facilitator).register(BASE, new ExactEvmScheme());
  await resourceServer.initialize();
  const paywall = paymentMiddleware({ "POST /v1/pay": routesFor(env, { quotes })["POST /v1/pay"] }, resourceServer, undefined, undefined, false);
  const terms = { x402Version: 2, resource: { url: target("BTC") }, accepts: [{ scheme: "exact", network: BASE, amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
  let bought = 0;
  const app = createBuyApp({ env, paywall, resourceServer, deps: {
    quotes, sanctions: null, trustIndex: null, lure: null, wallet: null, vaultStore: null, answerCheck: { enabled: false }, filler: { enabled: false }, budget: createBudget({ dailyUsd: 5 }), refusals: null, signer: null, answerStore: null,
    usageLog: { middleware: () => (_q, _s, next) => next(), record() {} }, rail: { describe: createRail().describe, outcome: async () => ({ state: "unknown" }) },
    safeFetch: async () => new Response(JSON.stringify(terms), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(terms)).toString("base64") } }),
    payWallet: { address: "0xBuy", balance: async () => 5_000_000, payFetch: async () => { notePayment({ name: "payment-signature", value: "signed" }); const n = ++bought; await new Promise((ok) => setTimeout(ok, 40)); return Response.json({ n }); } },
  } });
  const http = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); }), at = (pair) => `http://127.0.0.1:${http.address().port}/v1/pay?url=${encodeURIComponent(target(pair))}`;
  try {
    const { result, wrong } = await whole(book, null, { name: "Fizzl Pay", method: "POST", url: at("BTC"), other: at("ETH"), about: "BTC", payTo: OTHER, units: 12000, hangUp: true });
    assert.deepEqual(wrong, [], JSON.stringify(result.steps));
    assert.deepEqual([book.sent.map((t) => t.units), bought], [[12000, 12000], 2]);
  } finally { http.closeAllConnections(); http.close(); }
});

test("the chain is read at one block after every payment has run out, and transfers of nothing don't count", async () => {
  const w = { address: "0xA12871853F653F76EC303B94AC4fb6C46578a3F1" }, asked = [], nonce = `0x${"ab".repeat(32)}`, end = 1_800_000_300;
  let time = 1_800_000_000;
  const fetch = async (url, { body }) => {
    const { method, params } = JSON.parse(body);
    if (url === "https://down") return Response.json({ error: { message: "busy" } });
    asked.push([method, params]);
    const log = (to, units, n) => ({ topics: ["0x0", "0x0", `0x${to.slice(2).toLowerCase().padStart(64, "0")}`], data: `0x${units.toString(16)}`, transactionHash: `0x${n}` });
    if (method === "eth_getBlockByNumber") return Response.json({ result: { number: "0x64", timestamp: `0x${time.toString(16)}` } });
    if (method === "eth_call") return Response.json({ result: `0x${"1".padStart(64, "0")}` });
    return Response.json({ result: [log(PAY_TO, 10000, 1), log(OTHER, 0, 2)] });
  };
  const chain = createBaseChain({ rpcs: ["https://down", "https://up"], fetch, pauses: [] }), one = { name: "shop", signed: [{ nonce, validBefore: end, units: 10000, payTo: PAY_TO, tx: "0x1", mayLand: true }] };
  const steps = await checkSettled([one], { wallet: w, chain, fromBlock: 40, sleep: async (ms) => { time += ms / 1000; } });
  assert.deepEqual(steps.map((s) => [s.step, s.ok, s.saw]), [["left", true, "1 transfer, $0.01; 1 purchase"]]);
  assert.ok(time > end + 60 && time <= end + 70, "more than 60 seconds after the last payment ran out");
  const call = asked.find(([m]) => m === "eth_call")[1], logs = asked.find(([m]) => m === "eth_getLogs")[1][0];
  assert.deepEqual([call[1], call[0].data.length, call[0].data.slice(-64), logs.fromBlock, logs.toBlock], ["0x64", 10 + 128, "ab".repeat(32), "0x28", "0x64"]);
  const stuck = await checkSettled([one], { wallet: w, chain: { latest: async () => ({ number: 1, time: 0 }) }, fromBlock: 0, sleep: async () => {}, tries: 3 });
  assert.equal(stuck[0].ok, false);
  const dark = await checkSettled([one], { wallet: w, chain: createBaseChain({ rpcs: ["https://down"], fetch, pauses: [] }), fromBlock: 0, sleep: async () => {} });
  assert.deepEqual(dark, [{ step: "settled", ok: false, saw: "no node of Base answers eth_getBlockByNumber: busy" }], "said, not thrown");
});

test("the services it pays: our own addresses, two different requests each, and what it can cost at most", () => {
  for (const s of SELLERS) {
    assert.match(new URL(s.url).hostname, /\.fizzl\.eu$/);
    assert.notEqual(s.url, s.other);
    assert.deepEqual([new URL(s.other).origin, new URL(s.other).pathname.split("/")[1]], [new URL(s.url).origin, new URL(s.url).pathname.split("/")[1]]);
    assert.ok([PAY_TO, OTHER].includes(s.payTo) && s.units <= 12000, s.name);
  }
  assert.deepEqual(SELLERS.map((s) => decodeURIComponent(s.url).includes(s.about) && !decodeURIComponent(s.other).includes(s.about)), [true, true, true, true], "the answer to the other request is never taken for this one");
  assert.equal(worstCase(SELLERS), 0.067);
});

// A shop as a function: it keeps every rule, and change() is what it does wrong. turn counts the paid requests: 1 and 2 at once,
// 3 again, 4 a new signature, 5 the id for another request, 6 the payment for another request, 7 hanging up, 8 asking for it.
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64"), HERE = "https://shop.test/signal/BTC-USDT", THERE = "https://shop.test/signal/ETH-USDT";
const STUB = { name: "stub", url: HERE, other: THERE, about: "BTC-USDT", payTo: PAY_TO, units: 10000 }, used = { status: 409, body: { code: "payment_already_used" } };
function stub({ terms = {}, change = (a) => a } = {}) {
  const byId = new Map(), byNonce = new Set(), paid = [];
  let turn = 0;
  const fetch = async (url, { headers, redirect, signal }) => {
    assert.equal(redirect, "error", "a service that sends the buyer on is not followed");
    if (!headers["payment-signature"]) {
      const accepts = [{ scheme: "exact", network: BASE, amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" }, ...terms }];
      return new Response("{}", { status: 402, headers: { "payment-required": b64({ x402Version: 2, resource: { url }, accepts, extensions: { ...paymentIdentifierExtension } }) } });
    }
    const p = JSON.parse(Buffer.from(headers["payment-signature"], "base64")), { nonce } = p.payload.authorization, { id } = p.extensions["payment-identifier"].info, was = byId.get(id);
    let a = was ? (was.url === url ? was.a : { status: 409, body: { code: "request_mismatch" } }) : byNonce.has(nonce) ? used : null;
    if (!a) { byNonce.add(nonce); paid.push(nonce); a = { status: 200, body: { pair: url.split("/").at(-1), n: paid.length }, tx: `0x${paid.length}` }; byId.set(id, { url, a }); }
    a = await change(a, { turn: ++turn, url, nonce, signal });
    return new Response(typeof a.body === "string" ? a.body : JSON.stringify(a.body), { status: a.status, headers: { ...(a.tx && { "payment-response": b64({ success: true, transaction: a.tx }) }), ...(a.after && { "retry-after": String(a.after) }) } });
  };
  return { fetch, paid };
}
const at = (turns, what) => (a, { turn }) => ([turns].flat().includes(turn) ? (typeof what === "function" ? what(a) : what) : a);
const gone = () => { throw new TypeError("fetch failed"); };
async function stepsOf(options, seller = STUB, more = {}) {
  const s = stub(options), result = await payOnceCheck(seller, { ...opts(), fetch: s.fetch, sleep: async () => {}, ...more });
  return { ...result, paid: s.paid, by: Object.fromEntries(result.steps.map((x) => [x.step, x])) };
}

test("each step takes only the right answer for good", async () => {
  const fine = await stepsOf();
  assert.deepEqual(fine.steps.map((x) => x.ok), Array(7).fill(true), JSON.stringify(fine.steps));
  const busy = { status: 409, body: { code: "payment_in_use" }, after: 1 }, running = { status: 409, body: { error: "This purchase is still running." }, after: 10 };
  for (const [what, change, step, ok, saw] of [
    ["the second is told to come back", at(2, busy), "pair", true, "200 and 409 payment_in_use"],
    ["the first still runs after a minute: a refusal without a code", at(1, running), "pair", true, "409 and 200"],
    ["a refusal that doesn't say when to come back", at(2, { ...running, after: null }), "pair", false, "200 and 409"],
    ["a refusal for another reason", at(2, { ...used, after: 1 }), "pair", false, "200 and 409 payment_already_used"],
    ["a connection that is lost", at(2, gone), "pair", null, "200 and no answer no connection"],
    ["two answers", at(2, (a) => ({ ...a, body: { ...a.body, n: 9 } })), "pair", false, "200 and 200, two answers or transactions"],
    ["an answer without its transaction", at([1, 2], (a) => ({ ...a, tx: null })), "bought", false, "an answer without a transaction"],
    ["the answer to something else", at([1, 2], (a) => ({ ...a, body: { pair: "ETH-USDT" } })), "bought", false, "a transaction, but not the answer to what was asked"],
    ["a page instead of an answer", at([1, 2], (a) => ({ ...a, body: "<p>BTC-USDT</p>" })), "bought", false, "a transaction, but not the answer to what was asked"],
    ["the same answer with another transaction", at(3, (a) => ({ ...a, tx: "0x9" })), "again", false, "200, another answer or transaction"],
    ["busy for a moment, then the answer", at([3, 4], busy), "again", true, "the same answer and transaction"],
    ["out of order for a moment, then the answer", at([3, 4], { status: 503, body: {} }), "again", true, "the same answer and transaction"],
    ["out of order for longer", at([3, 4, 5], { status: 503, body: {} }), "again", null, "503"],
    ["another transaction for the new signature", at(4, (a) => ({ ...a, tx: "0x9" })), "resigned", false, "200, another answer or transaction"],
    ["a refusal of the new signature", at(4, used), "resigned", false, "409 payment_already_used"],
    ["the id for another request: refused for another reason", at(5, used), "mismatch", false, "409 payment_already_used"],
    ["the payment for another request: refused for another reason", at(6, { status: 409, body: { code: "request_mismatch" } }), "used", false, "409 request_mismatch"],
    ["the payment for another request: asked to pay again", at(6, { status: 402, body: {} }), "used", false, "402"],
    ["a code that is a command for the log", at(6, { status: 409, body: { code: "x\n::set-output name=a::b" } }), "used", false, "409 a code that is no word"],
  ]) {
    const { by, steps } = await stepsOf({ change });
    assert.deepEqual([by[step]?.ok, by[step]?.saw], [ok, saw], what);
    assert.deepEqual(steps.filter((x) => x.step !== step && x.ok !== true), [], `${what}: only that step`);
  }
});

test("a buyer who hangs up: whether it was charged meanwhile is said, and an answer that came before is no test", async () => {
  const seller = { ...STUB, hangUp: true }, chain = (is) => ({ latest: async () => ({ number: 7, time: 0 }), used: async (_from, nonce, block) => { assert.equal(block, 7); return is(nonce); } });
  // Pays, and then takes longer than the buyer waits.
  const slow = (a, { turn, signal }) => (turn === 7 ? new Promise((_ok, no) => { signal.addEventListener("abort", () => no(signal.reason)); }) : a);
  const paid = await stepsOf({ change: slow }, seller, { chain: chain(() => true) });
  assert.deepEqual([paid.by.hang_up.ok, paid.by.hang_up.saw, paid.paid.length], [true, "hung up after 20 ms, charged all the same, then an answer and its transaction", 2]);
  const later = await stepsOf({ change: slow }, seller, { chain: chain(() => { throw new Error("busy"); }) });
  assert.match(later.by.hang_up.saw, /not seen as charged, then an answer/);
  const quick = await stepsOf({}, seller, { hangUpMs: 5000 });
  assert.deepEqual([quick.by.hang_up.ok, quick.signed.at(-1).tx], [null, "0x2"]);
  assert.match(quick.by.hang_up.saw, /before the buyer hung up/);
  const never = await stepsOf({ change: (a, c) => (c.turn > 7 ? gone() : slow(a, c)) }, seller, { chain: chain(() => true) });
  assert.deepEqual([never.by.hang_up.ok, never.by.hang_up.saw], [false, "hung up after 20 ms, charged all the same, then no answer no connection"]);
});

test("a used payment at the next service: only its own refusal is good, and a service that is out of order isn't a verdict", async () => {
  const bought = await stepsOf(), next = { ...STUB, name: "next" }, o = (change) => ({ ...opts(), sleep: async () => {}, fetch: stub({ change }).fetch });
  for (const [answer, ok, saw] of [[used, true, "409 payment_already_used"], [{ status: 409, body: { code: "request_mismatch" } }, false, "409 request_mismatch"], [{ status: 503, body: {} }, null, "503"]]) {
    assert.deepEqual(await elsewhere(bought, next, o(() => answer)), { step: "elsewhere", ok, saw: `stub's payment at next: ${saw}` });
  }
  assert.equal((await elsewhere(bought, next, o((a) => a))).ok, false, "an answer for nothing");
  assert.deepEqual(await elsewhere(bought, next, { ...opts(), fetch: async () => gone() }), { step: "elsewhere", ok: null, saw: "next: can't be read: fetch failed" });
});

test("nothing is signed for another token, for nothing, or for a signature that stays valid for long, and what was signed is looked at too", async () => {
  for (const [terms, why] of [
    [{ asset: OTHER }, /another token/], [{ amount: "0" }, /another price/], [{ amount: "1e3" }, /another price/], [{ amount: "99999999999" }, /another price/], [{ network: "eip155:1" }, /no option/],
    [{ maxTimeoutSeconds: 601 }, /longer than 600/], [{ maxTimeoutSeconds: undefined }, /longer than 600/], [{ maxTimeoutSeconds: "300" }, /longer than 600/], [{ maxTimeoutSeconds: 0 }, /longer than 600/],
  ]) {
    const r = await stepsOf({ terms });
    assert.deepEqual([r.steps.map((x) => [x.step, x.ok]), r.signed, r.paid], [[["offer", false]], [], []], JSON.stringify(terms));
    assert.match(r.steps[0].saw, why);
  }
  const w = wallet();
  for (const other of [{ to: OTHER }, { value: "10001" }, { validBefore: String(Math.floor(Date.now() / 1000) + 700) }, { validBefore: undefined }]) {
    const r = await stepsOf({}, STUB, { wallet: { ...w, createPayment: async (x) => { const p = await w.createPayment(x); Object.assign(p.payload.authorization, other); return p; } } });
    assert.deepEqual([r.steps.at(-1).step, r.steps.at(-1).saw, r.signed, r.paid], ["stopped", "something else was signed than the 402 asked; it was not sent", [], []], JSON.stringify(other));
  }
});

test("nodes that fail now and then, or don't give everything: what can be read is said, and the rest is not known", async () => {
  const from = "0xA12871853F653F76EC303B94AC4fb6C46578a3F1", nonce = (n) => `0x${String(n).repeat(64)}`, one = (n, mayLand, tx = null) => ({ nonce: nonce(n), validBefore: 1000, units: 10000, payTo: PAY_TO, tx, mayLand });
  const results = [{ name: "a", signed: [one(1, true, "0xa"), one(2, false)] }, { name: "b", signed: [one(3, true, "0xb")] }], landed = [nonce(1), nonce(3)];
  const node = ({ time = 5000, broken = () => false, spent = 20000 } = {}) => {
    const calls = {};
    return createBaseChain({ rpcs: ["https://node"], sleep: async () => {}, fetch: async (_url, { body }) => {
      const { method, params } = JSON.parse(body), data = params[0]?.data ?? "", what = method === "eth_call" ? (data.startsWith("0x70a08231") ? "balance" : `used ${data.at(-1)}`) : method;
      calls[what] = (calls[what] ?? 0) + 1;
      if (broken(what, calls[what])) return Response.json({ error: { message: "ranges over 100 blocks are not supported" } });
      const word = (n) => `0x${n.toString(16).padStart(64, "0")}`;
      if (what === "balance") { assert.equal(data, `0x70a08231${from.slice(2).toLowerCase().padStart(64, "0")}`); return Response.json({ result: word(1_000_000 - spent) }); }
      if (method === "eth_call") return Response.json({ result: word(landed.some((x) => data.endsWith(x.slice(2))) ? 1 : 0) });
      if (method === "eth_getLogs") return Response.json({ result: ["0xa", "0xb"].map((tx) => ({ topics: ["0x0", "0x0", `0x${PAY_TO.slice(2).padStart(64, "0")}`], data: "0x2710", transactionHash: tx })) });
      return Response.json({ result: { number: "0x64", timestamp: `0x${time.toString(16)}` } });
    } });
  };
  const said = async (chain, more = {}) => (await checkSettled(results, { wallet: { address: from }, chain, fromBlock: 40, startBalance: 1_000_000, sleep: async () => {}, ...more })).map((s) => [s.name, s.step, s.ok, s.saw]);
  const good = [["a", "not_charged", true, "the second signature was not used, and can't be any more (block 100)"], [undefined, "left", true, "2 transfers, $0.02; 2 purchases"]];
  assert.deepEqual(await said(node()), good);
  assert.deepEqual(await said(node({ broken: (_what, n) => n <= 3 })), good, "three failures each, also while waiting");
  const some = await said(node({ broken: (what) => what === "used 2" }));
  assert.deepEqual([some[0].slice(0, 3), some[1]], [["a", "settled", false], good[1]]);
  assert.match(some[0][3], /^whether payment 0x2{64} was used: no node of Base answers eth_call: ranges/);
  const first = await said(node({ broken: (what) => what === "used 1" }));
  assert.deepEqual([first[0].slice(0, 3), first.slice(1)], [["a", "settled", false], good], "a purchase whose state can't be read still counts for the transaction it named");
  const noLogs = (what) => what === "eth_getLogs";
  assert.deepEqual((await said(node({ broken: noLogs })))[1], [undefined, "left", true, "no node gives the list of transfers; the balance went down by $0.02; 2 purchases, $0.02"]);
  assert.deepEqual((await said(node({ broken: noLogs, spent: 30000 })))[1].slice(1, 3), ["left", false], "more left the wallet than was bought");
  for (const [chain, more] of [[node({ broken: noLogs }), { startBalance: null }], [node({ broken: (what) => noLogs(what) || what === "balance" }), {}]]) {
    const last = (await said(chain, more))[1];
    assert.deepEqual(last.slice(1, 3), ["settled", false]);
    assert.match(last[3], /To look up: what 0xA128\w+ sent in blocks 40 to 100; 2 purchases, \$0\.02$/);
  }
  // A transaction that a service names, for a payment that Base doesn't know.
  const named = [{ name: "c", signed: [one(4, true, "0xc")] }], none = { latest: async () => ({ number: 1, time: 5000 }), used: async () => false, sent: async () => [] };
  assert.deepEqual((await checkSettled(named, { wallet: { address: from }, chain: none, fromBlock: 0, sleep: async () => {} })).map((s) => [s.step, s.ok, s.saw]), [["charged", false, "the service names a transaction, but the payment was not used"], ["left", true, "0 transfers, $0; 0 purchases"]]);
});

test("the run itself: every purchase looked up, what was not tried is said, and a mistake makes it fail", async () => {
  const book = ledger(), a = await shop(book, { slowMs: 20 }), b = await shop(book, { retry: a.retry }), forgets = await shop(book, { keeps: false }), said = [], w = wallet();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "live-")), "summary.md");
  const run = async (sellers, ...argv) => { said.length = 0; return main({ argv, env: { GITHUB_STEP_SUMMARY: file }, log: (line) => said.push(line), sellers, chain: book.chain, wallet: w, sleep: book.wait, hangUpMs: 5 }); };
  const guard = { ...a.seller, name: "Presign Guard" }, signal = { ...b.seller, name: "Ichimoku Signal" };
  try {
    assert.equal(await run([guard, signal], "--pay"), true, said.join("\n"));
    assert.deepEqual([said[0], said.at(-1), book.sent.length, a.served(), b.served()], ["2 service(s), at most $0.04 in all, LIVE", "Nothing wrong.", 2, 1, 1]);
    assert.ok(said.some((l) => l.startsWith("good      Presign Guard: That payment at another service")));
    const nonces = said.filter((l) => l.startsWith("signed ")).map((l) => l.match(/nonce (0x[0-9a-f]{64}), can land until 20/)[1]);
    assert.deepEqual([nonces.length, [...book.used.keys()].every((n) => nonces.includes(n))], [4, true]);
    assert.doesNotMatch(said.join("\n"), /live_[0-9a-f]|0x[0-9a-f]{130}/, "no payment id and no signature");

    assert.equal(await run([guard, { ...signal, units: 9000 }], "--pay"), false);
    assert.equal(said.at(-1), "1 wrong, 1 not tried.", said.join("\n"));
    assert.equal(await run([{ ...forgets.seller, name: "forgets" }, guard], "--pay", "--only", "forgets"), false);
    assert.match(said.at(-1), /^[3-9] wrong/);
    assert.ok(said.every((l) => !l.includes("Presign Guard")));

    const loud = { ...book.chain, used: async () => { throw new Error("busy\n::error::a|b"); } };
    assert.equal(await main({ argv: ["--pay"], env: { GITHUB_STEP_SUMMARY: file }, log: (line) => said.push(line), sellers: [guard], chain: loud, wallet: w, sleep: book.wait }), false);
    assert.ok(said.every((l) => !l.includes("\n")) && said.some((l) => l.endsWith("was used: busy ::error::a|b")), "a line of a node stays in its own line");
    assert.match(fs.readFileSync(file, "utf8"), /was used: busy ::error::a b \|$/m);

    const before = book.sent.length;
    assert.equal(await run([guard, signal]), true);
    assert.deepEqual([said, book.sent.length], [["2 service(s), at most $0.04 in all, nothing is paid", "good      Presign Guard: The 402 asks its own price, to our own address: $0.01", "good      Ichimoku Signal: The 402 asks its own price, to our own address: $0.01", "Nothing wrong."], before]);
    assert.equal((fs.readFileSync(file, "utf8").match(/^## Live payments/gm)).length, 5);
    await assert.rejects(run([guard], "--only"), /--only takes one of: Presign Guard/);
    await assert.rejects(main({ argv: ["--pay"], env: {}, log() {}, sellers: [guard] }), /SPOT_BUY_KEY/);
    await assert.rejects(main({ argv: ["--pay"], env: {}, log() {}, sellers: [guard], wallet: w, chain: { ...book.chain, balance: async () => 19_999 } }), /less than this may cost/);
    assert.equal(book.sent.length, before);
  } finally { a.close(); b.close(); forgets.close(); fs.rmSync(path.dirname(file), { recursive: true }); }
  assert.deepEqual(outcomeOf([["a", "bought", true], ["a", "settled", false], ["a", "elsewhere", null]]), { outcome: "Nothing wrong, 1 not known, 1 not tried", failed: true });
  assert.deepEqual(outcomeOf([["a", "bought", true], ["a", "hang_up", null]]), { outcome: "Nothing wrong, 1 not tried", failed: false });
});
