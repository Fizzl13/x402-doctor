// lib/live-check.js against shops on this machine: one that does it right, and shops that each get one thing wrong. A check that
// says "good" of a shop that charges twice would be worse than none.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), { spawnSync } = require("node:child_process");
const express = require("express");
const { paymentMiddleware, x402ResourceServer } = require("@x402/express");
const { ExactEvmScheme } = require("@x402/evm/exact/server");
const { generatePrivateKey } = require("viem/accounts");
const { toEventSelector, toFunctionSelector } = require("viem");
const { createPaymentRetry, paymentIdentifierExtension } = require("../lib/payment-retry");
const { createRail } = require("../lib/payment-rail");
const { createSpotWallet, notePayment } = require("../lib/spot-wallet");
const { createBuyApp, routesFor } = require("../buy-server");
const { createQuotes } = require("../lib/buy/pay-url");
const { createBudget } = require("../lib/buy/purchase");
const { main } = require("../scripts/live-payments");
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
// For a buyer who hangs up: work that isn't done before that buyer is gone, so that no test depends on how fast the computer is.
function untilGone(what) {
  let left;
  const gone = new Promise((ok) => { left = ok; });
  return { gone, see: (req, res, next) => { if (req.headers["payment-signature"] && decodeURIComponent(req.url).includes(what)) res.once("close", left); next(); } };
}
// keeps: with our payment retry and lock, as the services have; else a shop that only takes payments. wrap: changes what goes out.
async function shop(book, { keeps = true, retry = null, payTo = PAY_TO, price = "$0.01", declares = true, wrap = null, serves = () => 200, slowMs = 0 } = {}) {
  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} }),
    verify: async (p) => ({ isValid: true, payer: p.payload.authorization.from }),
    settle: async (p) => book.settle(p),
  };
  const server = new x402ResourceServer(facilitator).register(BASE, new ExactEvmScheme()), app = express();
  const sol = untilGone("SOL-USDT");
  let served = 0;
  app.use(sol.see);
  if (keeps) { retry ??= createPaymentRetry({ rail: createRail({ rpcs: {} }), log: quiet }); retry.attach(server); }
  if (wrap) app.use(wrap);
  if (keeps) app.use(retry.middleware);
  app.use(paymentMiddleware({ "GET /signal/:pair": { accepts: [{ scheme: "exact", price, network: BASE, payTo }], description: "test", mimeType: "application/json", ...(declares ? { extensions: { ...paymentIdentifierExtension } } : {}) } }, server));
  app.get("/signal/:pair", async (req, res) => { if (slowMs) await new Promise((ok) => setTimeout(ok, slowMs)); if (req.params.pair === "SOL-USDT") await sol.gone; const status = serves(req); served++; res.status(status).json({ pair: req.params.pair, n: served }); });
  const http = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); }), base = `http://127.0.0.1:${http.address().port}`;
  return { retry, close: () => { http.closeAllConnections(); http.close(); }, served: () => served, seller: { name: "shop", url: `${base}/signal/BTC-USDT`, other: `${base}/signal/ETH-USDT`, about: "BTC-USDT", names: (a) => a.pair, payTo: PAY_TO, units: 10000 }, hang: { url: `${base}/signal/SOL-USDT`, about: "SOL-USDT" } };
}
const wallet = () => createSpotWallet({ key: generatePrivateKey(), capUsd: 0.012, eip3009Only: true, allowPrivate: true });
const opts = (book, w = wallet()) => ({ wallet: w, userAgent: "test", sleep: (ms) => new Promise((ok) => setTimeout(ok, ms / 15)), hangUpMs: 500, chain: book?.chain, tries: 60 });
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
  const book = ledger(), s = await shop(book);
  try {
    const { result, wrong } = await whole(book, s, { ...s.seller, hangUp: s.hang });
    assert.deepEqual(wrong, []);
    assert.deepEqual(result.steps.at(-1), { step: "hang_up", ok: true, saw: "hung up after 500 ms, charged all the same, then an answer and its transaction" });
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

test("a shop that takes a used payment for something else", async () => {
  const nonceOf = (req) => { const h = req.get("payment-signature"); return h && JSON.parse(Buffer.from(h, "base64")).payload.authorization.nonce; };
  // Knows a payment only by what it was used for: the same one for another request, or at the shop next door, gets an answer.
  const seen = new Map(), generous = (door) => (req, res, next) => { const nonce = nonceOf(req), what = door + req.path; if (nonce && seen.has(nonce) && seen.get(nonce) !== what) return res.json({ free: true }); if (nonce) res.on("finish", () => { if (res.statusCode === 200) seen.set(nonce, seen.get(nonce) ?? what); }); next(); };
  const book = ledger(), a = await shop(book, { wrap: generous("a") }), b = await shop(book, { wrap: generous("b") });
  try {
    const o = opts(book), bought = await payOnceCheck(a.seller, o);
    assert.deepEqual(wrongOf(bought.steps), ["mismatch", "used"]);
    assert.equal((await elsewhere(bought, { ...b.seller, name: "next" }, o)).ok, false);
  } finally { a.close(); b.close(); }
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
    assert.deepEqual([result.steps.at(-1), result.signed.length], [{ step: "stopped", ok: null, saw: "no key" }, 1]);
    assert.deepEqual(wrongOf(await checkSettled([result], { wallet: w, chain: book.chain, fromBlock: 0, sleep: book.wait })), []);
  } finally { s.close(); }
  const gone = await payOnceCheck(s.seller, opts(book));
  assert.deepEqual([gone.steps.map((x) => [x.step, x.ok]), gone.signed], [[["offer", null]], []]);
});

test("a shop that takes the payment and gives nothing: no second signature, and the chain says what it took", async () => {
  // It settles, and then the answer is an error of its own.
  const book = ledger(), s = await shop(book, { keeps: false, wrap: (_req, res, next) => { const head = res.writeHead; res.writeHead = function (status, ...rest) { if (status !== 200) return head.call(res, status, ...rest); res.removeHeader("payment-response"); return head.call(res, 500, ...rest); }; next(); } });
  try {
    const { result, end, wrong } = await whole(book, s);
    assert.deepEqual([result.steps.map((x) => x.step), result.signed.length, book.sent.length], [["offer", "bought"], 1, 1]);
    assert.deepEqual(wrong, ["bought", "charged", "left"], JSON.stringify(end));
    assert.equal(end[0].saw, "charged, and the buyer never got its answer and transaction");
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
  for (const pair of ["BTC", "ETH", "SOL"]) quotes.set({ url: target(pair), method: "GET", seller_usd: 0.01, fee_usd: 0.002, total_usd: 0.012 });
  const env = { PUBLIC_URL: "https://buy.test", AGENT_PAYOUT_WALLET: OTHER, XRPL_XRP: "off", DELIVERY_RECORDS: "off" };
  const facilitator = { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} }), verify: async (p) => ({ isValid: true, payer: p.payload.authorization.from }), settle: async (p) => book.settle(p) };
  const resourceServer = new x402ResourceServer(facilitator).register(BASE, new ExactEvmScheme());
  await resourceServer.initialize();
  const paywall = paymentMiddleware({ "POST /v1/pay": routesFor(env, { quotes })["POST /v1/pay"] }, resourceServer, undefined, undefined, false);
  const terms = (url) => ({ x402Version: 2, resource: { url: String(url) }, accepts: [{ scheme: "exact", network: BASE, amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] });
  let bought = 0;
  const sol = untilGone(target("SOL")), app = express().use(sol.see, createBuyApp({ env, paywall, resourceServer, deps: {
    quotes, sanctions: null, trustIndex: null, lure: null, wallet: null, vaultStore: null, answerCheck: { enabled: false }, filler: { enabled: false }, budget: createBudget({ dailyUsd: 5 }), refusals: null, signer: null, answerStore: null,
    usageLog: { middleware: () => (_q, _s, next) => next(), record() {} }, rail: { describe: createRail().describe, outcome: async () => ({ state: "unknown" }) },
    safeFetch: async (url) => new Response(JSON.stringify(terms(url)), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(terms(url))).toString("base64") } }),
    payWallet: { address: "0xBuy", balance: async () => 5_000_000, payFetch: async (url) => { notePayment({ name: "payment-signature", value: "signed" }); const n = ++bought; await (String(url) === target("SOL") ? sol.gone : new Promise((ok) => setTimeout(ok, 30))); return Response.json({ n, pair: String(url).split("/").at(-1) }); } },
  } }));
  const http = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); }), at = (pair) => `http://127.0.0.1:${http.address().port}/v1/pay?url=${encodeURIComponent(target(pair))}`;
  try {
    const { result, wrong } = await whole(book, null, { name: "Fizzl Pay", method: "POST", url: at("BTC"), other: at("ETH"), about: "BTC", names: SELLERS[3].names, payTo: OTHER, units: 12000, hangUp: { url: at("SOL"), about: "SOL" } });
    assert.deepEqual([wrong, result.steps.filter((x) => x.ok !== true)], [[], []], JSON.stringify(result.steps));
    assert.deepEqual([book.sent.map((t) => t.units), bought], [[12000, 12000], 2]);
  } finally { http.closeAllConnections(); http.close(); }
});

test("the chain is read at one block after every payment has run out, and transfers of nothing don't count", async () => {
  const w = { address: "0xA12871853F653F76EC303B94AC4fb6C46578a3F1" }, asked = [], nonce = `0x${"ab".repeat(32)}`, end = 1_800_000_300;
  let time = 1_800_000_000;
  const fetch = async (url, { body, signal }) => {
    const { method, params } = JSON.parse(body);
    if (url === "https://down") return Response.json({ error: { message: "busy" } });
    asked.push([method, params]);
    assert.ok(signal instanceof AbortSignal, "every question has a time limit");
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
  const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  assert.deepEqual([call[0].to, call[0].data.slice(0, 10), logs.address, logs.topics], [usdc, toFunctionSelector("authorizationState(address,bytes32)"), usdc, [toEventSelector("Transfer(address,address,uint256)"), `0x${w.address.slice(2).toLowerCase().padStart(64, "0")}`]]);
  const stuck = await checkSettled([one], { wallet: w, chain: { latest: async () => ({ number: 1, time: 0 }) }, fromBlock: 0, sleep: async () => {}, tries: 3 });
  assert.deepEqual([stuck[0].ok, stuck[0].saw], [null, "Base did not get far enough to say it"]);
  const dark = await checkSettled([one], { wallet: w, chain: createBaseChain({ rpcs: ["https://down"], fetch, pauses: [] }), fromBlock: 0, sleep: async () => {} });
  assert.deepEqual(dark, [{ step: "settled", ok: null, saw: "no node of Base answers eth_getBlockByNumber: busy" }], "said, not thrown");
});

test("the services it pays: our own addresses, two different requests each, and what it can cost at most", () => {
  for (const s of SELLERS) {
    assert.match(new URL(s.url).hostname, /\.fizzl\.eu$/);
    assert.notEqual(s.url, s.other);
    assert.deepEqual([new URL(s.other).origin, new URL(s.other).pathname.split("/")[1]], [new URL(s.url).origin, new URL(s.url).pathname.split("/")[1]]);
  }
  assert.deepEqual(SELLERS.map((s) => [s.name, s.payTo, s.units]), [["x402 Doctor", PAY_TO, 1000], ["Presign Guard", PAY_TO, 10000], ["Ichimoku Signal", PAY_TO, 10000], ["Fizzl Pay", OTHER, 12000]]);
  const receipt = { payment: { pay_to: PAY_TO } }, names = [{ url: "u", receipt }, { address: { address: "a", format: "evm" }, receipt }, { pair: "p", receipt }, { delivered: true, endpoint: { url: "e" }, answer: { pair: "p" } }];
  assert.deepEqual(SELLERS.map((s, i) => [s.names(names[i]), s.names({ receipt })]), [["u", undefined], ["a", undefined], ["p", undefined], ["p", undefined]], "the field that names what was asked, in the shape each service answers");
  for (const s of SELLERS) {
    const [mine, other] = [s.url, s.other].map(decodeURIComponent);
    assert.ok(mine.includes(s.about) && !other.includes(s.about), `${s.name}: the answer to the other request is never taken for this one`);
  }
  const { hangUp } = SELLERS[0];
  assert.ok(decodeURIComponent(hangUp.url).includes(hangUp.about) && ![SELLERS[0].url, SELLERS[0].other].includes(hangUp.url) && new URL(hangUp.url).pathname === new URL(SELLERS[0].url).pathname, "work that is still to do");
  assert.equal(worstCase(SELLERS), 0.067);
});

// A shop as a function: it keeps every rule, and change() is what it does wrong. turn counts the paid requests: 1 and 2 at once,
// 3 again, 4 a new signature, 5 the id for another request, 6 the payment for another request, 7 hanging up, 8 asking for it.
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64"), page = (pair) => `https://shop.test/signal/${pair}`;
const STUB = { name: "stub", url: page("BTC-USDT"), other: page("ETH-USDT"), about: "BTC-USDT", names: (a) => a.pair, payTo: PAY_TO, units: 10000 }, HANGS = { ...STUB, hangUp: { url: page("SOL-USDT"), about: "SOL-USDT" } };
const used = { status: 409, body: { code: "payment_already_used" } }, down = { status: 503, body: {} };
// Each request has terms of its own (route), and a payment that brings other terms is refused for a used one before anybody looks at it,
// as the x402 library and lib/payment-retry.js do. gate: false is a shop that doesn't look whether a payment was used. first: what else
// its 402 offers, before its own terms.
function stub({ terms = () => ({}), change = (a) => a, gate = true, asks = [], first = [] } = {}) {
  const byId = new Map(), byNonce = new Set(), paid = [], ids = [];
  let turn = 0;
  const fetch = async (url, { headers, redirect, signal }) => {
    assert.equal(redirect, "error", "a service that sends the buyer on is not followed");
    assert.ok(signal instanceof AbortSignal, "every request has a time limit");
    const pair = url.split("/").at(-1), route = { info: { pair } }, own = { scheme: "exact", network: BASE, amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2", for: pair }, ...terms(url) };
    if (!headers["payment-signature"]) {
      asks.push(pair);
      return new Response("{}", { status: 402, headers: { "payment-required": b64({ x402Version: 2, resource: { url }, accepts: [...first, own], extensions: { ...paymentIdentifierExtension, route } }) } });
    }
    const p = JSON.parse(Buffer.from(headers["payment-signature"], "base64")), { nonce } = p.payload.authorization, { id } = p.extensions["payment-identifier"].info, was = byId.get(id);
    const fits = p.accepted.extra.for === pair && p.extensions.route.info.pair === pair && p.resource.url === url;
    ids.push(id);
    let a = was ? (was.url === url ? was.a : { status: 409, body: { code: "request_mismatch" } }) : !fits || (gate && byNonce.has(nonce)) ? used : null;
    if (!a) { byNonce.add(nonce); paid.push(nonce); a = { status: 200, body: { pair: url.split("/").at(-1), n: paid.length }, tx: `0x${paid.length}` }; byId.set(id, { url, a }); }
    a = await change(a, { turn: ++turn, id, signal });
    const receipt = a.tx ? { success: true, transaction: a.tx } : a.failed ? { success: false, errorReason: a.failed } : null;
    return new Response(typeof a.body === "string" ? a.body : JSON.stringify(a.body), { status: a.status, headers: { ...(receipt && { "payment-response": b64(receipt) }), ...(a.after && { "retry-after": String(a.after) }) } });
  };
  return { fetch, paid, ids, turns: () => turn };
}
const at = (turns, what) => (a, c) => ([turns].flat().includes(c.turn) ? (typeof what === "function" ? what(a, c) : what) : a);
const gone = () => { throw new TypeError("fetch failed"); };
async function stepsOf(options, seller = STUB, more = {}) {
  const s = stub(options), result = await payOnceCheck(seller, { ...opts(), fetch: s.fetch, sleep: async () => {}, tries: undefined, ...more });
  return { ...result, paid: s.paid, ids: s.ids, turns: s.turns(), by: Object.fromEntries(result.steps.map((x) => [x.step, x])) };
}

test("each step takes only the right answer for good, and what a service can't say now for not known", async () => {
  const fine = await stepsOf();
  assert.deepEqual(fine.steps.map((x) => x.ok), Array(7).fill(true), JSON.stringify(fine.steps));
  const busy = (code) => ({ status: 409, body: { code }, after: 1 }), running = { status: 409, body: { error: "This purchase is still running." }, after: 10 };
  const first = (one, two) => (a, c) => (c.turn === 1 ? one(a) : c.turn === 2 ? two : a);
  for (const [what, change, step, ok, saw] of [
    ["the second is told to come back", at(2, busy("payment_in_use")), "pair", true, "200 and 409 payment_in_use"],
    ["the first still runs after a minute: a refusal without a code", at(1, running), "pair", true, "409 and 200"],
    ["its settlement may still land", at(1, busy("payment_open")), "pair", true, "409 payment_open and 200"],
    ["the store is away for a moment", at(2, busy("payment_unknown")), "pair", true, "200 and 409 payment_unknown"],
    ["a refusal that doesn't say when to come back", at(2, { ...running, after: null }), "pair", false, "200 and 409"],
    ["a refusal for another reason", at(2, { ...used, after: 1 }), "pair", false, "200 and 409 payment_already_used"],
    ["told to pay again for a payment that is charged", at(2, { status: 402, body: {}, failed: "confirmation_timeout" }), "pair", false, "200 and 402 confirmation_timeout, told to pay again for a payment that is charged"],
    ["a connection that is lost", at(2, gone), "pair", null, "200 and no answer no connection"],
    ["a connection that is lost, and a refusal for another reason", first(gone, used), "pair", false, "no answer no connection and 409 payment_already_used"],
    ["out of order, and then it sells", at([1, 2], down), "pair", null, "503 and 503"],
    ["two answers", at(2, (a) => ({ ...a, body: { ...a.body, n: 9 } })), "pair", false, "200 and 200, two answers or transactions"],
    ["out of order", at([1, 2, 3, 4, 5], down), "bought", null, "503"],
    ["too busy", at([1, 2, 3, 4, 5], { status: 429, body: {} }), "bought", null, "429"],
    ["no answer behind what stands in front of it", at([1, 2, 3, 4, 5], { status: 522, body: "" }), "bought", null, "522"],
    ["it doesn't sell this now, and charges nothing", at([1, 2, 3], { status: 409, body: { error: "this endpoint did not deliver" } }), "bought", null, "409, it doesn't sell this now"],
    ["a first purchase that is refused as a used one", at([1, 2, 3], used), "bought", false, "409 payment_already_used"],
    ["broken", at([1, 2, 3], { status: 500, body: {} }), "bought", false, "500"],
    ["an answer without its transaction", at([1, 2], (a) => ({ ...a, tx: null })), "bought", false, "an answer without a transaction"],
    ["the answer to something else, with a receipt that names what was asked", at([1, 2], (a) => ({ ...a, body: { pair: "ETH-USDT", receipt: { asked: "BTC-USDT" } } })), "bought", false, "a transaction, but not the answer to what was asked"],
    ["a page instead of an answer", at([1, 2], (a) => ({ ...a, body: "<p>BTC-USDT</p>" })), "bought", false, "a transaction, but not the answer to what was asked"],
    ["nothing instead of an answer", at([1, 2], (a) => ({ ...a, body: "null" })), "bought", false, "a transaction, but not the answer to what was asked"],
    ["the same answer with another transaction", at(3, (a) => ({ ...a, tx: "0x9" })), "again", false, "200, another answer or transaction"],
    ["busy for a moment, then the answer", at([3, 4], busy("payment_in_use")), "again", true, "the same answer and transaction"],
    ["busy for as long as it is asked", at([3, 4, 5, 6, 7, 8, 9, 10, 11], busy("payment_open")), "again", null, "409 payment_open"],
    ["out of order for a moment, then the answer", at([3, 4], down), "again", true, "the same answer and transaction"],
    ["out of order for longer", at([3, 4, 5], down), "again", null, "503"],
    ["broken for a moment", at(3, { status: 500, body: {} }), "again", false, "500"],
    ["another transaction for the new signature", at(4, (a) => ({ ...a, tx: "0x9" })), "resigned", false, "200, another answer or transaction"],
    ["a refusal of the new signature", at(4, used), "resigned", false, "409 payment_already_used"],
    ["the id for another request: refused for another reason", at(5, used), "mismatch", false, "409 payment_already_used"],
    ["the payment for another request: refused for another reason", at(6, { status: 409, body: { code: "request_mismatch" } }), "used", false, "409 request_mismatch"],
    ["the payment for another request: the right word with another status", at(6, { ...used, status: 400 }), "used", false, "400 payment_already_used"],
    ["the payment for another request: asked to pay again", at(6, { status: 402, body: {} }), "used", false, "402"],
    ["a code that is a command for the log", at(6, { status: 409, body: { code: "x\n::set-output name=a::b" } }), "used", false, "409 a code that is no word"],
    ["a code that is the payment id", at(6, (_a, { id }) => ({ status: 409, body: { code: id } })), "used", false, "409 a code that is no word"],
  ]) {
    const { by, steps } = await stepsOf({ change });
    assert.deepEqual([by[step]?.ok, by[step]?.saw], [ok, saw], what);
    assert.deepEqual(steps.filter((x) => x.step !== step && x.ok !== true), [], `${what}: only that step`);
  }
});

test("a payment sent for something else is an answer to what that asks: else it is refused for its terms, and nobody looks at the payment", async () => {
  const { by, ids } = await stepsOf({ gate: false });
  assert.deepEqual([by.mismatch.ok, by.used], [true, { step: "used", ok: false, saw: "200" }], "a shop that sells for a used payment");
  const bought = await stepsOf(), next = { ...STUB, url: page("SOL-USDT"), about: "SOL-USDT", name: "next" }, o = (options) => ({ ...opts(), sleep: async () => {}, fetch: stub(options).fetch });
  assert.equal((await elsewhere(bought, next, o({ gate: false }))).saw, "stub's payment at next: 200");
  const all = [...ids, ...bought.ids];
  assert.ok(all.every((id) => /^live_[0-9a-f]{24}$/.test(id)));
  assert.equal(new Set(all).size, 4, "each run has two ids, and never those of another run");
});

test("a buyer who hangs up: good only when it was charged while nobody waited, and the answer came afterwards", async () => {
  const chain = (is) => ({ latest: async () => ({ number: 7, time: 0 }), used: async (_from, nonce, block) => { assert.equal(block, 7); return is(nonce); } }), yes = chain(() => true);
  // Pays, and then takes longer than the buyer waits.
  const slow = (a, { turn, signal }) => (turn === 7 ? new Promise((_ok, no) => { signal.addEventListener("abort", () => no(signal.reason)); }) : a);
  const run = async (change, on = yes) => { const r = await stepsOf({ change }, HANGS, { chain: on, hangUpMs: 30 }); return { ...r, end: [r.by.hang_up.ok, r.by.hang_up.saw] }; };
  const good = await run(slow);
  assert.deepEqual([good.end, good.paid.length, good.signed.map((x) => x.mayLand), good.signed.at(-1).tx], [[true, "hung up after 30 ms, charged all the same, then an answer and its transaction"], 2, [true, false, true], "0x2"]);
  const asked = [];
  await run(slow, chain((nonce) => { asked.push(nonce); return true; }));
  assert.equal(asked.length, 1);
  for (const [what, change, on, end] of [
    ["the chain doesn't have it: perhaps it never arrived", slow, chain(() => false), [null, "hung up after 30 ms, not seen as charged, then an answer and its transaction"]],
    ["no node answers", slow, chain(() => { throw new Error("busy"); }), [null, "hung up after 30 ms, not seen as charged, then an answer and its transaction"]],
    ["an answer that came before", (a) => a, yes, [null, "answered before the buyer hung up: an answer and its transaction"]],
    ["the wrong answer before", at(7, (a) => ({ ...a, body: { pair: "BTC-USDT" } })), yes, [false, "answered before the buyer hung up: a transaction, but not the answer to what was asked"]],
    ["out of order", at(7, down), yes, [null, "503, then an answer and its transaction"]],
    ["a lost connection", at(7, gone), yes, [null, "no answer no connection, then an answer and its transaction"]],
    ["the wrong answer afterwards", (a, c) => (c.turn === 8 ? { ...a, tx: null } : slow(a, c)), yes, [false, "hung up after 30 ms, charged all the same, then an answer without a transaction"]],
    ["no answer afterwards", (a, c) => (c.turn > 7 ? gone() : slow(a, c)), yes, [null, "hung up after 30 ms, charged all the same, then no answer no connection"]],
  ]) assert.deepEqual((await run(change, on)).end, end, what);
  const dear = await stepsOf({ terms: (url) => (url === HANGS.hangUp.url ? { amount: "10001" } : {}) }, HANGS, { chain: yes });
  assert.deepEqual([dear.by.hang_up, dear.signed.length], [{ step: "hang_up", ok: false, saw: "asks another price than from 1 to 10000 millionths of USDC" }, 2], "its own 402 is looked at too");
});

test("a service that hangs: after five minutes nothing is asked again and nothing is signed any more", async (t) => {
  const none = await stepsOf({}, STUB, { maxMs: 0 });
  assert.deepEqual([none.steps.map((x) => [x.step, x.ok]), none.signed, none.turns], [[["offer", true], ["stopped", null]], [], 0]);
  // A clock of its own: the answer to one request takes this long.
  const now = Date.now;
  let more = 0;
  t.mock.method(Date, "now", () => now() + more);
  const run = (turn, ms, answer) => { more = 0; return stepsOf({ change: (a, c) => { if (c.turn !== turn) return a; more = ms; return answer ?? a; } }); };
  const slow = await run(3, 301_000, down);
  assert.deepEqual([slow.by.again, slow.by.stopped, slow.signed.length, slow.turns], [{ step: "again", ok: null, saw: "503" }, { step: "stopped", ok: null, saw: "it took too long, so the rest was not tried" }, 1, 3]);
  const last = await run(4, 301_000);
  assert.deepEqual([last.by.resigned.ok, last.steps.at(-1).step, last.turns], [true, "stopped", 4], "the next request isn't sent either");
  assert.deepEqual((await run(3, 200_000)).steps.map((x) => x.ok), Array(7).fill(true));
  // Not a step further, not even to ask the price of the next purchase.
  const asks = [];
  more = 0;
  const end = await stepsOf({ asks, change: (a, c) => { if (c.turn === 6) more = 301_000; return a; } }, HANGS);
  assert.deepEqual([end.steps.at(-1).step, end.signed.length, asks], ["stopped", 2, ["BTC-USDT", "ETH-USDT"]]);
  // The time is over after a payment went out: what it buys is asked for all the same.
  more = 0;
  const chain = { latest: async () => ({ number: 7, time: 0 }), used: async () => { more = 301_000; return true; } }, left = (a, { turn, signal }) => (turn === 7 ? new Promise((_ok, no) => { signal.addEventListener("abort", () => no(signal.reason)); }) : a);
  const paid = await stepsOf({ change: left }, HANGS, { chain, hangUpMs: 30 });
  assert.deepEqual([paid.steps.at(-1).step, paid.steps.at(-1).ok, paid.signed.at(-1).tx], ["hang_up", true, "0x2"]);
  more = 0;
  const lost = await stepsOf({ change: (a, c) => { if (c.turn > 2) return a; more = 301_000; return gone(); } });
  assert.deepEqual([lost.by.bought.ok, lost.signed[0].tx, lost.turns, lost.steps.at(-1).step], [true, "0x1", 3, "stopped"]);
  more = 0;
  const silent = await stepsOf({ change: (_a, { signal }) => new Promise((_ok, no) => { signal.addEventListener("abort", () => no(signal.reason)); }) }, STUB, { answerMs: 20 });
  assert.deepEqual([silent.by.bought.ok, silent.by.bought.saw], [null, "no answer no answer in time"]);
});

test("a used payment at the next service: only its own refusal is good", async () => {
  const bought = await stepsOf(), next = { ...STUB, name: "next" }, o = (options) => { const s = stub(options); return { ...opts(), sleep: async () => {}, fetch: s.fetch, turns: s.turns }; };
  for (const [answer, ok, saw] of [[used, true, "409 payment_already_used"], [{ ...used, status: 400 }, false, "400 payment_already_used"], [{ status: 409, body: { code: "request_mismatch" } }, false, "409 request_mismatch"], [down, null, "503"]]) {
    assert.deepEqual(await elsewhere(bought, next, o({ change: () => answer })), { step: "elsewhere", ok, saw: `stub's payment at next: ${saw}` });
  }
  assert.equal((await elsewhere(bought, next, o())).ok, false, "an answer for nothing");
  for (const [seller, terms, ok, saw] of [
    [next, { amount: "9000" }, null, "next: another price or address"], [{ ...next, payTo: OTHER }, { payTo: OTHER }, null, "next: another price or address"], [next, { payTo: OTHER }, false, "next asks to pay another address than ours"],
  ]) {
    const shop = o({ terms: () => terms });
    assert.deepEqual([await elsewhere(bought, seller, shop), shop.turns()], [{ step: "elsewhere", ok, saw }, 0]);
  }
  assert.deepEqual(await elsewhere(bought, next, { ...o(), fetch: gone }), { step: "elsewhere", ok: null, saw: "next can't be reached: fetch failed" });
  assert.deepEqual(await elsewhere(bought, { ...next, payTo: { toString() { throw new Error("odd"); } } }, o()), { step: "elsewhere", ok: null, saw: "next: odd" }, "said, not thrown: what was signed is still looked up");
  assert.deepEqual(await elsewhere({ name: "x", payment: null }, next, o()), { step: "elsewhere", ok: null, saw: "next: nothing was bought at x" });
});

test("nothing is signed for another token, for nothing, or for a signature that stays valid for long, and what was signed is looked at too", async () => {
  for (const [terms, why] of [
    [{ asset: OTHER }, /another token/], [{ amount: "0" }, /another price than/], [{ amount: "1e3" }, /another price than/], [{ amount: "99999999999" }, /another price than/], [{ network: "eip155:1" }, /no option/], [{ scheme: "upto" }, /no option/], [{ extra: { assetTransferMethod: "permit2" } }, /no option/],
    [{ maxTimeoutSeconds: 601 }, /longer than 600/], [{ maxTimeoutSeconds: undefined }, /longer than 600/], [{ maxTimeoutSeconds: "300" }, /longer than 600/], [{ maxTimeoutSeconds: 0 }, /longer than 600/],
  ]) {
    for (const url of [STUB.url, STUB.other]) {
      const r = await stepsOf({ terms: (u) => (u === url ? terms : {}) });
      assert.deepEqual([r.steps.map((x) => [x.step, x.ok]), r.signed, r.paid], [[["offer", false]], [], []], JSON.stringify(terms));
      assert.match(r.steps[0].saw, why);
    }
  }
  // Out of order: asked three times, and nothing is known. A real mistake at the other request is said first.
  const s = stub(), count = { n: 0 }, sick = (until) => async (url, init) => (url === STUB.url && ++count.n <= until ? new Response("", { status: 503 }) : s.fetch(url, init));
  const offer = async (fetch) => { count.n = 0; return (await payOnceCheck(STUB, { ...opts(), sleep: async () => {}, fetch })).steps[0]; };
  assert.deepEqual([await offer(sick(9)), count.n], [{ step: "offer", ok: null, saw: "is out of order: 503" }, 3]);
  assert.equal((await offer(sick(2))).ok, true);
  for (const status of [429, 500, 524]) assert.equal((await offer(async (url, init) => (url === STUB.url ? new Response("", { status }) : s.fetch(url, init)))).ok, null, String(status));
  assert.deepEqual(await offer(async (url, init) => (url === STUB.url ? Response.json({ error: "held" }, { status: 409 }) : s.fetch(url, init))), { step: "offer", ok: null, saw: "doesn't sell this now: 409" });
  assert.deepEqual(await offer(async (url, init) => { const res = await s.fetch(url, init); return new Response("{}", { status: 200, headers: res.headers }); }), { step: "offer", ok: false, saw: "answers 200 without a payment, not a 402 with its price" });
  for (const accepts of [{ find: 1 }, [null], undefined]) assert.match((await offer(async () => new Response("{}", { status: 402, headers: { "payment-required": b64({ accepts }) } }))).saw, /no option/);
  const dear = stub({ terms: () => ({ amount: "10001" }) });
  assert.equal((await offer(async (url, init) => (url === STUB.url ? new Response("", { status: 503 }) : dear.fetch(url, init)))).ok, false);
  // Another option before the one that was looked at: the wallet gets to see only the one that was looked at.
  const w = wallet(), offered = [];
  const v1 = await stepsOf({ first: [{ scheme: "exact", network: "base", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY_TO, maxTimeoutSeconds: 9000 }] }, STUB, { wallet: { ...w, createPayment: (x) => { offered.push(x.accepts.map((a) => a.network)); return w.createPayment(x); } } });
  assert.ok(v1.steps.length > 5 && v1.steps.every((x) => x.ok), JSON.stringify(v1.steps));
  assert.ok(offered.length > 1 && offered.every((a) => a.length === 1 && a[0] === BASE), JSON.stringify(offered));
  // The wallet itself refuses other terms than the 402 that was looked at (onlyPay), whatever it is given.
  const swapped = await stepsOf({}, STUB, { wallet: { ...w, createPayment: (x) => { assert.equal(x.accepts.length, 1); return w.createPayment({ ...x, accepts: [{ ...x.accepts[0], payTo: OTHER }] }); } } });
  assert.deepEqual([swapped.steps.at(-1).step, swapped.signed, swapped.paid], ["stopped", [], []]);
  assert.match(swapped.steps.at(-1).saw, /asks other payment terms|terms/i);
  for (const other of [{ to: OTHER }, { value: "10001" }, { validBefore: String(Math.floor(Date.now() / 1000) + 700) }, { validBefore: undefined }]) {
    const r = await stepsOf({}, STUB, { wallet: { ...w, createPayment: async (x) => { const p = await w.createPayment(x); Object.assign(p.payload.authorization, other); return p; } } });
    assert.deepEqual([r.steps.at(-1).step, r.steps.at(-1).ok, r.steps.at(-1).saw, r.signed, r.paid], ["stopped", null, "something else was signed than the 402 asked; it was not sent", [], []], JSON.stringify(other));
  }
});

test("nodes that fail now and then, or don't give everything: what can be read is said, and the rest is not known", async (t) => {
  const from = "0xA12871853F653F76EC303B94AC4fb6C46578a3F1", nonce = (n) => `0x${String(n).repeat(64)}`, one = (n, mayLand, tx = null) => ({ nonce: nonce(n), validBefore: 1000, units: 10000, payTo: PAY_TO, tx, mayLand });
  const results = [{ name: "a", signed: [one(1, true, "0xa"), one(2, false)] }, { name: "b", signed: [one(3, true, "0xb")] }], landed = [nonce(1), nonce(3)];
  const node = ({ broken = () => false, spent = 20000, behind = 0 } = {}) => {
    const calls = {};
    return createBaseChain({ rpcs: ["https://node"], sleep: async () => {}, fetch: async (_url, { body }) => {
      const { method, params } = JSON.parse(body), data = params[0]?.data ?? "", what = method === "eth_call" ? (data.startsWith("0x70a08231") ? "balance" : `used ${data.at(-1)}`) : method;
      calls[what] = (calls[what] ?? 0) + 1;
      if (what === "eth_getLogs" && calls[what] <= behind) return Response.json({ result: [] });
      if (broken(what, calls[what])) return Response.json({ error: { message: "ranges over 100 blocks are not supported" } });
      const word = (n) => `0x${n.toString(16).padStart(64, "0")}`;
      if (what === "balance") { assert.equal(data, `0x70a08231${from.slice(2).toLowerCase().padStart(64, "0")}`); return Response.json({ result: word(1_000_000 - spent) }); }
      if (method === "eth_call") return Response.json({ result: word(landed.some((x) => data.endsWith(x.slice(2))) ? 1 : 0) });
      if (method === "eth_getLogs") return Response.json({ result: ["0xa", "0xb"].map((tx) => ({ topics: ["0x0", "0x0", `0x${PAY_TO.slice(2).padStart(64, "0")}`], data: "0x2710", transactionHash: tx })) });
      return Response.json({ result: { number: "0x64", timestamp: "0x1388" } });
    } });
  };
  const said = async (chain, more = {}) => (await checkSettled(results, { wallet: { address: from }, chain, fromBlock: 40, startBalance: 1_000_000, sleep: async () => {}, ...more })).map((s) => [s.name, s.step, s.ok, s.saw]);
  const good = [["a", "not_charged", true, "the second signature was not used, and can't be any more (block 100)"], [undefined, "left", true, "2 transfers, $0.02; 2 purchases"]];
  assert.deepEqual(await said(node()), good);
  assert.deepEqual(await said(node({ broken: (_what, n) => n <= 3 })), good, "three failures each, also while waiting");
  assert.deepEqual(await said(node({ behind: 2 })), good, "a list without the payments that were used is of a node that is behind");
  const some = await said(node({ broken: (what) => what === "used 2" }));
  assert.deepEqual([some[0].slice(0, 3), some[1]], [["a", "settled", null], good[1]]);
  assert.match(some[0][3], /^whether payment 0x2{64} was used: no node of Base answers eth_call: ranges/);
  const first = await said(node({ broken: (what) => what === "used 1" }));
  assert.deepEqual([first[0].slice(0, 3), first.slice(1)], [["a", "settled", null], good], "a purchase whose state can't be read still counts for the transaction it named");
  const noLogs = (what) => what === "eth_getLogs";
  assert.deepEqual((await said(node({ broken: noLogs })))[1], [undefined, "left", true, "no node gives the list of transfers; the balance went down by $0.02; 2 purchases, $0.02"]);
  assert.deepEqual((await said(node({ broken: noLogs, spent: 30000 })))[1].slice(1, 3), ["left", false], "more left the wallet than was bought");
  assert.deepEqual((await said(node({ broken: noLogs, spent: 19999 })))[1].slice(1, 3), ["left", null], "somebody sent this wallet something: then the balance shows nothing");
  for (const [chain, more] of [[node({ broken: noLogs }), { startBalance: null }], [node({ broken: (what) => noLogs(what) || what === "balance" }), {}]]) {
    const last = (await said(chain, more))[1];
    assert.deepEqual(last.slice(1, 3), ["settled", null]);
    assert.match(last[3], /To look up: what 0xA128\w+ sent in blocks 40 to 100; 2 purchases, \$0\.02$/);
  }
  // A transaction that a service names for a payment that Base doesn't know, and a payment that gave the buyer nothing.
  const end = async (signed, isUsed, sent) => (await checkSettled([{ name: "c", signed: [signed] }], { wallet: { address: from }, chain: { latest: async () => ({ number: 1, time: 5000 }), used: async () => isUsed, sent: async () => sent }, fromBlock: 0, sleep: async () => {} })).map((s) => [s.step, s.ok, s.saw]);
  assert.deepEqual(await end(one(4, true, "0xc"), false, []), [["charged", false, "the service names a transaction, but the payment was not used"], ["left", true, "0 transfers, $0; 0 purchases"]]);
  assert.deepEqual(await end(one(4, true), true, [{ to: PAY_TO, units: 10000, tx: "0xc" }]), [["charged", false, "charged, and the buyer never got its answer and transaction"], ["left", false, "1 transfer, $0.01; 1 purchase"]]);
  // The list is compared whole: the amount, the receiver and the transaction. And a second signature that was charged is no purchase.
  for (const [other, ok] of [[{}, true], [{ units: 9999 }, false], [{ to: OTHER }, false], [{ tx: "0xd" }, false]]) assert.deepEqual((await end(one(4, true, "0xc"), true, [{ to: PAY_TO, units: 10000, tx: "0xc", ...other }])).map((x) => x.slice(0, 2)), [["left", ok]]);
  assert.deepEqual((await end(one(4, false, "0xc"), true, [{ to: PAY_TO, units: 10000, tx: "0xc" }])).map((x) => x.slice(0, 2)), [["not_charged", false], ["left", false]]);
  // Nodes that hang: after its time nothing is asked again, and what is left is not known.
  const now = Date.now;
  let more = 0;
  t.mock.method(Date, "now", () => now() + more);
  const slow = await checkSettled(results, { wallet: { address: from }, chain: { ...node(), used: async () => { more += 700_000; return true; } }, fromBlock: 40, startBalance: 1_000_000, sleep: async () => {} });
  assert.deepEqual(slow.map((x) => [x.step, x.ok]), [["not_charged", false], ["settled", null], ["settled", null]]);
  assert.match(slow[1].saw, /was used: it took too long$/);
  more = 0;
  let looks = 0;
  const still = await checkSettled(results, { wallet: { address: from }, chain: { latest: async () => { looks++; return { number: 1, time: 0 }; } }, fromBlock: 0, sleep: async () => { more += 400_000; } });
  assert.deepEqual([still.length, still[0].ok, looks], [1, null, 4]);
  // One node stands still, one is a little behind, one is down, and one gives a block without a number, or no number at all.
  const blocks = { "https://still": 5, "https://ahead": 9, "https://behind": 8 }, many = (...rpcs) => createBaseChain({ rpcs, pauses: [], fetch: async (url) => (blocks[url] ? Response.json({ result: { number: `0x${blocks[url]}`, timestamp: `0x${blocks[url]}` } }) : gone()) });
  assert.deepEqual(await many("https://down", "https://still", "https://ahead", "https://behind").latest(), { number: 9, time: 9 });
  const odd = (result, ...rest) => createBaseChain({ rpcs: ["https://odd", "https://fine"], pauses: [], fetch: async (url) => Response.json({ result: url === "https://odd" ? result : rest[0] }) });
  assert.deepEqual(await odd({ hash: "0x1" }, { number: "0x9", timestamp: "0x9" }).latest(), { number: 9, time: 9 });
  for (const no of ["0x", "", "0x0", 0]) assert.equal(await odd(no, `0x${"5".padStart(64, "0")}`).balance(from, 9), 5, `${JSON.stringify(no)} is no number of a contract`);
  await assert.rejects(many("https://down").latest(), /no node of Base answers eth_getBlockByNumber: fetch failed/);
});

test("the run itself: it succeeds only when everything was seen to be right", async () => {
  const book = ledger(), a = await shop(book), b = await shop(book, { retry: a.retry }), forgets = await shop(book, { keeps: false }), closed = await shop(book), said = [], made = [], w = wallet();
  closed.close();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "live-")), "summary.md"), sleep = async (ms) => { await book.wait(ms); await new Promise((ok) => setTimeout(ok, ms === 3000 ? 200 : 15)); };
  const run = async (sellers, argv, chain = book.chain) => { said.length = 0; await book.wait(1000); return main({ argv, env: { GITHUB_STEP_SUMMARY: file, SPOT_BUY_KEY: "0xkey", BASE_RPC_URL: "https://own" }, log: (line) => said.push(line), sellers, chainOf: (o) => { made.push(o); return chain; }, walletOf: (o) => { made.push(o); return w; }, sleep, hangUpMs: 500 }); };
  const guard = { ...a.seller, name: "Presign Guard" }, signal = { ...b.seller, name: "Ichimoku Signal" }, away = { ...closed.seller, name: "Ichimoku Signal" };
  try {
    assert.equal(await run([{ ...guard, hangUp: a.hang }, signal], ["--pay"]), true, said.join("\n"));
    assert.deepEqual([said[0], said.at(-1), book.sent.length, a.served(), b.served()], ["2 service(s), at most $0.05 in all, LIVE", "Nothing wrong.", 3, 2, 1]);
    assert.ok(said.some((l) => l.startsWith("good      Presign Guard: That payment at another service")));
    assert.deepEqual([made.length, made[0].rpcs[0], made[0].rpcs.length, made[1]], [2, "https://own", 4, { key: "0xkey", capUsd: 0.01, rpc: "https://own", eip3009Only: true }], "a wallet that signs one kind of payment, for the highest price at most");
    const order = ["signed    Presign Guard", "good      Presign Guard: A purchase", "signed    Presign Guard", "good      Presign Guard: A new signature"].map((x, i, all) => said.findIndex((l, n) => l.startsWith(x) && (i < 2 || n > said.findIndex((k) => k.startsWith(all[1])))));
    assert.deepEqual(order, [...order].sort((x, y) => x - y), "each step is said when it is done, not at the end");
    const nonces = said.filter((l) => l.startsWith("signed ")).map((l) => l.match(/nonce (0x[0-9a-f]{64}), can land until 20/)[1]);
    assert.deepEqual([nonces.length, [...book.used.keys()].every((n) => nonces.includes(n))], [5, true]);
    assert.doesNotMatch(said.join("\n"), /live_[0-9a-f]|0x[0-9a-f]{130}/, "no payment id and no signature");

    const listless = { ...book.chain, sent: async () => { throw new Error("no list"); } };
    assert.equal(await run([guard], ["--pay"], listless), true, "the balance before the first payment is handed on");
    assert.ok(said.some((l) => l.includes("the balance went down by $0.01; 1 purchase, $0.01")));
    assert.equal(await run([guard, away], ["--pay"]), false);
    assert.equal(said.at(-1), "Nothing wrong, 2 not known.", said.join("\n"));
    assert.equal(await run([forgets.seller, guard], ["--pay", "--only", "shop"]), false);
    assert.match(said.at(-1), /^[3-9] wrong\.$/);
    assert.ok(said.every((l) => !l.includes("Presign Guard")));
    const loud = { ...book.chain, used: async () => { throw new Error("busy\r##[error]\n::error::a|b"); }, sent: async (...x) => (await book.chain.sent(...x)).map((t) => ({ ...t, tx: `${t.tx}\n::error::c` })) };
    assert.equal(await run([guard], ["--pay"], loud), false);
    assert.ok(said.every((l) => !/[\r\n]/.test(l)) && said.some((l) => l.endsWith("was used: busy ## [error] ::error::a|b")) && said.some((l) => l.endsWith(" ::error::c")), "what a node says stays in its own line");
    assert.match(fs.readFileSync(file, "utf8"), /was used: busy ## \[error\] ::error::a b \|$/m);

    const before = book.sent.length;
    made.length = 0;
    assert.equal(await run([guard, signal], []), true);
    assert.deepEqual(made, [], "without --pay there is no wallet, also when there is a key");
    assert.deepEqual([said, book.sent.length], [["2 service(s), at most $0.04 in all, nothing is paid", "good      Presign Guard: The 402 asks its own price, to our own address: $0.01", "good      Ichimoku Signal: The 402 asks its own price, to our own address: $0.01", "Nothing wrong."], before]);
    assert.equal(await run([guard, away], []), false);
    assert.equal(said.at(-1), "Nothing wrong, 1 not known.");
    assert.equal(await run([{ ...guard, units: 9000 }], []), false);
    assert.equal(said.at(-1), "1 wrong.");
    assert.equal((fs.readFileSync(file, "utf8").match(/^## Live payments/gm)).length, 8);
    await assert.rejects(run([guard], ["--only"]), /--only takes one of: Presign Guard/);
    await assert.rejects(main({ argv: ["--pay"], env: {}, log() {}, sellers: [guard] }), /SPOT_BUY_KEY/);
    await assert.rejects(run([guard], ["--pay"], { ...book.chain, balance: async () => 19_999 }), /less than this may cost/);
    assert.equal(book.sent.length, before);
  } finally { a.close(); b.close(); forgets.close(); fs.rmSync(path.dirname(file), { recursive: true }); }
});

test("the script ends with an error when not everything was seen to be right, or when it can't start", () => {
  const off = "data:text/javascript,globalThis.fetch = async () => { throw new Error('off\\n::error::x'); }; const t = setTimeout; globalThis.setTimeout = (f, ms, ...a) => t(f, 0, ...a);";
  const start = (more, ...args) => { const c = spawnSync(process.execPath, ["--import", off, path.join(__dirname, "..", "scripts", "live-payments.js"), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...more }, timeout: 60_000 }); return [c.status, c.stdout.trim().split("\n").at(-1), c.stderr.trim()]; }, run = (...args) => start({}, ...args);
  assert.deepEqual(run(), [1, "Nothing wrong, 4 not known.", ""]);
  assert.deepEqual(run("--only", "x\n::error::"), [1, "", "--only takes one of: x402 Doctor, Presign Guard, Ichimoku Signal, Fizzl Pay"]);
  assert.deepEqual(run("--pay"), [1, "", "--pay needs SPOT_BUY_KEY"]);
  // What a node says is one line as well.
  assert.deepEqual(start({ SPOT_BUY_KEY: generatePrivateKey() }, "--pay"), [1, "4 service(s), at most $0.067 in all, LIVE", "no node of Base answers eth_getBlockByNumber: off ::error::x"]);
});

test("a node that is behind, but has another payment of this wallet, does not make a shop's transaction a lie", async () => {
  const from = `0x${"9".repeat(40)}`, shop = `0x${"1".repeat(40)}`, word = (a) => `0x${a.slice(2).padStart(64, "0")}`, log = (to, tx) => ({ topics: ["0x", word(from), word(to)], data: "0x2710", transactionHash: tx });
  const other = log(`0x${"3".repeat(40)}`, "0xbb"), ours = log(shop, "0xaa");
  const fetch = async (rpc, { body }) => {
    const { method } = JSON.parse(body);
    return Response.json({ result: method === "eth_getBlockByNumber" ? { number: "0x64", timestamp: "0x218711a00" } : method === "eth_call" ? `0x${"1".padStart(64, "0")}` : rpc === "https://behind" ? [other] : [other, ours] });
  };
  const chain = createBaseChain({ rpcs: ["https://behind", "https://up"], fetch, sleep: async () => {}, pauses: [] });
  const signed = [{ nonce: "0x1", validBefore: 1, units: 10000, payTo: shop, tx: "0xaa", mayLand: true }];
  const end = await checkSettled([{ name: "the shop", signed }], { wallet: { address: from }, chain, fromBlock: 1, onlyTo: shop });
  assert.deepEqual([end.at(-1).ok, end.at(-1).transactions], [true, ["0xaa"]], JSON.stringify(end));
  // And when no node says whether the payment was used: a list without the transaction it names is not believed.
  const dark = createBaseChain({ rpcs: ["https://behind"], fetch: async (rpc, init) => (JSON.parse(init.body).method === "eth_call" ? Response.json({ error: { message: "busy" } }) : fetch(rpc, init)), sleep: async () => {}, pauses: [] });
  const unknown = await checkSettled([{ name: "the shop", signed: [{ ...signed[0], used: undefined }] }], { wallet: { address: from }, chain: dark, fromBlock: 1, onlyTo: shop });
  assert.ok(unknown.length && unknown.every((x) => x.ok !== false), JSON.stringify(unknown));
});
