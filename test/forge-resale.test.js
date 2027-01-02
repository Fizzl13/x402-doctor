// x402 Forge's tools sold by x402 Doctor (lib/forge-resale.js), through the real paid routes with a facilitator that
// settles on paper and a Forge that is a function: the price is the tool's and capped, an unknown tool or a list that
// can't be read gets no 402, the request to Forge is signed, and a run that fails is not charged.
process.env.BASE_RPC_URL = "http://127.0.0.1:1";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const express = require("express");
const { recoverMessageAddress } = require("viem");
const { generatePrivateKey, privateKeyToAccount } = require("viem/accounts");
const { x402Client, wrapFetchWithPayment } = require("@x402/fetch");
const { ExactEvmScheme } = require("@x402/evm/exact/client");
const { createPaidApi, headerSchema } = require("../lib/paid-api");
const { createForgeCatalog, resaleMessage, priceOf, toolSlugOf, toolDescription, bazaarFor, MAX_USD, MAX_BAZAAR_BYTES, MAX_EXAMPLE_BYTES } = require("../lib/forge-resale");
const { validateDiscoveryExtension } = require("@x402/extensions/bazaar");
const { verifyReceipt } = require("../lib/receipt");

const BASE = "eip155:8453", OURS = "0x6B0F4651eD42893ab58139938175E4a69f175F25", FORGE = "https://forge.test";
const NETWORKS = [BASE, "eip155:137", "eip155:42161", "eip155:43114", "eip155:196", "eip155:143"];
const listen = (handler) => new Promise((ok) => { const s = http.createServer(handler).listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${s.address().port}`, close: () => { s.closeAllConnections(); s.close(); } })); });
const asked = (res) => JSON.parse(Buffer.from(res.headers.get("payment-required"), "base64"));

const IBAN = {
  slug: "iban-nl", name: "IBAN check (NL)", description: "Validate a Dutch IBAN.", price: "$0.002",
  input_schema: { type: "object", properties: { iban: { type: "string", maxLength: 64, description: "The IBAN" } }, required: ["iban"] },
  input_example: { iban: "NL91ABNA0417164300" },
  output_schema: { type: "object", properties: { ok: { type: "boolean" }, result: { type: "object" } }, required: ["ok"] },
  output_example: { ok: true, result: { valid: true } },
};

// Forge as safeFetch sees it: its resale list and its resale route.
function forgeFetch() {
  const state = { tools: [IBAN, { ...IBAN, slug: "dear-tool", price: "$0.06" }, { ...IBAN, slug: "free-tool", price: "$0" }], list: 200, run: 200, runs: [], lists: 0, abouts: 0, catalog: null, details: 0, throws: false, truncated: false, detailPrice: null };
  const slim = (t) => ({ slug: t.slug, name: t.name, price: t.price, description: t.description.slice(0, 90), input: Object.keys(t.input_schema.properties) });
  const answer = (status, body) => ({ status, text: typeof body === "string" ? body : JSON.stringify(body), headers: new Headers(), redirects: [], url: "", truncated: false });
  const safeFetch = async (url, opts = {}) => {
    if (url === `${FORGE}/forge/resale/catalog.json`) {
      state.lists++;
      return state.list === 200 ? { ...answer(200, { tools: state.tools.map(slim) }), truncated: state.truncated } : answer(state.list, "down");
    }
    if (url === `${FORGE}/catalog.json`) {
      state.abouts++;
      if (state.catalog === "hangs") return new Promise(() => {});
      return state.catalog ? { ...answer(200, state.catalog), truncated: state.truncated } : answer(500, "down");
    }
    const detail = /^https:\/\/forge\.test\/forge\/resale\/catalog\/([a-z0-9-]+)\.json$/.exec(url);
    if (detail) {
      state.details++;
      const t = state.tools.find((x) => x.slug === detail[1]);
      return t ? answer(200, { ...t, ...(state.detailPrice && { price: state.detailPrice }) }) : answer(404, { error: "unknown_product" });
    }
    if (url.startsWith(`${FORGE}/forge/resale/`)) {
      state.runs.push({ url, body: opts.body, headers: opts.headers });
      if (state.throws) throw new Error("timed out after 8s");
      if (state.run === 200) return answer(200, { ok: true, result: { valid: true, iban: JSON.parse(opts.body).iban }, warnings: [] });
      if (state.run === 400) return answer(400, { ok: false, error: "invalid_input", warnings: [] });
      return answer(state.run, { ok: false, error: "resale_bad_signature" });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { state, safeFetch };
}

async function service({ forge = forgeFetch(), env = {}, networks = NETWORKS } = {}) {
  const seen = { settled: 0, amounts: [], networks: [] };
  const facilitator = await listen(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    const say = (v) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(v)); };
    if (req.url.endsWith("/supported")) return say({ kinds: networks.map((network) => ({ x402Version: 2, scheme: "exact", network, extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } })), extensions: [], signers: {} });
    const { paymentPayload: p, paymentRequirements: r } = JSON.parse(raw), payer = p.payload.authorization.from;
    if (req.url.endsWith("/verify")) return say({ isValid: true, payer });
    seen.settled++; seen.amounts.push(r.amount); seen.networks.push(r.network);
    return say({ success: true, transaction: `0x${"ab".repeat(32)}`, network: r.network, payer });
  });
  const router = createPaidApi({
    safeFetch: forge.safeFetch,
    env: { AGENT_PAYOUT_WALLET: OURS, POLYGON_PAY_TO: OURS, ARBITRUM_PAY_TO: OURS, AVALANCHE_PAY_TO: OURS, XLAYER_PAY_TO: OURS, MONAD_PAY_TO: OURS, MONAD_FACILITATOR_URL: "off", FACILITATOR_URL: facilitator.url, DOCTOR_WARM_BAZAAR_INDEX: "0", RECEIPT_SIGNER_SECRET: "a-test-secret-that-is-long-enough-0123456789", FORGE_URL: FORGE, ...(typeof env === "function" ? env(facilitator.url) : env) },
    creditStore: null, answerStore: undefined, deliveryStore: null,
    bazaarIndex: { lookup: async () => null }, trustIndex: { lookup: async () => null, refresh: async () => {}, summary: () => null }, sanctions: { enabled: true, check: () => ({ listed: false }), ready: async () => true, status: () => ({}) },
  });
  const app = express().use(router), web = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
  const client = new x402Client(); client.register(BASE, new ExactEvmScheme(privateKeyToAccount(generatePrivateKey())));
  const base = `http://127.0.0.1:${web.address().port}`;
  return { seen, forge, router, base, tool: `${base}/api/v1/tool/iban-nl`, pay: wrapFetchWithPayment(fetch, client), close: () => { web.closeAllConnections(); web.close(); facilitator.close(); } };
}

test("the list and a tool's 402: Forge's price on every network, the tool's own schemas and description, small enough for a header", async () => {
  const s = await service();
  try {
    const list = await (await fetch(`${s.base}/api/v1/tools`)).json();
    assert.deepEqual(list.tools.map((t) => [t.slug, t.price, t.input]), [["iban-nl", "$0.002", ["iban"]]], "above the cap and free tools are left out");
    assert.equal(list.tools[0].input_schema, undefined, "the list is slim");
    const bare = await fetch(s.tool);
    assert.equal(bare.status, 402);
    const req = asked(bare);
    assert.ok(bare.headers.get("payment-required").length < 16000, `header ${bare.headers.get("payment-required").length} bytes`);
    assert.deepEqual([...new Set(req.accepts.map((a) => a.network))].sort(), [...NETWORKS].sort());
    for (const a of req.accepts) assert.equal(a.amount, "2000", `${a.network}: $0.002`);
    assert.ok(req.accepts.every((a) => a.payTo === OURS), "paid to Doctor");
    assert.match(req.resource.description, /^IBAN check \(NL\): Validate a Dutch IBAN\. An x402 Forge tool/);
    assert.deepEqual(req.extensions.bazaar.info.input.queryParams, IBAN.input_example);
    assert.ok(req.extensions.bazaar.schema.properties.input.properties.queryParams.properties.iban, "the tool's input schema");
    const post = asked(await fetch(s.tool, { method: "POST" }));
    assert.deepEqual([post.extensions.bazaar.info.input.method, post.extensions.bazaar.info.input.body], ["POST", IBAN.input_example]);
    // The other routes keep their own Bazaar part.
    const diag = asked(await fetch(`${s.base}/api/v1/preflight`));
    assert.match(diag.resource.description, /preflight/);
    assert.ok(diag.extensions.bazaar.info.input.queryParams.url);
    assert.equal(s.forge.state.runs.length, 0, "nothing ran unpaid");
    assert.equal(s.forge.state.details, 1, "one tool's schemas read once, then kept");
  } finally { s.close(); }
});

test("an unknown tool, one above the cap or a bad slug: 404 before any 402", async () => {
  const s = await service();
  try {
    for (const slug of ["no-such-tool", "dear-tool", "free-tool", "..%2Fetc", "a_b"]) {
      const res = await fetch(`${s.base}/api/v1/tool/${slug}`);
      assert.equal(res.status, 404, slug);
      assert.equal(res.headers.get("payment-required"), null, slug);
    }
  } finally { s.close(); }
});

test("a paid run: Forge is asked once, signed by the receipt signer over that body; the answer is signed and settled once", async () => {
  const s = await service();
  try {
    const res = await s.pay(`${s.tool}?iban=NL91ABNA0417164300&payWith=usdc&pq=1`);
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.deepEqual([body.ok, body.result.iban, s.seen.settled, s.seen.amounts], [true, "NL91ABNA0417164300", 1, ["2000"]]);
    assert.equal(s.forge.state.runs.length, 1);
    const run = s.forge.state.runs[0];
    assert.equal(run.url, `${FORGE}/forge/resale/iban-nl`);
    assert.equal(run.body, JSON.stringify({ iban: "NL91ABNA0417164300" }));
    const h = run.headers;
    assert.ok(Math.abs(Number(h["x-resale-ts"]) - Date.now() / 1000) < 5);
    assert.match(h["x-resale-nonce"], /^[0-9a-f]{32}$/);
    const message = resaleMessage({ slug: "iban-nl", bodySha256: crypto.createHash("sha256").update(run.body).digest("hex"), ts: Number(h["x-resale-ts"]), nonce: h["x-resale-nonce"] });
    assert.equal(await recoverMessageAddress({ message, signature: h["x-resale-signature"] }), s.router.signer.address);
    assert.equal(body.receipt.route, "GET /api/v1/tool/iban-nl");
    const checked = await verifyReceipt(body, { signers: s.router.signer.signers, route: "GET /api/v1/tool/iban-nl", input: { iban: "NL91ABNA0417164300", payWith: "usdc" } });
    assert.equal(checked.valid, true, JSON.stringify(checked));
    // POST with a JSON body: the same body goes to Forge.
    const posted = await s.pay(s.tool, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ iban: "NL02ABNA0123456789" }) });
    assert.equal(posted.status, 200);
    assert.equal(s.forge.state.runs[1].body, JSON.stringify({ iban: "NL02ABNA0123456789" }));
    assert.equal(s.seen.settled, 2);
  } finally { s.close(); }
});

test("Forge down, slow, refusing the signature or the input: the buyer is not charged", async () => {
  const s = await service();
  try {
    for (const [what, set, status] of [["down", { run: 503 }, 502], ["refuses the signature", { run: 401 }, 502], ["times out", { throws: true }, 504], ["refuses the input", { run: 400 }, 400]]) {
      Object.assign(s.forge.state, { run: 200, throws: false }, set);
      const res = await s.pay(`${s.tool}?iban=NL91ABNA0417164300&n=${encodeURIComponent(what)}`);
      assert.equal(res.status, status, what);
      assert.equal((await res.json()).receipt, undefined, what);
      assert.equal(s.seen.settled, 0, `${what}: nothing settled`);
    }
  } finally { s.close(); }
});

test("Forge's list can't be read: 503 and no 402; a list read before serves for an hour", async () => {
  const f = forgeFetch();
  f.state.list = 500;
  const s = await service({ forge: f });
  try {
    const res = await fetch(s.tool);
    assert.deepEqual([res.status, res.headers.get("payment-required")], [503, null]);
    assert.equal((await fetch(`${s.base}/api/v1/tools`)).status, 503);
  } finally { s.close(); }
  let t = 0;
  const catalog = createForgeCatalog({ safeFetch: f.safeFetch, forgeUrl: FORGE, now: () => t, log: { warn() {} } });
  f.state.list = 200;
  assert.ok(await catalog.get("iban-nl"));
  f.state.list = 500;
  t = 30 * 60 * 1000;
  assert.ok(await catalog.get("iban-nl"), "stale but within the hour");
  t = 61 * 60 * 1000;
  await assert.rejects(catalog.get("iban-nl"), (err) => err.statusCode === 503);
});

test("a list cut off at safeFetch's size cap is not read, and the log says why; a tool whose schemas disagree on the price is left out", async () => {
  const f = forgeFetch();
  f.state.truncated = true;
  const said = [];
  const catalog = createForgeCatalog({ safeFetch: f.safeFetch, forgeUrl: FORGE, log: { warn: (m) => said.push(m) } });
  await assert.rejects(catalog.get("iban-nl"), (err) => err.statusCode === 503);
  assert.match(said.join("\n"), /\[forge-resale\] tool list not read: the list is larger than safeFetch reads \(2048 kB\); Forge's \/forge\/resale\/catalog\.json must stay slim/);
  const g = forgeFetch();
  g.state.detailPrice = "$0.001";
  const other = createForgeCatalog({ safeFetch: g.safeFetch, forgeUrl: FORGE, log: { warn() {} } });
  assert.ok(await other.get("iban-nl"));
  assert.equal(await other.tool("iban-nl"), null);
  const s = await service({ forge: g });
  try {
    assert.equal((await fetch(s.tool)).status, 404, "no 402 at a price the list doesn't say");
  } finally { s.close(); }
});

test("the cap and the slug: prices above $0.05 never count, FORGE_MAX_USD only lowers it; routes in one spelling", async () => {
  assert.equal(MAX_USD, 0.05);
  assert.deepEqual([priceOf("$0.001", 0.05), priceOf("0.05", 0.05), priceOf("$0.0500001", 0.05), priceOf("$1", 0.05), priceOf("$0", 0.05), priceOf("1e-3", 0.05), priceOf("$0.0000001", 0.05)],
    [{ price: "$0.001", usd: 0.001 }, { price: "$0.05", usd: 0.05 }, null, null, null, null, null]);
  assert.deepEqual([toolSlugOf("/api/v1/tool/IBAN-NL/"), toolSlugOf("/api/v1/tool/a/b"), toolSlugOf("/api/v1/tools"), toolSlugOf("/api/v1/tool/")], ["iban-nl", null, null, null]);
  const s = await service({ env: { FORGE_MAX_USD: "0.001" } });
  try {
    assert.equal((await fetch(s.tool)).status, 404, "$0.002 is above the lowered cap");
  } finally { s.close(); }
  const t = await service({ env: { FORGE_MAX_USD: "5" } });
  try {
    assert.equal((await fetch(`${t.base}/api/v1/tool/dear-tool`)).status, 404, "the cap is not raised");
  } finally { t.close(); }
});

test("without the receipt signer the tools are not sold (503, no 402)", async () => {
  const s = await service({ env: { RECEIPT_SIGNER_SECRET: "" } });
  try {
    const res = await fetch(s.tool);
    assert.deepEqual([res.status, res.headers.get("payment-required")], [503, null]);
  } finally { s.close(); }
});

test("the signed text is Forge's, and nothing else can be made into one", () => {
  assert.equal(resaleMessage({ slug: "iban-nl", bodySha256: "0".repeat(64), ts: 1767225600, nonce: "a".repeat(32) }), `x402-doctor forge resale v1\nslug: iban-nl\nbody_sha256: ${"0".repeat(64)}\nts: 1767225600\nnonce: ${"a".repeat(32)}`);
  for (const bad of [{ slug: "iban-nl\nts: 1" }, { bodySha256: "zz" }, { ts: 1.5 }, { nonce: "short" }]) {
    assert.throws(() => resaleMessage({ slug: "iban-nl", bodySha256: "0".repeat(64), ts: 1, nonce: "a".repeat(32), ...bad }));
  }
});

// The largest real Forge tools (test/fixtures/forge-largest-tools.json, from Forge's catalog on 1 Jan 2027: the largest
// schemas and examples, and the longest description, 4,552 characters), with every network Doctor sells on and every
// seller extension: the description stays within CDP's 500 characters, cut on a word, and the PAYMENT-REQUIRED header
// within 12 KB, also with room for three more accepts (XRP, NEAR and one more network).
test("the largest real tools on every network: a 500-character description and a header within 12 KB", async () => {
  const largest = require("./fixtures/forge-largest-tools.json");
  const longest = largest.reduce((a, t) => (t.description.length > a.description.length ? t : a));
  assert.ok(longest.description.length > 4000);
  for (const t of largest) {
    const d = toolDescription(t);
    assert.ok(d.length <= 500, `${t.slug}: ${d.length}`);
    assert.ok(d.startsWith(`${t.name}: `));
    const kept = d.slice(t.name.length + 2, d.indexOf(" An x402 Forge tool"));
    if (kept.endsWith("…")) assert.ok(t.description.replace(/\s+/g, " ").startsWith(kept.slice(0, -1)), `${t.slug} is cut inside a word`);
  }
  const forge = forgeFetch(); forge.state.tools = largest;
  const everyNetwork = [...NETWORKS, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "xrpl:0", "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k", "stellar:pubnet", "eip155:42220"];
  const s = await service({ forge, networks: everyNetwork, env: (facilitatorUrl) => ({
    AGENT_PAYOUT_WALLET_SOLANA: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", XRPL_PAY_TO: "r9xmBsRr8Ao7jRgjjxreMiAwGiCK2FGwqw",
    ALGORAND_PAY_TO: "A".repeat(58), CELO_X402_API_KEY: "test", BUILDER_CODE: "bc_abcdefgh", SEALED_DELIVERY: "on",
    STELLAR_FACILITATOR_URL: facilitatorUrl, CELO_FACILITATOR_URL: facilitatorUrl, ALGORAND_FACILITATOR_URL: facilitatorUrl,
  }) });
  let worst = 0;
  try {
    for (const t of largest) for (const method of ["GET", "POST"]) {
      const res = await fetch(`${s.base}/api/v1/tool/${t.slug}`, { method, ...(method === "POST" && { headers: { "content-type": "application/json" }, body: "{}" }) });
      assert.equal(res.status, 402, `${method} ${t.slug}`);
      const header = res.headers.get("payment-required"), body = JSON.parse(Buffer.from(header, "base64"));
      assert.ok(body.accepts.length >= 10, `${t.slug}: ${body.accepts.length} accepts`);
      assert.ok(body.resource.description.length <= 500);
      const { info } = body.extensions.bazaar;
      assert.deepEqual(method === "POST" ? info.input.body : info.input.queryParams, t.input_example, `${method} ${t.slug}: the example is there`);
      assert.ok(validateDiscoveryExtension(body.extensions.bazaar).valid, `${method} ${t.slug}: valid to the Bazaar`);
      const biggest = body.accepts.reduce((a, x) => (JSON.stringify(x).length > JSON.stringify(a).length ? x : a));
      const padded = Buffer.from(JSON.stringify({ ...body, accepts: [...body.accepts, biggest, biggest, biggest] })).toString("base64");
      worst = Math.max(worst, padded.length);
      assert.ok(padded.length <= 12 * 1024, `${method} ${t.slug}: ${header.length} bytes, ${padded.length} with three more accepts`);
    }
  } finally { s.close(); }
  assert.ok(worst > 0);
  console.log(`# worst PAYMENT-REQUIRED header with three more accepts: ${worst} bytes`);
});

test("what a big tool leaves out of its 402: the answer's example first, its own input example last", () => {
  const bytes = (d) => Buffer.byteLength(JSON.stringify(d));
  const long = (n) => "x".repeat(n);
  // A tool whose parts have the sizes given: descriptions, output fields, the answer's example and the input's.
  const tool = ({ words = 10, fields = 1, answer = 10, input = 10 }) => ({
    input_schema: { type: "object", properties: { text: { type: "string", description: long(words) } }, required: ["text"] },
    input_example: { text: long(input) },
    output_schema: { type: "object", properties: Object.fromEntries(Array.from({ length: fields }, (_, i) => [`field_${i}`, { type: "string" }])), required: [] },
    output_example: { field_0: long(answer) },
  });
  const look = (size, method = "GET") => {
    const t = tool(size), d = bazaarFor(t, method, headerSchema), i = d.info.input;
    const props = d.schema.properties.input.properties, schema = (method === "POST" ? props.body : props.queryParams).properties;
    const has = [
      JSON.stringify(method === "POST" ? i.body : i.queryParams) === JSON.stringify(t.input_example) && "example",
      schema.text?.description && "words", schema.text && "schema",
      JSON.stringify(d.schema.properties.output || "").includes("field_0") && "output", d.info.output?.example && "answer",
    ].filter(Boolean).join(" ");
    return { has, bytes: bytes(d), valid: validateDiscoveryExtension(d).valid };
  };
  for (const method of ["GET", "POST"]) {
    const small = look({}, method);
    assert.deepEqual([small.has, small.valid], ["example words schema output answer", true], method);
    for (const [size, has] of [
      [{ answer: 1800 }, "example words schema"],
      [{ fields: 60 }, "example words schema"],
      [{ words: 1800 }, "example schema output answer"],
      [{ words: 1800, answer: 1800 }, "example schema"],
    ]) {
      const d = look(size, method);
      assert.deepEqual([d.has, d.valid], [has, true], `${method} ${JSON.stringify(size)}`);
      assert.ok(d.bytes <= MAX_BAZAAR_BYTES, `${d.bytes} bytes`);
    }
    // An example that only fits in the larger budget is kept; one that doesn't fit there is left out, not cut.
    const big = look({ input: 1700, words: 1800, fields: 60 }, method);
    assert.deepEqual([big.has, big.valid], ["example schema", true], method);
    assert.ok(big.bytes > MAX_BAZAAR_BYTES && big.bytes <= MAX_EXAMPLE_BYTES, `${big.bytes} bytes`);
    const huge = look({ input: 5000 }, method);
    assert.equal(huge.has, "schema", method);
    assert.ok(huge.bytes <= MAX_BAZAAR_BYTES, `${huge.bytes} bytes`);
  }
});

// The page for people (public/tools.html, /tools): served with a link preview, linked from the home page and every
// footer, in the sitemap, and the list it reads says what a tool can be paid with.
test("/tools: the page, its links, and the networks in the list", async (t) => {
  const { createApp } = require("../server.js");
  const app = createApp({ env: {}, trustIndex: { lookup: async () => null, seller: async () => ({ resources: 0 }), summary: () => null, refresh: async () => {} }, status: { snapshot: async () => ({}) } });
  const web = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.address().port}`;
  const res = await fetch(`${base}/tools`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  const html = await res.text();
  assert.match(html, /property="og:title"/);
  for (const s of ['<script src="/tools.js?v=2" defer></script>', 'href="https://forge.fizzl.eu/"', 'href="/api/v1/tools"', 'id="list"', 'id="q"', 'id="count"', 'id="nets"']) assert.ok(html.includes(s), s);
  const js = await (await fetch(`${base}/tools.js`)).text();
  assert.match(js, /fetch\('\/api\/v1\/tools'\)/);
  assert.match(js, /can't be loaded/);
  const home = await (await fetch(`${base}/`)).text();
  assert.match(home, /<a href="\/tools"><b>Tools to buy<\/b>/);
  assert.match(home, /<a href="\/tools">Tools to buy<\/a><\/div>/);
  assert.match(await (await fetch(`${base}/sitemap.xml`)).text(), /<loc>https:\/\/x402-doctor\.fizzl\.eu\/tools<\/loc>/);

  const s = await service({ env: { CELO_USDT: "off" } });
  try {
    const list = await (await fetch(`${s.base}/api/v1/tools`)).json();
    assert.deepEqual(list.pay_with.map((n) => n.name), ["Base", "X Layer", "Monad", "Polygon", "Arbitrum", "Avalanche"]);
    assert.deepEqual(list.pay_with.find((n) => n.name === "X Layer").coins, "USD₮0");
    assert.equal(list.pay_with[0].coins, "USDC");
  } finally { s.close(); }
});

test("the list says what a tool answers and its group, from Forge's public catalog; selling never waits for it", async () => {
  const forge = forgeFetch();
  forge.state.tools.push({ ...IBAN, slug: "vat-nl", name: "VAT (NL)" });
  const long = `Checks an IBAN. ${"Every country in the register. ".repeat(40)}`;
  forge.state.catalog = { products: [{ slug: "iban-nl", name: "IBAN check (NL), the whole name", question: "Is this IBAN valid?", category: "finance", description: long, price: "$9", input_schema: {} }, { slug: "vat-nl", question: 7, category: "<b>", description: null }, null, { slug: "not-for-sale", question: "Q?" }] };
  const s = await service({ forge });
  try {
    const [iban, vat, more] = (await (await fetch(`${s.base}/api/v1/tools`)).json()).tools;
    assert.equal(iban.name, "IBAN check (NL), the whole name");
    assert.deepEqual([iban.question, iban.category, iban.price], ["Is this IBAN valid?", "finance", "$0.002"], "the price stays the sale list's");
    assert.ok(iban.description.length <= 180 && /(register|country|the|in|Every)…$/.test(iban.description), `ends on a whole word: ${iban.description}`);
    assert.equal(more, undefined, "only what is for sale");
    assert.deepEqual([vat.slug, "question" in vat, "category" in vat, vat.description], ["vat-nl", false, false, "Validate a Dutch IBAN."], "nonsense in the catalog is left out");
    assert.equal((await fetch(`${s.base}/api/v1/tools`)).headers.get("cache-control"), "public, max-age=300");
    assert.equal(forge.state.abouts, 1, "kept");
    await fetch(s.tool);
    assert.equal(forge.state.abouts, 1, "a tool's 402 doesn't read it");
  } finally { s.close(); }
  const down = await service();
  try {
    const list = await (await fetch(`${down.base}/api/v1/tools`)).json();
    assert.deepEqual(list.tools.map((x) => [x.slug, x.description, "question" in x]), [["iban-nl", "Validate a Dutch IBAN.", false]], "without the catalog the list is there all the same");
    assert.equal((await fetch(`${down.base}/api/v1/tools`)).headers.get("cache-control"), "public, max-age=15", "and not kept for long");
  } finally { down.close(); }
  const slow = forgeFetch();
  slow.state.catalog = "hangs";
  const first = await service({ forge: slow });
  try {
    assert.equal((await fetch(first.tool)).status, 402);
    assert.equal((await first.pay(`${first.tool}?iban=NL91ABNA0417164300`)).status, 200);
    assert.equal(slow.state.abouts, 0, "a buyer who comes first never asks for the catalog, nor waits for it");
  } finally { first.close(); }
});

test("Forge's public catalog: read again after 6 hours or for a new tool, at most once a minute when it fails, and waited for only when there is none", async () => {
  const forge = forgeFetch(), log = { warn() {} };
  let now = 1e9;
  const c = createForgeCatalog({ safeFetch: forge.safeFetch, forgeUrl: FORGE, log, now: () => now, aboutWaitMs: 30 });
  const min = 60_000, later = async (ms) => { now += ms; await c.all(); const m = await c.about(); await new Promise((ok) => setImmediate(ok)); return m; };
  assert.equal((await later(0)).size, 0);
  await later(1000);
  assert.equal(forge.state.abouts, 1, "not asked again right after a failure");
  forge.state.catalog = { products: [{ slug: "iban-nl", question: "Old?" }] };
  assert.equal((await later(min)).get("iban-nl").question, "Old?");
  await later(5 * 60 * min);
  assert.equal(forge.state.abouts, 2, "kept for 6 hours");
  forge.state.catalog = { products: [{ slug: "iban-nl", question: "New?" }] };
  assert.equal((await later(61 * min)).get("iban-nl").question, "Old?", "what is kept answers while it is read again");
  assert.equal((await later(0)).get("iban-nl").question, "New?");
  forge.state.tools.push({ ...IBAN, slug: "new-tool" });
  await later(11 * min); await later(0); await later(0);
  assert.equal(forge.state.abouts, 4, "a listed tool that isn't in it");
  await later(5 * min);
  assert.equal(forge.state.abouts, 4, "at most every 10 minutes");
  for (const bad of [null, { products: [] }, { products: [{ slug: "No slug" }] }]) {
    forge.state.catalog = bad;
    await later(11 * min);
    assert.equal((await later(0)).get("iban-nl")?.question, "New?", `a read that brings nothing keeps the old one: ${JSON.stringify(bad)}`);
  }
  forge.state.catalog = "hangs";
  const slow = createForgeCatalog({ safeFetch: forge.safeFetch, forgeUrl: FORGE, log, aboutWaitMs: 30 });
  await slow.all();
  assert.equal((await slow.about()).size, 0, "a Forge that doesn't answer holds the list up for a moment only");
});

test("a tool without a file at Forge is asked for again after a minute, not at every request; a refresh evicts nothing; no description, no double space", async () => {
  let t = 1_000_000;
  const f = forgeFetch();
  f.state.tools = [IBAN, { ...IBAN, slug: "gone-tool" }];
  const realFetch = f.safeFetch;
  const safeFetch = async (url, opts) => (url.endsWith("/gone-tool.json") ? (f.state.details++, { status: 404, text: "{}", headers: new Headers(), truncated: false }) : realFetch(url, opts));
  const catalog = createForgeCatalog({ safeFetch, forgeUrl: FORGE, now: () => t, log: { warn() {} } });
  assert.equal(await catalog.tool("gone-tool"), null);
  assert.equal(await catalog.tool("gone-tool"), null);
  assert.equal(f.state.details, 1);
  t += 61_000;
  assert.equal(await catalog.tool("gone-tool"), null);
  assert.equal(f.state.details, 2);
  assert.ok(await catalog.tool("iban-nl"));
  t += 11 * 60_000; // past the list's and the schemas' 10 minutes: both are read again, the kept one replaced in place
  await catalog.all();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(await catalog.tool("iban-nl"));
  assert.equal(catalog.status().schemas_kept, 2);

  const d = toolDescription({ name: "Plain", description: "" });
  assert.ok(!d.includes("  "), d);
  assert.match(d, /^Plain\. An x402 Forge tool/);
  assert.ok(!toolDescription({ name: "Spaced", description: "  two  words  " }).includes("  "));
});

test("a tool's kept file answers for an hour when Forge can't give a new one; a new one is waited for and taken over", async () => {
  const min = 60_000, tick = () => new Promise((r) => setTimeout(r, 10));
  let t = 1_000_000, answer = "ok";
  const warned = [];
  const f = forgeFetch();
  f.state.tools = [{ ...IBAN }];
  const safeFetch = async (url, opts) => {
    if (!url.endsWith("/iban-nl.json") || answer === "ok") return f.safeFetch(url, opts);
    f.state.details++;
    if (answer === "gone") return { status: 404, text: "{}", headers: new Headers(), truncated: false };
    throw new Error("other side closed");
  };
  const catalog = createForgeCatalog({ safeFetch, forgeUrl: FORGE, now: () => t, log: { warn: (m) => warned.push(m) } });
  // The list is read again in the background: first that, so it is fresh when the tool is asked for.
  const at = async (ms) => { t = 1_000_000 + ms; await catalog.all(); await tick(); };

  answer = "down";
  await assert.rejects(catalog.tool("iban-nl"), { statusCode: 503, code: "forge_catalog_unavailable" }, "nothing kept yet: say so");
  answer = "ok";
  const first = await catalog.tool("iban-nl");
  assert.equal(f.state.details, 2);

  answer = "down";
  await at(11 * min);
  assert.deepEqual(await Promise.all([catalog.tool("iban-nl"), catalog.tool("iban-nl")]), [first, first], "the kept file");
  assert.equal(f.state.details, 3, "after Forge was asked once for a new one");
  assert.match(warned.at(-1), /kept file of iban-nl still answers: .*other side closed/);
  assert.equal(warned.filter((m) => /kept file/.test(m)).length, 1, "one line in the log for both");
  assert.equal(await catalog.tool("iban-nl"), first);
  assert.equal(f.state.details, 3, "not again at every request");
  await at(11 * min + 16_000);
  assert.equal(await catalog.tool("iban-nl"), first);
  assert.equal(f.state.details, 4, "but again after 15 seconds");

  await at(61 * min);
  await assert.rejects(catalog.tool("iban-nl"), { statusCode: 503 }, "older than an hour: no longer used");

  answer = "ok";
  await catalog.tool("iban-nl");
  f.state.tools = [{ ...IBAN, input_example: { iban: "NL02ABNA0123456789" } }];
  await at(72 * min);
  const other = await catalog.tool("iban-nl");
  assert.equal(other.input_example.iban, "NL02ABNA0123456789", "the first 402 after a change is made from the new file, as the paid request is");

  f.state.tools = [{ ...IBAN, price: "$0.004" }];
  await at(83 * min);
  answer = "down";
  await assert.rejects(catalog.tool("iban-nl"), { statusCode: 503 }, "the list has another price: the kept file doesn't answer");

  answer = "ok";
  assert.ok(await catalog.tool("iban-nl"));
  await at(94 * min);
  answer = "gone";
  assert.equal(await catalog.tool("iban-nl"), null, "Forge took the tool away: not sold");
  warned.length = 0;
  await at(105 * min); await at(106 * min);
  assert.deepEqual(warned, [], "a listed tool without a file is no trouble for the list");
});

test("a tool file still on its way when the list gets another price counts for the old price only", { timeout: 5_000 }, async () => {
  let t = 1_000_000, open;
  const f = forgeFetch();
  f.state.tools = [{ ...IBAN }];
  const gate = new Promise((r) => { open = r; });
  const mine = (price) => ({ status: 200, text: JSON.stringify({ ...IBAN, price }), headers: new Headers(), truncated: false });
  let reads = 0, late = "$0.002";
  const safeFetch = async (url, opts) => {
    if (!url.endsWith("/iban-nl.json")) return f.safeFetch(url, opts);
    if (++reads === 1) { await gate; return mine(late); }
    return mine("$0.004");
  };
  const start = async () => {
    reads = 0; f.state.tools = [{ ...IBAN }]; t = 1_000_000;
    const catalog = createForgeCatalog({ safeFetch, forgeUrl: FORGE, now: () => t, log: { warn() {} } });
    const slow = catalog.tool("iban-nl");
    await new Promise((r) => setTimeout(r, 10));
    f.state.tools = [{ ...IBAN, price: "$0.004" }];
    t += 11 * 60_000;
    await catalog.all(); await new Promise((r) => setTimeout(r, 10));
    assert.equal((await catalog.get("iban-nl")).price, "$0.004");
    return { catalog, slow };
  };
  const a = await start();
  assert.equal((await a.catalog.tool("iban-nl")).price, "$0.004", "asked while the old read is still on its way");
  open(); await a.slow;
  assert.equal((await a.catalog.tool("iban-nl")).price, "$0.004", "and after it came in");

  // List and file both due: the list comes back first, with another price, and then the file can't be read.
  let fail;
  f.state.tools = [{ ...IBAN }]; t = 1_000_000;
  const c = createForgeCatalog({ safeFetch: async (url, opts) => { await new Promise((r) => setTimeout(r, 2)); return fail && url.endsWith("/iban-nl.json") ? fail : f.safeFetch(url, opts); }, forgeUrl: FORGE, now: () => t, log: { warn() {} } });
  assert.ok(await c.tool("iban-nl"));
  f.state.tools = [{ ...IBAN, price: "$0.004" }];
  t += 11 * 60_000;
  let drop; fail = new Promise((_, no) => { drop = no; });
  const asking = c.tool("iban-nl");
  while ((await c.get("iban-nl")).price !== "$0.004") await new Promise((r) => setTimeout(r, 2));
  drop(new Error("other side closed"));
  await assert.rejects(asking, { statusCode: 503 }, "the kept file has the old price");

  late = "$0.004"; // the old read finds the new price already: no file for the old one
  const b = await start();
  assert.equal(await b.slow, null);
  assert.equal((await b.catalog.tool("iban-nl")).price, "$0.004", "that 'no file' is not one for the new price");
});
