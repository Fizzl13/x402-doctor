// lib/live-check.js against shops on this machine: one that does it right, and shops that each get one thing wrong. A check that
// says "good" of a shop that charges twice would be worse than none.
const test = require("node:test");
const assert = require("node:assert/strict");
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
    chain: { latest: async () => ({ number, time: Math.floor(time) }), used: async (_from, nonce) => used.has(nonce), sent: async () => sent.map(({ to, units, tx }) => ({ to, units, tx })) },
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
  return { retry, close: () => { http.closeAllConnections(); http.close(); }, served: () => served, seller: { name: "shop", url: `${base}/signal/BTC-USDT`, other: `${base}/signal/ETH-USDT`, payTo: PAY_TO, units: 10000 } };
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
    assert.match(result.steps.at(-1).saw, /^hung up, then an answer/);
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
  const restless = await shop(ledger(), { wrap: (_req, res, next) => { const send = res.send; res.send = function (b) { return send.call(res, res.statusCode === 200 && typeof b === "string" ? `${b} ${++n}` : b); }; next(); } });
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
  for (const [what, options, why] of [["address", { payTo: OTHER }, /another address/], ["price", { price: "$0.011" }, /more than 10000/], ["ids", { declares: false, keeps: false }, /payment id/]]) {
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
    const { result, wrong } = await whole(book, null, { name: "Fizzl Pay", method: "POST", url: at("BTC"), other: at("ETH"), payTo: OTHER, units: 12000, hangUp: true });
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
  const chain = createBaseChain({ rpcs: ["https://down", "https://up"], fetch }), one = { name: "shop", signed: [{ nonce, validBefore: end, units: 10000, payTo: PAY_TO, tx: "0x1", mayLand: true }] };
  const steps = await checkSettled([one], { wallet: w, chain, fromBlock: 40, sleep: async (ms) => { time += ms / 1000; } });
  assert.deepEqual(steps.map((s) => [s.step, s.ok, s.saw]), [["left", true, "1 transfer, $0.01; 1 purchase"]]);
  assert.ok(time > end + 60 && time <= end + 70, "more than 60 seconds after the last payment ran out");
  const call = asked.find(([m]) => m === "eth_call")[1], logs = asked.find(([m]) => m === "eth_getLogs")[1][0];
  assert.deepEqual([call[1], call[0].data.length, call[0].data.slice(-64), logs.fromBlock, logs.toBlock], ["0x64", 10 + 128, "ab".repeat(32), "0x28", "0x64"]);
  const stuck = await checkSettled([one], { wallet: w, chain: { latest: async () => ({ number: 1, time: 0 }) }, fromBlock: 0, sleep: async () => {}, tries: 3 });
  assert.equal(stuck[0].ok, false);
  const dark = await checkSettled([one], { wallet: w, chain: createBaseChain({ rpcs: ["https://down"], fetch }), fromBlock: 0, sleep: async () => {} });
  assert.deepEqual(dark, [{ step: "settled", ok: false, saw: "no node of Base answers eth_getBlockByNumber: busy" }], "said, not thrown");
});

test("the services it pays: our own addresses, two different requests each, and what it can cost at most", () => {
  for (const s of SELLERS) {
    assert.match(new URL(s.url).hostname, /\.fizzl\.eu$/);
    assert.notEqual(s.url, s.other);
    assert.deepEqual([new URL(s.other).origin, new URL(s.other).pathname.split("/")[1]], [new URL(s.url).origin, new URL(s.url).pathname.split("/")[1]]);
    assert.ok([PAY_TO, OTHER].includes(s.payTo) && s.units <= 12000, s.name);
  }
  assert.equal(worstCase(SELLERS), 0.067);
});
