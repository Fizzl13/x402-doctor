// Ordering a payment check (lib/pay-once-orders.js), through the real paid routes with a facilitator that settles on paper, and the
// runner that buys (scripts/pay-once.js): nothing is bought twice, also not when a run stops halfway.
process.env.BASE_RPC_URL = "http://127.0.0.1:1";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), http = require("node:http"), { execFileSync } = require("node:child_process");
const express = require("express");
const { generatePrivateKey, privateKeyToAccount } = require("viem/accounts");
const { x402Client, wrapFetchWithPayment } = require("@x402/fetch");
const { ExactEvmScheme } = require("@x402/evm/exact/client");
const { createPaidApi } = require("../lib/paid-api");
const { memoryStore } = require("../lib/delivery-checks");
const { DAILY_MAX, priceOf, createPayOnceOrders } = require("../lib/pay-once-orders");
const { main, pick } = require("../scripts/pay-once");

const BASE = "eip155:8453", SHOP_PAY_TO = "0x1111111111111111111111111111111111111111", OURS = "0x6B0F4651eD42893ab58139938175E4a69f175F25", HOST = "https://shop.example";
const URL_ = `${HOST}/report/utrecht`;
const listen = (handler) => new Promise((ok) => { const s = http.createServer(handler).listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${s.address().port}`, close: () => { s.closeAllConnections(); s.close(); } })); });

// The shop as safeFetch sees it: its file and its 402.
function shopFetch({ amount = "10000", file = true, declares = true } = {}) {
  const state = { amount, file, asked: [] };
  const required = () => ({ x402Version: 2, resource: { url: URL_ }, accepts: [{ scheme: "exact", network: BASE, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: state.amount, payTo: SHOP_PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }], extensions: declares ? { "payment-identifier": { info: { required: false } } } : {} });
  const answer = (status, text, headers = {}) => ({ status, text, headers: new Headers(headers), redirects: [], url: "" });
  const safeFetch = async (url) => {
    state.asked.push(url);
    if (url === `${HOST}/.well-known/x402-pay-once.json`) return state.file ? answer(200, JSON.stringify({ allow: "x402-doctor.fizzl.eu", payTo: SHOP_PAY_TO, checks: [{ request: { url: URL_ }, other: { url: `${HOST}/report/delft` } }] })) : answer(404, "");
    return answer(402, "{}", { "payment-required": Buffer.from(JSON.stringify(required())).toString("base64") });
  };
  return { state, safeFetch };
}
async function service({ shop = shopFetch(), store = memoryStore(), results = null, verdict = "go", open = true, listed = [] } = {}) {
  const seen = { settled: 0, amounts: [], started: 0, fails: false };
  const facilitator = await listen(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    const say = (v) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(v)); };
    if (req.url.endsWith("/supported")) return say({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} });
    const { paymentPayload: p, paymentRequirements: r } = JSON.parse(raw), payer = p.payload.authorization.from;
    if (req.url.endsWith("/verify")) return say({ isValid: true, payer });
    if (seen.fails) return say({ success: false, errorReason: "insufficient_funds", transaction: "", network: BASE, payer });
    seen.settled++; seen.amounts.push(r.amount);
    return say({ success: true, transaction: `0x${"ab".repeat(32)}`, network: BASE, payer });
  });
  const router = createPaidApi({
    safeFetch: shop.safeFetch, env: { ...(open && { PAY_ONCE_ORDERS: "on" }), AGENT_PAYOUT_WALLET: OURS, DOCTOR_FACILITATOR_URL: facilitator.url, FACILITATOR_URL: facilitator.url, DOCTOR_WARM_BAZAAR_INDEX: "0" }, creditStore: null, answerStore: undefined,
    bazaarIndex: { lookup: async () => null }, trustIndex: { lookup: async () => null, refresh: async () => {}, summary: () => null }, sanctions: { enabled: true, check: (a) => ({ listed: listed.includes(a) }), ready: async () => true, status: () => ({}) },
    payOnceStore: store, payOnceResults: results, payOnceDispatcher: { enabled: true, dispatch: () => { seen.started++; } }, deliveryStore: null,
  });
  const app = express().use(router), web = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
  const client = new x402Client(); client.register(BASE, new ExactEvmScheme(privateKeyToAccount(generatePrivateKey()))); client.setSpendControls?.({ maxAmountPerPayment: "$2" });
  const url = `http://127.0.0.1:${web.address().port}/api/v1/pay-once`;
  return { seen, store, shop, url, order: `${url}?url=${encodeURIComponent(URL_)}`, pay: wrapFetchWithPayment(fetch, client), close: () => { web.closeAllConnections(); web.close(); facilitator.close(); } };
}
const asked = (res) => JSON.parse(Buffer.from(res.headers.get("payment-required"), "base64"));

test("the price: a dollar and what the shop asks, to the last digit", () => {
  assert.deepEqual([priceOf(0), priceOf(0.01), priceOf(0.001), priceOf(0.000001), priceOf(0.1), priceOf(null)], ["$1.00", "$1.01", "$1.001", "$1.000001", "$1.10", "$1.00"]);
});

test("an order: looked at, priced for this shop, paid once, and only then in the queue", async () => {
  const s = await service();
  try {
    const bare = await fetch(s.url);
    assert.deepEqual([bare.status, asked(bare).accepts.map((a) => a.amount)], [402, ["1000000"]]);
    // The example that the 402 itself gives: whoever checks a list asks for that.
    const example = asked(bare).extensions.bazaar.info.input.queryParams.url, tried = await fetch(`${s.url}?url=${encodeURIComponent(example)}`);
    assert.deepEqual([example, tried.status, asked(tried).accepts.map((a) => a.amount)], ["https://api.example.com/paid", 402, ["1000000"]]);
    const first = await fetch(s.order);
    assert.deepEqual([first.status, asked(first).accepts.map((a) => a.amount)], [402, ["1010000"]]);
    assert.deepEqual(await s.store.list(), [], "a probe orders nothing");

    const res = await s.pay(s.order), job = await res.json();
    assert.equal(res.status, 200, JSON.stringify(job));
    assert.deepEqual([job.status, job.url, s.seen.amounts], ["awaiting_payment", URL_, ["1010000"]]);
    for (let i = 0; i < 50 && !s.seen.started; i++) await new Promise((ok) => setTimeout(ok, 20));
    assert.equal(s.seen.started, 1, "the workflow is started once it is paid");
    assert.deepEqual((await (await fetch(`${s.url}/queue`)).json()).jobs.map((j) => [j.id, j.url, j.method, j.price_usd]), [[job.id, URL_, "GET", 0.01]]);
    assert.equal((await (await fetch(`${s.url}/${job.id}`)).json()).status, "queued");
    assert.equal((await fetch(`${s.url}/aaaaaaaaaa`)).status, 404);
  } finally { s.close(); }
});

test("an order for a shop whose address is on the OFAC list is refused when somebody pays for it, and nothing is taken", async () => {
  const s = await service({ listed: [SHOP_PAY_TO] });
  try {
    const res = await s.pay(s.order), body = await res.json();
    assert.deepEqual([res.status, body.error, s.seen.settled], [400, "the address to pay is on the OFAC list; nothing was charged", 0]);
    assert.equal((await s.store.list()).length, 0);
  } finally { s.close(); }
});

test("until orders are open only the free look works, and nobody is asked to pay", async () => {
  const s = await service({ open: false });
  try {
    assert.deepEqual([(await fetch(s.url)).status, (await s.pay(s.order)).status, s.seen.settled], [404, 404, 0]);
    const free = await (await fetch(`${s.url}/look?url=${encodeURIComponent(URL_)}`)).json();
    assert.deepEqual([free.ready, free.full_check], [true, null]);
  } finally { s.close(); }
});

test("a payment that doesn't settle leaves nothing to buy", async () => {
  const s = await service();
  try {
    s.seen.fails = true;
    assert.equal((await s.pay(s.order)).status, 402);
    await new Promise((ok) => setTimeout(ok, 50));
    assert.deepEqual([(await (await fetch(`${s.url}/queue`)).json()).jobs, s.seen.started], [[], 0]);
    // Nor does it hold a place of the day: with one left, two such payments leave it for the next buyer.
    for (let i = 1; i < DAILY_MAX; i++) await s.store.add({ id: `job${String(i).padStart(7, "0")}`, url: URL_, queued_at: new Date().toISOString(), settled: true });
    for (let i = 0; i < 2; i++) { assert.equal((await s.pay(`${s.order}&n=${i}`)).status, 402); await new Promise((ok) => setTimeout(ok, 50)); }
    s.seen.fails = false;
    assert.equal((await s.pay(s.order)).status, 200);
    await new Promise((ok) => setTimeout(ok, 50));
    assert.deepEqual([await s.store.countToday(), (await s.pay(`${s.order}&n=3`)).status], [DAILY_MAX, 503], "a paid order keeps its place");
  } finally { s.close(); }
});

test("a shop that isn't ready is refused before anything is paid, with what is missing", async () => {
  for (const [options, code] of [[{ file: false }, "no_file"], [{ amount: "100001" }, "too_dear"], [{ declares: false }, "no_payment_id"]]) {
    const s = await service({ shop: shopFetch(options) });
    try {
      const res = await s.pay(s.order), body = await res.json();
      assert.deepEqual([res.status, body.problems[0].code, s.seen.settled], [400, code, 0]);
      const free = await (await fetch(`${s.url}/look?url=${encodeURIComponent(URL_)}`)).json();
      assert.deepEqual([free.ready, free.problems[0].code, free.full_check], [false, code, undefined]);
    } finally { s.close(); }
  }
  const s = await service();
  try {
    const free = await (await fetch(`${s.url}/look?url=${encodeURIComponent(URL_)}`)).json();
    assert.deepEqual([free.ready, free.full_check.price], [true, "$1.01"]);
    assert.equal((await fetch(`${s.url}?url=http://a.example`)).status, 400);
    s.shop.state.amount = "20000"; // another price than the one just asked: a new 402, nothing taken
    assert.equal(asked(await fetch(s.order)).accepts[0].amount, "1020000");
  } finally { s.close(); }
});

test("a full day, a store that is away, a no_go and too many looks: nothing is charged", async () => {
  const say = async (over, times = 1, headers = {}) => {
    const orders = createPayOnceOrders({ express, store: memoryStore(), results: null, safeFetch: shopFetch().safeFetch, runPreflight: async () => ({ verdict: "go" }), looksPerHour: 3, ...over });
    let out;
    for (let i = 0; i < times; i++) out = await new Promise((ok) => {
      const res = { locals: {}, set() { return this; }, status(c) { this.code = c; return this; }, json(b) { ok([this.code, b.error]); } };
      orders.validate({ query: { url: URL_ }, ip: "1.2.3.4", get: (n) => headers[n] }, res, () => ok(["next", res.locals.payOnceUsd]));
    });
    return out;
  };
  assert.deepEqual(await say({}), ["next", "$1.01"]);
  assert.equal((await say({ store: { ready: true, countToday: async () => 10 } }))[0], 503);
  assert.equal((await say({ store: { ready: false } }))[0], 503);
  assert.equal((await say({ store: null }))[0], 503);
  assert.equal((await say({}, 4))[0], 429);
  const noGo = { runPreflight: async () => ({ verdict: "no_go", summary: "sanctioned", reasons: [{ level: "no_go", code: "sanctioned" }] }) };
  assert.deepEqual([(await say(noGo))[0], (await say(noGo, 1, { "payment-signature": "x" }))[0]], ["next", 400]);
  const listed = { sanctions: { enabled: true, ready: async () => true, check: (a) => ({ listed: a === SHOP_PAY_TO }) } };
  assert.deepEqual(await say(listed, 1, { "payment-signature": "x" }), [400, "the address to pay is on the OFAC list; nothing was charged"]);
});

// The runner.
const job = (id, more = {}) => ({ id, url: URL_, method: "GET", queued_at: "2026-12-26T12:00:00.000Z", ...more }), NOW = Date.parse("2026-12-26T13:00:00Z");
function runner({ index = null, jobs = [job("aaaaaaaaaa")], balance = 1e6, shop = shopFetch(), verdict = "go", ofac = true, listed = [], now = NOW } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pay-once-")), file = path.join(dir, "index.json"), lines = [];
  if (index) fs.writeFileSync(file, JSON.stringify(index));
  const run = (step, more = {}) => main({ argv: ["node", "x", step, "--data", dir], env: { SPOT_BUY_KEY: "x", GITHUB_OUTPUT: path.join(dir, "out") }, log: (l) => lines.push(l), now: () => now, queueOf: async () => ({ jobs }), safeFetch: shop.safeFetch, sanctions: { ready: async () => ofac, check: (a) => ({ listed: listed.includes(a) }) }, goOf: async () => ({ verdict, summary: "no" }), walletOf: () => ({ address: "0xabc", balance: async () => balance }), sleep: async () => {}, ...more });
  return { run, shop, lines, index: () => JSON.parse(fs.readFileSync(file)), claimed: () => JSON.parse(fs.readFileSync(path.join(dir, "claimed.json"))).map((j) => j.id), out: () => fs.readFileSync(path.join(dir, "out"), "utf8") };
}

test("an order is written down as started before anything is bought, and one that was started is never bought again", async () => {
  const r = runner();
  await r.run("--claim");
  assert.deepEqual([r.claimed(), Object.keys(r.index().started), r.index().results], [["aaaaaaaaaa"], ["aaaaaaaaaa"], {}]);
  assert.match(r.out(), /claimed=1\nchanged=1/);
  // The run stopped there. The next one ends it without buying.
  const next = runner({ index: r.index() });
  await next.run("--claim");
  assert.deepEqual([next.claimed(), next.index().results.aaaaaaaaaa.result], [[], "incomplete"]);
  assert.match(next.out(), /claimed=0\nchanged=1/);
  // And one with a result isn't looked at any more.
  const last = runner({ index: next.index() });
  await last.run("--claim");
  assert.deepEqual([last.claimed(), last.shop.state.asked], [[], []]);
  assert.match(last.out(), /claimed=0\nchanged=0/);
});

test("at most two a run, ten a day, and what the wallet can pay twice", async () => {
  const four = ["aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc", "dddddddddd"].map((id, i) => job(id, { queued_at: `2026-12-26T12:0${9 - i}:00.000Z` }));
  const r = runner({ jobs: four }); await r.run("--claim");
  assert.deepEqual(r.claimed(), ["dddddddddd", "cccccccccc"], "oldest first");
  const started = Object.fromEntries([...Array(9)].map((_, i) => [`zzzzzzzzz${i}`, "2026-12-26T01:00:00Z"]));
  assert.equal(pick({ jobs: four }, { started }, NOW).open.length, 1);
  assert.equal(pick({ jobs: four }, { started: { ...started, zzzzzzzzza: "2026-12-26T02:00:00Z" } }, NOW).open.length, 0);
  assert.equal(pick({ jobs: [job("../../etc"), {}, null] }, {}, NOW).open.length, 0);
  const poor = runner({ jobs: four, balance: 39_999 }); await poor.run("--claim");
  assert.deepEqual(poor.claimed(), ["dddddddddd"], "$0.02 for each: a shop may charge twice");
});

test("a shop that isn't ready now waits a day, then the order ends as not_run; without the OFAC list nothing is bought", async () => {
  const gone = shopFetch({ file: false });
  const r = runner({ shop: gone }); await r.run("--claim");
  assert.deepEqual([r.claimed(), r.index().results, r.index().started], [[], {}, {}]);
  // The day starts when the shop is first seen like that, however old the order is.
  const old = runner({ shop: gone, jobs: [job("aaaaaaaaaa", { queued_at: "2026-12-20T12:00:00.000Z" })] }); await old.run("--claim");
  assert.deepEqual(old.index().results, {});
  const soon = runner({ shop: gone, index: r.index(), now: NOW + 24 * 3600e3 }); await soon.run("--claim");
  assert.deepEqual(soon.index().results, {});
  const late = runner({ shop: gone, index: soon.index(), now: NOW + 24 * 3600e3 + 1 }); await late.run("--claim");
  assert.deepEqual([late.index().waiting, late.index().unready], [{}, {}]);
  assert.equal(late.index().results.aaaaaaaaaa.result, "not_run");
  assert.match(late.index().results.aaaaaaaaaa.reason, /answers 404/);
  const bad = runner({ verdict: "no_go" }); await bad.run("--claim");
  assert.deepEqual(bad.claimed(), []);
  await assert.rejects(runner({ ofac: false }).run("--claim"), /OFAC/);
});

test("the file is read again right before the purchase: taken away, nothing is signed and the order waits", async () => {
  const r = runner(); await r.run("--claim");
  r.shop.state.file = false;
  await r.run("--buy", { chain: { latest: async () => { throw new Error("bought"); } } });
  assert.deepEqual([r.index().started, r.index().results, Object.keys(r.index().waiting)], [{}, {}, ["aaaaaaaaaa"]]);
  // A day later the same ends the order.
  const late = runner({ index: { unready: { aaaaaaaaaa: "2026-12-25T12:00:00.000Z" } } }); await late.run("--claim");
  late.shop.state.file = false; await late.run("--buy");
  assert.deepEqual([late.index().started, late.index().results.aaaaaaaaaa.result, late.index().waiting], [{}, "not_run", {}]);
});

test("nothing is signed for an address on the OFAC list, a higher price, an empty wallet, or without Base", async () => {
  const bought = { chain: { latest: async () => { throw new Error("no node"); } } }, waits = (r) => assert.deepEqual([r.index().started, r.index().results, Object.keys(r.index().waiting)], [{}, {}, ["aaaaaaaaaa"]], r.lines.join("\n"));
  const listed = []; // on the list by the time it is bought: the 402 can name another address each time
  const r = runner({ listed }); await r.run("--claim"); assert.deepEqual(r.claimed(), ["aaaaaaaaaa"]);
  listed.push(SHOP_PAY_TO); await r.run("--buy", bought); waits(r); assert.match(r.lines.at(-1), /OFAC/);
  const before = runner({ listed }); await before.run("--claim"); assert.deepEqual(before.claimed(), []); waits(before); assert.match(before.out(), /changed=1/);
  const dear = runner({ jobs: [job("aaaaaaaaaa", { price_usd: 0.01 })] }); await dear.run("--claim");
  dear.shop.state.amount = "10001"; await dear.run("--buy", bought); waits(dear); assert.match(dear.lines.at(-1), /when it was ordered/);
  const poor = runner(); await poor.run("--claim");
  await poor.run("--buy", { ...bought, walletOf: () => ({ address: "0xabc", balance: async () => 19_999 }) }); waits(poor); assert.match(poor.lines.at(-1), /too little/);
  const blind = runner(); await blind.run("--claim"); await blind.run("--buy", bought); waits(blind); assert.match(blind.lines.at(-1), /Base can't be read/);
});

test("trouble on this side never ends an order: the OFAC list, the wallet or Base", async () => {
  const unready = { aaaaaaaaaa: "2026-12-20T12:00:00.000Z" }, away = { ready: async () => false, check: () => null };
  for (const [what, more, says] of [
    ["the list", { sanctions: away }, /OFAC list can't be asked/],
    ["the wallet", { walletOf: () => ({ address: "0xabc", balance: async () => { throw new Error("429"); } }) }, /can't be read/],
    ["Base", { chain: { latest: async () => { throw new Error("no node"); } } }, /Base can't be read/],
  ]) {
    const jobs = ["aaaaaaaaaa", "bbbbbbbbbb"].map((id) => job(id, { queued_at: "2026-12-20T12:00:00.000Z" })), r = runner({ jobs, index: { unready } });
    await r.run("--claim"); assert.equal(r.claimed().length, 2, what);
    await r.run("--buy", more);
    assert.deepEqual([r.index().started, r.index().results, Object.keys(r.index().waiting)], [{}, {}, ["aaaaaaaaaa", "bbbbbbbbbb"]], `${what}: ${r.lines.join("\n")}`);
    assert.match(r.lines.at(-1), says);
    assert.deepEqual(r.index().unready, {}, `${what}: the shop was ready, so its day starts again`);
  }
  // The same at the first step: the list can't say it, or the wallet is empty.
  const blind = runner({ index: { unready } }); await blind.run("--claim", { sanctions: { ready: async () => true, check: () => null } });
  assert.deepEqual([blind.index().results, blind.index().unready, Object.keys(blind.index().waiting)], [{}, {}, ["aaaaaaaaaa"]]);
  const poor = runner({ index: { unready }, balance: 0 }); await poor.run("--claim");
  assert.deepEqual([poor.index().results, poor.index().unready], [{}, {}]);
  assert.match(poor.out(), /changed=1/);
});

test("every workflow that pays from the spot-buy wallet waits for the others", () => {
  const dir = path.join(__dirname, "..", ".github", "workflows"), pays = fs.readdirSync(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]).filter(([, text]) => text.includes("secrets.SPOT_BUY_KEY"));
  assert.ok(pays.length >= 5);
  for (const [f, text] of pays) assert.match(text, /^concurrency:\n(?:\s+#.*\n)*\s+group: .*spot-buy/m, f);
});

test("an order that has to wait lets the others go first", async () => {
  const jobs = ["aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc"].map((id, i) => job(id, { queued_at: `2026-12-26T12:0${i}:00.000Z` }));
  assert.deepEqual(pick({ jobs }, { waiting: { aaaaaaaaaa: "2026-12-26T12:40:00Z", bbbbbbbbbb: "2026-12-26T12:30:00Z" } }, NOW).open.map((j) => j.id), ["cccccccccc", "bbbbbbbbbb", "aaaaaaaaaa"]);
});

test("without the key nothing is asked or written", async () => {
  const lines = [];
  await main({ argv: ["node", "x", "--claim", "--data", "/nowhere"], env: {}, log: (l) => lines.push(l), queueOf: () => { throw new Error("asked"); } });
  assert.match(lines[0], /nothing is bought/);
});

test("publishing: makes the branch the first time, adds to it, and does nothing without news", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pay-once-git-")), remote = path.join(dir, "remote.git"), data = path.join(dir, "data"), script = path.join(__dirname, "..", "scripts", "pay-once-publish.sh");
  fs.mkdirSync(data);
  execFileSync("git", ["init", "-q", "--bare", remote]);
  const publish = (v) => { fs.writeFileSync(path.join(data, "index.json"), JSON.stringify(v)); return execFileSync("bash", [script, data], { env: { ...process.env, PAY_ONCE_REMOTE: remote }, encoding: "utf8" }); };
  const git = (...a) => execFileSync("git", ["-C", remote, ...a], { encoding: "utf8" }).trim();
  publish({ a: 1 }); publish({ a: 2 });
  assert.match(publish({ a: 2 }), /nothing new/);
  assert.deepEqual([git("rev-list", "--count", "pay-once-data"), git("show", "pay-once-data:index.json")], ["2", '{"a":2}']);
});
