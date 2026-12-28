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
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { look, viewOf, payOnce, buyOnce, guardedFetch, FILE } = require("../lib/pay-once");
const { main } = require("../scripts/pay-once");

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
async function whole(options, url, prepare = () => {}) {
  const s = await shop(options);
  prepare(s);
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

// Charges once and gives the same answer again, but says "busy" in its own way to a request that comes while the first one runs.
const busy = (say) => {
  let running = false;
  return (req, res, next) => {
    if (!headerOf(req)) return next();
    if (running) return say(res);
    running = true; res.on("finish", () => { running = false; });
    setTimeout(next, 30);
  };
};
test("come back in a moment, in the words that shops have for it", async () => {
  for (const [what, say] of [
    ["409 with a code of its own", (res) => res.status(409).json({ code: "duplicate_in_flight" })],
    ["409 and a date", (res) => res.status(409).set("retry-after", new Date(Date.now() + 1000).toUTCString()).json({ code: "duplicate_in_flight" })],
    ["425", (res) => res.status(425).set("retry-after", "1").end()],
    ["202", (res) => res.status(202).set("retry-after", "1").json({ status: "pending" })],
  ]) {
    const r = await whole({ wrap: busy(say) });
    assert.deepEqual([r.result, r.wrong, r.charged_times], ["pass", [], 1], `${what}: ${JSON.stringify(r.steps)}`);
  }
  // Busy for both at first: asked again until the answer is there.
  let n = 0;
  const slow = await whole({ wrap: (req, res, next) => (headerOf(req) && ++n <= 3 ? res.status(409).json({ code: "processing" }) : next()) });
  assert.deepEqual([slow.result, slow.charged_times], ["pass", 1], JSON.stringify(slow.steps));
});

test("a shop whose work takes minutes is waited for, and one that never says anything else isn't judged", async () => {
  for (const status of [202, 409]) {
    const signatures = new Set(), pending = (res) => res.status(status).set("retry-after", "1").json({ status: "pending" });
    // Two at once, and then the twentieth has the answer.
    let n = 0;
    const slow = await whole({ wrap: (req, res, next) => (headerOf(req) && ++n < 20 ? pending(res) : next()) });
    assert.deepEqual([slow.result, slow.charged_times], ["pass", 1], `${status}: ${JSON.stringify(slow.steps)}`);
    // Charged in the end, and the answer still hasn't come.
    let s, asked = 0;
    const never = await whole({ wrap: (req, res, next) => {
      const p = headerOf(req);
      if (!p) return next();
      signatures.add(p.payload.authorization.nonce);
      if (++asked === 10) s.book.settle(p);
      return pending(res);
    } }, undefined, (made) => { s = made; });
    assert.deepEqual([never.result, never.wrong, signatures.size], ["incomplete", [], 1], `${status}: nothing more is signed: ${JSON.stringify(never.steps)}`);
    assert.ok(asked > 20 && asked < 80, `${status}: asked ${asked} times`);
  }
  const silent = await whole({ wrap: (req, res, next) => (headerOf(req) ? res.status(409).json({ code: "busy" }) : next()) });
  assert.deepEqual([silent.result, silent.wrong], ["incomplete", []], `409 that doesn't say when: ${JSON.stringify(silent.steps)}`);
});

test("202 with its transaction is the answer, not a request to come back", async () => {
  const as202 = (_req, res, next) => { const { json } = res; res.json = function (b) { if (this.statusCode === 200) this.status(202); return json.call(this, b); }; next(); };
  const right = await whole({ wrap: as202 });
  assert.deepEqual([right.result, right.charged_times], ["pass", 1], JSON.stringify(right.steps));
  // It has the money and is still at work: with or without a time to come back, and also when only one of the two hears that.
  const TX = `0x${"7".repeat(64)}`, named = (res, status, body, wait) => { if (wait) res.set("retry-after", "1"); return res.status(status).set("payment-response", Buffer.from(JSON.stringify({ success: true, transaction: res.locals.tx ?? TX })).toString("base64")).json(body); };
  const works = ({ wait, ready, split = 0, body = () => ({ status: "processing" }) }) => {
    let nonce = null, tx, n = 0;
    return (made) => async (req, res, next) => {
      const p = headerOf(req);
      if (!p) return next();
      const its = p.payload.authorization.nonce;
      if (req.url.includes("delft") || (nonce && its !== nonce)) return res.status(409).json({ code: "id_used" });
      nonce = its; tx ??= made().book.settle(p).transaction; res.locals.tx = tx; n++;
      return n >= ready || n === split ? named(res, 200, { report: "utrecht" }) : named(res, 202, body(n), wait);
    };
  };
  const at = async (how) => { let s; const mw = works(how)(() => s); return whole({ keeps: false, wrap: (...x) => mw(...x) }, undefined, (made) => { s = made; }); };
  for (const how of [{ wait: true, ready: 5 }, { wait: false, ready: 3 }, { wait: false, ready: 4 }, { wait: true, ready: 3, split: 1 }, { wait: false, ready: 3, split: 1 }, { wait: false, ready: 3, split: 2 }]) {
    const r = await at(how);
    assert.deepEqual([r.result, r.wrong, r.charged_times], ["pass", [], 1], `${JSON.stringify(how)}: ${JSON.stringify(r.steps)}`);
  }
  // It says something else each time and is never ready: not known.
  const moving = await at({ wait: false, ready: 1e9, body: (n) => ({ done: n }) });
  assert.deepEqual([moving.result, moving.wrong], ["incomplete", []], JSON.stringify(moving.steps));
  // It keeps on saying when to come back: nothing more is signed. The same 202 without that is an answer, such as the number of a job.
  const never = await at({ wait: true, ready: 1e9 }), job = await at({ wait: false, ready: 1e9 });
  assert.deepEqual([never.result, never.wrong, never.steps[0].step, never.steps[0].ok, job.result], ["incomplete", [], "bought", null, "pass"], JSON.stringify(never.steps));
  // Two different answers to the two requests at once.
  const tx = (res, n) => res.status(202).set("payment-response", Buffer.from(JSON.stringify({ success: true, transaction: `0x${n.repeat(64)}` })).toString("base64")).json({ n });
  let n = 0;
  const wrong = await whole({ wrap: (req, res, next) => (headerOf(req) && ++n <= 2 ? tx(res, String(n)) : next()) });
  assert.ok(wrong.result === "fail" && wrong.wrong.includes("pair"), JSON.stringify(wrong.steps));
  let m = 0; // the same, with a time to come back
  const twice = await whole({ wrap: (req, res, next) => (headerOf(req) && ++m <= 2 ? tx(res.set("retry-after", "1"), String(m)) : next()) });
  assert.ok(twice.result === "fail" && twice.wrong.includes("pair"), JSON.stringify(twice.steps));
});

test("a 402 for a second signature or for another request with that id is wrong: it asks to pay again", async () => {
  let first = null;
  const again = await whole({ wrap: (req, res, next) => { const nonce = headerOf(req)?.payload.authorization.nonce; first ??= nonce; return nonce && nonce !== first ? res.status(402).json({ error: "pay" }) : next(); } });
  assert.deepEqual([again.result, again.wrong, again.charged_times], ["fail", ["resigned"], 1], JSON.stringify(again.steps));
  const other = await whole({ wrap: (req, res, next) => (headerOf(req) && req.url.includes("delft") ? res.status(402).json({ error: "pay" }) : next()) });
  assert.deepEqual([other.result, other.wrong], ["fail", ["mismatch"]], JSON.stringify(other.steps));
});

test("an answer that is too large to read is not judged", async () => {
  const r = await whole({}, undefined, (s) => { const plain = s.options.fetch; s.options.fetch = async (url, init) => { const res = await plain(url, init); return res.status === 200 ? { ...res, text: async () => { throw Object.assign(new Error("over"), { tooBig: true }); } } : res; }; });
  assert.deepEqual([r.result, r.wrong, r.charged_times], ["incomplete", [], 1], JSON.stringify(r.steps));
  const res = await guardedFetch({ dispatcher: undefined, maxBytes: 5 })("data:text/plain,123456", {}).catch((err) => err);
  assert.equal((await res.text().catch((err) => err)).tooBig, true);
  assert.equal(await (await guardedFetch({ dispatcher: undefined, maxBytes: 6 })("data:text/plain,123456", {})).text(), "123456");
});

test("what leaves the wallet for somebody else meanwhile, or for an older order at this shop, is not this shop's", async () => {
  for (const to of ["0x2222222222222222222222222222222222222222", PAY_TO]) {
    const r = await whole({}, undefined, (s) => { const { sent } = s.book.chain; s.book.chain.sent = async (from, first) => [...(await sent(from, first)), { to, units: 10_000, tx: `0x${"f".repeat(64)}` }]; });
    assert.deepEqual([r.result, r.charged_times, r.transactions], ["pass", 1, [r.book.sent[0].tx]], JSON.stringify(r.steps));
  }
  const liar = await whole({}, undefined, (s) => { s.book.chain.sent = async () => [{ to: PAY_TO, units: 10_000, tx: `0x${"f".repeat(64)}` }]; });
  assert.deepEqual([liar.result, liar.wrong], ["fail", ["left"]], JSON.stringify(liar.steps));
});

test("Base can't be read: tried again, and when it stays away nothing is signed", async () => {
  const s = await shop();
  try {
    const seen = await s.look(), { latest } = s.book.chain, signed = [];
    s.book.chain.latest = async () => { throw new Error("away"); };
    await assert.rejects(payOnce(seen, { ...s.options, sleep: async () => {}, onSigned: (p) => signed.push(p) }), (err) => err.nothingSigned === true);
    assert.deepEqual([signed, s.book.sent], [[], []]);
    let n = 0; s.book.chain.latest = async () => { if (!n++) throw new Error("away"); return latest(); };
    const r = await payOnce(seen, { ...s.options, sleep: async (ms) => { await s.book.wait(ms); await new Promise((ok) => setTimeout(ok, 5)); } });
    assert.equal(r.result, "pass", JSON.stringify(r.steps));
  } finally { s.close(); }
});

test("a whole run: written down, bought once, the result kept, and no payment id or signature printed or published", async () => {
  const s = await shop(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "pay-once-run-")), lines = [], id = "aaaaaaaaaa";
  try {
    const run = (step) => main({
      argv: ["node", "x", step, "--data", dir], env: { SPOT_BUY_KEY: "x" }, log: (l) => lines.push(l), safeFetch: s.safeFetch, sanctions: { ready: async () => true, check: () => ({ listed: false }) }, goOf: async () => ({ verdict: "go" }),
      queueOf: async () => ({ jobs: [{ id, url: `${HOST}/report/utrecht`, method: "GET", price_usd: 0.01, queued_at: new Date().toISOString() }] }),
      walletOf: ({ key }) => (key === "x" ? { ...s.options.wallet, balance: async () => 1e6 } : s.options.stranger), chain: s.book.chain, fetch: s.options.fetch, sleep: async (ms) => { await s.book.wait(ms); await new Promise((ok) => setTimeout(ok, 5)); },
    });
    await run("--claim"); await run("--buy");
    const index = fs.readFileSync(path.join(dir, "index.json"), "utf8"), result = JSON.parse(index).results[id];
    assert.deepEqual([result.result, result.charged_times, result.price_usd, result.pay_to, result.payer, s.book.sent.length], ["pass", 1, 0.01, PAY_TO, s.options.wallet.address, 1], index);
    assert.doesNotMatch(index + lines.join("\n"), /0x[0-9a-f]{130}|live_[0-9a-f]{24}/i);
    await run("--claim"); await run("--buy");
    assert.equal(s.book.sent.length, 1, "never a second time");
  } finally { s.close(); }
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

test("a shop's price list is no route that forgot to ask for a payment (#880)", async () => {
  const s = await shop({ file: null });
  try {
    const at = async (path, status, headers = {}) => viewOf(await look({ url: HOST + path }, { safeFetch: async (url, how) => (url.endsWith(FILE) ? s.safeFetch(url, how) : { status, headers: new Headers(headers), redirects: [], text: '{"version":2,"resources":[]}' }) }));
    for (const path of ["/.well-known/x402", "/.well-known/x402.json", "/openapi.json", "/v1/openapi.json?v=2"]) {
      const v = await at(path, 200);
      assert.deepEqual([v.ready, v.problems.map((p) => p.code)], [false, ["no_file", "discovery_url"]], path);
      assert.match(v.problems[1].message, /one of its paid routes/);
      assert.doesNotMatch(v.file.example.checks[0].request.url, /^https:/, path); // not an example that can't work
    }
    for (const [path, status] of [["/free", 200], ["/docs/.well-known/x402", 200], ["/openapi.json.html", 200], ["/.well-known/x402", 404], ["/.well-known/x402", 500]]) {
      const v = await at(path, status);
      assert.deepEqual(v.problems.map((p) => p.code), ["no_file", "no_402"], `${path} ${status}`);
      assert.match(v.problems[1].message, new RegExp(`answers ${status} `));
    }
    assert.equal((await at("/free", 200)).file.example.checks[0].request.url, `${HOST}/free`);
    const asks = await at("/.well-known/x402", 402); // one that asks for a payment is read as any other
    assert.deepEqual([asks.problems.map((p) => p.code), asks.file.example.checks[0].request.url], [["no_file", "no_v2"], `${HOST}/.well-known/x402`]);
  } finally { s.close(); }
});

test("a file or a 402 that redirects, another token and another way to sign are not taken", async () => {
  const s = await shop();
  try {
    const seen = async (change) => (await look({ url: `${HOST}/report/utrecht` }, { safeFetch: async (url, how) => change(await s.safeFetch(url, how), url) })).problems.map((p) => p.code);
    assert.deepEqual(await seen((r) => r), []);
    assert.deepEqual(await seen((r, url) => (url.endsWith(FILE) ? { ...r, redirects: ["https://other.example"] } : r)), ["no_file"]);
    assert.deepEqual(await seen((r, url) => (url.endsWith(FILE) ? r : { ...r, redirects: ["https://other.example"] })), ["redirects", "redirects"]);
    const terms = (more) => (r, url) => {
      if (url.endsWith(FILE)) return r;
      const required = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64")), headers = new Headers(r.headers);
      Object.assign(required.accepts[0], more); headers.set("payment-required", Buffer.from(JSON.stringify(required)).toString("base64"));
      return { ...r, headers };
    };
    for (const more of [{ asset: PAY_TO }, { network: "eip155:137" }, { scheme: "upto" }, { extra: { name: "USD Coin", version: "2", assetTransferMethod: "permit2" } }]) assert.deepEqual(await seen(terms(more)), ["no_usdc_on_base", "no_usdc_on_base"], JSON.stringify(more));
  } finally { s.close(); }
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
