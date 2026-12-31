// scripts/pay.mjs as it is run on GitHub, up to the point where it would need X Layer: do the flags arrive, and does a refusal end with 1? No network, no payment.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url)), PAY = `0x${"5e".repeat(20)}`;
const XLAYER = { scheme: "exact", network: "eip155:196", asset: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", amount: "1000", payTo: PAY, maxTimeoutSeconds: 60, extra: { name: "USD₮0", version: "1" } };
let answer; const server = createServer((q, r) => { r.writeHead(answer.status, answer.headers ?? {}); r.end(answer.body ?? ""); });
await new Promise((ok) => server.listen(0, "127.0.0.1", ok)); after(() => server.close());
const asks = (accepts) => ({ status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString("base64") } });
const run = (...flags) => new Promise((ok) => {
  const p = spawn(process.execPath, ["scripts/pay.mjs", PAY, `http://127.0.0.1:${server.address().port}/x`, "--max", "0.01", ...flags], { cwd: here, env: { PATH: process.env.PATH, VAULT_AGENT_KEY: "7a".repeat(32) } });
  let out = ""; for (const s of [p.stdout, p.stderr]) s.on("data", (b) => { out += b; }); p.on("close", (code) => ok({ code, out }));
});

test("the flags reach the agent: --not-direct never ends up paying directly", async () => {
  answer = asks([XLAYER]);
  const alone = await run("--not-direct", "--dry-run"); assert.equal(alone.code, 1); assert.match(alone.out, /not paid \(no_way\)/);
  for (const dry of [["--dry-run"], []]) { const r = await run("--fizzl-pay", "--not-direct", ...dry); assert.equal(r.code, 1); assert.match(r.out, /not paid \(no_option\): .*no USDC on Base/); }
});

test("a dry run is only good when it shows a payment, or when no money is asked", async () => {
  answer = { status: 422, body: "not proven" }; const no = await run("--dry-run"); assert.equal(no.code, 1); assert.match(no.out, /refused before any payment, HTTP 422: not proven/);
  answer = { status: 200, body: "free" }; const free = await run("--dry-run"); assert.equal(free.code, 0); assert.match(free.out, /asked no money \(HTTP 200\)/);
});

test("the purchases of the day are small, and the workflow passes on how they go", () => {
  const list = JSON.parse(readFileSync(`${here}purchases.json`)), flow = readFileSync(`${here}../../.github/workflows/vault-pay.yml`, "utf8");
  assert.ok(list.length > 0 && list.length < 10);
  for (const p of list) { assert.equal(new URL(p.url).protocol, "https:"); assert.match(p.max, /^0\.0[0-4]\d*$/); assert.ok([undefined, true, false].includes(p.fizzl_pay)); }
  assert.equal(flow.match(/--fizzl-pay --not-direct/g).length, 2, "by hand and by day");
});
