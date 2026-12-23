// payment-retry.js: x402's payment-identifier, end to end through @x402/express with a signed Base payment.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { paymentMiddleware, x402ResourceServer } = require("@x402/express");
const { ExactEvmScheme } = require("@x402/evm/exact/server");
const { ExactEvmScheme: ExactEvmClient } = require("@x402/evm/exact/client");
const { x402Client } = require("@x402/core/client");
const { FacilitatorResponseError } = require("@x402/core/server");
const { appendPaymentIdentifierToExtensions } = require("@x402/extensions/payment-identifier");
const { privateKeyToAccount, generatePrivateKey } = require("viem/accounts");
const { createPaymentRetry, createUsedIds, paymentIdentifierExtension } = require("../lib/payment-retry");

const BASE = "eip155:8453";
const PAY_TO = "0x6B0F4651eD42893ab58139938175E4a69f175F25";

async function boot({ settleOk = () => true } = {}) {
  let settled = 0, served = 0;
  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} }),
    verify: async (payload) => ({ isValid: true, payer: payload.payload.authorization.from }),
    settle: async (payload) => (settleOk() ? (settled++, { success: true, transaction: `0x${String(settled).padStart(64, "0")}`, network: BASE, payer: payload.payload.authorization.from }) : { success: false, errorReason: "insufficient_funds", transaction: "", network: BASE }),
  };
  const server = new x402ResourceServer(facilitator).register(BASE, new ExactEvmScheme());
  const retry = createPaymentRetry();
  const app = express();
  app.use(retry.middleware);
  app.use(paymentMiddleware({ "GET /signal/:pair": { accepts: [{ scheme: "exact", price: "$0.01", network: BASE, payTo: PAY_TO }], description: "test", mimeType: "application/json", extensions: { ...paymentIdentifierExtension } } }, server));
  app.get("/signal/:pair", (req, res) => { served++; res.json({ pair: req.params.pair, n: served }); });
  const http = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  return { base: `http://127.0.0.1:${http.address().port}`, close: () => http.close(), counts: () => ({ settled, served }), retry };
}

// A signed payment for the 402 at url, with the given payment id (or none).
async function pay(url, account, id) {
  const challenge = JSON.parse(Buffer.from((await fetch(url)).headers.get("payment-required"), "base64").toString());
  const client = new x402Client().register(BASE, new ExactEvmClient(account));
  const payload = await client.createPaymentPayload(challenge);
  if (id) appendPaymentIdentifierToExtensions(payload.extensions, id);
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}
const get = (url, header) => fetch(url, { headers: { "payment-signature": header } });

test("the 402 declares payment-identifier (optional)", async () => {
  const s = await boot();
  try {
    const challenge = JSON.parse(Buffer.from((await fetch(`${s.base}/signal/BTC-USDT`)).headers.get("payment-required"), "base64").toString());
    assert.deepEqual(challenge.extensions["payment-identifier"].info, { required: false });
  } finally { s.close(); }
});

test("a retry with the same id gets the stored answer and is not settled again; a new id is a new purchase", async () => {
  const s = await boot();
  try {
    const url = `${s.base}/signal/BTC-USDT`;
    const buyer = privateKeyToAccount(generatePrivateKey());
    const first = await get(url, await pay(url, buyer, "pay_0123456789abcdef"));
    assert.equal(first.status, 200);
    const receipt = first.headers.get("payment-response");
    assert.ok(receipt);
    assert.deepEqual(await first.json(), { pair: "BTC-USDT", n: 1 });
    // The answer got lost; the buyer signs again (a new authorization) with the same id.
    const again = await get(url, await pay(url, buyer, "pay_0123456789abcdef"));
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { pair: "BTC-USDT", n: 1 }, "the stored answer");
    assert.equal(again.headers.get("payment-response"), receipt, "with the first settlement's receipt");
    assert.deepEqual(s.counts(), { settled: 1, served: 1 }, "not settled, not served again");
    const other = await get(url, await pay(url, buyer, "pay_fedcba9876543210"));
    assert.deepEqual(await other.json(), { pair: "BTC-USDT", n: 2 });
    const noId = await get(url, await pay(url, buyer));
    assert.deepEqual(await noId.json(), { pair: "BTC-USDT", n: 3 }, "no id: an ordinary purchase");
    assert.deepEqual(s.counts(), { settled: 3, served: 3 });
  } finally { s.close(); }
});

test("the same id from another payer, or for another input, is not answered from the store", async () => {
  const s = await boot();
  try {
    const url = `${s.base}/signal/BTC-USDT`;
    const id = "pay_0123456789abcdef";
    await (await get(url, await pay(url, privateKeyToAccount(generatePrivateKey()), id))).json();
    const stranger = await get(url, await pay(url, privateKeyToAccount(generatePrivateKey()), id));
    assert.deepEqual(await stranger.json(), { pair: "BTC-USDT", n: 2 });
    const eth = `${s.base}/signal/ETH-USDT`;
    const otherPair = await get(eth, await pay(eth, privateKeyToAccount(generatePrivateKey()), id));
    assert.deepEqual(await otherPair.json(), { pair: "ETH-USDT", n: 3 });
    assert.equal(s.counts().settled, 3);
  } finally { s.close(); }
});

test("an answer whose settlement failed is not kept: the retry is a new attempt", async () => {
  let ok = false;
  const s = await boot({ settleOk: () => ok });
  try {
    const url = `${s.base}/signal/BTC-USDT`;
    const buyer = privateKeyToAccount(generatePrivateKey());
    const failed = await get(url, await pay(url, buyer, "pay_0123456789abcdef"));
    assert.equal(failed.status, 402);
    assert.equal(s.retry.size(), 0);
    ok = true;
    const retried = await get(url, await pay(url, buyer, "pay_0123456789abcdef"));
    assert.equal(retried.status, 200);
    assert.equal(s.counts().settled, 1);
  } finally { s.close(); }
});

test("a retry with another X-Sealed-Delivery key (or none) is not handed the stored answer sealed to the first key", async () => {
  const s = await boot();
  try {
    const url = `${s.base}/signal/BTC-USDT`;
    const buyer = privateKeyToAccount(generatePrivateKey());
    const header = await pay(url, buyer, "pay_sealedkey000001");
    const first = await fetch(url, { headers: { "payment-signature": header, "x-sealed-delivery": "key-one" } });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { pair: "BTC-USDT", n: 1 });
    const again = await fetch(url, { headers: { "payment-signature": header, "x-sealed-delivery": "key-one" } });
    assert.deepEqual(await again.json(), { pair: "BTC-USDT", n: 1 }, "same key: the stored answer");
    // Another key, or no key: not the stored answer, and not a second purchase either.
    for (const headers of [{ "x-sealed-delivery": "key-two" }, {}]) {
      const other = await fetch(url, { headers: { "payment-signature": header, ...headers } });
      assert.equal(other.status, 409);
      assert.equal((await other.json()).code, "request_mismatch");
    }
    assert.deepEqual(s.counts(), { settled: 1, served: 1 });
  } finally { s.close(); }
});

test("the same id and payer with another request: 409, nothing served or settled; the first answer stays", async () => {
  const s = await boot();
  try {
    const url = `${s.base}/signal/BTC-USDT`;
    const buyer = privateKeyToAccount(generatePrivateKey());
    const id = "pay_0123456789abcdef";
    const header = await pay(url, buyer, id);
    assert.equal((await get(url, header)).status, 200);
    for (const other of [`${s.base}/signal/ETH-USDT`, `${url}?tf=4h`]) {
      const refused = await get(other, await pay(other, buyer, id));
      assert.equal(refused.status, 409, other);
      assert.equal(refused.headers.get("cache-control"), "no-store");
      assert.equal(refused.headers.get("payment-response"), null);
      const body = await refused.json();
      assert.equal(body.code, "request_mismatch");
      assert.match(body.error, /Nothing was charged.*new payment id/);
    }
    assert.deepEqual(s.counts(), { settled: 1, served: 1 });
    assert.deepEqual(await (await get(url, header)).json(), { pair: "BTC-USDT", n: 1 });
    const eth = `${s.base}/signal/ETH-USDT`;
    assert.deepEqual(await (await get(eth, await pay(eth, buyer, "pay_fedcba9876543210"))).json(), { pair: "ETH-USDT", n: 2 }, "a new id buys it");
  } finally { s.close(); }
});

test("a settlement that failed, or whose outcome nobody knows, keeps the id for its own request", async () => {
  // The last one: a facilitator whose answer can't be read. The paywall then says 502, without PAYMENT-RESPONSE.
  for (const [status, fails] of [[402, () => false], [402, () => { throw new Error("facilitator timed out"); }], [502, () => { throw new FacilitatorResponseError("not JSON"); }]]) {
    let ok = fails;
    const s = await boot({ settleOk: () => ok() });
    try {
      const btc = `${s.base}/signal/BTC-USDT`, eth = `${s.base}/signal/ETH-USDT`;
      const buyer = privateKeyToAccount(generatePrivateKey());
      const id = "pay_0123456789abcdef";
      assert.equal((await get(btc, await pay(btc, buyer, id))).status, status);
      ok = () => true;
      assert.equal((await get(eth, await pay(eth, buyer, id))).status, 409, "the money may have moved");
      assert.equal(s.counts().settled, 0);
      assert.equal((await get(btc, await pay(btc, buyer, id))).status, 200, "the same request may try again");
      assert.equal(s.counts().settled, 1);
    } finally { s.close(); }
  }
});

// The middleware alone, with a stub behind it that "settles": bodies, two at once, the store, time and memory.
async function stub(options = {}, hold = null) {
  const seen = [];
  const retry = createPaymentRetry(options);
  const app = express();
  app.use(express.json(), retry.middleware);
  app.post("/buy", async (req, res) => { seen.push(req.body.q); if (hold) await hold; if (req.body.fail) return res.status(502).json({ error: "no" }); res.set("payment-response", "x"); res.json({ q: req.body.q }); });
  const http = await new Promise((resolve) => { const h = app.listen(0, "127.0.0.1", () => resolve(h)); });
  const payment = (from, id) => Buffer.from(JSON.stringify({ x402Version: 2, payload: { authorization: { from } }, extensions: { "payment-identifier": { info: { required: false, id } } } })).toString("base64");
  return { seen, close: () => http.close(), buy: (body, { from = "0xA", id = "pay_0123456789abcdef" } = {}) => fetch(`http://127.0.0.1:${http.address().port}/buy`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": payment(from, id) }, body: JSON.stringify(body) }) };
}

test("another body is another request; while the first still runs it is refused too, and a failed one frees the id", async () => {
  let go;
  const s = await stub({}, new Promise((r) => { go = r; }));
  try {
    const first = s.buy({ q: "a" });
    while (!s.seen.length) await new Promise((r) => setTimeout(r, 5));
    assert.equal((await s.buy({ q: "b" })).status, 409);
    go();
    assert.deepEqual(await (await first).json(), { q: "a" });
    assert.equal((await s.buy({ q: "b" })).status, 409);
    assert.deepEqual(await (await s.buy({ q: "a" })).json(), { q: "a" });
    assert.deepEqual(s.seen, ["a"]);
    const id = "pay_fedcba9876543210";
    assert.equal((await s.buy({ q: "c", fail: true }, { id })).status, 502);
    assert.equal((await s.buy({ q: "d" }, { id })).status, 200);
  } finally { s.close(); }
});

test("what an id was used for survives a restart with a store, ends with the answers' day, and a store that is down stops nothing", async () => {
  const kept = new Map();
  const store = { get: async (k) => kept.get(k) ?? null, put: async (k, v) => { kept.set(k, v); } };
  let clock = 1000;
  const options = { store, ttlMs: 5000, now: () => clock, log: { warn() {} } };
  const one = await stub(options);
  try { assert.equal((await one.buy({ q: "a" })).status, 200); } finally { one.close(); }
  assert.equal(kept.size, 2, "the answer, and what its id was used for");
  const two = await stub(options);
  try {
    assert.equal((await two.buy({ q: "b" })).status, 409);
    assert.deepEqual(await (await two.buy({ q: "a" })).json(), { q: "a" });
    assert.deepEqual(two.seen, []);
    clock = 6001;
    assert.equal((await two.buy({ q: "b" })).status, 200, "a day later the id is free");
  } finally { two.close(); }
  const down = await stub({ store: { get: async () => { throw new Error("down"); }, put: async () => { throw new Error("down"); } }, log: { warn() {} } });
  try {
    assert.equal((await down.buy({ q: "a" })).status, 200);
    assert.equal((await down.buy({ q: "b" })).status, 409, "this process still knows");
  } finally { down.close(); }
});

test("the ids kept in memory have a limit: the oldest go first", async () => {
  const used = createUsedIds({ max: 2 });
  for (const buyer of ["a", "b", "c"]) used.bind(buyer, "one");
  assert.equal(used.size(), 2);
  assert.deepEqual(["a", "b", "c"].map((buyer) => used.other(buyer, "two")), [false, true, true]);
});

test("an answer of its own in the store always goes before a refusal", async () => {
  const kept = new Map();
  let slow = 0;
  const store = { get: async (k) => { if (slow) await new Promise((r) => setTimeout(r, slow)); return kept.get(k) ?? null; }, put: async (k, v) => { kept.set(k, v); } };
  const answersOnly = { get: store.get, put: async (k, v) => { if (!k.startsWith("used-id ")) kept.set(k, v); } };
  const quiet = { warn() {} };
  // Before ids were remembered, one id could buy two things. After the restart both answers are still there.
  for (const q of ["a", "b"]) {
    const old = await stub({ store: answersOnly, log: quiet });
    try { assert.equal((await old.buy({ q })).status, 200); } finally { old.close(); }
  }
  const s = await stub({ store, log: quiet });
  try {
    for (const q of ["a", "b", "a"]) assert.deepEqual(await (await s.buy({ q })).json(), { q });
    assert.deepEqual(s.seen, [], "nothing bought again");
    assert.equal((await s.buy({ q: "c" })).status, 200, "nothing says what the id was for");
    assert.deepEqual(await (await s.buy({ q: "a" })).json(), { q: "a" }, "still its own answer");
    assert.equal((await s.buy({ q: "d" })).status, 409);
  } finally { s.close(); }
  // The other request is still asking the store when the real retry comes in.
  const id = "pay_fedcba9876543210";
  const first = await stub({ store, log: quiet });
  try { assert.equal((await first.buy({ q: "a" }, { id })).status, 200); } finally { first.close(); }
  slow = 60;
  const later = await stub({ store, log: quiet });
  try {
    const mistake = later.buy({ q: "b" }, { id });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(await (await later.buy({ q: "a" }, { id })).json(), { q: "a" });
    assert.equal((await mistake).status, 409);
    assert.deepEqual(later.seen, []);
  } finally { later.close(); }
});

test("the Express example given to sellers does what it says, behind the real paywall", async () => {
  const recipe = require("../lib/recipes").RECIPES.find((r) => r.key === "payment-identifier");
  const { snippet: code } = recipe.fix({ message: "" }, { family: "node" }).code[0];
  const example = code.slice(code.indexOf("const answers"), code.indexOf("app.use(paymentMiddleware"));
  let settle = () => true, settled = 0, slow = 0, hang = false, clock = Date.now();
  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} }),
    verify: async (p) => ({ isValid: true, payer: p.payload.authorization.from }),
    settle: async (p) => (settle() ? (settled++, { success: true, transaction: `0x${String(settled).padStart(64, "0")}`, network: BASE, payer: p.payload.authorization.from }) : { success: false, errorReason: "timeout", transaction: "", network: BASE }),
  };
  const app = express();
  app.use(express.json());
  new Function("app", "createHash", "extractPaymentIdentifier", "Date", example)(app, require("node:crypto").createHash, require("@x402/extensions/payment-identifier").extractPaymentIdentifier, { now: () => clock });
  app.use(paymentMiddleware({ "GET /signal/:pair": { accepts: [{ scheme: "exact", price: "$0.01", network: BASE, payTo: PAY_TO }], description: "test", mimeType: "application/json", extensions: { ...paymentIdentifierExtension } } }, new x402ResourceServer(facilitator).register(BASE, new ExactEvmScheme())));
  app.get("/signal/:pair", async (req, res) => { if (hang) return; await new Promise((r) => setTimeout(r, slow)); res.json({ pair: req.params.pair, settled }); });
  const http = await new Promise((resolve) => { const h = app.listen(0, "127.0.0.1", () => resolve(h)); });
  const buyer = privateKeyToAccount(generatePrivateKey());
  const url = (pair) => `http://127.0.0.1:${http.address().port}/signal/${pair}`;
  const buy = async (pair, n) => get(url(pair), await pay(url(pair), buyer, `pay_${String(n).padStart(16, "0")}`));
  try {
    assert.deepEqual(await (await buy("a", 1)).json(), { pair: "a", settled: 0 });
    assert.deepEqual(await (await buy("a", 1)).json(), { pair: "a", settled: 0 }, "the stored answer");
    assert.equal((await buy("b", 1)).status, 409);
    assert.equal(settled, 1);
    slow = 80;
    assert.deepEqual((await Promise.all([buy("a", 2), buy("b", 2)])).map((r) => r.status).sort(), [200, 409], "two at once");
    assert.equal(settled, 2);
    slow = 0;
    for (const [n, fails] of [[3, () => false], [4, () => { throw new Error("no answer"); }], [5, () => { throw new FacilitatorResponseError("not JSON"); }]]) {
      settle = fails;
      assert.ok((await buy("a", n)).status >= 400);
      settle = () => true;
      assert.equal((await buy("b", n)).status, 409, "the money may have moved");
      assert.equal((await buy("a", n)).status, 200, "the same request may try again");
    }
    assert.equal(settled, 5);
    hang = true;
    const header = await pay(url("a"), buyer, "pay_0000000000000006");
    await assert.rejects(fetch(url("a"), { headers: { "payment-signature": header }, signal: AbortSignal.timeout(100) }));
    hang = false;
    const still = await buy("a", 6);
    assert.equal(still.status, 409);
    assert.ok(still.headers.get("retry-after"));
    clock += 16 * 60_000;
    assert.equal((await buy("a", 6)).status, 200, "a request that never ended lets go");
  } finally { http.closeAllConnections(); http.close(); }
});
